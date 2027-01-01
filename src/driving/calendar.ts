import { createHash } from "node:crypto";
import { DateTime } from "luxon";
import { and, asc, eq, gte, inArray } from "drizzle-orm";
import { getDb, schema } from "@/db";
import type { Business, CalendarLink, Lesson, Student } from "@/db/schema";
import { createCalendar, deleteCalendar, deleteEvent, googleAccess, googleConfigured, GoogleError, listEvents, putEvent, shareWith, unshareAll, type GEvent } from "@/lib/google";
import { logEvent } from "@/lib/log";
import type { Ctx } from "./bot";
import { fullName } from "./core";
import { norm } from "./parse";

/**
 * Lessons → a Google calendar of our own, shared read only with the instructor. One way.
 * Instead of remembering what was sent, every sync compares the lessons from today on with what is in the calendar and
 * fixes the difference. A missed update therefore repairs itself on the next one (any message, any dashboard change, or the cron).
 */
const CALENDAR_NAME = "שיעורי נהיגה";
/** Opens Google Calendar with an offer to add this calendar. Works only for the address it is shared with. */
const addUrl = (calendarId: string) => `https://calendar.google.com/calendar/u/0?cid=${Buffer.from(calendarId).toString("base64url")}`;
/** The first email address in a text, lower case. */
export const parseEmail = (t: string) => t.match(/[a-z0-9][a-z0-9._%+-]*@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/i)?.[0].toLowerCase() ?? null;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
type Done = { ok: true } | { ok: false; error: string };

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
    if (!link?.sharedWith) return "off";
    const db = await getDb();
    let result: "same" | "synced" = "same", sig = link.syncedSig, calendarId = link.calendarId;
    const save = (v: Partial<CalendarLink>) => db.update(schema.calendarLinks).set(v)
      .where(and(eq(schema.calendarLinks.businessId, bid), eq(schema.calendarLinks.calendarId, calendarId))).returning();
    // After writing, look again: a lesson booked while we were writing gets written too, and the newest state always wins.
    for (let round = 0; round < 4; round++) {
      const [b] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, bid)).limit(1);
      if (!b) return "off";
      const from = DateTime.now().setZone(b.timezone).startOf("day");
      const want = await desired(b, from.toJSDate());
      const next = hash([calendarId, from.toISODate(), want]);
      if (next === sig) return result;
      const token = await googleAccess();
      try {
        await push(token, calendarId, from.toJSDate(), want);
      } catch (e) {
        // The calendar is gone from Google: make it again, share it with the same person and fill it.
        if (!(e instanceof GoogleError && e.status === 404) || round > 1) throw e;
        const made = await createCalendar(token, CALENDAR_NAME, b.timezone);
        let kept = false;
        try {
          await shareWith(token, made, link.sharedWith);
          kept = (await save({ calendarId: made, syncedSig: null })).length > 0;
        } finally { if (!kept) await deleteCalendar(token, made); } // not shared, or disconnected meanwhile: leave nothing behind
        if (!kept) return "off";
        calendarId = made; sig = null;
        continue;
      }
      sig = next;
      if (!(await save({ syncedSig: sig, lastSyncAt: new Date(), lastError: null })).length) return "off";
      result = "synced";
    }
    return result;
  } catch (e) {
    const msg = errText(e);
    try {
      const db = await getDb();
      if (link) await db.update(schema.calendarLinks).set({ lastError: msg }).where(eq(schema.calendarLinks.businessId, bid));
    } catch { /* the database is down: the next sync tries again */ }
    // The cron retries every few minutes; the same failure is logged once.
    if (link?.lastError !== msg) await logEvent(bid, "error", "calendar_failed", "עדכון יומן גוגל נכשל, הבוט ינסה שוב", { error: msg });
    return "failed";
  }
}

/** Call after anything that may change lessons. Runs after the response when there is one, so nobody waits for Google. */
export async function calendarChanged(bid: string) {
  const { after } = await import("next/server");
  try { after(() => syncCalendar(bid)); } catch { await syncCalendar(bid); } // outside a request (tests, the built-in timer)
}

// ---------- share / stop sharing ----------
/** Shares the lessons calendar with this address only. Makes the calendar the first time; a new address replaces the old one. */
export async function shareCalendar(b: Business, email: string): Promise<Done> {
  const db = await getDb();
  try {
    const token = await googleAccess();
    let link = await calendarLink(b.id);
    if (!link) {
      const calendarId = await createCalendar(token, CALENDAR_NAME, b.timezone);
      [link] = await db.insert(schema.calendarLinks).values({ businessId: b.id, calendarId }).onConflictDoNothing().returning();
      if (!link) { await deleteCalendar(token, calendarId); link = (await calendarLink(b.id))!; } // made by a parallel request
    }
    const where = eq(schema.calendarLinks.businessId, b.id);
    let { calendarId } = link;
    // sharedWith always says who may see the calendar right now, also when Google fails half way.
    try { await unshareAll(token, calendarId); }
    catch (e) {
      if (!(e instanceof GoogleError && e.status === 404)) throw e; // 404: the calendar itself is gone
      calendarId = await createCalendar(token, CALENDAR_NAME, b.timezone);
    }
    await db.update(schema.calendarLinks).set({ calendarId, sharedWith: "" }).where(where);
    await shareWith(token, calendarId, email);
    await db.update(schema.calendarLinks).set({ sharedWith: email, syncedSig: null, lastError: null }).where(where);
    await logEvent(b.id, "info", "calendar_shared", "יומן השיעורים שותף עם המורה", { email });
  } catch (e) {
    await logEvent(b.id, "error", "calendar_share_failed", "שיתוף יומן גוגל נכשל", { error: errText(e) });
    return { ok: false, error: errText(e) };
  }
  await syncCalendar(b.id); // a failure here is logged and repaired by the cron
  return { ok: true };
}

/** Deletes the calendar in Google, and with it everybody's access to students' details. The lessons stay here. */
export async function disconnectCalendar(bid: string): Promise<Done> {
  const link = await calendarLink(bid);
  if (!link) return { ok: true };
  try { await deleteCalendar(await googleAccess(), link.calendarId); }
  catch (e) {
    await logEvent(bid, "error", "calendar_disconnect_failed", "מחיקת יומן גוגל נכשלה, והוא עדיין משותף", { error: errText(e) });
    return { ok: false, error: errText(e) };
  }
  const db = await getDb();
  await db.delete(schema.calendarLinks).where(and(eq(schema.calendarLinks.businessId, bid), eq(schema.calendarLinks.calendarId, link.calendarId)));
  await logEvent(bid, "info", "calendar_disconnected", "יומן גוגל נמחק והשיתוף הופסק");
  return { ok: true };
}

// ---------- the instructor's chat ----------
type Step = { cal: "email" } | { cal: "share"; email: string } | { cal: "stop" };
/** Ties a button to the exact question, so a tap on an old one can't confirm a newer address. */
const keyOf = (s: Step) => hash(s).slice(0, 8);
const YES = /^(כן|כן כן|נכון|יאללה|סבבה|אוקי|אוקיי|בדיוק|מאשר|מאשרת)$/, NO = /^(לא|ביטול|בטל|עזוב|טעות)$/;

/** "חבר יומן גוגל" → asks for the address → repeats it and waits for a yes → shares. Returns true when the message was about that. */
export async function calendarChat(c: Ctx, text: string, reply?: string): Promise<boolean> {
  const db = await getDb();
  const [conv] = await db.select({ state: schema.conversations.state }).from(schema.conversations).where(eq(schema.conversations.id, c.conv.id)).limit(1);
  const saved = conv?.state as unknown as (Step & { at: number }) | null;
  const step = saved?.cal && Date.now() - saved.at < 30 * 60_000 ? saved : null;
  const set = (x: Step | null) => db.update(schema.conversations).set({ state: (x ? { ...x, at: Date.now() } : null) as never }).where(eq(schema.conversations.id, c.conv.id));
  if (saved?.cal) await set(null); // each question waits for one answer; anything else goes on as an ordinary command

  const t = norm(text), email = parseEmail(text);
  const choices = (s: Step, yes: string) => [{ id: `cal:yes:${keyOf(s)}`, title: yes }, { id: `cal:no:${keyOf(s)}`, title: "לא" }];
  const askShare = async (to: string) => {
    const q: Step = { cal: "share", email: to };
    await set(q);
    await c.buttons(`לשתף את יומן השיעורים עם הכתובת הזאת?\n\n${to}\n\nכדאי לבדוק כל אות: מי שהכתובת שלו יראה שמות, טלפונים וכתובות של תלמידים.`, choices(q, "כן, לשתף"));
    return true;
  };
  const say = async (m: string) => { await c.text(m); return true; };

  const [, tap, key] = reply?.startsWith("cal:") ? reply.split(":") : [];
  const question: Step | null = step?.cal === "share" ? { cal: "share", email: step.email } : step?.cal === "stop" ? { cal: "stop" } : null;
  const yes = tap === "yes" || (!reply && YES.test(t)), no = tap === "no" || (!reply && NO.test(t));
  if (tap && (!question || key !== keyOf(question))) return say("הבקשה הזאת כבר לא פעילה. אפשר לכתוב שוב: חבר יומן גוגל");
  if (step && step.cal !== "email" && (yes || no)) {
    if (no) return say(step.cal === "share" ? "בסדר, לא שיתפתי. לכתובת אחרת כתוב שוב: חבר יומן גוגל" : "בסדר, היומן נשאר מחובר 👍");
    if (step.cal === "stop") {
      return say((await disconnectCalendar(c.b.id)).ok ? "ניתקתי ✅ היומן נמחק מגוגל, והשיעורים עצמם נשארו אצלי." : "לא הצלחתי לנתק, והיומן עדיין משותף. אפשר לנסות שוב עוד כמה דקות: נתק יומן");
    }
    if (!(await shareCalendar(c.b, step.email)).ok) return say("גוגל לא קיבל את השיתוף. כדאי לבדוק שזאת כתובת של חשבון גוגל, ולנסות שוב: חבר יומן גוגל");
    const link = await calendarLink(c.b.id);
    return say(`שיתפתי ✅ גוגל שולח עכשיו מייל אל ${step.email}.\nפותחים אותו, עדיף במחשב, ולוחצים על הקישור שמוסיף את היומן. אחרי זה "${CALENDAR_NAME}" מופיע גם ביומן בטלפון.\n\nהמייל לא הגיע? זה הקישור:\n${addUrl(link!.calendarId)}`);
  }
  if (step && step.cal !== "stop" && email) return askShare(email); // the address, or a corrected one
  if (step?.cal === "email" && /@/.test(text)) { await set({ cal: "email" }); return say("הכתובת לא נראית שלמה. אפשר לכתוב אותה שוב? למשל dani@gmail.com"); }

  if (!/יומן/.test(t) || t.split(" ").length > 10) return false;
  const link = await calendarLink(c.b.id);
  if (/(^|\s)(נתק|תנתק|לנתק)(\s|$)/.test(t)) {
    if (!link) return say("יומן גוגל לא מחובר כרגע.");
    await set({ cal: "stop" });
    await c.buttons("לנתק את יומן גוגל? היומן יימחק מגוגל, והשיעורים עצמם יישארו אצלי.", choices({ cal: "stop" }, "כן, לנתק"));
    return true;
  }
  if (!/(^|\s)(ל|ה|ב)?(חבר|תחבר|חיבור|שתף|תשתף|שיתוף|סנכרן|תסנכרן|סנכרון|גוגל|google|מחובר)(\s|$)/i.test(t)) return false;
  if (!googleConfigured()) return say("החיבור ליומן גוגל עוד לא הופעל במערכת.");
  if (email) return askShare(email);
  if (link?.sharedWith && !/מחדש|שוב|אחר|אחרת|להחליף|תחליף|החלף/.test(t)) {
    const r = await syncCalendar(c.b.id);
    return say(`יומן השיעורים משותף עם ${link.sharedWith}${r === "failed" ? ", אבל העדכון האחרון לא הצליח. אנסה שוב עוד כמה דקות." : " ומעודכן ✅"}\nלא רואה אותו? זה הקישור להוספה, עדיף במחשב:\n${addUrl((await calendarLink(c.b.id))!.calendarId)}\n\nלכתובת אחרת: חבר יומן אחר`);
  }
  await set({ cal: "email" });
  return say("לאיזו כתובת של חשבון גוגל לשתף את יומן השיעורים? כתוב לי אותה כאן, למשל dani@gmail.com");
}
