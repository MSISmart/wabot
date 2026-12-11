import { DateTime } from "luxon";
import { and, eq, inArray, sql } from "drizzle-orm";
import { getDb, schema } from "@/db";
import type { Appointment, Business } from "@/db/schema";
import { logEvent } from "@/lib/log";
import { fmtDateTime, fmtTime } from "@/lib/time";
import { kapsoConfigured, kapsoSend } from "./kapso";

/** Tells the business owner about something. Always logged; also sent on WhatsApp when a number is connected. */
export async function notifyOwner(business: Business, text: string) {
  await logEvent(business.id, "info", "owner_notify", text);
  if (!business.ownerPhone || !business.phoneNumberId || !kapsoConfigured()) return;
  try {
    await kapsoSend(business.phoneNumberId, business.ownerPhone, { type: "text", text });
  } catch (e) {
    await logEvent(business.id, "warn", "owner_notify_failed",
      "לא הצלחתי לשלוח התראה לבעל העסק בוואטסאפ (ייתכן שחלון 24 השעות סגור)", { error: String(e) });
  }
}

export async function scheduleReminder(business: Business, appt: Appointment, now = new Date()) {
  const start = appt.startAt.getTime();
  let runAt = start - business.settings.reminderHours * 3600_000;
  if (runAt <= now.getTime()) runAt = start - 2 * 3600_000; // booked late: remind two hours before instead
  if (runAt <= now.getTime()) return;
  const db = await getDb();
  await db.insert(schema.jobs).values({
    businessId: business.id, type: "reminder", runAt: new Date(runAt), payload: { appointmentId: appt.id },
  });
}

export async function cancelAppointment(business: Business, appointmentId: string, by: "customer" | "business" | "moved", notify = true) {
  const db = await getDb();
  const [appt] = await db.update(schema.appointments).set({ status: "cancelled" })
    .where(and(eq(schema.appointments.id, appointmentId), eq(schema.appointments.businessId, business.id)))
    .returning();
  if (!appt) return null;
  await db.update(schema.jobs).set({ status: "cancelled" })
    .where(and(eq(schema.jobs.status, "pending"), sql`${schema.jobs.payload}->>'appointmentId' = ${appointmentId}`));
  // the others booked together with it: their note now lists only who is left
  await retellGroup(business, appt);
  if (by === "customer" && notify) {
    await notifyOwner(business, `תור בוטל ❌\n${appt.customerName} (${appt.customerPhone})\n${appt.serviceName}, ${fmtDateTime(appt.startAt, business.timezone)}`);
  } else if (by === "business") {
    await logEvent(business.id, "info", "appointment_cancelled", `תור בוטל מהפאנל: ${appt.customerName}, ${fmtDateTime(appt.startAt, business.timezone)}`);
  }
  return appt;
}

/**
 * The appointments booked together with this one (a group: "לי ולבן שלי"), itself included, earliest first.
 * A group is written in one go, so its rows share their creation time and phone number. Active ones only.
 */
export async function groupOf(appt: Appointment) {
  const db = await getDb();
  if (!appt.contactId) return [];
  const rows = await db.select().from(schema.appointments).where(and(
    eq(schema.appointments.businessId, appt.businessId), eq(schema.appointments.contactId, appt.contactId),
    inArray(schema.appointments.status, ["booked", "confirmed"]),
  ));
  const same = rows.filter((x) => x.createdAt.getTime() === appt.createdAt.getTime() && x.id !== appt.id);
  if (!same.length) return [];
  return [...same, ...(appt.status === "cancelled" ? [] : [appt])].sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
}

/** The note on each appointment of a group: who else comes with them, and when. */
export const togetherNote = (others: { name: string; time: string }[]) => others.length ? `ביחד עם ${others.map((o) => `${o.name} (${o.time})`).join(", ")}` : "";

async function retellGroup(business: Business, appt: Appointment) {
  const db = await getDb();
  // after a cancel: one left alone is no longer "together"; several: each note lists only the others still coming
  const left = await groupOf(appt);
  for (const x of left) {
    if (!x.notes.startsWith("ביחד עם")) continue;
    const note = togetherNote(left.filter((y) => y.id !== x.id).map((y) => ({ name: y.customerName, time: fmtTime(y.startAt, business.timezone) })));
    if (note !== x.notes) await db.update(schema.appointments).set({ notes: note }).where(eq(schema.appointments.id, x.id));
  }
}

export const nowIn = (business: Business) => DateTime.now().setZone(business.timezone);
