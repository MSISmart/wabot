import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { DateTime } from "luxon";
import { HebrewCalendar, flags } from "@hebcal/core";
import { and, asc, eq, gt, gte, inArray, lt, lte, ne, sql } from "drizzle-orm";
import { getDb, schema } from "@/db";
import type { Business, Lesson, Student } from "@/db/schema";
import { dayIndex } from "@/lib/time";
import { expiringDocs, HARD, lessonBlockers, showDate, studentWhy, testBlockers, type Blocker, type Facts, type Rules } from "./readiness";
import { drivingSettings, type DrivingSettings } from "./settings";
import { termsVersionOf } from "./terms";

export const settingsOf = (b: Business): DrivingSettings => drivingSettings(b.settings);
export const nowIn = (b: Business): DateTime => DateTime.now().setZone(b.timezone);

// ---------- phones, names, IDs ----------
/** 050-123 4567 / +972501234567 / 972501234567 → 972501234567 */
export function normPhone(p: string) {
  const d = p.replace(/\D/g, "");
  if (d.startsWith("972")) return d;
  if (d.startsWith("0")) return "972" + d.slice(1);
  return d;
}
export const fullName = (s: Pick<Student, "firstName" | "lastName">) => `${s.firstName} ${s.lastName}`.trim();

/** Israeli ID check digit (Luhn-like). Accepts 5–9 digits, padded to 9. */
export function validIsraeliId(raw: string) {
  const d = raw.replace(/\D/g, "");
  if (d.length < 5 || d.length > 9) return false;
  const id = d.padStart(9, "0");
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    let n = +id[i] * ((i % 2) + 1);
    if (n > 9) n -= 9;
    sum += n;
  }
  return sum % 10 === 0 && !/^0+$/.test(id);
}

function idKey() {
  const secret = process.env.ID_ENCRYPTION_KEY || process.env.AUTH_SECRET || "dev-only-secret-change-me";
  return createHash("sha256").update("wabot-id:" + secret).digest();
}
/** ID numbers are stored encrypted (AES-256-GCM). The database alone never reveals them. */
export function encryptId(plain: string) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", idKey(), iv);
  const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return [iv, c.getAuthTag(), enc].map((b) => b.toString("base64")).join(".");
}
export function decryptId(token: string | null) {
  if (!token) return "";
  try {
    const [iv, tag, enc] = token.split(".").map((x) => Buffer.from(x, "base64"));
    const d = createDecipheriv("aes-256-gcm", idKey(), iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(enc), d.final()]).toString("utf8");
  } catch { return ""; }
}

// ---------- calendar ----------
type DayInfo = { holiday?: string; erev?: string; chol?: string };
const holidayCache = new Map<number, Map<string, DayInfo>>();
export function israeliDays(year: number) {
  let m = holidayCache.get(year);
  if (m) return m;
  m = new Map();
  const evs = HebrewCalendar.calendar({ start: new Date(year, 0, 1), end: new Date(year, 11, 31), il: true });
  for (const e of evs) {
    const f = e.getFlags();
    const g = e.getDate().greg();
    const key = DateTime.fromObject({ year: g.getFullYear(), month: g.getMonth() + 1, day: g.getDate() }).toISODate()!;
    const name = e.render("he").replace(/[֑-ׇ]/g, "");
    const cur = m.get(key) ?? {};
    if (f & flags.CHAG) cur.holiday = name;
    else if (f & flags.EREV) cur.erev = name;
    else if (f & flags.CHOL_HAMOED) cur.chol = name;
    else continue;
    m.set(key, cur);
  }
  holidayCache.set(year, m);
  return m;
}
export const dayInfo = (dateISO: string) => israeliDays(+dateISO.slice(0, 4)).get(dateISO) ?? {};

/** Opening ranges for one local date: an override beats a holiday, a holiday beats the weekly hours. */
export function hoursFor(b: Business, dateISO: string): { ranges: [string, string][]; closedReason?: string } {
  const st = settingsOf(b);
  if (st.dayOverrides[dateISO]) return { ranges: st.dayOverrides[dateISO], closedReason: st.dayOverrides[dateISO].length ? undefined : "יום חופש" };
  const info = dayInfo(dateISO);
  if (st.blockHolidays && info.holiday) return { ranges: [], closedReason: info.holiday };
  const d = DateTime.fromISO(dateISO, { zone: b.timezone });
  if (st.blockHolidays && st.erevAsFriday && info.erev && dayIndex(d) !== 6) return { ranges: b.hours["5"] ?? [] };
  const ranges = b.hours[String(dayIndex(d))] ?? [];
  return { ranges, closedReason: ranges.length ? undefined : dayIndex(d) === 6 ? "שבת" : "יום לא פעיל" };
}

// ---------- availability ----------
type Busy = { s: number; e: number };
type Exec = Pick<Awaited<ReturnType<typeof getDb>>, "select">;
export async function busyBetween(b: Business, from: Date, to: Date, exceptLessonId?: string, exec?: Exec): Promise<Busy[]> {
  const db = exec ?? (await getDb());
  const buf = settingsOf(b).bufferMinutes * 60_000;
  const ls = await db.select({ s: schema.lessons.startAt, e: schema.lessons.endAt, id: schema.lessons.id }).from(schema.lessons).where(and(
    eq(schema.lessons.businessId, b.id), inArray(schema.lessons.status, ["booked", "completed"]),
    lt(schema.lessons.startAt, to), gt(schema.lessons.endAt, from),
  ));
  const bl = await db.select({ s: schema.blocks.startAt, e: schema.blocks.endAt }).from(schema.blocks).where(and(
    eq(schema.blocks.businessId, b.id), lt(schema.blocks.startAt, to), gt(schema.blocks.endAt, from),
  ));
  return [
    ...ls.filter((l) => l.id !== exceptLessonId).map((l) => ({ s: l.s.getTime() - buf, e: l.e.getTime() + buf })),
    ...bl.map((x) => ({ s: x.s.getTime(), e: x.e.getTime() })),
  ];
}

export const unitsToMinutes = (b: Business, units: number) => Math.round((settingsOf(b).unitMinutes * units) / 100);

/** Free start times on a date for a lesson of `units`. Pure given busy + now. */
export function freeSlots(b: Business, dateISO: string, units: number, busy: Busy[], now: DateTime): string[] {
  const st = settingsOf(b);
  const tz = b.timezone;
  const day = DateTime.fromISO(dateISO, { zone: tz });
  if (!day.isValid) return [];
  if (day.startOf("day") > now.setZone(tz).startOf("day").plus({ days: st.maxDaysAhead })) return [];
  const minutes = unitsToMinutes(b, units);
  const earliest = now.plus({ hours: st.minLeadHours }).toMillis();
  const out = new Set<string>();
  for (const [from, to] of hoursFor(b, dateISO).ranges) {
    const open = day.set({ hour: +from.slice(0, 2), minute: +from.slice(3), second: 0, millisecond: 0 });
    const close = day.set({ hour: +to.slice(0, 2), minute: +to.slice(3), second: 0, millisecond: 0 });
    // Candidates: a 20-minute grid, plus right after every busy period (so lessons can run back to back).
    const cands: DateTime[] = [];
    for (let t = open; t < close; t = t.plus({ minutes: 20 })) cands.push(t);
    for (const x of busy) {
      const t = DateTime.fromMillis(x.e, { zone: tz });
      if (t > open && t < close) cands.push(t);
    }
    for (const t of cands) {
      const s = t.toMillis(), e = s + minutes * 60_000;
      if (e > close.toMillis() || s < earliest) continue;
      if (busy.some((x) => s < x.e && e > x.s)) continue;
      out.add(t.toFormat("HH:mm"));
    }
  }
  return [...out].sort();
}

/**
 * May a lesson start at exactly this time? The free-slot lists use a 20-minute grid, but a student who asks for
 * 10:30 on a free morning gets 10:30: inside the hours, far enough ahead, not too far. (Clashes are checked apart.)
 */
export function startAllowed(b: Business, dateISO: string, time: string, units: number, now: DateTime): boolean {
  const st = settingsOf(b);
  const start = DateTime.fromISO(`${dateISO}T${time}`, { zone: b.timezone });
  if (!start.isValid) return false;
  if (start.startOf("day") > now.setZone(b.timezone).startOf("day").plus({ days: st.maxDaysAhead })) return false;
  if (start < now.plus({ hours: st.minLeadHours })) return false;
  const end = start.plus({ minutes: unitsToMinutes(b, units) });
  if (end.toISODate() !== start.toISODate() && end.toFormat("HH:mm") !== "00:00") return false;
  const endT = end.toFormat("HH:mm") === "00:00" ? "24:00" : end.toFormat("HH:mm");
  return hoursFor(b, dateISO).ranges.some(([from, to]) => time >= from && endT <= to);
}

export async function slotsOn(b: Business, dateISO: string, units: number, now: DateTime = nowIn(b), exceptLessonId?: string) {
  const day = DateTime.fromISO(dateISO, { zone: b.timezone });
  const busy = await busyBetween(b, day.startOf("day").toJSDate(), day.endOf("day").toJSDate(), exceptLessonId);
  return freeSlots(b, dateISO, units, busy, now);
}

/** Next days with free time, for "when are you free?". */
export async function openDays(b: Business, units: number, now: DateTime = nowIn(b), limit = 30, exceptLessonId?: string) {
  const st = settingsOf(b);
  const busy = await busyBetween(b, now.toJSDate(), now.plus({ days: st.maxDaysAhead + 1 }).toJSDate(), exceptLessonId);
  const days: { date: string; slots: string[] }[] = [];
  for (let i = 0; i <= st.maxDaysAhead && days.length < limit; i++) {
    const date = now.plus({ days: i }).toISODate()!;
    const slots = freeSlots(b, date, units, busy, now);
    if (slots.length) days.push({ date, slots });
  }
  return days;
}

// ---------- may this student have a lesson on this day? ----------
export const rulesOf = (b: Business): Rules => {
  const st = settingsOf(b);
  return { minLessons: st.minLessonsForTest, requireInternalTest: st.requireInternalTest, theoryBeforeLessons: st.theoryFirst, termsVersion: termsVersionOf(st.termsText) };
};
export const factsOf = (s: Student, x: { hadLesson: boolean; confirmedUnits?: number }): Facts => ({
  approved: !["registering", "pending_approval", "rejected"].includes(s.status), licensed: s.status === "passed",
  birthDate: s.birthDate, medicalSeenAt: s.medicalSeenAt, medicalDate: s.medicalDate, theoryDate: s.theoryDate, termsVersion: s.termsVersion,
  hadLesson: x.hadLesson, schoolRegisteredAt: s.schoolRegisteredAt, confirmedUnits: x.confirmedUnits ?? 0, internalTestPassedAt: s.internalTestPassedAt, feePaidAt: s.feePaidAt,
});
export type Clearance = { ok: true } | { ok: false; blockers: Blocker[]; forStudent: string; forInstructor: string };
const clearance = (bs: Blocker[]): Clearance => bs.length
  ? { ok: false, blockers: bs, forStudent: studentWhy(bs), forInstructor: bs.map((x) => x.instructor).join("\n") } : { ok: true };

export async function hadLesson(studentId: string, exec?: Exec): Promise<boolean> {
  const db = exec ?? (await getDb());
  const [l] = await db.select({ id: schema.lessons.id }).from(schema.lessons)
    .where(and(eq(schema.lessons.studentId, studentId), eq(schema.lessons.kind, "lesson"), inArray(schema.lessons.status, ["booked", "completed"]), lt(schema.lessons.endAt, new Date()))).limit(1);
  return !!l;
}
/**
 * The one check before any lesson: age on that day, the ministry's approval as the instructor marked it, his terms.
 * bookLesson runs it again inside its transaction, so no path can skip it. Scheduling code can ask it for many days:
 * read hadLesson once and call clearedOn.
 */
export const clearedOn = (b: Business, s: Student, dateISO: string, had: boolean): Clearance => clearance(lessonBlockers(factsOf(s, { hadLesson: had }), dateISO, rulesOf(b)));
export const clearedToStart = async (b: Business, s: Student, dateISO: string, exec?: Exec): Promise<Clearance> => clearedOn(b, s, dateISO, await hadLesson(s.id, exec));
/** Everything still open before a practical test on this day, the instructor's own papers included. */
export async function testGaps(b: Business, s: Student, dateISO: string, todayISO: string): Promise<Blocker[]> {
  const st = settingsOf(b);
  const confirmedUnits = lessonsTowardTest(s, await balanceOf(s.id), st);
  const docs: Blocker[] = expiringDocs(st.expiries, todayISO).concat(expiringDocs(st.expiries, dateISO, 0)).filter((d, i, a) => a.findIndex((x) => x.what === d.what) === i)
    .map((d) => ({ code: "instructor_docs", instructor: `${d.what} בתוקף רק עד ${showDate(d.until)}` }));
  return [...testBlockers(factsOf(s, { hadLesson: true, confirmedUnits }), dateISO, rulesOf(b)), ...docs];
}

// ---------- booking ----------
export type BookResult = { ok: true; lesson: Lesson }
  | { ok: false; reason: "taken" | "rules"; message: string }
  /** "blocked": not allowed to drive yet. "gaps": a test with something still open, which only the instructor may pass over (allowGaps). */
  | { ok: false; reason: "blocked" | "gaps"; message: string; blockers: Blocker[]; forStudent: string };

/** Student-side rules that sit on top of free time. Instructors bypass them. */
export async function studentRuleCheck(b: Business, student: Student, dateISO: string, exceptLessonId?: string): Promise<string | null> {
  const st = settingsOf(b);
  const db = await getDb();
  if (student.status !== "active") return "notActive";
  const future = await db.select({ id: schema.lessons.id, s: schema.lessons.startAt }).from(schema.lessons).where(and(
    eq(schema.lessons.studentId, student.id), eq(schema.lessons.status, "booked"), gt(schema.lessons.startAt, new Date()),
  )).then((rows) => rows.filter((r) => r.id !== exceptLessonId));
  if (st.maxFutureLessons > 0 && future.length >= st.maxFutureLessons) return `max:${st.maxFutureLessons}`;
  const sameDay = future.filter((l) => DateTime.fromJSDate(l.s, { zone: b.timezone }).toISODate() === dateISO).length;
  if (st.maxLessonsPerDay > 0 && sameDay >= st.maxLessonsPerDay) return `day:${st.maxLessonsPerDay}`;
  return null;
}

/** Days the student can't book on any more (they already have the most lessons a day allows), so no list offers them. */
export async function fullDays(b: Business, student: Student, exceptLessonId?: string): Promise<Set<string>> {
  const st = settingsOf(b);
  if (st.maxLessonsPerDay <= 0) return new Set();
  const db = await getDb();
  const future = await db.select({ id: schema.lessons.id, s: schema.lessons.startAt }).from(schema.lessons).where(and(
    eq(schema.lessons.studentId, student.id), eq(schema.lessons.status, "booked"), gt(schema.lessons.startAt, new Date()),
  ));
  const count = new Map<string, number>();
  for (const l of future) if (l.id !== exceptLessonId) {
    const d = DateTime.fromJSDate(l.s, { zone: b.timezone }).toISODate()!;
    count.set(d, (count.get(d) ?? 0) + 1);
  }
  return new Set([...count].filter(([, n]) => n >= st.maxLessonsPerDay).map(([d]) => d));
}

/** Is exactly this time free on this day (on the 20-minute grid or not)? */
export async function timeFreeOn(b: Business, dateISO: string, time: string, units: number, now: DateTime, exceptLessonId?: string) {
  if (!startAllowed(b, dateISO, time, units, now)) return false;
  const start = DateTime.fromISO(`${dateISO}T${time}`, { zone: b.timezone });
  const end = start.plus({ minutes: unitsToMinutes(b, units) });
  const busy = await busyBetween(b, start.startOf("day").toJSDate(), start.endOf("day").toJSDate(), exceptLessonId);
  return !busy.some((x) => start.toMillis() < x.e && end.toMillis() > x.s);
}

/**
 * Books a lesson. A per-business transaction lock makes "check free, then insert" atomic,
 * so two students tapping the same slot at the same moment can never both get it.
 */
export async function bookLesson(b: Business, input: {
  student: Student; dateISO: string; time: string; units: number; source: Lesson["source"];
  kind?: Lesson["kind"]; fixedPrice?: number | null; pickup?: string; ignoreHours?: boolean; now?: DateTime;
  /** Moving a lesson: this lesson is cancelled in the same transaction, and its time counts as free. */
  replaces?: string;
  /** A practical test although something is still open. Only on the instructor's own yes to the list he was shown. */
  allowGaps?: boolean;
}): Promise<BookResult> {
  const db = await getDb();
  const st = settingsOf(b);
  if (input.kind === "external_test") {
    const gaps = await testGaps(b, input.student, input.dateISO, (input.now ?? nowIn(b)).toISODate()!);
    const hard = gaps.filter((g) => HARD.has(g.code));
    if (hard.length) return { ok: false, reason: "blocked", message: hard.map((g) => g.instructor).join("\n"), blockers: hard, forStudent: studentWhy(hard) };
    if (gaps.length && !input.allowGaps) return { ok: false, reason: "gaps", message: gaps.map((g) => g.instructor).join("\n"), blockers: gaps, forStudent: "" };
  }
  const start = DateTime.fromISO(`${input.dateISO}T${input.time}`, { zone: b.timezone });
  const end = start.plus({ minutes: unitsToMinutes(b, input.units) });
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${b.id}))`);
    if (input.kind !== "external_test") {
      // The student's row as it is now, not as the caller read it.
      const [cur] = await tx.select().from(schema.students).where(and(eq(schema.students.id, input.student.id), eq(schema.students.businessId, b.id))).limit(1);
      if (!cur) return { ok: false as const, reason: "rules" as const, message: "התלמיד לא נמצא" };
      const may = await clearedToStart(b, cur, input.dateISO, tx);
      if (!may.ok) return { ok: false as const, reason: "blocked" as const, message: may.forInstructor, blockers: may.blockers, forStudent: may.forStudent };
    }
    // Read inside the same transaction: the embedded database serializes transactions.
    const busy = await busyBetween(b, start.startOf("day").toJSDate(), start.endOf("day").toJSDate(), input.replaces, tx);
    const clash = busy.some((x) => start.toMillis() < x.e && end.toMillis() > x.s);
    if (clash) return { ok: false as const, reason: "taken" as const, message: "השעה הזאת כבר תפוסה" };
    if (!input.ignoreHours) {
      if (!startAllowed(b, input.dateISO, input.time, input.units, input.now ?? nowIn(b))) return { ok: false as const, reason: "rules" as const, message: "השעה לא בתוך שעות הפעילות" };
    }
    const [lesson] = await tx.insert(schema.lessons).values({
      businessId: b.id, studentId: input.student.id, kind: input.kind ?? "lesson", startAt: start.toJSDate(), endAt: end.toJSDate(),
      units: input.units, pricePerUnit: st.unitPrice, fixedPrice: input.fixedPrice ?? null,
      pickup: input.pickup ?? input.student.pickup ?? "", source: input.source,
    }).returning();
    if (input.replaces) {
      await tx.update(schema.lessons).set({ status: "cancelled", cancelledAt: new Date(), cancelledBy: "student", notes: "הוזז למועד אחר" })
        .where(and(eq(schema.lessons.id, input.replaces), eq(schema.lessons.studentId, input.student.id), eq(schema.lessons.status, "booked")));
    }
    return { ok: true as const, lesson };
  });
}

export async function upcomingLessons(studentId: string, limit = 10) {
  const db = await getDb();
  return db.select().from(schema.lessons).where(and(
    eq(schema.lessons.studentId, studentId), eq(schema.lessons.status, "booked"), gt(schema.lessons.startAt, new Date()),
  )).orderBy(asc(schema.lessons.startAt)).limit(limit);
}

// ---------- money ----------
export const lessonPrice = (l: Lesson) => l.fixedPrice ?? Math.round((l.units * l.pricePerUnit) / 100);
/** What a lesson costs. A booked lesson whose time has passed counts as given unless marked otherwise. */
export function lessonCost(l: Lesson, now = Date.now()) {
  if (l.status === "cancelled" || l.status === "no_show") return l.charge ?? 0;
  if (l.status === "completed" || (l.status === "booked" && l.endAt.getTime() <= now)) {
    return l.fixedPrice ?? Math.round((l.units * l.pricePerUnit) / 100);
  }
  return 0;
}
export const lessonHappened = (l: Lesson, now = Date.now()) =>
  l.status === "completed" || (l.status === "booked" && l.endAt.getTime() <= now);

export type Balance = { charged: number; paid: number; balance: number; units: number; lessons: number;
  /** Given lessons the instructor confirmed (units, how many), those still waiting for him, and the debt counted from confirmed ones only. */
  confirmedUnits: number; confirmedLessons: number; waitingLessons: number; confirmedBalance: number; lastPaymentAt: Date | null; oldestUnpaidAt: Date | null };
/** Recomputed from the records every time, never stored as a running total. */
export async function balanceOf(studentId: string): Promise<Balance> {
  const db = await getDb();
  const ls = await db.select().from(schema.lessons).where(eq(schema.lessons.studentId, studentId)).orderBy(asc(schema.lessons.startAt));
  const ps = await db.select().from(schema.payments).where(eq(schema.payments.studentId, studentId)).orderBy(asc(schema.payments.paidAt));
  const now = Date.now();
  const charged = ls.reduce((a, l) => a + lessonCost(l, now), 0);
  const paid = ps.reduce((a, p) => a + p.amount, 0);
  const given = ls.filter((l) => l.kind === "lesson" && lessonHappened(l, now));
  const sure = given.filter((l) => l.confirmedAt);
  const unsure = ls.filter((l) => lessonHappened(l, now) && !l.confirmedAt).reduce((a, l) => a + lessonCost(l, now), 0);
  // oldest charge not covered by payments (FIFO)
  let covered = paid, oldestUnpaidAt: Date | null = null;
  for (const l of ls) {
    const c = lessonCost(l, now);
    if (!c) continue;
    if (covered >= c) { covered -= c; continue; }
    oldestUnpaidAt = l.endAt; break;
  }
  return {
    charged, paid, balance: charged - paid, units: given.reduce((a, l) => a + l.units, 0) / 100, lessons: given.length,
    confirmedUnits: sure.reduce((a, l) => a + l.units, 0) / 100, confirmedLessons: sure.length, waitingLessons: given.length - sure.length, confirmedBalance: charged - unsure - paid,
    lastPaymentAt: ps.at(-1)?.paidAt ?? null, oldestUnpaidAt,
  };
}

/**
 * Lessons counted toward the 28-lesson minimum: lessons the instructor confirmed, plus those he entered from a previous one.
 * The school declares this number to the ministry, so a lesson nobody confirmed is never in it.
 */
export const lessonsTowardTest = (s: Student, bal: Balance, st: DrivingSettings) => s.priorLessons + (st.longLessonCounts === "one" ? bal.confirmedLessons : bal.confirmedUnits);

export async function studentsOf(businessId: string) {
  const db = await getDb();
  return db.select().from(schema.students).where(and(eq(schema.students.businessId, businessId), ne(schema.students.status, "inactive")));
}

export async function lessonsBetween(b: Business, from: Date, to: Date) {
  const db = await getDb();
  return db.select({ l: schema.lessons, s: schema.students }).from(schema.lessons)
    .innerJoin(schema.students, eq(schema.students.id, schema.lessons.studentId))
    .where(and(eq(schema.lessons.businessId, b.id), gte(schema.lessons.startAt, from), lte(schema.lessons.startAt, to), inArray(schema.lessons.status, ["booked", "completed", "no_show"])))
    .orderBy(asc(schema.lessons.startAt));
}
