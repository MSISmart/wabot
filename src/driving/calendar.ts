import { createHash } from "node:crypto";
import { DateTime } from "luxon";
import { and, asc, eq, gte, inArray } from "drizzle-orm";
import { getDb, schema } from "@/db";
import type { Business, CalendarLink, Lesson, Student } from "@/db/schema";
import { signToken } from "@/lib/auth";
import { appUrl } from "@/lib/defaults";
import { createCalendar, deleteEvent, getCalendar, googleConfigured, GoogleError, listEvents, putEvent, refreshAccess, revoke, type GEvent } from "@/lib/google";
import { logEvent } from "@/lib/log";
import { decryptId, encryptId, fullName } from "./core";
import { alertInstructor, quietNow } from "./notify";
import { norm } from "./parse";

/**
 * Lessons → the instructor's Google Calendar, one way.
 * Instead of remembering what was sent, every sync compares the lessons from today on with what is in the calendar and
 * fixes the difference. A missed update therefore repairs itself on the next one (any message, any dashboard change, or the cron).
 */
const CALENDAR_NAME = "שיעורי נהיגה";
export const redirectUri = () => `${appUrl()}/api/google/callback`;
/** A link only for this instructor: whoever opens it connects their own Google account to this business. */
export const connectUrl = async (bid: string) => `${appUrl()}/api/google/connect/${await signToken({ calendarBusiness: bid }, "24h")}`;

export async function calendarLink(bid: string): Promise<CalendarLink | undefined> {
  const db = await getDb();
  const [l] = await db.select().from(schema.calendarLinks).where(eq(schema.calendarLinks.businessId, bid)).limit(1);
  return l;
}

// ---------- what should be in the calendar ----------
const hash = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex").slice(0, 32);
const localPhone = (p: string) => (/^972\d{8,9}$/.test(p) ? `0${p.slice(3)}` : p);

export function toEvent(b: Business, l: Lesson, s: Student): GEvent {
  const name = fullName(s) || localPhone(s.phone);
  const kind = l.kind === "internal_test" ? "טסט פנימי: " : l.kind === "external_test" ? "טסט: " : "";
  const len = l.kind !== "lesson" || l.units === 100 ? "" : l.units === 150 ? " (שיעור וחצי)" : l.units === 200 ? " (כפול)" : l.units === 300 ? " (משולש)" : ` (${l.units / 100})`;
  const at = (d: Date) => ({ dateTime: DateTime.fromJSDate(d, { zone: b.timezone }).toISO({ suppressMilliseconds: true })!, timeZone: b.timezone });
  const e = {
    id: l.id.replace(/-/g, ""), // Google accepts our own ids, so a lesson can never appear twice
    summary: `${l.status === "no_show" ? "לא הגיע: " : ""}${kind}${name}${len}`,
    location: l.pickup || [`${s.street} ${s.houseNumber}`.trim(), s.city].filter(Boolean).join(", "),
    description: [s.phone.startsWith("sim-") ? "" : `טלפון: ${localPhone(s.phone)}`, s.gear ? `רכב: ${s.gear === "auto" ? "אוטומט" : "ידני"}` : "", "נכתב על ידי הבוט. שינוי או ביטול עושים דרך הבוט."].filter(Boolean).join("\n"),
    start: at(l.startAt), end: at(l.endAt),
  };
  return { ...e, extendedProperties: { private: { wabot: "1", h: hash(e) } } };
}

async function desired(b: Business, from: Date) {
  const db = await getDb();
  const rows = await db.select({ l: schema.lessons, s: schema.students }).from(schema.lessons)
    .innerJoin(schema.students, eq(schema.students.id, schema.lessons.studentId))
    .where(and(eq(schema.lessons.businessId, b.id), gte(schema.lessons.startAt, from), inArray(schema.lessons.status, ["booked", "completed", "no_show"])))
    .orderBy(asc(schema.lessons.startAt), asc(schema.lessons.id));
  return rows.map(({ l, s }) => toEvent(b, l, s));
}

// ---------- sync ----------
const tokens = new Map<string, { access: string; until: number }>();
async function access(link: CalendarLink) {
  const hit = tokens.get(link.refreshTokenEnc);
  if (hit && hit.until > Date.now()) return hit.access;
  const t = await refreshAccess(decryptId(link.refreshTokenEnc));
  tokens.set(link.refreshTokenEnc, { access: t.access_token, until: Date.now() + (t.expires_in - 120) * 1000 });
  return t.access_token;
}

async function push(token: string, calendarId: string, from: Date, want: GEvent[]) {
  const have = new Map((await listEvents(token, calendarId, from)).map((e) => [e.id, e]));
  const ms = (x?: { dateTime?: string }) => Date.parse(x?.dateTime ?? "");
  const todo: (() => Promise<unknown>)[] = [];
  for (const e of want) {
    const h = have.get(e.id);
    const same = h && h.extendedProperties?.private?.h === e.extendedProperties.private.h && ms(h.start) === ms(e.start) && ms(h.end) === ms(e.end);
    if (!same) todo.push(() => putEvent(token, calendarId, e, !!h));
  }
  const ids = new Set(want.map((e) => e.id));
  // Started before `from` (a lesson over midnight): not compared, so never deleted.
  for (const h of have.values()) if (!ids.has(h.id) && !(ms(h.start) < from.getTime())) todo.push(() => deleteEvent(token, calendarId, h.id));
  for (let i = 0; i < todo.length; i += 5) await Promise.all(todo.slice(i, i + 5).map((f) => f()));
  return todo.length;
}

/** Brings the calendar up to date. Never throws: the bot's answer must not depend on Google. */
export async function syncCalendar(bid: string): Promise<"off" | "same" | "synced" | "failed"> {
  let link: CalendarLink | undefined;
  try {
    if (!googleConfigured()) return "off";
    link = await calendarLink(bid);
    if (!link || link.status !== "ok") return "off";
    const db = await getDb();
    const where = and(eq(schema.calendarLinks.businessId, bid), eq(schema.calendarLinks.refreshTokenEnc, link.refreshTokenEnc));
    let result: "same" | "synced" = "same", sig = link.syncedSig, calendarId = link.calendarId;
    // After writing, look again: a lesson booked while we were writing gets written too, and the newest state always wins.
    for (let round = 0; round < 4; round++) {
      const [b] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, bid)).limit(1);
      if (!b) return "off";
      const from = DateTime.now().setZone(b.timezone).startOf("day");
      const want = await desired(b, from.toJSDate());
      const next = hash([calendarId, from.toISODate(), want]);
      if (next === sig) return result;
      const token = await access(link);
      try {
        await push(token, calendarId, from.toJSDate(), want);
        sig = next;
      } catch (e) {
        // The instructor deleted our calendar: make it again and fill it.
        if (!(e instanceof GoogleError && e.status === 404) || round > 1) throw e;
        calendarId = await createCalendar(token, CALENDAR_NAME, b.timezone);
        sig = null;
      }
      await db.update(schema.calendarLinks).set({ calendarId, syncedSig: sig, lastSyncAt: new Date(), lastError: null }).where(where);
      result = "synced";
    }
    return result;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const broken = e instanceof GoogleError && e.revoked;
    try {
      const db = await getDb();
      if (link) await db.update(schema.calendarLinks).set({ lastError: msg, ...(broken ? { status: "broken" as const } : {}) }).where(and(eq(schema.calendarLinks.businessId, bid), eq(schema.calendarLinks.refreshTokenEnc, link.refreshTokenEnc)));
    } catch { /* the database is down: the next sync tries again */ }
    // The cron retries every few minutes; the same failure is logged once.
    if (link?.lastError !== msg) await logEvent(bid, "error", "calendar_failed", broken ? "החיבור ליומן גוגל נותק, וצריך לחבר מחדש" : "עדכון יומן גוגל נכשל, הבוט ינסה שוב", { error: msg });
    return "failed";
  }
}

/** Call after anything that may change lessons. Runs after the response when there is one, so nobody waits for Google. */
export async function calendarChanged(bid: string) {
  const { after } = await import("next/server");
  try { after(() => syncCalendar(bid)); } catch { await syncCalendar(bid); } // outside a request (tests, the built-in timer)
}

/** Told once, and not at night, that the connection is gone. */
export async function alertBrokenCalendar(b: Business, now: Date) {
  const link = await calendarLink(b.id);
  if (!link || link.status !== "broken" || link.alertedAt || quietNow(b, DateTime.fromJSDate(now, { zone: b.timezone }))) return;
  const db = await getDb();
  await db.update(schema.calendarLinks).set({ alertedAt: now }).where(eq(schema.calendarLinks.businessId, b.id));
  await alertInstructor(b, "החיבור ליומן גוגל נותק, ושיעורים חדשים לא נכתבים בו כרגע. לחיבור מחדש כתוב לי: חבר יומן גוגל");
}

// ---------- connect / disconnect ----------
/** After Google's approval screen. Keeps the calendar from an earlier connection when this account still has it. */
export async function connectCalendar(b: Business, t: { access_token: string; refresh_token: string }) {
  const db = await getDb();
  const old = await calendarLink(b.id);
  let calendarId = "";
  if (old) calendarId = await getCalendar(t.access_token, old.calendarId).then((c) => c.id).catch(() => "");
  if (!calendarId) calendarId = await createCalendar(t.access_token, CALENDAR_NAME, b.timezone);
  const values = { refreshTokenEnc: encryptId(t.refresh_token), calendarId, status: "ok" as const, syncedSig: null, lastError: null, alertedAt: null, connectedAt: new Date() };
  await db.insert(schema.calendarLinks).values({ businessId: b.id, ...values }).onConflictDoUpdate({ target: schema.calendarLinks.businessId, set: values });
}

export async function disconnectCalendar(bid: string) {
  const link = await calendarLink(bid);
  if (!link) return false;
  const db = await getDb();
  await db.delete(schema.calendarLinks).where(eq(schema.calendarLinks.businessId, bid));
  await revoke(decryptId(link.refreshTokenEnc)).catch(() => {}); // already revoked, or Google is down: we forgot the key anyway
  await logEvent(bid, "info", "calendar_disconnected", "יומן גוגל נותק");
  return true;
}

/** "חבר יומן גוגל" / "נתק יומן" from the instructor's phone. Null = not about the calendar connection. */
export async function calendarCommand(b: Business, text: string): Promise<string | null> {
  const t = norm(text);
  if (!/יומן/.test(t) || t.split(" ").length > 8) return null;
  if (/(^|\s)(נתק|תנתק|לנתק)(\s|$)/.test(t)) {
    return (await disconnectCalendar(b.id)) ? "ניתקתי את יומן גוגל ✅ מה שכבר נכתב בו נשאר שם, ושיעורים חדשים לא ייכתבו." : "יומן גוגל לא מחובר כרגע.";
  }
  if (!/(^|\s)(ל|ה|ב)?(חבר|תחבר|חיבור|סנכרן|תסנכרן|סנכרון|גוגל|google|מחובר)(\s|$)/i.test(t)) return null;
  if (!googleConfigured()) return "החיבור ליומן גוגל עוד לא הופעל במערכת.";
  const link = await calendarLink(b.id);
  if (link?.status === "ok" && !/מחדש|שוב/.test(t)) {
    const r = await syncCalendar(b.id);
    return r === "failed" ? "יומן גוגל מחובר, אבל העדכון האחרון לא הצליח. אנסה שוב עוד כמה דקות. אם זה לא מסתדר, כתוב: חבר יומן מחדש" : `יומן גוגל מחובר ומעודכן ✅ השיעורים נמצאים ביומן בשם "${CALENDAR_NAME}".`;
  }
  return `כדי שהשיעורים יופיעו ביומן גוגל שלך, פותחים את הקישור ומאשרים:\n${await connectUrl(b.id)}\n\nהבוט יוצר יומן נפרד בשם "${CALENDAR_NAME}" ורואה רק אותו. הקישור אישי ותקף 24 שעות.`;
}
