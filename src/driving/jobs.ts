import { DateTime } from "luxon";
import { and, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import { getDb, schema } from "@/db";
import type { Business } from "@/db/schema";
import { logEvent } from "@/lib/log";
import { alertBrokenCalendar, syncCalendar } from "./calendar";
import { balanceOf, fullName, lessonsBetween, settingsOf } from "./core";
import { alertInstructor, messageStudent, quietNow } from "./notify";
import { DAY_WORD } from "./parse";

const nis = (n: number) => `${n.toLocaleString("he-IL")} ₪`;

export async function runDrivingJobs(now = new Date()) {
  const db = await getDb();
  const list = await db.select().from(schema.businesses).where(eq(schema.businesses.kind, "driving"));
  const out = { reminders: 0, payments: 0, summaries: 0 };
  for (const b of list) {
    try {
      out.reminders += await lessonReminders(b, now);
      out.payments += await paymentReminders(b, now);
      out.summaries += await dailySummary(b, now);
      await syncCalendar(b.id); // safety net: normally nothing is left to do
      await alertBrokenCalendar(b, now);
    } catch (e) {
      await logEvent(b.id, "error", "job_failed", "משימה מתוזמנת של בית הספר נכשלה", { error: e instanceof Error ? e.stack : String(e) });
    }
  }
  // Lessons whose time has passed become "completed" (a no-show is marked by the instructor).
  await db.update(schema.lessons).set({ status: "completed" }).where(and(eq(schema.lessons.status, "booked"), lt(schema.lessons.endAt, now)));
  return out;
}

async function lessonReminders(b: Business, now: Date) {
  const st = settingsOf(b);
  const db = await getDb();
  const due = await db.select({ l: schema.lessons, s: schema.students }).from(schema.lessons)
    .innerJoin(schema.students, eq(schema.students.id, schema.lessons.studentId))
    .where(and(eq(schema.lessons.businessId, b.id), eq(schema.lessons.status, "booked"), isNull(schema.lessons.reminderSentAt),
      gte(schema.lessons.startAt, new Date(now.getTime() + 30 * 60_000)), lt(schema.lessons.startAt, new Date(now.getTime() + st.reminderHours * 3600_000))));
  const local = DateTime.fromJSDate(now, { zone: b.timezone });
  let sent = 0;
  for (const { l, s } of due) {
    // At night, wait for the morning unless the lesson itself is early that morning.
    if (quietNow(b, local) && l.startAt.getTime() - now.getTime() > 10 * 3600_000) continue;
    const start = DateTime.fromJSDate(l.startAt, { zone: b.timezone });
    const day = DAY_WORD(start.toISODate()!, b.timezone), time = start.toFormat("HH:mm");
    await db.update(schema.lessons).set({ reminderSentAt: now }).where(eq(schema.lessons.id, l.id)); // claim first: never twice
    const ok = await messageStudent(b, s, { type: "buttons", text: `היי ${s.firstName} 👋 תזכורת: שיעור נהיגה ב${day} בשעה ${time}.\n📍 איסוף מ${l.pickup || `${s.street} ${s.houseNumber}, ${s.city}`}\nמגיע/ה?`,
      buttons: [{ id: `rem:ok:${l.id}`, title: "מגיע/ה ✅" }, { id: `rem:no:${l.id}`, title: "צריך לבטל" }] },
      { name: st.templates.lessonReminder, params: [s.firstName, day, time] });
    if (ok) sent++;
  }
  return sent;
}

async function paymentReminders(b: Business, now: Date) {
  const st = settingsOf(b);
  if (!st.paymentReminderDays) return 0;
  if (quietNow(b, DateTime.fromJSDate(now, { zone: b.timezone }))) return 0;
  const db = await getDb();
  const people = await db.select().from(schema.students).where(and(eq(schema.students.businessId, b.id), inArray(schema.students.status, ["active", "passed"])));
  let sent = 0;
  for (const s of people) {
    if (s.lastPaymentReminderAt && now.getTime() - s.lastPaymentReminderAt.getTime() < st.paymentReminderEveryDays * 86400_000) continue;
    const bal = await balanceOf(s.id);
    if (bal.balance < st.paymentReminderMin || !bal.oldestUnpaidAt) continue;
    if (now.getTime() - bal.oldestUnpaidAt.getTime() < st.paymentReminderDays * 86400_000) continue;
    // A payment since the last reminder resets the clock, so the same debt is not nagged twice in a row.
    if (bal.lastPaymentAt && s.lastPaymentReminderAt && bal.lastPaymentAt > s.lastPaymentReminderAt && now.getTime() - bal.lastPaymentAt.getTime() < st.paymentReminderEveryDays * 86400_000) continue;
    await db.update(schema.students).set({ lastPaymentReminderAt: now }).where(eq(schema.students.id, s.id));
    const ok = await messageStudent(b, s, `היי ${s.firstName} 🙂 תזכורת ידידותית: היתרה לתשלום על השיעורים היא ${nis(bal.balance)}.\nאם כבר שילמת, אפשר להתעלם.`,
      { name: st.templates.paymentReminder, params: [s.firstName, nis(bal.balance)] });
    if (ok) sent++;
  }
  return sent;
}

async function dailySummary(b: Business, now: Date) {
  const st = settingsOf(b);
  if (!st.dailySummaryAt) return 0;
  const local = DateTime.fromJSDate(now, { zone: b.timezone });
  // Not on Friday night or during Shabbat. Saturday's summary (for Sunday) waits until Shabbat is over.
  const at = st.quietShabbat && local.weekday === 6 && st.dailySummaryAt < "21:00" ? "21:00" : st.dailySummaryAt;
  if (local.toFormat("HH:mm") < at) return 0;
  if (st.quietShabbat && local.weekday === 5 && local.hour >= 15) return 0;
  if (!st.quietShabbat && local.weekday === 6 && local.hour < 20) return 0;
  const db = await getDb();
  // Once per local day: the day is stored on the event, so a late cron run can't send it twice.
  const day = local.toISODate()!;
  const [done] = await db.select({ id: schema.events.id }).from(schema.events).where(and(eq(schema.events.businessId, b.id), eq(schema.events.type, "daily_summary"),
    gte(schema.events.createdAt, new Date(Math.min(now.getTime(), Date.now()) - 2 * 864e5)), sql`${schema.events.data}->>'day' = ${day}`)).limit(1);
  if (done) return 0;
  const tomorrow = local.plus({ days: 1 }).startOf("day");
  const rows = (await lessonsBetween(b, tomorrow.toJSDate(), tomorrow.endOf("day").toJSDate())).filter(({ l }) => l.status === "booked");
  await logEvent(b.id, "info", "daily_summary", "סיכום יומי נשלח", { day });
  const lines = rows.map(({ l, s }) => `${DateTime.fromJSDate(l.startAt, { zone: b.timezone }).toFormat("HH:mm")} ${fullName(s)}${l.units !== 100 ? ` (${l.units / 100})` : ""}`);
  await alertInstructor(b, rows.length ? `מחר, ${DAY_WORD(tomorrow.toISODate()!, b.timezone)}: ${rows.length} שיעורים\n${lines.join("\n")}` : `מחר, ${DAY_WORD(tomorrow.toISODate()!, b.timezone)}, אין שיעורים.`);
  return 1;
}
