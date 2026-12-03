import { DateTime } from "luxon";
import { and, eq, like } from "drizzle-orm";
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
 * Outside it, only an approved template may be sent; without one the message is logged and skipped.
 */
export async function sendProactive(b: Business, waId: string, out: OutMsg, template?: { name: string; params: string[] }) {
  const { contact, conversation } = await contactFor(b, waId);
  if (windowOpen(contact, conversation)) return (await deliver(b, conversation, contact, out, "system")).ok;
  if (template?.name) {
    const st = settingsOf(b);
    return (await deliver(b, conversation, contact, { type: "template", name: template.name, language: st.templates.language || "he", params: template.params, text: out.text }, "system")).ok;
  }
  await logEvent(b.id, "warn", "window_closed", `הודעה ל-${waId} לא נשלחה: עברו 24 שעות מההודעה האחרונה שלו ולא הוגדרה תבנית מאושרת`, { text: out.text.slice(0, 300) });
  return false;
}

export const instructorWaId = (b: Business) => (b.ownerPhone ? normPhone(b.ownerPhone) : "");

/** Alerts for the instructor: always logged (dashboard), and sent on WhatsApp to his phone and to simulator instructors. */
export async function alertInstructor(b: Business, out: OutMsg | string) {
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
  return sendProactive(b, wa, msg, { name: st.templates.instructorAlert, params: [msg.text] });
}

export async function messageStudent(b: Business, s: Student, out: OutMsg | string, template?: { name: string; params: string[] }) {
  const msg: OutMsg = typeof out === "string" ? { type: "text", text: out } : out;
  return sendProactive(b, s.phone, msg, template);
}

/** No proactive messages at night or on Shabbat. */
export function quietNow(b: Business, now = DateTime.now().setZone(b.timezone)) {
  const st = settingsOf(b);
  const hm = now.toFormat("HH:mm");
  if (st.quietShabbat && (now.weekday === 6 || (now.weekday === 5 && now.hour >= 16))) return true; // Shabbat
  if (st.quietFrom === st.quietTo) return false;
  return st.quietFrom > st.quietTo ? hm >= st.quietFrom || hm < st.quietTo : hm >= st.quietFrom && hm < st.quietTo;
}
