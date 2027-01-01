import { DateTime } from "luxon";
import { and, desc, eq, gt, inArray, lt, sql } from "drizzle-orm";
import { getDb, schema } from "@/db";
import type { Business, Lesson, Student, WeeklyWish, WeekPlan } from "@/db/schema";
import type { OutMsg } from "@/engine/types";
import { logEvent } from "@/lib/log";
import { balanceOf, bookLesson, clearedOn, dayInfo, fullName, hoursFor, settingsOf, studentsOf, unitsToMinutes } from "../core";
import { alertInstructor, contactFor, instructorWaId, messageStudent, quietNow, windowOpen } from "../notify";
import { DAY_WORD } from "../parse";
import { bare, dateOf, DAY, draftMessages, isoOf, rearrange, unitsWord, type Draft, type View } from "./draft";
import { checkPlan, optionsFor, plan, travelKey, weigh, type Fixed, type PlanInput, type PlanRequest } from "./plan";
import { hm, type Wish } from "./wish";

/**
 * The weekly timetable in the real world: reads the diary and the requests, keeps the draft, and books it after the
 * instructor approves. What is free comes from the same functions as instant booking (hoursFor, the lessons and blocks
 * tables, unitsToMinutes, clearedOn), and every lesson still goes through bookLesson, so the two ways can't disagree.
 */
const DAYS = [0, 1, 2, 3, 4, 5, 6];
const nis = (n: number) => `${n.toLocaleString("he-IL")} ₪`;
const sunday = (d: DateTime) => d.startOf("day").minus({ days: d.weekday % 7 });
/** The week students are writing about: it starts on the next Sunday. */
export const comingWeek = (now: DateTime) => sunday(now).plus({ days: 7 }).toISODate()!;
export const thisWeek = (now: DateTime) => sunday(now).toISODate()!;
export const weekShift = (ws: string, weeks: number) => isoOf(ws, 7 * weeks);
const minutesOf = (d: DateTime) => d.hour * 60 + d.minute;
const toMin = (t: string) => +t.slice(0, 2) * 60 + +t.slice(3);

/** When requests close, when the draft goes to the instructor, and when students who haven't written are asked. */
export function moments(b: Business, ws: string): { ask: DateTime | null; cutoff: DateTime; draft: DateTime } {
  const st = settingsOf(b);
  let day = DateTime.fromISO(ws, { zone: b.timezone }).minus({ days: 2 }); // Friday
  // A holiday on Friday: everything moves to the last ordinary day before it.
  if (st.quietShabbat) for (let i = 0; i < 4 && dayInfo(day.toISODate()!).holiday; i++) day = day.minus({ days: 1 });
  const at = (d: DateTime, t: string) => d.set({ hour: +t.slice(0, 2), minute: +t.slice(3) });
  const cutoff = at(day, st.weekly.cutoffAt);
  const wanted = at(day, st.weekly.draftAt || (st.quietShabbat ? "13:00" : "18:00"));
  return { ask: st.weekly.askAt ? at(day.minus({ days: 1 }), st.weekly.askAt) : null, cutoff, draft: wanted < cutoff ? cutoff : wanted };
}

// ---------- requests ----------
export async function wishOf(studentId: string, ws: string): Promise<WeeklyWish | undefined> {
  const db = await getDb();
  const [w] = await db.select().from(schema.weeklyWishes).where(and(eq(schema.weeklyWishes.studentId, studentId), eq(schema.weeklyWishes.weekStart, ws))).limit(1);
  return w;
}
export async function saveWish(b: Business, s: Student, ws: string, w: { wish: Wish | null; raw: string; status: WeeklyWish["status"] }, now: DateTime): Promise<WeeklyWish> {
  const db = await getDb();
  const late = ws !== "" && now >= moments(b, ws).cutoff;
  const [row] = await db.insert(schema.weeklyWishes).values({ businessId: b.id, studentId: s.id, weekStart: ws, ...w, raw: w.raw.slice(0, 1000), late, createdAt: now.toJSDate(), updatedAt: now.toJSDate() })
    // A change after the cutoff doesn't cost a student who asked in time their place in line.
    .onConflictDoUpdate({ target: [schema.weeklyWishes.studentId, schema.weeklyWishes.weekStart], set: { ...w, raw: w.raw.slice(0, 1000), updatedAt: now.toJSDate() } }).returning();
  return row;
}

// ---------- the week as the solver sees it ----------
export async function planOf(b: Business, ws: string): Promise<WeekPlan | undefined> {
  const db = await getDb();
  const [p] = await db.select().from(schema.weekPlans).where(and(eq(schema.weekPlans.businessId, b.id), eq(schema.weekPlans.weekStart, ws))).limit(1);
  return p;
}
export const isOut = (p?: WeekPlan) => p?.status === "published" || p?.status === "publishing";

/** Weeks in a row, up to the one before `ws`, that each student asked, the hours were full, and they had no lesson. */
async function missedWeeks(b: Business, ws: string): Promise<Map<string, number>> {
  const db = await getDb();
  const rows = await db.select().from(schema.weekPlans).where(and(eq(schema.weekPlans.businessId, b.id), eq(schema.weekPlans.status, "published"), lt(schema.weekPlans.weekStart, ws))).orderBy(desc(schema.weekPlans.weekStart)).limit(8);
  const out = new Map<string, number>();
  let expect = weekShift(ws, -1), alive: Set<string> | null = null; // who missed every week so far
  for (const p of rows) {
    if (p.weekStart !== expect) break;
    const from = DateTime.fromISO(p.weekStart, { zone: b.timezone });
    const had = new Set((await db.select({ id: schema.lessons.studentId }).from(schema.lessons).where(and(eq(schema.lessons.businessId, b.id), inArray(schema.lessons.status, ["booked", "completed"]),
      gt(schema.lessons.endAt, from.toJSDate()), lt(schema.lessons.startAt, from.plus({ days: 7 }).toJSDate())))).map((x) => x.id));
    const missed = new Set(p.data.leftOut.filter((l) => ["full", "room"].includes(l.code) && !had.has(l.studentId)).map((l) => l.studentId));
    alive = new Set([...missed].filter((id) => !alive || alive.has(id)));
    for (const id of alive) out.set(id, (out.get(id) ?? 0) + 1);
    expect = weekShift(expect, -1);
  }
  return out;
}

export type Week = View & { students: Map<string, Student>; silent: string[]; skipping: string[]; unclear: { studentId: string; raw: string }[] };

export async function readWeek(b: Business, ws: string, now: DateTime, o: { without?: string } = {}): Promise<Week> {
  const db = await getDb();
  const st = settingsOf(b);
  const tz = b.timezone;
  const start = DateTime.fromISO(ws, { zone: tz });
  const end = start.plus({ days: 7 });
  const soonest = now.plus({ hours: st.minLeadHours });

  const hours: PlanInput["hours"] = {};
  for (const d of DAYS) {
    const date = start.plus({ days: d });
    hours[d] = hoursFor(b, date.toISODate()!).ranges.map(([a, z]) => [toMin(a), toMin(z)] as [number, number])
      .map(([a, z]) => [soonest >= date.endOf("day") ? z : soonest > date ? Math.max(a, minutesOf(soonest) + 1) : a, z] as [number, number]).filter(([a, z]) => a < z);
  }

  const all = await studentsOf(b.id);
  const active = all.filter((s) => s.status === "active");
  const byId = new Map(all.map((s) => [s.id, s]));
  const townOf = (s?: Student) => s?.city.trim() ?? "";
  const names = namesOf(active);

  const fixed: Fixed[] = [];
  const lessons = (await db.select().from(schema.lessons).where(and(eq(schema.lessons.businessId, b.id), inArray(schema.lessons.status, ["booked", "completed"]), lt(schema.lessons.startAt, end.toJSDate()), gt(schema.lessons.endAt, start.toJSDate())))).filter((l) => l.id !== o.without);
  const kind = (l: Lesson) => (l.kind === "internal_test" ? "טסט פנימי: " : l.kind === "external_test" ? "טסט: " : "");
  for (const l of lessons) {
    const a = DateTime.fromJSDate(l.startAt, { zone: tz });
    const s = byId.get(l.studentId);
    fixed.push({ id: l.id, day: a.weekday % 7, from: minutesOf(a), to: minutesOf(a) + Math.round((l.endAt.getTime() - l.startAt.getTime()) / 60000), place: townOf(s), studentId: l.studentId, label: `${kind(l)}${s ? names.get(s.id) ?? fullName(s) : "תלמיד"}` });
  }
  for (const x of await db.select().from(schema.blocks).where(and(eq(schema.blocks.businessId, b.id), lt(schema.blocks.startAt, end.toJSDate()), gt(schema.blocks.endAt, start.toJSDate())))) {
    for (const d of DAYS) {
      const date = start.plus({ days: d });
      const a = DateTime.max(date, DateTime.fromJSDate(x.startAt, { zone: tz })), z = DateTime.min(date.plus({ days: 1 }), DateTime.fromJSDate(x.endAt, { zone: tz }));
      if (a < z) fixed.push({ id: `${x.id}:${d}`, day: d, from: minutesOf(a), to: z > date.endOf("day") ? 1440 : Math.ceil(z.diff(date, "minutes").minutes), place: null, label: x.reason || "חסום" });
    }
  }

  const rows = await db.select().from(schema.weeklyWishes).where(and(eq(schema.weeklyWishes.businessId, b.id), inArray(schema.weeklyWishes.weekStart, [ws, "", weekShift(ws, -1)])));
  const row = (id: string, w: string) => rows.find((r) => r.studentId === id && r.weekStart === w);
  const missed = await missedWeeks(b, ws);
  const drove = new Set((await db.selectDistinct({ id: schema.lessons.studentId }).from(schema.lessons).where(and(eq(schema.lessons.businessId, b.id), eq(schema.lessons.kind, "lesson"), inArray(schema.lessons.status, ["booked", "completed"]), lt(schema.lessons.endAt, new Date())))).map((x) => x.id));
  const latest = new Map<string, number>(), recent = new Map<string, number>();
  for (const l of await db.select({ s: schema.lessons.studentId, u: schema.lessons.units, at: schema.lessons.startAt }).from(schema.lessons).where(and(eq(schema.lessons.businessId, b.id), eq(schema.lessons.kind, "lesson"), inArray(schema.lessons.status, ["booked", "completed"]))).orderBy(schema.lessons.startAt)) {
    latest.set(l.s, l.u);
    if (l.at < start.toJSDate() && l.at >= start.minus({ days: 28 }).toJSDate()) recent.set(l.s, (recent.get(l.s) ?? 0) + 1);
  }

  const people: Week["people"] = new Map();
  const requests: PlanRequest[] = [];
  const out: Pick<Week, "silent" | "skipping" | "unclear"> = { silent: [], skipping: [], unclear: [] };
  for (const s of active) {
    const mine = row(s.id, ws);
    const before = st.weekly.silent === "repeat" ? row(s.id, weekShift(ws, -1)) : undefined;
    const use = mine ?? row(s.id, "") ?? (before?.wish?.kind === "times" ? before : undefined);
    const wish = use?.wish ?? null;
    const units = wish?.units ?? latest.get(s.id) ?? st.studentUnits[0] ?? 100;
    const flags: string[] = [];
    const blockedDays: Record<number, string> = {};
    for (const d of DAYS) { const c = clearedOn(b, s, isoOf(ws, d), drove.has(s.id)); if (!c.ok) blockedDays[d] = c.forInstructor.replace(/\n/g, ", "); }
    const testDate = lessons.find((l) => l.studentId === s.id && l.kind === "external_test") ? isoOf(ws, fixed.find((f) => f.studentId === s.id && f.label?.startsWith("טסט: "))!.day) : s.testDate && s.testDate >= now.toISODate()! ? s.testDate : null;
    const testInDays = testDate ? Math.round((dateOf(testDate, 0).getTime() - dateOf(ws, 0).getTime()) / 864e5) : null;
    if (testInDays !== null && testInDays >= 0 && testInDays < 7) for (const d of DAYS) if (d >= testInDays) blockedDays[d] ??= d === testInDays ? "זה יום הטסט" : "זה אחרי הטסט";
    let excluded = DAYS.every((d) => blockedDays[d]) ? blockedDays[0] : undefined;
    let last = !!use?.late && use === mine;
    if (st.weekly.debtOver > 0) {
      const debt = (await balanceOf(s.id)).confirmedBalance;
      if (debt > st.weekly.debtOver) {
        flags.push(`יתרה ${nis(debt)}`);
        if (st.weekly.debt === "block") excluded ??= `יתרה ${nis(debt)}, לפי ההגדרה שלך לא שיבצתי`;
        if (st.weekly.debt === "last") last = true;
      }
    }
    if (use && use === before) flags.push("לפי הבקשה מהשבוע שעבר");
    else if (mine?.status === "pending") // the bot understood every word, and the student only didn't answer "right?"
      flags.push("הבקשה לא אושרה על ידי התלמיד");
    const minutes = unitsToMinutes(b, units);
    people.set(s.id, { name: names.get(s.id)!, units, minutes, place: townOf(s), wish, testDate, flags, late: !!use?.late && use === mine, blockedDays, excluded });
    if (!use) { out.silent.push(s.id); continue; }
    if (use.status === "unclear" || !wish) { out.unclear.push({ studentId: s.id, raw: use.raw }); continue; }
    if (wish.kind === "skip") { out.skipping.push(s.id); continue; }
    requests.push({ id: s.id, name: names.get(s.id)!, allow: wish.allow, prefer: wish.prefer, count: wish.count, minutes, place: townOf(s), blockedDays, excluded, last,
      testInDays: testInDays !== null && testInDays >= 0 ? testInDays : null, missedWeeks: missed.get(s.id) ?? 0, recent: recent.get(s.id) ?? 0, order: use.createdAt.getTime() });
  }
  const travel = Object.fromEntries(Object.entries(st.weekly.travel).map(([k, v]) => { const [a, z] = k.split("|"); return [travelKey(a ?? "", z ?? ""), v]; }));
  return {
    weekStart: ws, people, students: byId, ...out,
    input: { hours, fixed, requests, rules: { maxPerDay: st.maxLessonsPerDay, bufferMinutes: st.bufferMinutes, travelDefault: st.weekly.travelMinutes, travel, breakAfter: st.weekly.breakAfterMinutes, breakMinutes: st.weekly.breakMinutes, step: 5 } },
  };
}
/** First names, with the last name when two share a first name, and the phone's end when even that is the same. */
function namesOf(list: Student[]): Map<string, string> {
  const count = (f: (s: Student) => string) => { const m = new Map<string, number>(); for (const s of list) m.set(f(s), (m.get(f(s)) ?? 0) + 1); return m; };
  const first = count((s) => s.firstName), full = count(fullName);
  return new Map(list.map((s) => [s.id, first.get(s.firstName) === 1 && s.firstName ? s.firstName : full.get(fullName(s)) === 1 && fullName(s) ? fullName(s) : `${fullName(s)} (${s.phone.slice(-4)})`]));
}
/** The instructor may have put in students who never asked: the checks need to know them too. */
export function withPinned<T extends View>(w: T, d: Draft): T {
  const extra = [...new Set(d.placements.map((p) => p.studentId))].filter((id) => w.people.has(id) && !w.input.requests.some((r) => r.id === id));
  return extra.length ? { ...w, input: { ...w.input, requests: [...w.input.requests, ...extra.map((id) => ({ ...bare(w, id), count: d.placements.filter((p) => p.studentId === id).length }))] } } : w;
}

// ---------- the draft ----------
async function store(b: Business, ws: string, data: Draft, now: DateTime): Promise<WeekPlan> {
  const db = await getDb();
  const [p] = await db.insert(schema.weekPlans).values({ businessId: b.id, weekStart: ws, data, updatedAt: now.toJSDate() })
    .onConflictDoUpdate({ target: [schema.weekPlans.businessId, schema.weekPlans.weekStart], set: { data, version: sql`${schema.weekPlans.version} + 1`, status: "draft", updatedAt: now.toJSDate() }, setWhere: inArray(schema.weekPlans.status, ["draft", "expired"]) }).returning();
  return p ?? (await planOf(b, ws))!;
}
const lists = (w: Week, d?: Draft) => ({ silent: w.silent, skipping: w.skipping, unclear: w.unclear, removed: d?.removed.filter((id) => w.people.has(id)) ?? [] });

export async function makeDraft(b: Business, ws: string, now: DateTime): Promise<{ plan: WeekPlan; week: Week }> {
  const week = await readWeek(b, ws, now);
  const row = await store(b, ws, { ...plan(week.input), ...lists(week) }, now);
  return { plan: row, week };
}
export async function saveDraft(b: Business, p: WeekPlan, d: Draft, now: DateTime) { return store(b, p.weekStart, d, now); }

/**
 * The draft against today's facts: new and changed requests, lessons booked by hand, blocks, days that passed. What still
 * holds stays exactly where it was; only what no longer fits is placed again. `gone` names those.
 */
export async function refresh(b: Business, p: WeekPlan, now: DateTime): Promise<{ plan: WeekPlan; week: Week; gone: string[]; changed: boolean }> {
  const week0 = await readWeek(b, p.weekStart, now);
  const old: Draft = { ...p.data, ...lists(week0, p.data) };
  let keep = old.placements.filter((x) => week0.people.has(x.studentId) && (x.how === "pinned" || week0.input.requests.some((r) => r.id === x.studentId)));
  // A lesson that is already booked at that time (approved in the middle, or by hand) is no longer a placement.
  keep = keep.filter((x) => !week0.input.fixed.some((f) => f.studentId === x.studentId && f.day === x.day && f.from === x.start));
  const wishes = new Map(week0.input.requests.map((r) => [r.id, r]));
  keep = keep.filter((x) => { const r = wishes.get(x.studentId); return x.how === "pinned" || !r || x.end - x.start === r.minutes; });
  const week = withPinned(week0, { ...old, placements: keep });
  for (;;) {
    const bad = checkPlan(week.input, keep);
    // A new diary entry wins; between two lessons of the draft the one the instructor didn't set goes first.
    const drop = bad.find((x) => keep.some((k) => k.studentId === x.studentId && k.how !== "pinned")) ?? bad[0];
    if (!drop) break;
    keep = keep.filter((k) => k.studentId !== drop.studentId);
  }
  const data = rearrange(week, { ...old, placements: keep }, true);
  const at = (d: Draft) => d.placements.map((x) => `${x.studentId}:${x.day}:${x.start}:${x.end}`).sort().join();
  const same = at(data) === at(p.data);
  const gone = [...new Set(p.data.placements.filter((x) => !data.placements.some((y) => y.studentId === x.studentId && y.day === x.day && y.start === x.start)).map((x) => x.studentId))];
  return { plan: await (same && JSON.stringify(data.leftOut) === JSON.stringify(p.data.leftOut) ? Promise.resolve({ ...p, data }) : store(b, p.weekStart, data, now)), week, gone, changed: !same };
}

// ---------- to the instructor ----------
export const approveButtons = (p: WeekPlan): OutMsg => ({
  type: "buttons", text: `לשלוח לכל תלמיד את השעה שלו?\nאפשר קודם לשנות, למשל: "תעביר את דני לשלישי ב-10", "תחליף בין דני לנועה", "תוריד את דני", "למה דני?"`,
  buttons: [{ id: `wkok:${p.id}:${p.version}`, title: "מאשר, לשלוח" }, { id: `wkre:${p.id}`, title: "לסדר מחדש" }],
});
export function draftOut(w: Week, p: WeekPlan, title?: string): OutMsg[] {
  const msgs: OutMsg[] = draftMessages(w, p.data, title).map((text) => ({ type: "text", text }));
  if (p.data.placements.length) {
    const some = p.data.placements.map((x) => w.people.get(x.studentId)?.name).filter((x): x is string => !!x);
    const btn = approveButtons(p);
    const other = some.find((x) => x !== some[0]);
    btn.text = (other ? btn.text.replaceAll("נועה", other) : btn.text.replace('"תחליף בין דני לנועה", ', "")).replaceAll("דני", some[0]);
    msgs.push(btn);
  }
  return msgs;
}
/** Sends on our own initiative. Outside WhatsApp's 24 hours only one short line can go, and the draft waits for him to write. */
async function tell(b: Business, msgs: OutMsg[], short: string, keep = true) {
  const wa = instructorWaId(b);
  if (wa) {
    const { contact, conversation } = await contactFor(b, wa);
    if (!windowOpen(contact, conversation)) return alertInstructor(b, short, keep);
  }
  for (const m of msgs) await alertInstructor(b, m);
}
export async function markSent(p: WeekPlan, now: DateTime) {
  const db = await getDb();
  await db.update(schema.weekPlans).set({ sentAt: now.toJSDate() }).where(eq(schema.weekPlans.id, p.id));
}

// ---------- approving ----------
export type Approval =
  | { ok: true; booked: number; failed: { name: string; why: string }[]; unreached: string[]; left: number; /** taken out by him, so the bot said nothing to them */ quiet: string[] }
  | { ok: false; why: "version" | "changed" | "done" | "empty"; plan?: WeekPlan; week?: Week; gone?: string[] };

export async function approve(b: Business, planId: string, version: number, now: DateTime): Promise<Approval> {
  const db = await getDb();
  const [p] = await db.select().from(schema.weekPlans).where(and(eq(schema.weekPlans.id, planId), eq(schema.weekPlans.businessId, b.id))).limit(1);
  if (!p || p.status !== "draft") return { ok: false, why: "done", plan: p };
  const r = await refresh(b, p, now);
  // He approved one list; if the list is no longer that one, he sees the new one first.
  if (p.version !== version) return { ok: false, why: "version", plan: r.plan, week: r.week };
  if (r.changed) return { ok: false, why: "changed", plan: r.plan, week: r.week, gone: r.gone };
  if (!r.plan.data.placements.length) return { ok: false, why: "empty", plan: r.plan, week: r.week };
  const [claimed] = await db.update(schema.weekPlans).set({ status: "publishing", data: r.plan.data, updatedAt: now.toJSDate() })
    .where(and(eq(schema.weekPlans.id, p.id), eq(schema.weekPlans.status, "draft"), eq(schema.weekPlans.version, r.plan.version))).returning();
  if (!claimed) return { ok: false, why: "done" };
  return publish(b, claimed, now);
}

const lessonText = (b: Business, l: Lesson) => {
  const a = DateTime.fromJSDate(l.startAt, { zone: b.timezone });
  const u = unitsWord(l.units);
  return `${DAY_WORD(a.toISODate()!, b.timezone)} בשעה ${a.toFormat("HH:mm")} (${u ? `${u}, ` : ""}${Math.round((l.endAt.getTime() - l.startAt.getTime()) / 60000)} דק׳)`;
};
const pickupText = (s: Student, l: Lesson) => `📍 איסוף מ${l.pickup || `${s.street} ${s.houseNumber}, ${s.city}`}`;

/** Books the approved week and writes to the students. Safe to run again after a crash: what was done is skipped. */
export async function publish(b: Business, p: WeekPlan, now: DateTime): Promise<Extract<Approval, { ok: true }>> {
  const db = await getDb();
  const st = settingsOf(b);
  const students = new Map((await studentsOf(b.id)).map((s) => [s.id, s]));
  const told = new Set(p.told), unreached = new Set(p.failed);
  const failed: { name: string; why: string }[] = [];
  let booked = 0;
  const done = async (id: string, reached: boolean) => {
    told.add(id);
    if (!reached) unreached.add(id);
    await db.update(schema.weekPlans).set({ told: [...told], failed: [...unreached], updatedAt: new Date() }).where(eq(schema.weekPlans.id, p.id));
  };
  // Every lesson first, then the messages: a slow or failed message must not leave another student without a lesson.
  const byStudent = new Map<string, Lesson[]>();
  for (const x of p.data.placements) {
    const s = students.get(x.studentId);
    if (!s) continue;
    const date = isoOf(p.weekStart, x.day), at = DateTime.fromISO(`${date}T${hm(x.start)}`, { zone: b.timezone });
    const [have] = await db.select().from(schema.lessons).where(and(eq(schema.lessons.studentId, s.id), eq(schema.lessons.status, "booked"), eq(schema.lessons.startAt, at.toJSDate()))).limit(1);
    let l = have;
    if (!l) {
      if (told.has(s.id)) continue; // already told, and the lesson is gone: they cancelled it since
      if (at <= now) { failed.push({ name: fullName(s), why: "השעה כבר עברה" }); continue; }
      const r = await bookLesson(b, { student: s, dateISO: date, time: hm(x.start), units: unitsFor(b, x.end - x.start), source: "instructor", ignoreHours: true, now });
      if (!r.ok) { failed.push({ name: `${fullName(s)}, ${DAY[x.day]} ${hm(x.start)}`, why: r.message.replace(/\n/g, ", ") }); continue; }
      l = r.lesson;
    }
    booked++;
    byStudent.set(s.id, [...(byStudent.get(s.id) ?? []), l]);
  }
  const wanted = new Map(p.data.leftOut.map((l) => [l.studentId, l]));
  for (const [id, ls] of byStudent) {
    if (told.has(id)) continue;
    const s = students.get(id)!;
    const more = wanted.get(id) ? "\nלשיעור נוסף לא נשאר מקום השבוע." : "";
    const body = ls.length === 1 ? `השיעור שלך לשבוע הבא: ${lessonText(b, ls[0])}.\n${pickupText(s, ls[0])}` : `השיעורים שלך לשבוע הבא:\n${ls.map((l) => `• ${lessonText(b, l)}`).join("\n")}\n${pickupText(s, ls[0])}`;
    const ok = await messageStudent(b, s, { type: "buttons", text: `היי ${s.firstName} 🚗 ${body}${more}\nמתאים לך?`, buttons: [{ id: "wkyes", title: "מתאים 👍" }, { id: ls.length === 1 ? `wkno:${ls[0].id}` : "wkno", title: "לא מתאים לי" }] },
      { name: st.templates.studentNotice, params: [s.firstName, `השיעור לשבוע הבא: ${ls.map((l) => lessonText(b, l)).join(", ")}. לא מתאים? אפשר לכתוב לי כאן`] });
    await done(id, ok);
  }
  for (const l of p.data.leftOut) {
    const s = students.get(l.studentId);
    if (!s || told.has(s.id) || byStudent.has(s.id) || p.data.removed.includes(s.id)) continue;
    // Nobody who asked is left waiting for an hour that won't come. A debt is between them and the instructor, so it isn't named here.
    const why = l.code === "day" || l.code === "excluded" ? clearedOn(b, s, isoOf(p.weekStart, 0), false) : null;
    const text = why ? `לא נקבע לך שיעור לשבוע הבא. ${!why.ok && why.forStudent ? why.forStudent : "המורה יודע, ואפשר לשאול אותו."}`
      : l.code === "hours" ? "המורה לא עובד בזמנים שביקשת, אז לא נקבע לך שיעור לשבוע הבא." : "לא נשאר מקום בזמנים שביקשת לשבוע הבא. בפעם הבאה תהיה לך עדיפות.";
    const ok = await messageStudent(b, s, `היי ${s.firstName}, ${text}\nאם יש לך זמנים אחרים, כתוב לי ואבדוק מול המורה.`, { name: st.templates.studentNotice, params: [s.firstName, `${text} אם יש לך זמנים אחרים, כתוב לי`] });
    await done(s.id, ok);
  }
  await db.update(schema.weekPlans).set({ status: "published", publishedAt: now.toJSDate() }).where(eq(schema.weekPlans.id, p.id));
  await logEvent(b.id, failed.length ? "warn" : "info", "week_published", `לו״ז שבועי נשלח: ${booked} שיעורים`, { weekStart: p.weekStart, failed });
  return { ok: true, booked, failed, unreached: [...unreached].map((id) => students.get(id)).filter((s): s is Student => !!s).map(fullName), left: wanted.size, quiet: p.data.removed.filter((id) => !byStudent.has(id)).map((id) => students.get(id)).filter((s): s is Student => !!s).map(fullName) };
}
export const unitsFor = (b: Business, minutes: number) => Math.round((minutes * 100) / settingsOf(b).unitMinutes);
export function approvalText(r: Extract<Approval, { ok: true }>): string {
  const lines = [`נשלח ✅ ${r.booked === 1 ? "נקבע שיעור אחד" : `נקבעו ${r.booked} שיעורים`}, וכל תלמיד קיבל רק את השעה שלו.`];
  if (r.failed.length) lines.push(`⚠️ לא הצלחתי לקבוע:\n${r.failed.map((f) => `• ${f.name}: ${f.why}`).join("\n")}`);
  if (r.unreached.length) lines.push(`⚠️ השיעור נקבע אבל ההודעה לא הגיעה ל: ${r.unreached.join(", ")}. עברו יותר מ-24 שעות מאז שכתבו לי. אמסור להם כשיכתבו שוב, ובינתיים כדאי לעדכן בעצמך.`);
  if (r.quiet.length) lines.push(`מי שהורדת לא קיבל ממני הודעה: ${r.quiet.join(", ")}.`);
  return lines.join("\n\n");
}

// ---------- after the week is out ----------
/** Free times in a week that is already out, for one student's wish, with nobody moved. */
export async function findRoom(b: Business, s: Student, ws: string, wish: Wish, now: DateTime, without?: string, limit = 2) {
  const w = await readWeek(b, ws, now, { without });
  const p = w.people.get(s.id);
  const units = wish.units ?? p?.units ?? 100;
  const r: PlanRequest = { ...bare(w, s.id), allow: wish.allow, prefer: wish.prefer, minutes: unitsToMinutes(b, units), excluded: p?.excluded };
  return { units, week: w, options: optionsFor(w.input, [], r, limit).map((o) => ({ ...o, date: isoOf(ws, o.day), time: hm(o.start) })) };
}

/** A lesson was cancelled in a week that is out: tells the instructor who wanted that time. Nothing is offered without his tap. */
export async function slotFreed(b: Business, l: Lesson, now: DateTime) {
  const st = settingsOf(b);
  if (!st.weekly.on) return;
  const a = DateTime.fromJSDate(l.startAt, { zone: b.timezone });
  if (a < now.plus({ hours: st.minLeadHours })) return;
  const ws = sunday(a).toISODate()!;
  const p = await planOf(b, ws);
  if (!isOut(p)) return;
  const w = await readWeek(b, ws, now);
  const from = minutesOf(a), to = from + Math.round((l.endAt.getTime() - l.startAt.getTime()) / 60000), day = a.weekday % 7;
  const fit = w.input.requests.filter((r) => r.id !== l.studentId && !w.input.fixed.some((f) => f.studentId === r.id)).flatMap((r) => {
    // Only the freed time itself (with the free minutes around it), so the offer is about this cancellation.
    const near = optionsFor(w.input, [], { ...r, allow: { [day]: (r.allow[day] ?? []) } }, 6).filter((o) => o.start < to && o.start + r.minutes > from)[0];
    return near ? [{ r, start: near.start, points: weigh(w.input, r).points }] : [];
  }).sort((x, y) => y.points - x.points || x.r.order - y.r.order).slice(0, 2);
  if (!fit.length) return;
  const date = isoOf(ws, day);
  await alertInstructor(b, {
    type: "buttons", text: `התפנה ${DAY_WORD(date, b.timezone)} בשעה ${hm(from)}. ${fit.length === 1 ? "מי שביקש את הזמן הזה ונשאר בלי שיעור" : "ביקשו את הזמן הזה ונשארו בלי שיעור"}:\n${fit.map((f) => `• ${f.r.name}, ${hm(f.start)} (${f.r.minutes} דק׳)`).join("\n")}\nלהציע?`,
    buttons: [...fit.map((f) => ({ id: `wkgive:${f.r.id}:${date}:${hm(f.start)}:${unitsFor(b, f.r.minutes)}`, title: `להציע ל${f.r.name}`.slice(0, 20) })), { id: "wkgive:no", title: "לא עכשיו" }],
  });
}

// ---------- on the clock ----------
async function once(b: Business, type: string, key: string, text: string): Promise<boolean> {
  const db = await getDb();
  const [have] = await db.select({ id: schema.events.id }).from(schema.events).where(and(eq(schema.events.businessId, b.id), eq(schema.events.type, type), sql`${schema.events.data}->>'key' = ${key}`)).limit(1);
  if (have) return false;
  await logEvent(b.id, "info", type, text, { key });
  return true;
}

export async function weeklyJobs(b: Business, nowDate: Date): Promise<number> {
  const st = settingsOf(b);
  if (!st.weekly.on) return 0;
  const db = await getDb();
  const now = DateTime.fromJSDate(nowDate, { zone: b.timezone });
  let sent = 0;
  // A publish that was cut in the middle goes on from where it stopped.
  for (const p of await db.select().from(schema.weekPlans).where(and(eq(schema.weekPlans.businessId, b.id), eq(schema.weekPlans.status, "publishing"), lt(schema.weekPlans.updatedAt, new Date(nowDate.getTime() - 5 * 60_000))))) {
    await alertInstructor(b, approvalText(await publish(b, p, now)));
    sent++;
  }

  const ws = comingWeek(now);
  const m = moments(b, ws);
  const cur = await planOf(b, ws);
  const quiet = quietNow(b, now);
  if (m.ask && now >= m.ask && now < m.cutoff && !quiet && !cur && (await once(b, "weekly_ask", ws, "תלמידים שעוד לא שלחו בקשה לשבוע הבא קיבלו הודעה"))) {
    const w = await readWeek(b, ws, now);
    for (const id of w.silent) {
      const s = w.students.get(id)!;
      if (w.people.get(id)?.excluded) continue;
      const close = `${DAY_WORD(m.cutoff.toISODate()!, b.timezone)} בשעה ${m.cutoff.toFormat("HH:mm")}`;
      if (await messageStudent(b, s, `היי ${s.firstName} 🙂 מתי נוח לך לשיעור בשבוע הבא?\nאפשר לכתוב חופשי, למשל "רק שישי" או "אחרי ארבע, לא שלישי". אוספים בקשות עד ${close}.`, { name: st.templates.studentNotice, params: [s.firstName, `מתי נוח לך לשיעור בשבוע הבא? אוספים בקשות עד ${close}`] }, false)) sent++;
    }
  }
  if (!cur && now >= m.draft) {
    const w = await readWeek(b, ws, now);
    if (w.people.size && (await once(b, "weekly_draft", ws, "טיוטת לו״ז שבועי הוכנה"))) {
      const r = await makeDraft(b, ws, now);
      await tell(b, draftOut(r.week, r.plan), `הטיוטה ללו״ז של השבוע הבא מוכנה. כתוב לי "טיוטה" ואשלח אותה.`);
      await markSent(r.plan, now);
      sent++;
    }
  }
  // Waiting for his approval: three reminders at most, at hours he gets messages (Saturday night included, for the lessons of Sunday).
  for (const p of await db.select().from(schema.weekPlans).where(and(eq(schema.weekPlans.businessId, b.id), eq(schema.weekPlans.status, "draft"), inArray(schema.weekPlans.weekStart, [ws, thisWeek(now)])))) {
    if (p.weekStart < ws && now > DateTime.fromISO(p.weekStart, { zone: b.timezone }).plus({ days: 4 })) {
      await db.update(schema.weekPlans).set({ status: "expired" }).where(eq(schema.weekPlans.id, p.id));
      await alertInstructor(b, "הטיוטה של השבוע לא אושרה, אז לא נקבע ממנה כלום ולא נשלחה הודעה לתלמידים.");
      sent++; continue;
    }
    if (!p.sentAt || p.reminders >= 3 || !p.data.placements.length || nowDate.getTime() - p.sentAt.getTime() < 3 * 3600_000) continue;
    const motzash = now.weekday === 6 && now.hour >= 21 && now.hour < 23;
    if (quiet && !motzash) continue;
    await db.update(schema.weekPlans).set({ reminders: p.reminders + 1, sentAt: nowDate }).where(eq(schema.weekPlans.id, p.id));
    const started = p.weekStart < ws;
    await tell(b, [{ type: "text", text: `הלו״ז ${started ? "של השבוע" : "לשבוע הבא"} עוד מחכה לאישור שלך, והתלמידים עוד לא יודעים מתי השיעור.${started ? " שעות שכבר עברו לא ייקבעו." : ""}\nכתוב "טיוטה" לראות אותו, או "אשר לוז" לשלוח.` }], `הלו״ז ${started ? "של השבוע" : "לשבוע הבא"} עוד מחכה לאישור שלך. כתוב לי "טיוטה".`, false);
    sent++;
  }
  return sent;
}
