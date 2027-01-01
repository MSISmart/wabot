import { DateTime } from "luxon";
import { and, asc, eq, gt, like, sql } from "drizzle-orm";
import { getDb, schema } from "@/db";
import type { Business, Contact, Conversation, Student } from "@/db/schema";
import { deliver, isSimContact } from "@/engine/deliver";
import type { OutMsg } from "@/engine/types";
import { logEvent } from "@/lib/log";
import { normPhone, settingsOf } from "./core";

const WINDOW_MS = 24 * 3600_000;

export async function contactFor(b: Business, waId: string, name = "") {
  const db = await getDb();
  await db.insert(schema.contacts).values({ businessId: b.id, waId, name }).onConflictDoNothing();
  const [contact] = await db.select().from(schema.contacts).where(and(eq(schema.contacts.businessId, b.id), eq(schema.contacts.waId, waId))).limit(1);
  await db.insert(schema.conversations).values({ businessId: b.id, contactId: contact.id }).onConflictDoNothing();
  const [conversation] = await db.select().from(schema.conversations).where(eq(schema.conversations.contactId, contact.id)).limit(1);
  return { contact, conversation };
}

export const windowOpen = (c: Contact, conv: Conversation) =>
  isSimContact(c.waId) || (!!conv.lastInboundAt && Date.now() - conv.lastInboundAt.getTime() < WINDOW_MS);

/**
 * Proactive message to a person. Inside WhatsApp's 24-hour window it is sent as is.
 * Outside it, only an approved template may be sent. Without one it can't go out now: a message that still matters later
 * (keep) waits, and catchUp() hands it over the moment the person writes again.
 */
export async function sendProactive(b: Business, waId: string, out: OutMsg, template?: { name: string; params: string[] }, keep = false) {
  const { contact, conversation } = await contactFor(b, waId);
  if (windowOpen(contact, conversation)) return (await deliver(b, conversation, contact, out, "system")).ok;
  if (template?.name) {
    const st = settingsOf(b);
    return (await deliver(b, conversation, contact, { type: "template", name: template.name, language: st.templates.language || "he", params: template.params, text: out.text }, "system")).ok;
  }
  await logEvent(b.id, "warn", "window_closed", `הודעה ל-${waId} לא נשלחה: עברו 24 שעות מההודעה האחרונה שלו ולא הוגדרה תבנית מאושרת`, { text: out.text.slice(0, 300) });
  if (keep) await logEvent(b.id, "info", "missed", `מחכה למסירה ל-${waId}`, { wa: waId, out });
  return false;
}

type Missed = { wa: string; out: OutMsg; done?: boolean };
/** What could not be sent while the window was closed, in order, before the answer to what they just wrote. */
export async function catchUp(b: Business, contact: Contact, conv: Conversation) {
  const db = await getDb();
  const rows = (await db.select().from(schema.events).where(and(eq(schema.events.businessId, b.id), eq(schema.events.type, "missed"), sql`${schema.events.data}->>'wa' = ${contact.waId}`,
    gt(schema.events.createdAt, new Date(Date.now() - 14 * 864e5)))).orderBy(asc(schema.events.createdAt))).filter((r) => !(r.data as Missed | null)?.done);
  if (!rows.length) return;
  for (const r of rows) await db.update(schema.events).set({ data: { ...r.data, done: true } }).where(eq(schema.events.id, r.id));
  const stamp = (d: Date) => DateTime.fromJSDate(d, { zone: b.timezone }).toFormat("d/M HH:mm");
  const asks = new Map<string, OutMsg>(); // a question goes out again with its buttons, and only the newest of each
  const lines: string[] = [];
  for (const r of rows) {
    const { out } = r.data as unknown as Missed;
    const id = out.type === "buttons" ? out.buttons[0].id : "";
    if (/^(conf|tres|late|saw|wkset|wkgive):/.test(id)) { const k = id.startsWith("conf:") ? "conf" : id.split(":").slice(0, 2).join(":"); asks.delete(k); asks.set(k, out); }
    else lines.push(`• ${stamp(r.createdAt)}: ${out.text}`);
  }
  const shown = lines.slice(-12);
  if (shown.length) await deliver(b, conv, contact, { type: "text", text: `קודם כול, מה שלא הצלחתי לשלוח לך מאז שכתבת לי לאחרונה:\n${lines.length > shown.length ? `(ועוד ${lines.length - shown.length} ישנות יותר)\n` : ""}${shown.join("\n").slice(0, 3500)}` }, "system");
  for (const q of [...asks.values()].slice(-5)) await deliver(b, conv, contact, q, "system");
}

export const instructorWaId = (b: Business) => (b.ownerPhone ? normPhone(b.ownerPhone) : "");

/** Alerts for the instructor: always logged (dashboard), and sent on WhatsApp to his phone and to simulator instructors. */
export async function alertInstructor(b: Business, out: OutMsg | string, keep = true) {
  const msg: OutMsg = typeof out === "string" ? { type: "text", text: out } : out;
  await logEvent(b.id, "info", "instructor_alert", msg.text);
  const db = await getDb();
  const sims = await db.select().from(schema.contacts).where(and(eq(schema.contacts.businessId, b.id), like(schema.contacts.waId, "sim-i-%")));
  for (const c of sims) {
    const { conversation } = await contactFor(b, c.waId);
    await deliver(b, conversation, c, msg, "system");
  }
  const wa = instructorWaId(b);
  if (!wa) return false;
  // Simulator pictures live only on this server; WhatsApp can't fetch them.
  if (msg.type === "image" && msg.link.startsWith("sim:")) return false;
  const st = settingsOf(b);
  return sendProactive(b, wa, msg, { name: st.templates.instructorAlert, params: [msg.text] }, keep);
}

export async function messageStudent(b: Business, s: Student, out: OutMsg | string, template?: { name: string; params: string[] }, keep = true) {
  const msg: OutMsg = typeof out === "string" ? { type: "text", text: out } : out;
  return sendProactive(b, s.phone, msg, template, keep);
}

/** Never says that a message went out when it didn't: a student who doesn't know is his problem to solve, today. */
export const sentNote = (ok: boolean) => ok ? "שלחתי הודעה." : "\n⚠️ ההודעה לא יצאה, כי עברו יותר מ-24 שעות מאז שהתלמיד/ה כתב/ה לי. היא תימסר בפעם הבאה שיכתבו, אז כדאי לעדכן גם בטלפון.";

/** No proactive messages at night or on Shabbat. */
export function quietNow(b: Business, now = DateTime.now().setZone(b.timezone)) {
  const st = settingsOf(b);
  const hm = now.toFormat("HH:mm");
  if (st.quietShabbat && (now.weekday === 6 || (now.weekday === 5 && now.hour >= 16))) return true; // Shabbat
  if (st.quietFrom === st.quietTo) return false;
  return st.quietFrom > st.quietTo ? hm >= st.quietFrom || hm < st.quietTo : hm >= st.quietFrom && hm < st.quietTo;
}
