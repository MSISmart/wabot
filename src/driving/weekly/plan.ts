/**
 * The weekly timetable: many students who each said roughly when they can, one instructor, one car.
 *
 * Pure and deterministic: no database, no clock, no AI, no randomness that isn't seeded. The same input always
 * gives the same timetable, and every choice can be explained from the numbers in weigh().
 *
 * Times are minutes from local midnight; days are 0 = Sunday … 6 = Saturday.
 *
 * How it decides, in this order (each line only matters when the lines above it are equal):
 *   1. First lessons. Each student's first lesson of the week is worth weigh().points, and the total is maximised.
 *   2. Second lessons, only from what is left.
 *   3. Times the student said they prefer.
 *   4. Fewer gaps and less driving between students for the instructor.
 */
export type Win = { from: number; to: number; /** latest start, when the student named a start time and not a range */ lastStart?: number };
export type DayWins = Record<number, Win[]>;

/** Something already in the diary. place null = a block (no travel to or from it). */
export type Fixed = { id: string; day: number; from: number; to: number; place: string | null; studentId?: string; label?: string };

export type PlanRequest = {
  id: string;
  name: string;
  /** When the student can. A day that is missing = can't. The whole lesson must fit inside a window. */
  allow: DayWins;
  /** When the student would rather. null = no preference. */
  prefer: DayWins | null;
  /** Lessons wanted this week, including any already booked. */
  count: number;
  minutes: number;
  /** Where the lesson starts and ends. Compared as text; travel time comes from the rules. */
  place: string;
  /** Not placed at all, whatever they asked (not cleared to drive, a debt the instructor blocks…). The text is for the instructor. */
  excluded?: string;
  /** Days this student may not drive on (too young until Wednesday, after the test…), with the instructor's reason. */
  blockedDays?: Record<number, string>;
  /** Asked after the cutoff, or the instructor wants them last: placed only in what the others leave. */
  last?: boolean;
  testInDays?: number | null;
  /** Weeks in a row, up to last week, that the student asked and got nothing. */
  missedWeeks?: number;
  /** Lessons in the last four weeks. With equal points, whoever had fewer comes first. */
  recent?: number;
  /** Who asked first. Breaks what is still equal. */
  order: number;
};

export type PlanRules = {
  /** Lessons one student may have on one day. 0 = no limit. */
  maxPerDay: number;
  /** Minimum gap between two lessons at the same place. */
  bufferMinutes: number;
  /** Minimum gap between lessons in different places, unless `travel` names the pair. */
  travelDefault: number;
  /** "חיפה|עפולה" → minutes; the two names in alphabetical order (travelKey). */
  travel: Record<string, number>;
  /** After this many minutes of work in a row there must be a break. 0 = no rule. */
  breakAfter: number;
  breakMinutes: number;
  /** Lessons start on a multiple of this. */
  step: number;
};
export type PlanInput = { hours: Record<number, [number, number][]>; fixed: Fixed[]; requests: PlanRequest[]; rules: PlanRules };

export type Placement = { studentId: string; day: number; start: number; end: number; /** "pinned" = the instructor put it there */ how: "preferred" | "ok" | "pinned"; second?: boolean };
export type LeftOut = {
  studentId: string;
  /** Lessons asked for and not given. */
  missing: number;
  /** room = there is a free time now, after a change; full = every time they can is taken; hours = they can only when the instructor doesn't work; day = they can only on days they may not drive */
  code: "excluded" | "hours" | "day" | "full" | "perday" | "room";
  text?: string;
  /** Who holds the times this student could have had. */
  holders?: string[];
  /** "If you open earlier / close later that day by this much, there is room." */
  stretch?: { day: number; side: "start" | "end"; minutes: number };
};
export type Plan = { placements: Placement[]; leftOut: LeftOut[]; score: number };

// ---------- small helpers ----------
export const travelKey = (a: string, b: string) => [a.trim(), b.trim()].sort().join("|");
export function gapBetween(rules: PlanRules, a: string | null, b: string | null): number {
  if (a === null || b === null) return 0;
  if (a.trim() === b.trim()) return rules.bufferMinutes;
  return Math.max(rules.bufferMinutes, rules.travel[travelKey(a, b)] ?? rules.travelDefault);
}
const last = (w: Win, minutes: number) => Math.min(w.to - minutes, w.lastStart ?? Infinity);
export function intersect(a: Win[], b: Win[]): Win[] {
  const out: Win[] = [];
  for (const x of a) for (const y of b) {
    const w: Win = { from: Math.max(x.from, y.from), to: Math.min(x.to, y.to) };
    const ls = Math.min(x.lastStart ?? Infinity, y.lastStart ?? Infinity);
    if (ls !== Infinity) w.lastStart = ls;
    if (w.from < w.to && ls >= w.from) out.push(w);
  }
  return out.sort((p, q) => p.from - q.from || p.to - q.to);
}
const openWins = (input: PlanInput, day: number): Win[] => (input.hours[day] ?? []).map(([from, to]) => ({ from, to }));
const fits = (w: Win[], minutes: number, step: number) => w.some((x) => Math.ceil(x.from / step) * step <= last(x, minutes));

/** Windows on one day where this student's lesson can really be: what they said ∩ working hours, minus days they may not drive on. */
function usable(input: PlanInput, r: PlanRequest, day: number, wins: DayWins): Win[] {
  if (r.blockedDays?.[day]) return [];
  const w = intersect(wins[day] ?? [], openWins(input, day));
  return w.filter((x) => fits([x], r.minutes, input.rules.step));
}
const DAYS = [0, 1, 2, 3, 4, 5, 6];
export const possibleDays = (input: PlanInput, r: PlanRequest) => DAYS.filter((d) => usable(input, r, d, r.allow).length);

// ---------- priority ----------
export type Why = "one_day" | "two_days" | "test_week" | "test_near" | "missed" | "last";
/** What a student's first lesson is worth. Every student starts at 100, so two students beat one unless the one is a strong case. */
export function weigh(input: PlanInput, r: PlanRequest): { points: number; why: Why[] } {
  let points = 100;
  const why: Why[] = [];
  if (r.testInDays != null && r.testInDays >= 0 && r.testInDays <= 7) { points += 80; why.push("test_week"); }
  else if (r.testInDays != null && r.testInDays >= 0 && r.testInDays <= 21) { points += 40; why.push("test_near"); }
  // Not capped: whoever keeps losing the same single slot ends up first in line for it.
  if (r.missedWeeks) { points += 50 * r.missedWeeks; why.push("missed"); }
  const n = possibleDays(input, r).length;
  if (n === 1) { points += 20; why.push("one_day"); } else if (n === 2) { points += 10; why.push("two_days"); }
  if (r.last) why.push("last");
  return { points, why };
}

// ---------- one day's route ----------
type Node = { req: number; /** null = something fixed */ fixed: Fixed | null; nth: number; minutes: number; place: string | null; preferred: boolean; wins: Win[]; start: number; /** the earliest it could start in this order */ early: number };
const endOf = (n: Node) => n.start + n.minutes;

type Times = { early: number[]; starts: number[] };
/** Earliest times for this order, then lessons before a gap move towards what follows, so the instructor starts later instead of waiting. */
function timeRoute(route: Node[], rules: PlanRules): Times | null {
  const early = earliestTimes(route, rules);
  if (!early) return null;
  const starts = [...early];
  let moved = false, next = -1;
  for (let i = route.length - 1; i >= 0; i--) {
    const n = route[i];
    if (!n.fixed && next >= 0) {
      const limit = Math.min(starts[i + 1] - n.minutes, starts[next] - n.minutes - gapBetween(rules, n.place, route[next].place));
      for (let w = n.wins.length - 1; w >= 0; w--) {
        const s = Math.floor(Math.min(limit, last(n.wins[w], n.minutes)) / rules.step) * rules.step;
        if (s < n.wins[w].from) continue;
        if (s > starts[i]) { starts[i] = s; moved = true; }
        break;
      }
    }
    if (n.place !== null) next = i;
  }
  return { early, starts: moved && rules.breakAfter > 0 && !breaksKept(route, starts, rules) ? early : starts };
}
function breaksKept(route: Node[], starts: number[], rules: PlanRules): boolean {
  let run = -1, prev = 0;
  for (let i = 0; i < route.length; i++) {
    if (route[i].place === null) continue;
    if (run < 0 || starts[i] - prev >= rules.breakMinutes) run = starts[i];
    prev = Math.max(prev, starts[i] + route[i].minutes);
    if (prev - run > rules.breakAfter) return false;
  }
  return true;
}
/**
 * Sets every lesson to its earliest possible start in this order. With one car and time windows the earliest start is
 * never worse for the lessons after it, so an order either fits this way or doesn't fit. Returns null when it doesn't.
 */
function earliestTimes(route: Node[], rules: PlanRules): number[] | null {
  const starts: number[] = [];
  let free = 0; // end of everything so far
  let lastLesson: Node | null = null, lastEnd = 0, runStart = 0, runHasNew = false, prevFixed = true;
  for (const n of route) {
    const isLesson = n.place !== null;
    let ready = free;
    if (isLesson && lastLesson) ready = Math.max(ready, lastEnd + gapBetween(rules, lastLesson.place, n.place));
    let s: number;
    if (n.fixed) {
      s = n.fixed.from;
      // Two things the instructor put in the diary himself may touch or overlap; that isn't ours to refuse.
      if (s < ready && !(prevFixed && (!lastLesson || lastLesson.fixed))) return null;
    } else {
      const at = earliest(n.wins, ready, n.minutes, rules.step);
      if (at === null) return null;
      s = at;
    }
    if (isLesson && rules.breakAfter > 0) {
      if (!lastLesson || s - lastEnd >= rules.breakMinutes) { runStart = s; runHasNew = !n.fixed; }
      else if (s + n.minutes - runStart > rules.breakAfter) {
        if (n.fixed) { if (runHasNew) return null; }
        else {
          const at = earliest(n.wins, Math.max(ready, lastEnd + rules.breakMinutes), n.minutes, rules.step);
          if (at === null) return null;
          s = at; runStart = s; runHasNew = true;
        }
      } else runHasNew ||= !n.fixed;
    }
    starts.push(s);
    free = Math.max(free, s + n.minutes);
    if (isLesson) { lastLesson = n; lastEnd = Math.max(lastEnd, s + n.minutes); }
    prevFixed = !!n.fixed;
  }
  return starts;
}
function earliest(wins: Win[], ready: number, minutes: number, step: number): number | null {
  for (const w of wins) {
    const s = Math.ceil(Math.max(ready, w.from) / step) * step;
    if (s <= last(w, minutes)) return s;
  }
  return null;
}
/** Minutes the instructor waits or drives between lessons, plus a little for opening a day for nothing. */
function idle(route: Node[], starts: number[]): number {
  let first = Infinity, end = 0, work = 0, lessons = 0;
  route.forEach((n, i) => {
    if (n.place === null) return;
    first = Math.min(first, starts[i]); end = Math.max(end, starts[i] + n.minutes); work += n.minutes; lessons++;
  });
  if (!lessons) return 0;
  return Math.max(0, end - first - work) + 30;
}

// ---------- the solver ----------
const FIRST = 1e7, LAST_FIRST = 7e7, SECOND = 1e6, TIE = 1e6, PREFERRED = 1e4, ADJACENT = 120;

/** Small seeded generator (mulberry32): the search tries many orders, and tries the same ones every time. */
function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** What the nth lesson (0 = first) of each request adds to the week's value. */
export function lessonValues(input: PlanInput): (req: number, nth: number) => number {
  const reqs = input.requests;
  const points = reqs.map((r) => weigh(input, r).points);
  const ranked = reqs.map((_, i) => i).sort((a, b) => (reqs[a].recent ?? 0) - (reqs[b].recent ?? 0) || reqs[a].order - reqs[b].order || (reqs[a].id < reqs[b].id ? -1 : 1));
  const tie = new Map(ranked.map((i, k) => [i, Math.round((TIE * (reqs.length - k)) / (reqs.length + 1))]));
  return (i, nth) => {
    const p = points[i];
    if (nth > 0) return Math.round((SECOND * (10 + Math.min(20, Math.round((p - 100) / 10)))) / nth);
    return (reqs[i].last ? LAST_FIRST + p * 1e4 : FIRST * p) + tie.get(i)!;
  };
}
export const PREFERRED_VALUE = PREFERRED;

type Job = { req: number; nth: number; value: number; slack: number };

export function plan(input0: PlanInput, opts: { effort?: number; pinned?: Placement[] } = {}): Plan {
  // The order the database returned the students in must not matter.
  const input = { ...input0, requests: [...input0.requests].sort((a, b) => (a.id < b.id ? -1 : 1)) };
  const { rules } = input;
  const reqs = input.requests;
  const pinned = opts.pinned ?? [];
  const byId = new Map(reqs.map((r, i) => [r.id, i]));
  const placeOf = (id: string) => reqs[byId.get(id) ?? -1]?.place ?? "";
  const fixedAll: Fixed[] = [
    ...input.fixed,
    ...pinned.map((p, i) => ({ id: `pin:${i}`, day: p.day, from: p.start, to: p.end, place: placeOf(p.studentId), studentId: p.studentId })),
  ];

  // What each request could use, per day: [the times they prefer, any time they can]
  const wins = reqs.map((r) => DAYS.map((d) => {
    const ok = usable(input, r, d, r.allow);
    const pref = r.prefer ? usable(input, r, d, Object.fromEntries(DAYS.map((x) => [x, intersect(r.allow[x] ?? [], r.prefer![x] ?? [])]))) : [];
    return { pref, ok };
  }));
  const valueOf = lessonValues(input);

  const already = reqs.map((r) => fixedAll.filter((f) => f.studentId === r.id).length);
  const jobs: Job[] = [];
  reqs.forEach((r, i) => {
    if (r.excluded) return;
    const slack = DAYS.reduce((a, d) => a + wins[i][d].ok.reduce((x, w) => x + Math.max(0, last(w, r.minutes) - w.from) + 10, 0), 0);
    if (!slack) return;
    for (let nth = already[i]; nth < r.count; nth++) {
      jobs.push({ req: i, nth, value: valueOf(i, nth), slack });
    }
  });

  const fixedNodes: Node[][] = DAYS.map((d) => fixedAll.filter((f) => f.day === d).sort((a, b) => a.from - b.from || a.to - b.to || (a.id < b.id ? -1 : 1)).map((f) => ({
    req: f.studentId !== undefined ? byId.get(f.studentId) ?? -1 : -1, fixed: f, nth: -1, minutes: f.to - f.from, place: f.place, preferred: false, wins: [], start: f.from, early: f.from,
  })));

  type State = { routes: Node[][]; idle: number[]; open: Job[]; score: number };
  const dayIdle = (route: Node[]) => { const s = timeRoute(route, rules); return s ? idle(route, s.starts) : 0; };
  const adjacency = (routes: Node[][]) => {
    const on = new Map<number, number[]>();
    routes.forEach((r, d) => r.forEach((n) => { if (n.req >= 0) on.set(n.req, [...(on.get(n.req) ?? []), d]); }));
    let c = 0;
    for (const ds of on.values()) for (let i = 1; i < ds.length; i++) if (ds[i] - ds[i - 1] === 1) c += ADJACENT;
    return c;
  };
  const total = (routes: Node[][], idles: number[]) => {
    let s = 0;
    for (const r of routes) for (const n of r) if (!n.fixed) s += jobValue.get(key(n.req, n.nth))! + (n.preferred ? PREFERRED : 0);
    return s - idles.reduce((a, b) => a + b, 0) - adjacency(routes);
  };
  const key = (req: number, nth: number) => req * 8 + nth;
  const jobValue = new Map(jobs.map((j) => [key(j.req, j.nth), j.value]));

  const rand = rng(1);
  const retime = (route: Node[], t: Times) => route.map((n, i) => (n.start === t.starts[i] && n.early === t.early[i] ? n : { ...n, start: t.starts[i], early: t.early[i] }));
  /** The cheapest place for one lesson, trying preferred times first. Changes the state when it finds one. */
  function insert(st: State, j: Job, blink = 0): boolean {
    const r = reqs[j.req];
    // Now and then a good spot is overlooked on purpose, or the search would always return to the same arrangement.
    const skip = () => blink > 0 && rand() < blink;
    for (const preferred of skip() ? [false] : [true, false]) {
      let best: { d: number; route: Node[]; times: Times; idle: number; cost: number } | null = null;
      for (const d of DAYS) {
        const w = preferred ? wins[j.req][d].pref : wins[j.req][d].ok;
        if (!w.length) continue;
        const route = st.routes[d];
        const same = route.filter((n) => n.req === j.req).length;
        if (rules.maxPerDay > 0 && same >= rules.maxPerDay) continue;
        const near = same ? 2 * ADJACENT : [d - 1, d + 1].some((x) => st.routes[x]?.some((n) => n.req === j.req)) ? ADJACENT : 0;
        const node: Node = { req: j.req, fixed: null, nth: j.nth, minutes: r.minutes, place: r.place, preferred, wins: w, start: 0, early: 0 };
        for (let pos = 0; pos <= route.length; pos++) {
          // Quick cut: everything before this position ends too late for any of the student's windows.
          if (pos > 0 && route[pos - 1].early + route[pos - 1].minutes > w[w.length - 1].to - r.minutes) break;
          if (pos < route.length && route[pos].fixed && route[pos].start < w[0].from) continue;
          const cand = [...route.slice(0, pos), node, ...route.slice(pos)];
          const times = timeRoute(cand, rules);
          if (!times || skip()) continue;
          const id = idle(cand, times.starts);
          const cost = id - st.idle[d] + near;
          if (!best || cost < best.cost) best = { d, route: cand, times, idle: id, cost };
        }
      }
      if (best) {
        st.routes[best.d] = retime(best.route, best.times);
        st.idle[best.d] = best.idle;
        return true;
      }
    }
    return false;
  }
  function fill(st: State, order: Job[], blink = 0) {
    const open: Job[] = [];
    for (const j of order) if (!insert(st, j, blink) && (!blink || !insert(st, j))) open.push(j);
    st.open = open;
    st.score = total(st.routes, st.idle);
  }

  const first: State = { routes: fixedNodes.map((r) => [...r]), idle: fixedNodes.map(dayIdle), open: [], score: 0 };
  fill(first, [...jobs].sort((a, b) => (a.nth - b.nth) || a.slack - b.slack || b.value - a.value));
  let cur = first, best = first;

  // Improve: take some lessons out, put everything back in another order, keep it when it isn't worse.
  const jobOf = new Map(jobs.map((j) => [key(j.req, j.nth), j]));
  const limit = opts.effort ?? 1;
  const patience = () => (best.open.length ? 1500 : 500) * limit;
  let since = 0;
  for (let it = 0; jobs.length > 1 && it < 12000 * limit && since < patience(); it++) {
    const movable: [number, Node][] = [];
    cur.routes.forEach((r, d) => r.forEach((n) => { if (!n.fixed) movable.push([d, n]); }));
    if (!movable.length) break;
    const out = new Set<Node>();
    const mode = rand();
    if (cur.open.length && mode < 0.5) {
      // Make room for someone who is out: clear part of the days they can come on.
      const u = cur.open[Math.floor(rand() * cur.open.length)];
      const days = DAYS.filter((d) => wins[u.req][d].ok.length);
      const d = days[Math.floor(rand() * days.length)];
      const p = 0.3 + rand() * 0.7;
      for (const [x, n] of movable) if (x === d ? rand() < p : rand() < 0.1) out.add(n);
    } else if (mode < 0.75) {
      const d = movable[Math.floor(rand() * movable.length)][0];
      for (const [x, n] of movable) if (x === d && rand() < 0.8) out.add(n);
    } else {
      const k = 1 + Math.floor(rand() * Math.min(8, movable.length));
      for (let i = 0; i < k; i++) out.add(movable[Math.floor(rand() * movable.length)][1]);
    }
    if (!out.size) { since++; continue; }
    const routes = cur.routes.map((r) => (r.some((n) => out.has(n)) ? r.filter((n) => !out.has(n)) : r));
    const next: State = { routes, idle: routes.map((r, d) => (r === cur.routes[d] ? cur.idle[d] : dayIdle(r))), open: [], score: 0 };
    // The starts of what stayed may now be earlier.
    next.routes = next.routes.map((r, d) => { if (r === cur.routes[d]) return r; const t = timeRoute(r, rules); return t ? retime(r, t) : r; });
    if (next.routes.some((r) => !timeRoute(r, rules))) { since++; continue; }
    const back = [...cur.open, ...[...out].map((n) => jobOf.get(key(n.req, n.nth))!)];
    const noise = new Map(back.map((j) => [j, rand()]));
    const how = rand();
    const order = back.sort((a, b) => a.nth - b.nth || (how < 0.35 ? a.slack - b.slack : how < 0.65 ? b.value - a.value : 0) || noise.get(a)! - noise.get(b)!);
    fill(next, order, it % 2 ? 0.2 : 0);
    if (next.score > best.score) { best = next; since = 0; } else since++;
    if (next.score >= cur.score) cur = next;
    else if (since % 300 === 299) cur = best;
  }

  const placements: Placement[] = [];
  const given = [...already];
  best.routes.forEach((r, d) => r.forEach((n) => {
    if (n.fixed) return;
    given[n.req]++;
    placements.push({ studentId: reqs[n.req].id, day: d, start: n.start, end: endOf(n), how: n.preferred || !reqs[n.req].prefer ? "preferred" : "ok", ...(n.nth > 0 ? { second: true } : {}) });
  }));
  placements.push(...pinned.map((p) => ({ ...p, how: "pinned" as const })));
  placements.sort((a, b) => a.day - b.day || a.start - b.start);

  const leftOut: LeftOut[] = [];
  reqs.forEach((r, i) => {
    const missing = r.count - given[i];
    if (missing <= 0) return;
    if (r.excluded) { leftOut.push({ studentId: r.id, missing, code: "excluded", text: r.excluded }); return; }
    leftOut.push(explainOut(input, placements, r, missing));
  });
  return { placements, leftOut, score: best.score };
}

// ---------- checking ----------
export type Problem = { code: "overlap" | "travel" | "hours" | "request" | "day" | "excluded" | "perday" | "count" | "length" | "break"; with?: string; text?: string };
type Spot = { day: number; from: number; to: number; place: string | null; studentId?: string; label?: string; id?: string; ours?: boolean };
const spots = (input: PlanInput, placements: Placement[]): Spot[] => {
  const place = new Map(input.requests.map((r) => [r.id, r.place]));
  return [...input.fixed, ...placements.map((p) => ({ day: p.day, from: p.start, to: p.end, place: place.get(p.studentId) ?? "", studentId: p.studentId, ours: true }))];
};

/**
 * Everything wrong with one lesson at one time, next to everything else in the week. Written apart from the solver on
 * purpose: it compares pairs of lessons and knows nothing about how the timetable was built, so it can check it.
 */
export function problemsAt(input: PlanInput, others: Placement[], r: PlanRequest, day: number, start: number, minutes = r.minutes): Problem[] {
  const out: Problem[] = [];
  const end = start + minutes;
  const all = spots(input, others).filter((x) => x.day === day);
  if (r.excluded) out.push({ code: "excluded", text: r.excluded });
  if (r.blockedDays?.[day]) out.push({ code: "day", text: r.blockedDays[day] });
  for (const x of all) {
    // The gap between lessons from the settings is as firm as an overlap: booking refuses anything closer.
    const buf = x.place === null ? 0 : input.rules.bufferMinutes;
    if (start < x.to + buf && end > x.from - buf) out.push({ code: "overlap", with: x.studentId ?? x.label ?? "" });
  }
  // Driving: from the lesson right before, and to the one right after.
  const lessons = all.filter((x) => x.place !== null);
  const prev = lessons.filter((x) => x.to <= start).sort((a, b) => b.to - a.to)[0], next = lessons.filter((x) => x.from >= end).sort((a, b) => a.from - b.from)[0];
  if (prev && start - prev.to < gapBetween(input.rules, prev.place, r.place)) out.push({ code: "travel", with: prev.studentId ?? "" });
  if (next && next.from - end < gapBetween(input.rules, r.place, next.place)) out.push({ code: "travel", with: next.studentId ?? "" });
  if (!(input.hours[day] ?? []).some(([a, b]) => start >= a && end <= b)) out.push({ code: "hours" });
  if (!(r.allow[day] ?? []).some((w) => start >= w.from && end <= w.to && start <= (w.lastStart ?? Infinity))) out.push({ code: "request" });
  const same = all.filter((x) => x.studentId === r.id).length;
  if (input.rules.maxPerDay > 0 && same >= input.rules.maxPerDay) out.push({ code: "perday" });
  if (input.rules.breakAfter > 0 && !out.length) {
    const ls = [...all.filter((x) => x.place !== null), { day, from: start, to: end, place: r.place }].sort((a, b) => a.from - b.from);
    let run = ls[0].from, prev = ls[0].to, mine = ls[0].from === start;
    for (const x of ls.slice(1)) {
      if (x.from - prev >= input.rules.breakMinutes) { run = x.from; mine = false; }
      mine ||= x.from === start;
      if (mine && x.to - run > input.rules.breakAfter) { out.push({ code: "break" }); break; }
      prev = Math.max(prev, x.to);
    }
  }
  return out;
}

/** Every broken rule in a finished timetable. Lessons the instructor pinned may ignore hours, wishes, travel and breaks, never the rest. */
export function checkPlan(input: PlanInput, placements: Placement[]): { studentId: string; problem: Problem }[] {
  const out: { studentId: string; problem: Problem }[] = [];
  const byId = new Map(input.requests.map((r) => [r.id, r]));
  placements.forEach((p, i) => {
    const r = byId.get(p.studentId);
    if (!r) { out.push({ studentId: p.studentId, problem: { code: "excluded", text: "לא נמצא" } }); return; }
    if (p.how !== "pinned" && p.end - p.start !== r.minutes) out.push({ studentId: p.studentId, problem: { code: "length" } });
    for (const problem of problemsAt(input, placements.filter((_, k) => k !== i), r, p.day, p.start, p.end - p.start)) {
      if (p.how === "pinned" && !["overlap", "day", "excluded"].includes(problem.code)) continue;
      // A pair where the other one is pinned too close is the instructor's choice as well.
      if (problem.code === "travel" && placements.some((x) => x.studentId === problem.with && x.how === "pinned" && x.day === p.day)) continue;
      out.push({ studentId: p.studentId, problem });
    }
  });
  for (const r of input.requests) {
    const n = placements.filter((p) => p.studentId === r.id && p.how !== "pinned").length;
    const booked = input.fixed.filter((f) => f.studentId === r.id).length;
    if (n && n + booked > r.count) out.push({ studentId: r.id, problem: { code: "count" } });
  }
  return out;
}

/** Times this student can take without moving anybody, best first. For a freed slot, a refusal, a late request. */
export function optionsFor(input: PlanInput, placements: Placement[], r: PlanRequest, limit = 3): { day: number; start: number; preferred: boolean }[] {
  const out: { day: number; start: number; preferred: boolean; cost: number }[] = [];
  if (r.excluded) return [];
  for (const day of DAYS) {
    const all = spots(input, placements).filter((x) => x.day === day);
    for (const w of usable(input, r, day, r.allow)) {
      const starts = new Set<number>();
      for (let s = Math.ceil(w.from / input.rules.step) * input.rules.step; s <= last(w, r.minutes); s += input.rules.step) starts.add(s);
      for (const s of starts) {
        if (problemsAt(input, placements, r, day, s).length) continue;
        // Next to another lesson beats the middle of an empty stretch.
        const near = all.filter((x) => x.place !== null).map((x) => (x.to <= s ? s - x.to : x.from - s - r.minutes));
        const preferred = !r.prefer || (r.prefer[day] ?? []).some((p) => s >= p.from && s + r.minutes <= p.to && s <= (p.lastStart ?? Infinity));
        out.push({ day, start: s, preferred, cost: (preferred ? 0 : 1000) + (near.length ? Math.min(...near) : 240) });
      }
    }
  }
  out.sort((a, b) => a.cost - b.cost || a.day - b.day || a.start - b.start);
  // One per half day, so the choices are really different.
  const seen = new Set<string>();
  const picked: typeof out = [];
  for (const o of out) {
    const k = `${o.day}:${o.start < 720 ? 0 : o.start < 960 ? 1 : 2}`;
    if (seen.has(k)) continue;
    seen.add(k); picked.push(o);
    if (picked.length >= limit) break;
  }
  return picked.map(({ day, start, preferred }) => ({ day, start, preferred }));
}

function explainOut(input: PlanInput, placements: Placement[], r: PlanRequest, missing: number): LeftOut {
  const base = { studentId: r.id, missing };
  const said = DAYS.filter((d) => (r.allow[d] ?? []).length);
  const possible = possibleDays(input, r);
  if (!possible.length) {
    const blocked = said.filter((d) => r.blockedDays?.[d] && intersect(r.allow[d], openWins(input, d)).some((w) => fits([w], r.minutes, input.rules.step)));
    if (blocked.length) return { ...base, code: "day", text: r.blockedDays![blocked[0]] };
    return { ...base, code: "hours", stretch: stretchFor(input, placements, r, said) };
  }
  const mine = new Set([...placements, ...input.fixed].filter((p) => p.studentId === r.id).map((p) => p.day));
  if (input.rules.maxPerDay === 1 && possible.every((d) => mine.has(d))) return { ...base, code: "perday" };
  const holders = [...new Set(possible.flatMap((d) => spots(input, placements)
    .filter((x) => x.day === d && x.studentId && x.studentId !== r.id && usable(input, r, d, r.allow).some((w) => x.from < w.to && x.to > w.from)).map((x) => x.studentId!)))];
  return { ...base, code: "full", holders, stretch: stretchFor(input, placements, r, possible) };
}
/** The smallest stretch of a working day (up to 90 minutes) that would give this student a lesson, with nobody else moved. */
function stretchFor(input: PlanInput, placements: Placement[], r: PlanRequest, days: number[]): LeftOut["stretch"] {
  let best: LeftOut["stretch"];
  for (const day of days) {
    const h = input.hours[day] ?? [];
    if (!h.length || r.blockedDays?.[day]) continue;
    for (const side of ["end", "start"] as const) for (let m = 10; m <= 90; m += 10) {
      if (best && best.minutes <= m) break;
      const ranges = h.map((x) => [...x] as [number, number]);
      if (side === "end") ranges[ranges.length - 1][1] = Math.min(1440, ranges[ranges.length - 1][1] + m);
      else ranges[0][0] = Math.max(0, ranges[0][0] - m);
      if (optionsFor({ ...input, hours: { [day]: ranges } }, placements, r, 1).length) { best = { day, side, minutes: m }; break; }
    }
  }
  return best;
}
