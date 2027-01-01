import { PREFERRED_VALUE, gapBetween, intersect, lessonValues, possibleDays, type DayWins, type Fixed, type PlanInput, type PlanRequest, type Win } from "@/driving/weekly/plan";

/** Seeded random weeks that look like an Israeli instructor's: school-age students, short Fridays, a few towns, lessons booked by hand. */
export function rng(seed: number) {
  let a = seed * 2654435761;
  const f = () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return Object.assign(f, { int: (lo: number, hi: number) => lo + Math.floor(f() * (hi - lo + 1)), pick: <T>(x: readonly T[]) => x[Math.floor(f() * x.length)], yes: (p: number) => f() < p });
}
const H = (h: number) => Math.round(h * 60);
export const ALL: Win = { from: 0, to: 1440 };

export function week(seed: number, o: { students?: [number, number]; breaks?: boolean } = {}): PlanInput {
  const r = rng(seed);
  const hours: PlanInput["hours"] = {};
  const open = r.pick([7, 8, 8, 9]), close = r.pick([15, 17, 18, 20]);
  for (let d = 0; d < 5; d++) hours[d] = r.yes(0.05) ? [] : r.yes(0.25) ? [[H(open), H(13)], [H(r.pick([14, 15, 16])), H(Math.max(close, 18))]] : [[H(open), H(close)]];
  hours[5] = r.yes(0.1) ? [] : [[H(open), H(r.pick([12, 13, 14]))]];
  hours[6] = [];
  const towns = ["חיפה", "עפולה", "עכו", "חדרה"].slice(0, r.int(1, 4));
  const n = r.int(...(o.students ?? [5, 35]));
  const requests: PlanRequest[] = [];
  const window = (): Win => {
    const k = r.int(0, 6);
    if (k <= 1) return ALL;
    if (k === 2) return { from: H(r.int(12, 17)), to: 1440 };
    if (k === 3) return { from: 0, to: H(r.int(10, 14)) };
    if (k === 4) { const a = r.int(8, 16); return { from: H(a), to: H(a + r.int(1, 4)) }; }
    if (k === 5) { const a = H(r.int(8, 17)); return { from: a, to: 1440, lastStart: a }; }
    const a = H(r.int(9, 17)); return { from: a - 60, to: 1440, lastStart: a + 60 };
  };
  for (let i = 0; i < n; i++) {
    const allow: DayWins = {};
    const k = r.int(0, 9);
    const days = k === 0 ? [0, 1, 2, 3, 4, 5, 6] : k <= 3 ? [5] : Array.from({ length: r.int(1, 4) }, () => r.int(0, 5));
    for (const d of days) allow[d] = r.yes(0.1) ? [window(), window()].sort((a, b) => a.from - b.from) : [window()];
    let prefer: DayWins | null = null;
    if (r.yes(0.3)) { const d = r.pick(days); prefer = { [d]: r.yes(0.5) ? allow[d] : [{ from: H(8), to: H(12) }] }; }
    requests.push({
      id: `s${i}`, name: `תלמיד${i}`, allow, prefer, count: r.yes(0.25) ? 2 : 1, minutes: r.pick([40, 40, 60, 80]), place: r.pick(towns), order: r.int(0, 1000),
      ...(r.yes(0.06) ? { excluded: "עוד לא אושר" } : {}), ...(r.yes(0.08) ? { last: true } : {}), ...(r.yes(0.08) ? { blockedDays: Object.fromEntries([r.int(0, 5)].map((d) => [d, "עוד לא בן 16 וחצי"])) } : {}),
      testInDays: r.yes(0.15) ? r.int(1, 25) : null, missedWeeks: r.yes(0.15) ? r.int(1, 3) : 0,
    });
  }
  const fixed: Fixed[] = [];
  for (let i = r.int(0, 6); i > 0; i--) {
    const day = r.int(0, 5), from = H(r.int(open, 16)) + r.pick([0, 20, 30]), len = r.pick([40, 60, 80, 120]);
    if (fixed.some((f) => f.day === day && from < f.to + 30 && from + len > f.from - 30)) continue;
    const block = r.yes(0.4);
    fixed.push({ id: `f${i}`, day, from, to: from + len, place: block ? null : r.pick(towns), ...(block ? { label: "חסום" } : { studentId: r.yes(0.5) ? `s${r.int(0, n - 1)}` : `other${i}` }) });
  }
  return {
    hours, fixed, requests,
    rules: { maxPerDay: r.pick([1, 1, 1, 2, 0]), bufferMinutes: r.pick([0, 0, 5, 10]), travelDefault: r.pick([15, 20, 30]), travel: { "חיפה|עפולה": 30 }, step: 5, ...(o.breaks && r.yes(0.5) ? { breakAfter: r.pick([240, 300]), breakMinutes: r.pick([20, 30]) } : { breakAfter: 0, breakMinutes: 0 }) },
  };
}

/**
 * The best possible answer, by trying everything: every set of lessons on every day in every order (dynamic programming
 * over subsets). Only for small weeks without a break rule. Returns the
 * week's value without the instructor's gaps and driving, which are worth less than one preference.
 */
export function exact(input: PlanInput): number {
  const { rules } = input;
  type J = { req: PlanRequest; nth: number; v: number };
  const jobs: J[] = [];
  const valueOf = lessonValues(input);
  for (const [i, r] of input.requests.entries()) {
    if (r.excluded || !possibleDays(input, r).length) continue;
    const have = input.fixed.filter((f) => f.studentId === r.id).length;
    for (let nth = have; nth < r.count; nth++) jobs.push({ req: r, nth, v: valueOf(i, nth) });
  }
  const n = jobs.length, size = 1 << n;
  if (n > 10) throw new Error("too big");
  let best = new Float64Array(size).fill(-1); best[0] = 0;
  for (let d = 0; d < 7; d++) {
    const open = (input.hours[d] ?? []).map(([from, to]) => ({ from, to }));
    const fx = input.fixed.filter((f) => f.day === d).sort((a, b) => a.from - b.from);
    const wins = jobs.map((j) => {
      if (j.req.blockedDays?.[d]) return { ok: [] as Win[], pref: [] as Win[] };
      const ok = intersect(j.req.allow[d] ?? [], open);
      return { ok, pref: j.req.prefer ? intersect(ok, j.req.prefer[d] ?? []) : [] };
    });
    // state: lessons used, how many fixed things passed, last lesson's place → fewest minutes, per number of preferences met
    const f = fx.length;
    const val = new Int32Array(size).fill(-1);
    type S = { mask: number; i: number; place: string | null; free: number; lastEnd: number; pref: number };
    const seen = new Map<string, number>();
    const stack: S[] = [{ mask: 0, i: 0, place: null, free: 0, lastEnd: 0, pref: 0 }];
    while (stack.length) {
      const s = stack.pop()!;
      const k = `${s.mask}|${s.i}|${s.place}|${s.pref}|${s.lastEnd < s.free ? s.lastEnd : "="}`;
      const old = seen.get(k);
      if (old !== undefined && old <= s.free) continue;
      seen.set(k, s.free);
      if (s.i === f) val[s.mask] = Math.max(val[s.mask], s.pref);
      if (s.i < f) {
        const x = fx[s.i];
        const ready = x.place !== null && s.place !== null ? Math.max(s.free, s.lastEnd + gapBetween(rules, s.place, x.place)) : s.free;
        // Two fixed things in a row are the instructor's own; only a lesson of ours may not run into them.
        const ours = s.mask !== 0 && lastOurs(s);
        if (!ours || x.from >= ready) push(stack, { ...s, i: s.i + 1, free: Math.max(s.free, x.to), ...(x.place !== null ? { place: x.place, lastEnd: x.to } : {}), ours: x.place === null ? ours : false } as S);
      }
      for (let j = 0; j < n; j++) {
        if (s.mask & (1 << j)) continue;
        const r = jobs[j].req;
        const same = fx.filter((x) => x.studentId === r.id).length + jobs.filter((q, qi) => (s.mask & (1 << qi)) && q.req === r).length;
        if (rules.maxPerDay > 0 && same >= rules.maxPerDay) continue;
        const ready = s.place !== null ? Math.max(s.free, s.lastEnd + gapBetween(rules, s.place, r.place)) : s.free;
        for (const pref of [0, 1]) for (const w of pref ? wins[j].pref : wins[j].ok) {
          const at = Math.ceil(Math.max(ready, w.from) / rules.step) * rules.step;
          if (at > Math.min(w.to - r.minutes, w.lastStart ?? Infinity)) continue;
          push(stack, { mask: s.mask | (1 << j), i: s.i, place: r.place, free: at + r.minutes, lastEnd: at + r.minutes, pref: s.pref + pref, ours: true } as S);
          break;
        }
      }
    }
    const nextBest = Float64Array.from(best);
    for (let m = 0; m < size; m++) {
      if (best[m] < 0) continue;
      const rest = (size - 1) ^ m;
      for (let sub = rest; sub; sub = (sub - 1) & rest) {
        if (val[sub] < 0) continue;
        let v = best[m] + val[sub] * PREFERRED_VALUE;
        for (let j = 0; j < n; j++) if (sub & (1 << j)) v += jobs[j].v;
        if (v > nextBest[m | sub]) nextBest[m | sub] = v;
      }
    }
    best = nextBest;
  }
  return Math.max(...best);
}
const lastOurs = (s: unknown) => !!(s as { ours?: boolean }).ours;
const push = <T>(st: T[], s: T) => { st.push(s); };
