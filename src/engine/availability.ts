import { DateTime } from "luxon";
import { and, eq, gte, inArray, lte } from "drizzle-orm";
import { getDb, schema } from "@/db";
import type { Business } from "@/db/schema";
import { dayIndex } from "@/lib/time";

type Busy = { start: number; end: number };

export async function loadBusy(businessId: string, from: Date, to: Date): Promise<Busy[]> {
  const db = await getDb();
  const rows = await db.select({ s: schema.appointments.startAt, e: schema.appointments.endAt })
    .from(schema.appointments)
    .where(and(
      eq(schema.appointments.businessId, businessId),
      inArray(schema.appointments.status, ["booked", "confirmed"]),
      lte(schema.appointments.startAt, to),
      gte(schema.appointments.endAt, from),
    ));
  return rows.map((r) => ({ start: r.s.getTime(), end: r.e.getTime() }));
}

/** Free start times ("HH:mm") on a given local date. Pure: all inputs are passed in. */
export function slotsForDay(business: Business, durationMin: number, dateISO: string, busy: Busy[], now: DateTime): string[] {
  const tz = business.timezone;
  const day = DateTime.fromISO(dateISO, { zone: tz });
  if (!day.isValid) return [];
  const ranges = business.hours[String(dayIndex(day))] ?? [];
  const step = Math.max(5, business.settings.slotMinutes);
  const earliest = now.plus({ minutes: business.settings.leadMinutes }).toMillis();
  const latestDay = now.setZone(tz).startOf("day").plus({ days: business.settings.maxDaysAhead });
  if (day.startOf("day") > latestDay) return [];
  const out: string[] = [];
  for (const [from, to] of ranges) {
    const [fh, fm] = from.split(":").map(Number);
    const [th, tm] = to.split(":").map(Number);
    let t = day.set({ hour: fh, minute: fm, second: 0, millisecond: 0 });
    const close = day.set({ hour: th, minute: tm, second: 0, millisecond: 0 });
    while (t.plus({ minutes: durationMin }) <= close) {
      const s = t.toMillis(), e = s + durationMin * 60_000;
      if (s >= earliest && !busy.some((b) => s < b.end && e > b.start)) out.push(t.toFormat("HH:mm"));
      t = t.plus({ minutes: step });
    }
  }
  return out;
}

export async function getSlots(business: Business, durationMin: number, dateISO: string, now: DateTime = DateTime.now().setZone(business.timezone)) {
  const day = DateTime.fromISO(dateISO, { zone: business.timezone });
  if (!day.isValid) return [];
  const busy = await loadBusy(business.id, day.startOf("day").toJSDate(), day.endOf("day").toJSDate());
  return slotsForDay(business, durationMin, dateISO, busy, now);
}

/** All upcoming days that still have at least one free slot. */
export async function getOpenDays(business: Business, durationMin: number, now: DateTime = DateTime.now().setZone(business.timezone)) {
  const end = now.plus({ days: business.settings.maxDaysAhead + 1 });
  const busy = await loadBusy(business.id, now.toJSDate(), end.toJSDate());
  const days: { date: string; count: number; slots: string[] }[] = [];
  for (let i = 0; i <= business.settings.maxDaysAhead; i++) {
    const date = now.plus({ days: i }).toISODate()!;
    const slots = slotsForDay(business, durationMin, date, busy, now);
    if (slots.length) days.push({ date, count: slots.length, slots });
  }
  return days;
}

export function slotToDates(business: Business, dateISO: string, time: string, durationMin: number) {
  const start = DateTime.fromISO(`${dateISO}T${time}`, { zone: business.timezone });
  return { start: start.toJSDate(), end: start.plus({ minutes: durationMin }).toJSDate() };
}

/** A day for a group: start times for the first person, and when each of the others starts after them. */
export type GroupDay = { date: string; all: string[]; b2b: string[]; plans: Record<string, string[]> };
const toMin = (t: string) => +t.slice(0, 2) * 60 + +t.slice(3);
const hm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

/**
 * Times for several people on one day, one after another (one worker). Back to back where the day has room
 * (b2b); otherwise each person at the earliest free time after the one before them, so the group still fits
 * the day with gaps between. plans[t] = everyone's start time when the first one starts at t.
 */
export async function groupDays(business: Business, durs: number[], now: DateTime = DateTime.now().setZone(business.timezone), onlyDate?: string): Promise<GroupDay[]> {
  const tz = business.timezone;
  const dates = onlyDate ? [onlyDate]
    : Array.from({ length: business.settings.maxDaysAhead + 1 }, (_, i) => now.plus({ days: i }).toISODate()!);
  const from = onlyDate ? DateTime.fromISO(onlyDate, { zone: tz }).startOf("day") : now;
  const to = onlyDate ? from.endOf("day") : now.plus({ days: business.settings.maxDaysAhead + 1 });
  const busy = await loadBusy(business.id, from.toJSDate(), to.toJSDate());
  const total = durs.reduce((a, b) => a + b, 0);
  const out: GroupDay[] = [];
  for (const date of dates) {
    const per = new Map<number, string[]>();
    const free = (d: number) => { if (!per.has(d)) per.set(d, slotsForDay(business, d, date, busy, now)); return per.get(d)!; };
    const b2b = slotsForDay(business, total, date, busy, now);
    const plans: Record<string, string[]> = {};
    const all: string[] = [];
    for (const t of free(durs[0])) {
      let plan: string[] | null;
      if (b2b.includes(t)) {
        let m = toMin(t);
        plan = durs.map((d) => { const s = hm(m); m += d; return s; });
      } else {
        plan = [t];
        let end = toMin(t) + durs[0];
        for (const d of durs.slice(1)) {
          const s = free(d).find((x) => toMin(x) >= end);
          if (!s) { plan = null; break; }
          plan.push(s);
          end = toMin(s) + d;
        }
      }
      if (plan) { plans[t] = plan; all.push(t); }
    }
    if (all.length || onlyDate) out.push({ date, all, b2b, plans });
  }
  return out;
}
