import { describe, it, expect } from "vitest";
import { checkPlan, optionsFor, plan, possibleDays, type PlanInput, type PlanRequest } from "@/driving/weekly/plan";
import { addWish, describeWish, parseWish, wishLine } from "@/driving/weekly/wish";
import { cleanWeekly } from "@/driving/weekly/ai";
import { ALL, exact, rng, week } from "./weekly-gen";

/** WEEKS=3000 runs the generated weeks at full size; the default is a sample that fits in an ordinary test run. */
const WEEKS = +(process.env.WEEKS ?? 200), FROM = +(process.env.FROM ?? 1);
const RULES: PlanInput["rules"] = { maxPerDay: 1, bufferMinutes: 0, travelDefault: 15, travel: {}, breakAfter: 0, breakMinutes: 0, step: 5 };
const req = (id: string, p: Partial<PlanRequest> = {}): PlanRequest => ({ id, name: id, allow: { 5: [ALL] }, prefer: null, count: 1, minutes: 40, place: "חולון", order: 0, ...p });
const input = (requests: PlanRequest[], p: Partial<PlanInput> = {}): PlanInput => ({ hours: { 0: [[480, 1080]], 5: [[480, 600]] }, fixed: [], requests, rules: RULES, ...p });
const who = (i: PlanInput, day?: number) => plan(i).placements.filter((p) => day === undefined || p.day === day).map((p) => p.studentId).sort();

describe("who gets what", () => {
  it("a student who can only do Friday gets Friday, and the flexible one moves", () => {
    const i = input([req("flex1", { allow: { 0: [ALL], 5: [ALL] }, order: 0 }), req("flex2", { allow: { 0: [ALL], 5: [ALL] }, order: 1 }), ...["a", "b", "c"].map((x, k) => req(x, { order: 5 + k }))]);
    expect(who(i, 5)).toEqual(["a", "b", "c"]);
    expect(who(i, 0)).toEqual(["flex1", "flex2"]);
  });
  it("one slot, two Friday-only students: test first, then whoever missed last week, then who asked first", () => {
    const one = { hours: { 5: [[480, 520]] as [number, number][] } };
    expect(who(input([req("a", { order: 1 }), req("b", { order: 2, testInDays: 6 })], one))).toEqual(["b"]);
    expect(who(input([req("a", { order: 1 }), req("b", { order: 2, missedWeeks: 1 })], one))).toEqual(["b"]);
    expect(who(input([req("a", { order: 2 }), req("b", { order: 1 })], one))).toEqual(["b"]);
  });
  it("everybody's first lesson comes before anybody's second", () => {
    const i = input([req("two", { allow: { 0: [ALL], 5: [ALL] }, count: 2, order: 0 }), req("x", { order: 1 })], { hours: { 0: [[480, 520]], 5: [[480, 520]] } });
    expect(plan(i).placements.map((p) => [p.studentId, p.day])).toEqual([["two", 0], ["x", 5]]);
  });
  it("a late request never pushes out one that came in time", () => {
    expect(who(input([req("late", { last: true, testInDays: 2, missedWeeks: 5, order: 0 }), req("a", { order: 9 })], { hours: { 5: [[480, 520]] } }))).toEqual(["a"]);
  });
  it("driving between towns is kept, and lessons in one town go together", () => {
    const i = input([req("h1", { place: "חדרה" }), req("z1", { place: "חיפה" }), req("h2", { place: "חדרה" })], { hours: { 5: [[480, 615]] } });
    const p = plan(i).placements;
    expect(p).toHaveLength(3); // 3 × 40 + one drive of 15 is exactly 135 minutes: only possible with one change of town
    expect(p[1].studentId).not.toBe("z1");
  });
  it("breaks, blocks and lessons booked by hand are respected", () => {
    const i = input(Array.from({ length: 8 }, (_, k) => req(`s${k}`, { allow: { 0: [ALL] } })), { rules: { ...RULES, breakAfter: 120, breakMinutes: 30 }, fixed: [{ id: "b", day: 0, from: 600, to: 660, place: null }, { id: "l", day: 0, from: 800, to: 840, place: "חולון", studentId: "other" }] });
    const p = plan(i);
    expect(checkPlan(i, p.placements)).toEqual([]);
    expect(p.placements.every((x) => x.end <= 600 || x.start >= 660)).toBe(true);
  });
  it("says why someone is out, and what would help", () => {
    const i = input([req("a", { order: 1 }), req("b", { order: 2 }), req("night", { allow: { 5: [{ from: 1200, to: 1440 }] } }), req("no", { excluded: "עוד לא אושר" }), req("young", { blockedDays: { 5: "עוד לא בן 16 וחצי" } })], { hours: { 5: [[480, 520]] } });
    const out = Object.fromEntries(plan(i).leftOut.map((l) => [l.studentId, l]));
    expect(out.b).toMatchObject({ code: "full", holders: ["a"], stretch: { day: 5, side: "end", minutes: 40 } });
    expect(out.night.code).toBe("hours"); expect(out.no.code).toBe("excluded"); expect(out.young.code).toBe("day");
  });
  it("lessons before a gap move next to what follows, so the instructor doesn't wait", () => {
    const p = plan(input([req("a", { allow: { 0: [{ from: 0, to: 720 }] } })], { fixed: [{ id: "x", day: 0, from: 720, to: 760, place: "חולון", studentId: "o" }] })).placements;
    expect(p[0].start).toBe(680);
  });
});

describe(`generated weeks (${WEEKS})`, () => {
  it("no rule is ever broken, and the same week always gives the same timetable whatever the order of the students", () => {
    for (let s = FROM; s < FROM + WEEKS; s++) {
      const w = week(s, { breaks: true }), p = plan(w);
      const bad = checkPlan(w, p.placements);
      if (bad.length) throw new Error(`week ${s}: ${JSON.stringify(bad)}`);
      // every request is accounted for: placed or listed as left out with a reason
      for (const r of w.requests) {
        const n = p.placements.filter((x) => x.studentId === r.id).length + w.fixed.filter((f) => f.studentId === r.id).length;
        if (n < r.count && !p.leftOut.some((l) => l.studentId === r.id)) throw new Error(`week ${s}: ${r.id} vanished`);
        if (r.excluded && p.placements.some((x) => x.studentId === r.id)) throw new Error(`week ${s}: ${r.id} isn't allowed to drive`);
      }
      // nobody is told "full" while a free time they asked for is sitting there
      for (const l of p.leftOut) { const r = w.requests.find((x) => x.id === l.studentId)!; if (optionsFor(w, p.placements, r, 1).length) throw new Error(`week ${s}: room for ${r.id}`); }
      if (s % 5 === 0) expect(plan({ ...w, requests: [...w.requests].reverse() }).placements).toEqual(p.placements);
    }
  }, 600_000);
  it("on small crowded weeks it finds the best timetable there is", () => {
    let n = 0, full = 0;
    for (let s = FROM + 500_000; n < WEEKS; s++) {
      const w = week(s, { students: [4, 9] });
      for (const d of [1, 2, 3, 4]) if (s % 3 || d > 2) w.hours[d] = [];
      w.hours[0] = w.hours[0].slice(0, 1).map(([a]) => [a, a + 180]);
      w.hours[5] = w.hours[5].map(([a]) => [a, a + 180]);
      const jobs = w.requests.filter((r) => !r.excluded && possibleDays(w, r).length).reduce((a, r) => a + r.count, 0);
      if (jobs > 8 || jobs < 3) continue;
      n++;
      const best = exact(w), p = plan(w);
      if (p.leftOut.some((l) => l.code === "full")) full++;
      // what may be missing is less than one preference: only the instructor's gaps and driving
      if (best - p.score >= 10_000 || p.score > best) throw new Error(`week ${s}: ${p.score} instead of ${best}`);
    }
    expect(full).toBeGreaterThan(n / 10);
  }, 600_000);
  it("fairness: 12 students who can only do Friday and 5 places, for 30 weeks: nobody waits long", () => {
    const missed = new Map<string, number>(), got = new Map<string, number>(), log: string[][] = [];
    let worst = 0;
    for (let k = 0; k < 30; k++) {
      const ids = Array.from({ length: 12 }, (_, i) => `s${i}`);
      const p = plan({ hours: { 5: [[480, 680]] }, fixed: [], rules: RULES, requests: ids.map((id, i) => req(id, { order: i, missedWeeks: missed.get(id) ?? 0, recent: log.slice(-4).flat().filter((x) => x === id).length })) });
      log.push(p.placements.map((x) => x.studentId));
      for (const id of ids) if (p.placements.some((x) => x.studentId === id)) { got.set(id, (got.get(id) ?? 0) + 1); missed.set(id, 0); } else { missed.set(id, (missed.get(id) ?? 0) + 1); worst = Math.max(worst, missed.get(id)!); }
    }
    expect(worst).toBeLessThanOrEqual(2);
    expect(Math.max(...got.values()) - Math.min(...got.values())).toBeLessThanOrEqual(3); // 12.5 lessons each on average
  });
});

describe("what students write", () => {
  const table: [string, string, { pref?: string; n?: number; u?: number; unknown?: boolean }?][] = [
    ["רק שישי", "שישי: כל היום"], ["אני יכול רק בימי שישי", "שישי: כל היום"], ["אחרי ארבע, לא שלישי", "ראשון, שני, רביעי, חמישי, שישי, שבת: מ-16:00"],
    ["שני או רביעי בבוקר, עדיף רביעי", "שני, רביעי: 07:00–12:00", { pref: "רביעי: 07:00–12:00" }], ["שלישי אחרי 4 או חמישי עד 12", "שלישי: מ-16:00; חמישי: עד 12:00"],
    ["עדיף שלישי, אם לא אז חמישי", "שלישי, חמישי: כל היום", { pref: "שלישי: כל היום" }], ["כל יום חוץ מרביעי", "ראשון, שני, שלישי, חמישי, שישי, שבת: כל היום"],
    ["ראשון, שלישי וחמישי אחרי 16:00", "ראשון, שלישי, חמישי: מ-16:00"], ["לא יכול ראשון, שני, שלישי", "רביעי עד שבת: כל היום"], ["שני כל היום, רביעי אחרי 4", "שני: כל היום; רביעי: מ-16:00"],
    ["מתי שנוח לך", "כל יום: כל היום"], ["לא משנה לי", "כל יום: כל היום"], ["היי אני פנוי בשני מ-4 עד 7 ובשישי מ8 עד 12", "שני: 16:00–19:00; שישי: 08:00–12:00"], ["בין 10 ל-2 בחמישי", "חמישי: 10:00–14:00"],
    ["שני שיעורים השבוע, ראשון ורביעי אחרי 5", "ראשון, רביעי: מ-17:00", { n: 2 }], ["שיעור כפול ביום ג' ב-10", "שלישי: בדיוק ב-10:00", { u: 200 }], ["יום ב' ב-5", "שני: בדיוק ב-17:00"], ["ימים א,ג,ה בערב", "ראשון, שלישי, חמישי: מ-18:00"],
    ["א-ד אחרי 15:00", "ראשון עד רביעי: מ-15:00"], ["מראשון עד רביעי אחרי 3", "ראשון עד רביעי: מ-15:00"], ["שלישי בערך ב-5", "שלישי: מתחיל בין 16:00 ל-18:00"], ["עדיף בבוקר", "כל יום: כל היום", { pref: "כל יום: 07:00–12:00" }],
    ["רביעי 10:00", "רביעי: בדיוק ב-10:00"], ["שישי ב-9 או ב-10", "שישי: בדיוק ב-09:00 או בדיוק ב-10:00"], ["שלישי 5/1 בשעה 17:00", "שלישי: בדיוק ב-17:00"], ["לא לפני 10", "כל יום: מ-10:00"], ["עד 2 בצהריים כל יום", "כל יום: עד 14:00"],
    ["חמישי לא בבוקר", "חמישי: מ-12:00"], ["כל השבוע מ-16:00 חוץ משלישי, ובשישי כל היום", "ראשון, שני, רביעי, חמישי, שבת: מ-16:00; שישי: כל היום"], ["אני עובד עד 3 אז רק אחרי 4", "כל יום: מ-16:00"], ["בבוקר בשלישי, בערב ברביעי", "שלישי: 07:00–12:00; רביעי: מ-18:00"],
    ["ראשון שני בין 14:00-18:00", "ראשון, שני: 14:00–18:00"], ["שישי מוקדם בבוקר", "שישי: 07:00–12:00"], ["פעמיים בשבוע, מתי שיש", "כל יום: כל היום", { n: 2 }], ["אני עובדת בבקרים אז רק אחרי 3", "כל יום: מ-15:00"], ["לומד עד 14:00 כל יום", "כל יום: מ-14:00"],
    ["בשישי אני יכול רק עד 11", "שישי: עד 11:00"], ["ביום חמישי לא אחרי 6", "חמישי: עד 18:00"], ["עדיפות לשישי אבל גם חמישי אחרי 4 אפשרי", "חמישי: מ-16:00; שישי: כל היום", { pref: "שישי: כל היום" }],
    ["הכי נוח לי שני בבוקר. אם אין אז רביעי בבוקר", "שני, רביעי: 07:00–12:00", { pref: "שני: 07:00–12:00" }], ["פנויה כל יום אחרי 16:30 חוץ מיום שני", "ראשון, שלישי, רביעי, חמישי, שישי, שבת: מ-16:30"], ["א'-ה' אחרי 4", "ראשון עד חמישי: מ-16:00"],
    ["בא לי שני שיעורים ברצף בשישי", "שישי: כל היום", { u: 200 }], ["שלישי 7-9", "שלישי: 07:00–09:00"], ["אחי תשים אותי בשישי בבוקר אם אפשר", "שישי: 07:00–12:00"], ["ראשון או שני. שני עדיף", "ראשון, שני: כל היום", { pref: "שני: כל היום" }],
    ["ראשון לפני 12 או אחרי 5", "ראשון: עד 12:00 או מ-17:00"], ["יכול רק בין ראשון לשלישי", "ראשון עד שלישי: כל היום"], ["אחרי בית ספר ביום שני", "שני: כל היום", { unknown: true }], ["שלישי אחרי האימון", "שלישי: כל היום", { unknown: true }],
  ];
  for (const [t, want, x] of table) it(t, () => {
    const p = parseWish(t, "2027-01-03");
    expect(p.wish && wishLine(p.wish)).toBe(want);
    expect(p.wish!.prefer ? wishLine({ ...p.wish!, allow: p.wish!.prefer }) : undefined).toBe(x?.pref);
    expect(p.wish!.count).toBe(x?.n ?? 1); expect(p.wish!.units).toBe(x?.u ?? null);
    expect(!!p.unknown).toBe(!!x?.unknown);
  });
  it("no lesson, contradictions, other weeks, and what isn't a request", () => {
    for (const t of ["לא יכול השבוע", "אני בחו\"ל שבוע הבא", "כל השבוע אני במילואים", "לא צריך שיעור השבוע"]) expect(parseWish(t).wish?.kind, t).toBe("skip");
    expect(parseWish("רק שישי, לא בשישי").empty).toBe(true);
    expect(parseWish("ביום 12/1 בבוקר", "2027-01-03").otherWeek).toBe(true);
    for (const t of ["תודה רבה", "מה המחיר?", "היי", "🙏", "", "לא, תודה"]) expect(parseWish(t).wish, t).toBeNull();
    for (const t of ["כל שבוע ברביעי", "בימי שישי", "תמיד אחרי 4"]) expect(parseWish(t).standing, t).toBe(true);
    const both = addWish(parseWish("שלישי אחרי 4").wish!, parseWish("גם רביעי").wish!);
    expect(wishLine(both)).toBe("שלישי: מ-16:00; רביעי: כל היום");
  });
  it("2,000 generated sentences are understood exactly as they were meant", () => {
    const N = ["ראשון", "שני", "שלישי", "רביעי", "חמישי", "שישי"], r = rng(7);
    const hh = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
    for (let i = 0; i < 2000; i++) {
      const days = [...new Set(Array.from({ length: r.int(1, 3) }, () => r.int(0, 5)))].sort();
      const parts: string[] = [], allow: Record<number, unknown> = {};
      for (const d of days) {
        const a = r.int(8, 16) * 60 + r.pick([0, 30]), b = a + r.int(1, 4) * 60;
        const [t, w] = r.pick([
          ["", { from: 0, to: 1440 }], [` אחרי ${hh(a)}`, { from: a, to: 1440 }], [` עד ${hh(b)}`, { from: 0, to: b }], [` ${hh(a)}-${hh(b)}`, { from: a, to: b }], [` בין ${hh(a)} ל-${hh(b)}`, { from: a, to: b }],
          [` מ-${hh(a)} עד ${hh(b)}`, { from: a, to: b }], [` ב-${hh(a)}`, { from: a, to: 1440, lastStart: a }], [" בבוקר", { from: 420, to: 720 }], [" בערב", { from: 1080, to: 1440 }], [" כל היום", { from: 0, to: 1440 }], [` בסביבות ${hh(a)}`, { from: a - 60, to: 1440, lastStart: a + 60 }],
        ] as [string, unknown][]);
        parts.push(`${r.pick(["ביום ", "ב", "יום ", ""])}${N[d]}${t}`); allow[d] = [w];
      }
      // a day with no hours of its own before a day that has some would share them ("שני, רביעי אחרי 4"), so it says so
      const text = `${r.pick(["", "היי, ", "שבוע טוב, ", "אני יכול ", "מבחינתי "])}${parts.map((p, k) => (k < parts.length - 1 && /(ראשון|שני|שלישי|רביעי|חמישי|שישי)$/.test(p) ? `${p} כל היום` : p)).join(r.pick([", ", "\n", " או ", "; "]))}${r.pick(["", " תודה", ".", " 🙏"])}`;
      const p = parseWish(text);
      if (JSON.stringify(p.wish?.allow) !== JSON.stringify(allow) || p.unknown) throw new Error(`"${text}" → ${p.wish ? describeWish(p.wish) : "nothing"} ?? ${p.unknown}`);
    }
  });
  it("random words never crash it and never give hours that aren't a real day", () => {
    const words = "רק לא או עדיף שני שלישי שישי בבוקר אחרי 4 17:30 עד חוץ מ כל יום גם אם ב- , . \n פעמיים כפול 99 25:70 א' ו 12/1 מחר 😀 null <b> בין ל-".split(" "), r = rng(3);
    for (let i = 0; i < 5000; i++) {
      const t = Array.from({ length: r.int(1, 9) }, () => r.pick(words)).join(" ");
      const w = parseWish(t, "2027-01-03").wish;
      for (const [d, ws] of Object.entries(w?.allow ?? {})) for (const x of ws) if (!(+d >= 0 && +d <= 6 && x.from >= 0 && x.to <= 1440 && x.from < x.to)) throw new Error(`${t} → ${JSON.stringify(w)}`);
    }
  });
  it("an AI answer with one wrong value is thrown away", () => {
    const d = (x: object) => ({ about: "request", days: [{ day: 1, from: "16:00", to: "24:00", exact: null, prefer: false, ...x }], count: null, units: 170, unclear: null });
    expect(wishLine(cleanWeekly(d({}))!.wish!)).toBe("שני: מ-16:00");
    for (const x of [{ day: 7 }, { from: "26:00" }, { from: "18:00", to: "17:00" }, { day: "1" }]) expect(cleanWeekly(d(x))).toBeNull();
  });
});
