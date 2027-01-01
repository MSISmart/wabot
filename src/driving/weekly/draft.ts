import { optionsFor, plan, possibleDays, problemsAt, weigh, type LeftOut, type Placement, type Plan, type PlanInput, type PlanRequest, type Problem } from "./plan";
import { describeDays, hm, wishLine, type Wish } from "./wish";

/**
 * The draft timetable as the instructor sees it and changes it: wording, reasons and edits. Pure, like plan.ts.
 * Everything here is for the instructor's eyes: students never see names, priorities or reasons of others.
 */
export const DAY = ["ראשון", "שני", "שלישי", "רביעי", "חמישי", "שישי", "שבת"];
export type Person = {
  name: string;
  /** lesson length ×100 */
  units: number;
  minutes: number;
  place: string;
  wish: Wish | null;
  testDate?: string | null;
  /** "יתרה 720 ₪", "הבקשה לא אושרה" */
  flags: string[];
  late?: boolean;
  /** Days this student may not drive on, or a reason that covers every day; also for students who sent no request. */
  blockedDays?: Record<number, string>;
  excluded?: string;
};
export type Draft = Plan & {
  /** Taken out by the instructor: a new arrangement doesn't bring them back. */
  removed: string[];
  /** Active students with no request at all. */
  silent: string[];
  /** Said on purpose: not this week. */
  skipping: string[];
  /** Wrote something the bot couldn't turn into hours. */
  unclear: { studentId: string; raw: string }[];
};
export type View = { input: PlanInput; people: Map<string, Person>; weekStart: string };

export const dateOf = (weekStart: string, day: number) => { const [y, m, d] = weekStart.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d + day)); };
export const dm = (weekStart: string, day: number) => { const x = dateOf(weekStart, day); return `${x.getUTCDate()}/${x.getUTCMonth() + 1}`; };
export const isoOf = (weekStart: string, day: number) => dateOf(weekStart, day).toISOString().slice(0, 10);
const dmISO = (iso: string) => `${+iso.slice(8)}/${+iso.slice(5, 7)}`;
export const unitsWord = (u: number) => (u === 100 ? "" : u === 150 ? "שיעור וחצי" : u === 200 ? "כפול" : u === 300 ? "משולש" : `${u / 100} יחידות`);
const plural = (n: number, one: string, many: string) => (n === 1 ? one : `${n} ${many}`);
const nameOf = (v: View, id: string) => v.people.get(id)?.name ?? "תלמיד";
export const weekLabel = (v: Pick<View, "weekStart" | "input">) => {
  const open = [0, 1, 2, 3, 4, 5, 6].filter((d) => v.input.hours[d]?.length);
  return `${dm(v.weekStart, open[0] ?? 0)} עד ${dm(v.weekStart, open.at(-1) ?? 5)}`;
};
const inWins = (w: { from: number; to: number; lastStart?: number }[] | undefined, s: number, e: number) => (w ?? []).some((x) => s >= x.from && e <= x.to && s <= (x.lastStart ?? Infinity));

const missedText = (n: number) => (n === 1 ? "בלי שיעור בשבוע שעבר" : n === 2 ? "בלי שיעור כבר שבועיים" : `בלי שיעור כבר ${n} שבועות`);
/** Why this student came before others, in the instructor's words. */
function priorities(v: View, r: PlanRequest): string[] {
  const p = v.people.get(r.id);
  return weigh(v.input, r).why.flatMap((w) => {
    switch (w) {
      case "test_week": case "test_near": return p?.testDate ? [`טסט ב-${dmISO(p.testDate)}`] : ["טסט קרוב"];
      case "missed": return [missedText(r.missedWeeks!)];
      case "one_day": return [`אפשרי רק ב${DAY[possibleDays(v.input, r)[0]]}`];
      case "last": return p?.late ? ["בקשה אחרי הסגירה"] : ["בסוף התור, יש חוב"];
      default: return [];
    }
  });
}
/** The short reason next to a lesson. */
export function reasonFor(v: View, p: Placement): string {
  const r = v.input.requests.find((x) => x.id === p.studentId);
  if (!r) return "";
  if (p.how === "pinned") return inWins(r.allow[p.day], p.start, p.end) ? "לפי השינוי שלך" : "לפי השינוי שלך, מחוץ לבקשה";
  if (p.second) return "שיעור נוסף השבוע";
  const why = priorities(v, r);
  if (why.length) return why.slice(0, 2).join(", ");
  if (r.prefer) return p.how === "preferred" ? "הזמן המועדף" : "אפשרי, לא המועדף";
  return possibleDays(v.input, r).length >= 5 ? "גמישות מלאה" : "לפי הבקשה";
}

function outText(v: View, l: LeftOut): string {
  const r = v.input.requests.find((x) => x.id === l.studentId)!;
  const p = v.people.get(l.studentId)!;
  const ask = p.wish ? wishLine(p.wish) : "";
  const stretch = l.stretch ? ` ${l.stretch.side === "end" ? "סיום" : "התחלה"} ב${DAY[l.stretch.day]} ${l.stretch.side === "end" ? "מאוחר" : "מוקדם"} ב-${l.stretch.minutes} דק׳ ${l.stretch.side === "end" ? "ייתן" : "תיתן"} מקום.` : "";
  const some = r.count > l.missing ? "שיעור נוסף: " : "";
  switch (l.code) {
    case "room": return `${p.name} (${ask}): עכשיו יש מקום. "תסדר מחדש" יכניס.`;
    case "excluded": return `${p.name}: ${l.text}.`;
    case "day": return `${p.name}: ${l.text}.`;
    case "hours": return `${p.name} (${ask}): מחוץ לשעות העבודה שלך.${stretch}`;
    case "perday": return `${p.name}: ${some}אין יום נוסף שמתאים.`;
    default: return `${p.name} (${ask}): ${some}הזמנים האלה מלאים.${stretch}`;
  }
}

/** The whole draft, in messages short enough for WhatsApp. The approval buttons go on a message of their own after these. */
export function draftMessages(v: View, d0: Draft, title = "טיוטת לו״ז"): string[] {
  const off = (id: string) => !d0.placements.some((p) => p.studentId === id);
  const d = { ...d0, silent: d0.silent.filter(off), skipping: d0.skipping.filter(off), unclear: d0.unclear.filter((u) => off(u.studentId)) };
  const parts: string[] = [];
  const students = new Set(d.placements.map((p) => p.studentId)).size;
  const out = d.leftOut.filter((l) => !d.placements.some((p) => p.studentId === l.studentId) && !v.input.fixed.some((f) => f.studentId === l.studentId));
  parts.push(`*${title}, ${weekLabel(v)}*\n${d.placements.length ? `${plural(d.placements.length, "שיעור אחד", "שיעורים")} ל${students === 1 ? "תלמיד אחד" : `-${students} תלמידים`}` : "אין שיעורים לשבץ"}${out.length ? `, ${out.length === 1 ? "תלמיד אחד נשאר" : `${out.length} נשארו`} בחוץ` : ""}.`);
  for (let day = 0; day < 7; day++) {
    const lines = [
      ...d.placements.filter((p) => p.day === day).map((p) => {
        const who = v.people.get(p.studentId);
        const u = unitsWord(who?.units ?? 100);
        return { at: p.start, t: `${hm(p.start)} ${nameOf(v, p.studentId)}${u ? ` (${u})` : ""} · ${reasonFor(v, p)}${who?.flags.length ? ` ⚠️ ${who.flags.join(", ")}` : ""}` };
      }),
      ...v.input.fixed.filter((f) => f.day === day).map((f) => ({ at: f.from, t: f.place === null ? `${hm(f.from)}–${hm(f.to)} 🚫 ${f.label || "חסום"}` : `${hm(f.from)} ${f.label || (f.studentId ? nameOf(v, f.studentId) : "")} · כבר קבוע` })),
    ].sort((a, b) => a.at - b.at);
    if (lines.some((_, i) => i >= 0)) parts.push(`*${DAY[day]} ${dm(v.weekStart, day)}*\n${lines.map((l) => l.t).join("\n")}`);
  }
  const rest: string[] = [];
  const missed = d.leftOut.map((l) => `• ${outText(v, l)}`);
  if (missed.length) rest.push(`*לא נכנסו*\n${missed.join("\n")}`);
  if (d.removed.length) rest.push(`*הוצאת מהלו״ז:* ${d.removed.map((id) => nameOf(v, id)).join(", ")}`);
  if (d.unclear.length) rest.push(`*לא הבנתי את הבקשה*\n${d.unclear.map((u) => `• ${nameOf(v, u.studentId)}: "${u.raw.replace(/\s+/g, " ").slice(0, 120)}"`).join("\n")}`);
  if (d.silent.length) rest.push(`*לא שלחו בקשה:* ${d.silent.map((id) => nameOf(v, id)).join(", ")}`);
  if (d.skipping.length) rest.push(`*ביקשו בלי שיעור השבוע:* ${d.skipping.map((id) => nameOf(v, id)).join(", ")}`);
  parts.push(...rest);
  // Join the parts into as few messages as fit, never cutting a day in the middle unless the day alone is too long.
  const msgs: string[] = [];
  for (const p of parts.flatMap((x) => chunk(x, 3500))) {
    if (msgs.length && msgs.at(-1)!.length + p.length + 2 <= 3500) msgs[msgs.length - 1] += `\n\n${p}`;
    else msgs.push(p);
  }
  return msgs;
}
function chunk(s: string, n: number): string[] {
  if (s.length <= n) return [s];
  const out = [""];
  for (const line of s.split("\n")) { if (out.at(-1)!.length + line.length + 1 > n) out.push(""); out[out.length - 1] += (out.at(-1) ? "\n" : "") + line; }
  return out;
}

/** "למה נועם ב-10?" / "למה דנה לא בפנים?" */
export function explain(v: View, d: Draft, id: string): string {
  const name = nameOf(v, id);
  const r = v.input.requests.find((x) => x.id === id);
  const p = v.people.get(id);
  if (d.silent.includes(id)) return `לא הגיעה בקשה מ${name}, אז לא שיבצתי.`;
  if (d.skipping.includes(id)) return `התקבלה מ${name} הודעה שלא צריך שיעור בשבוע הזה.`;
  const u = d.unclear.find((x) => x.studentId === id);
  if (u) return `לא הבנתי מה ביקשו ממני, אז לא ניחשתי. זו ההודעה של ${name}:\n"${u.raw.slice(0, 300)}"`;
  if (!r || !p) return `${name} לא בלו״ז הזה.`;
  const mine = d.placements.filter((x) => x.studentId === id);
  const lines = [`*${name}*`];
  if (p.wish?.kind === "times") lines.push(`הבקשה: ${wishLine(p.wish)}${p.wish.prefer ? `. הכי נוח: ${describeDays(p.wish.prefer).join("; ")}` : ""}`);
  for (const x of mine) lines.push(`שובץ ל${DAY[x.day]} ${hm(x.start)}: ${reasonFor(v, x)}.`);
  const why = priorities(v, r);
  const pts = weigh(v.input, r).points;
  if (why.length && !mine.some((x) => reasonFor(v, x) === why.join(", "))) lines.push(`מה השפיע על העדיפות: ${why.join(", ")}.`);
  if (d.removed.includes(id)) lines.push("הוצאת מהלו״ז.");
  const l = d.leftOut.find((x) => x.studentId === id);
  if (l && !d.removed.includes(id)) {
    lines.push(outText(v, l));
    if (l.code === "full" && l.holders?.length && !mine.length) {
      const who = l.holders.map((h) => {
        const hr = v.input.requests.find((x) => x.id === h);
        if (!hr || d.placements.some((x) => x.studentId === h && x.how === "pinned")) return `${v.people.has(h) ? nameOf(v, h) : "שיעור קבוע"} (נקבע ידנית)`;
        if (!d.placements.some((x) => x.studentId === h)) return `${nameOf(v, h)} (כבר קבוע)`;
        const hp = priorities(v, hr);
        return `${nameOf(v, h)} (${hp.length ? hp.join(", ") : "לפי הבקשה"})`;
      });
      lines.push(`מי בזמנים האלה: ${who.join("; ")}.`);
      const same = l.holders.map((h) => v.input.requests.find((x) => x.id === h)).filter((x): x is PlanRequest => !!x && weigh(v.input, x).points === pts);
      if (same.length && !r.last) lines.push("כשהעדיפות שווה, קודם מי שקיבל פחות שיעורים בחודש האחרון, ואחריו מי ששלח בקשה קודם.");
    }
  }
  return lines.join("\n");
}

// ---------- changing the draft ----------
export type Edit =
  | { do: "move"; id: string; day: number; start: number | null }
  | { do: "add"; id: string; day: number; start: number | null }
  | { do: "swap"; id: string; other: string }
  | { do: "remove"; id: string };
export type Edited = { ok: true; draft: Draft; notes: string[] } | { ok: false; message: string; options?: { day: number; start: number }[] };

const SOFT: Record<string, string> = { request: "זה לא בתוך מה שהתלמיד ביקש", hours: "זה מחוץ לשעות העבודה שלך", travel: "אין מספיק זמן נסיעה מהשיעור הצמוד", break: "אין הפסקה לפי ההגדרה שלך", perday: "זה כבר שיעור שני באותו יום" };
function clash(v: View, ps: Problem[]): string | null {
  const o = ps.find((p) => p.code === "overlap");
  if (o) return v.people.has(o.with ?? "") ? `השעה תפוסה: ${nameOf(v, o.with!)}` : `השעה תפוסה${o.with ? `: ${o.with}` : ""}`;
  return ps.find((p) => p.code === "day" || p.code === "excluded")?.text ?? null;
}

/** Applies one change the instructor asked for. His word beats wishes, hours and travel (and he is told); never an overlap or a student who may not drive. */
export function edit(v: View, d: Draft, e: Edit): Edited {
  const r = v.input.requests.find((x) => x.id === e.id) ?? bare(v, e.id);
  const name = nameOf(v, e.id);
  const without = (id: string, one?: Placement) => d.placements.filter((p) => p.studentId !== id || (one && p !== one));
  const finish = (placements: Placement[], notes: string[], removed = d.removed.filter((x) => x !== e.id)): Edited => {
    const sorted = [...placements].sort((a, b) => a.day - b.day || a.start - b.start);
    const draft: Draft = { ...d, placements: sorted, removed, silent: d.silent.filter((x) => !sorted.some((p) => p.studentId === x)), unclear: d.unclear.filter((x) => !sorted.some((p) => p.studentId === x.studentId)), skipping: d.skipping.filter((x) => !sorted.some((p) => p.studentId === x)), leftOut: [] };
    draft.leftOut = leftAfter(v, draft);
    return { ok: true, draft, notes };
  };
  if (e.do === "remove") {
    if (!d.placements.some((p) => p.studentId === e.id)) return { ok: false, message: `${name} לא בלו״ז הזה.` };
    return finish(without(e.id), [], [...d.removed, e.id]);
  }
  if (e.do === "swap") {
    const a = d.placements.find((p) => p.studentId === e.id), z = d.placements.find((p) => p.studentId === e.other);
    if (!a || !z) return { ok: false, message: `${nameOf(v, a ? e.other : e.id)} לא בלו״ז הזה, אז אין מה להחליף.` };
    const rz = v.input.requests.find((x) => x.id === e.other) ?? bare(v, e.other);
    const rest = d.placements.filter((p) => p !== a && p !== z);
    const na: Placement = { ...a, day: z.day, start: z.start, end: z.start + (a.end - a.start), how: "pinned" };
    const nz: Placement = { ...z, day: a.day, start: a.start, end: a.start + (z.end - z.start), how: "pinned" };
    const pa = problemsAt(v.input, [...rest, nz], r, na.day, na.start, na.end - na.start), pz = problemsAt(v.input, [...rest, na], rz, nz.day, nz.start, nz.end - nz.start);
    const bad = clash(v, pa) ?? clash(v, pz);
    if (bad) return { ok: false, message: `ההחלפה לא נכנסת, כי השיעורים באורך שונה. ${bad}.` };
    return finish([...rest, na, nz], [...soft(name, pa), ...soft(nameOf(v, e.other), pz)]);
  }
  const mine = d.placements.filter((p) => p.studentId === e.id);
  const from = e.do === "move" ? (mine.length > 1 ? mine.find((p) => p.day === e.day) ?? mine[0] : mine[0]) : undefined;
  if (e.do === "add" && mine.some((p) => p.day === e.day && (e.start === null || p.start === e.start))) return { ok: false, message: `${name} כבר בלו״ז ב${DAY[e.day]}.` };
  const rest = d.placements.filter((p) => p !== from);
  const minutes = from ? from.end - from.start : r.minutes;
  let start = e.start;
  const anyTime: PlanRequest = { ...r, minutes, allow: { [e.day]: [{ from: 0, to: 1440 }] }, prefer: { [e.day]: r.allow[e.day] ?? [] } };
  if (start === null) {
    // Only a day was named: an hour that fits the student's request if there is one, or any free hour that day.
    const o = optionsFor(v.input, rest, anyTime, 1)[0];
    if (!o) return { ok: false, message: `ב${DAY[e.day]} אין מקום פנוי ל-${minutes} דק׳.` };
    start = o.start;
  }
  const ps = problemsAt(v.input, rest, r, e.day, start, minutes);
  const bad = clash(v, ps);
  if (bad) return { ok: false, message: `אי אפשר לשים את ${name} ב${DAY[e.day]} ${hm(start)}. ${bad}.`, options: ps.some((p) => p.code === "overlap") ? optionsFor(v.input, rest, anyTime, 3) : [] };
  if (start + minutes > 1440) return { ok: false, message: "השיעור לא יכול לגלוש ליום הבא." };
  return finish([...rest, { studentId: e.id, day: e.day, start, end: start + minutes, how: "pinned", ...(rest.some((p) => p.studentId === e.id) ? { second: true } : {}) }], soft(name, ps, Object.keys(r.allow).length > 0));
}
const soft = (name: string, ps: Problem[], asked = true) => [...new Set(ps.map((p) => (p.code === "request" && !asked ? "לא הגיעה בקשה, אז כדאי לוודא שהשעה מתאימה" : SOFT[p.code])).filter(Boolean))].map((t) => `${name}: ${t}`);
/** A student with no request, put in by the instructor himself. */
export function bare(v: View, id: string): PlanRequest {
  const p = v.people.get(id);
  return { id, name: nameOf(v, id), allow: {}, prefer: null, count: 1, minutes: p?.minutes ?? 40, place: p?.place ?? "", order: 1e9, blockedDays: p?.blockedDays, excluded: p?.excluded };
}

/** Who is still out after a change, and whether there is now room for them. */
function leftAfter(v: View, d: Draft): LeftOut[] {
  const full = plan({ ...v.input, requests: v.input.requests.filter((r) => !d.removed.includes(r.id)).map((r) => ({ ...r, count: Math.max(r.count, d.placements.filter((p) => p.studentId === r.id).length) })) }, { pinned: d.placements, effort: 0 });
  // plan() filled what it could; for the draft as it stands those students are still out
  const added = full.placements.filter((p) => p.how !== "pinned");
  const ids = [...new Set(added.map((p) => p.studentId))];
  return [...full.leftOut.filter((l) => !ids.includes(l.studentId)), ...ids.map((id) => ({ studentId: id, missing: added.filter((p) => p.studentId === id).length, code: "room" as const }))];
}

/** A new arrangement that keeps everything the instructor set by hand. */
export function rearrange(v: View, d: Draft, keepAll = false): Draft {
  const pinned = d.placements.filter((p) => keepAll || p.how === "pinned");
  const input = { ...v.input, requests: v.input.requests.filter((r) => !d.removed.includes(r.id)) };
  const p = plan(input, { pinned });
  // With keepAll the kept lessons keep their own reasons, not "the instructor's change".
  const how = new Map(d.placements.map((x) => [`${x.studentId}|${x.day}|${x.start}`, x.how]));
  return { ...d, ...p, placements: p.placements.map((x) => ({ ...x, how: how.get(`${x.studentId}|${x.day}|${x.start}`) ?? x.how })) };
}
