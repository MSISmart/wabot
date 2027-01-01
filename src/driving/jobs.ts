import { DateTime } from "luxon";
import { and, eq, gte, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { getDb, schema } from "@/db";
import type { Business } from "@/db/schema";
import { logEvent } from "@/lib/log";
import { syncCalendar } from "./calendar";
import { balanceOf, fullName, lessonsBetween, settingsOf } from "./core";
import { waitingLessons } from "./instructor";
import { kindLabel } from "./messages";
import { alertInstructor, messageStudent, quietNow } from "./notify";
import { DAY_WORD } from "./parse";
import { weeklyJobs } from "./weekly/week";
import { expiringDocs, showDate } from "./readiness";

const nis = (n: number) => `${n.toLocaleString("he-IL")} ₪`;

export async function runDrivingJobs(now = new Date()) {
  const db = await getDb();
  const list = await db.select().from(schema.businesses).where(eq(schema.businesses.kind, "driving"));
  const out = { reminders: 0, payments: 0, summaries: 0, weekly: 0 };
  for (const b of list) {
    try {
      out.reminders += await lessonReminders(b, now);
      out.payments += await paymentReminders(b, now);
      await askAboutLessons(b, now);
      out.summaries += await dailySummary(b, now);
      out.weekly += await weeklyJobs(b, now);
      await syncCalendar(b.id); // safety net: normally nothing is left to do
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
    if (l.kind === "external_test") {
      if (await messageStudent(b, s, `היי ${s.firstName} 👋 תזכורת לטסט ב${day} בשעה ${time}.\nהמועד הקובע הוא זה שב-SMS ממשרד התחבורה.\nלהגיע לפחות 10 דקות לפני, עם תעודת זהות, אישור על תשלום האגרה, ומשקפיים או עדשות אם צריך.\nאם משהו השתנה, כתוב לי ואעביר למורה. בהצלחה! 🍀`, { name: st.templates.lessonReminder, params: [s.firstName, day, time] })) sent++;
      else await alertInstructor(b, `⚠️ לא הצלחתי לשלוח ל${fullName(s)} תזכורת לטסט ב${day} בשעה ${time}. כדאי להתקשר.`);
      continue;
    }
    const what = l.kind === "internal_test" ? "טסט פנימי" : "שיעור נהיגה";
    const ok = await messageStudent(b, s, { type: "buttons", text: `היי ${s.firstName} 👋 תזכורת: ${what} ב${day} בשעה ${time}.\n📍 איסוף מ${l.pickup || `${s.street} ${s.houseNumber}, ${s.city}`}\nמגיע/ה?`,
      buttons: [{ id: `rem:ok:${l.id}`, title: "מגיע/ה ✅" }, { id: `rem:no:${l.id}`, title: "צריך לבטל" }] },
      { name: st.templates.lessonReminder, params: [s.firstName, day, time] }, false);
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
    // Only lessons he confirmed: a student is never chased for a lesson that may not have happened.
    if (bal.confirmedBalance < st.paymentReminderMin || !bal.oldestUnpaidAt) continue;
    if (now.getTime() - bal.oldestUnpaidAt.getTime() < st.paymentReminderDays * 86400_000) continue;
    // A payment since the last reminder resets the clock, so the same debt is not nagged twice in a row.
    if (bal.lastPaymentAt && s.lastPaymentReminderAt && bal.lastPaymentAt > s.lastPaymentReminderAt && now.getTime() - bal.lastPaymentAt.getTime() < st.paymentReminderEveryDays * 86400_000) continue;
    await db.update(schema.students).set({ lastPaymentReminderAt: now }).where(eq(schema.students.id, s.id));
    const ok = await messageStudent(b, s, `היי ${s.firstName} 🙂 תזכורת ידידותית: היתרה לתשלום על השיעורים היא ${nis(bal.confirmedBalance)}.\nאם כבר שילמת, אפשר להתעלם.`,
      { name: st.templates.paymentReminder, params: [s.firstName, nis(bal.confirmedBalance)] }, false);
    if (ok) sent++;
  }
  return sent;
}

/** The evening moment for messages to the instructor: after `at`, not on Friday evening or during Shabbat, once per local day per event type. */
async function eveningDue(b: Business, now: Date, at: string, type: string): Promise<DateTime | null> {
  const st = settingsOf(b);
  const local = DateTime.fromJSDate(now, { zone: b.timezone });
  // Saturday waits until Shabbat is over.
  const from = st.quietShabbat && local.weekday === 6 && at < "21:00" ? "21:00" : at;
  if (local.toFormat("HH:mm") < from) return null;
  if (st.quietShabbat && local.weekday === 5 && local.hour >= 15) return null;
  if (!st.quietShabbat && local.weekday === 6 && local.hour < 20) return null;
  const db = await getDb();
  // The day is stored on the event, so a late cron run can't send it twice.
  const [done] = await db.select({ id: schema.events.id }).from(schema.events).where(and(eq(schema.events.businessId, b.id), eq(schema.events.type, type),
    gte(schema.events.createdAt, new Date(Math.min(now.getTime(), Date.now()) - 2 * 864e5)), sql`${schema.events.data}->>'day' = ${local.toISODate()!}`)).limit(1);
  return done ? null : local;
}

/** Each evening: did today's lessons take place, how did the tests go, and are his own papers about to expire. */
async function askAboutLessons(b: Business, now: Date) {
  const st = settingsOf(b);
  const local = await eveningDue(b, now, st.dailySummaryAt || "20:00", "lesson_confirm");
  if (!local) return;
  const db = await getDb();
  const rows = await waitingLessons({ b }, now);
  // The event is written first and holds exactly the lessons he is asked about; his answer applies to those and no others.
  const [e] = await db.insert(schema.events).values({ businessId: b.id, level: "info", type: "lesson_confirm", message: `שאלתי על ${rows.length} שיעורים`, data: { day: local.toISODate()!, ids: rows.map(({ l }) => l.id) } }).returning();
  if (rows.length) {
    const line = ({ l, s }: (typeof rows)[number]) => {
      const d = DateTime.fromJSDate(l.startAt, { zone: b.timezone });
      return `• ${d.toISODate() === local.toISODate() ? "" : `${DAY_WORD(d.toISODate()!, b.timezone)} `}${d.toFormat("HH:mm")} ${fullName(s)}${kindLabel(l) ? ` (${kindLabel(l)})` : l.units !== 100 ? ` (${l.units / 100})` : ""}`;
    };
    await alertInstructor(b, { type: "buttons", text: `השיעורים האלה התקיימו?\n${rows.slice(0, 25).map(line).join("\n")}${rows.length > 25 ? `\nועוד ${rows.length - 25}` : ""}\n\nרק שיעור שאישרת נספר למינימום לפני טסט.`,
      buttons: [{ id: `conf:all:${e.id}`, title: "כולם התקיימו" }, { id: `conf:some:${e.id}`, title: "היה שינוי" }] });
  }
  const tests = await db.select({ l: schema.lessons, s: schema.students }).from(schema.lessons).innerJoin(schema.students, eq(schema.students.id, schema.lessons.studentId))
    .where(and(eq(schema.lessons.businessId, b.id), eq(schema.lessons.kind, "external_test"), inArray(schema.lessons.status, ["booked", "completed"]), eq(schema.students.status, "active"), isNotNull(schema.students.testDate),
      lt(schema.lessons.endAt, now), gte(schema.lessons.endAt, new Date(now.getTime() - 4 * 864e5))));
  for (const { l, s } of tests) await alertInstructor(b, { type: "buttons", text: `איך היה הטסט של ${fullName(s)}? התוצאה מגיעה אליך ב-SMS ממשרד התחבורה.`, buttons: [{ id: `tres:${l.id}:pass`, title: "עבר" }, { id: `tres:${l.id}:fail`, title: "נכשל" }] });
  // 30 days ahead once a week, then every day in the last two weeks: below 14 days no test can be booked.
  const today = local.toISODate()!;
  const soon = expiringDocs(st.expiries, today, 30).filter((x) => expiringDocs(st.expiries, today).some((y) => y.what === x.what) || local.weekday === 7);
  if (soon.length) await alertInstructor(b, `⚠️ ${soon.map((x) => `${x.what} ${x.until < today ? "לא בתוקף מאז" : "בתוקף עד"} ${showDate(x.until)}`).join("\n")}\nכשנשארים 14 יום או פחות אי אפשר להזמין טסט לתלמידים. אחרי החידוש צריך לעדכן את בית הספר ואת התאריך בהגדרות.`, false);
}

async function dailySummary(b: Business, now: Date) {
  const st = settingsOf(b);
  if (!st.dailySummaryAt) return 0;
  const local = await eveningDue(b, now, st.dailySummaryAt, "daily_summary");
  if (!local) return 0;
  const day = local.toISODate()!;
  const tomorrow = local.plus({ days: 1 }).startOf("day");
  const rows = (await lessonsBetween(b, tomorrow.toJSDate(), tomorrow.endOf("day").toJSDate())).filter(({ l }) => l.status === "booked");
  await logEvent(b.id, "info", "daily_summary", "סיכום יומי נשלח", { day });
  const lines = rows.map(({ l, s }) => `${DateTime.fromJSDate(l.startAt, { zone: b.timezone }).toFormat("HH:mm")} ${fullName(s)}${kindLabel(l) ? ` (${kindLabel(l)})` : l.units !== 100 ? ` (${l.units / 100})` : ""}`);
  const text = rows.length ? `מחר, ${DAY_WORD(tomorrow.toISODate()!, b.timezone)}: ${rows.length === 1 ? "שיעור אחד" : `${rows.length} שיעורים`}\n${lines.join("\n")}` : `מחר, ${DAY_WORD(tomorrow.toISODate()!, b.timezone)}, אין שיעורים.`;
  // WhatsApp lets the bot write first only within 24 hours of his last message. Without a template one tap a day keeps it open.
  await alertInstructor(b, st.templates.instructorAlert ? text : { type: "buttons", text: `${text}\n\nלחיצה אחת ביום שומרת שההתראות ימשיכו להגיע.`, buttons: [{ id: "seen", title: "ראיתי 👍" }] }, false);
  return 1;
}
