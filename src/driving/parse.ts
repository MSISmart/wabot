import { DateTime } from "luxon";
import { DAY_NAMES } from "@/lib/time";
import { hourWordsToDigits, parseDay, parseTime } from "@/lib/time";

export const norm = (s: string) => s.trim().replace(/[״"׳'`]/g, "").replace(/[!?.,;:()]/g, " ").replace(/\s+/g, " ");

/** "1,200" is one number. Without this the comma becomes a space and only "200" is read. */
const joinThousands = (s: string) => s.replace(/(?<!\d)(\d{1,3}),(\d{3})(?!\d)/g, "$1$2");
/**
 * The same for the instructor's commands, which carry times, dates and amounts: "10:30" stays a time (norm alone makes
 * it "10 30", which books 10:00), "12.2" becomes 12/2 and "1,200" stays 1200.
 */
export const normCommand = (s: string) =>
  norm(joinThousands(dotDatesToSlash(s)).replace(/(?<!\d)(\d{1,2})[:.]([0-5]\d)(?!\d)/g, "$1\u0001$2")).replace(/\u0001/g, ":");

/** Day parts the spec fixed: morning 07–12, noon 12–15, afternoon 15–18, evening 18–21. */
export const DAY_PARTS = {
  morning: ["07:00", "12:00"], noon: ["12:00", "15:00"], afternoon: ["15:00", "18:00"], evening: ["18:00", "21:00"],
} as const;
export type DayPart = keyof typeof DAY_PARTS;
export function parseDayPart(t: string): DayPart | null {
  if (/בבוקר|בוקר/.test(t)) return "morning";
  if (/אחה"?צ|אחר הצהריים|אחרי הצהריים|אחה״צ/.test(t)) return "afternoon";
  if (/בצהריים|צהריים/.test(t)) return "noon";
  if (/בערב|ערב/.test(t)) return "evening";
  return null;
}

/** "כפול" = 2 units, "שיעור וחצי" = 1.5, "משולש" = 3. Returned ×100. */
export function parseUnits(t: string): number | null {
  if (/משולש|שלושה שיעורים|3 שיעורים/.test(t)) return 300;
  if (/כפול|שני שיעורים|2 שיעורים|דאבל/.test(t)) return 200;
  if (/שיעור וחצי|אחד וחצי|1\.5/.test(t)) return 150;
  if (/שיעור (אחד|בודד|רגיל)|יחיד/.test(t)) return 100;
  return null;
}

const TIME_MINUTES = /^(00|15|20|30|40|45|50)$/;
/** "16.12" is a date and "10.20" a time: a dotted pair becomes d/m only when it reads as a date. */
export const dotDatesToSlash = (s: string) =>
  s.replace(/(?<![\d:.])(\d{1,2})\.(\d{1,2})(?:\.(\d{2,4}))?(?![\d:.])/g, (m, a: string, b: string, y?: string) =>
    y || (!TIME_MINUTES.test(b) && +b >= 1 && +b <= 12 && +a >= 1 && +a <= 31) ? `${a}/${b}${y ? `/${y}` : ""}` : m);

/**
 * The times in a message, read from its own text: norm() turns "10:20" into "10 20" (which reads as 10:00), and
 * numbers that are dates, counts or amounts ("16/12", "3 ימים", "2 שיעורים", "180 ₪") are not times.
 */
export function parseTimes(text: string): { time: string | null; after: string | null; before: string | null } {
  const t = hourWordsToDigits(dotDatesToSlash(text.replace(/[״"׳'`]/g, "")))
    .replace(/(?<![\d:])\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?(?![\d:])/g, " ")
    .replace(/\d+(?:\.\d)?\s*(?:שיעורים|שיעור|ימים|יום|שבועות|שבוע|דקות|דק|שעות|₪|שח|שקל|שקלים)/g, " ");
  const a = t.match(/(?:אחרי|מאוחר מ-?|החל מ-?)\s*(.+)/);
  const after = a ? parseTime(a[1]) : null;
  const bm = after ? null : t.match(/(?:לפני|עד)\s*(.+)/);
  const before = bm ? parseTime(bm[1]) : null;
  const time = !after && !before && /\d/.test(t) ? parseTime(t) : null;
  return { time, after, before };
}

/** A message that is only a time: "17:00", "ב-5", "בשבע וחצי בבוקר". */
export function isBareTime(text: string) {
  const t = hourWordsToDigits(text.trim().replace(/[״"׳'`]/g, "")).replace(/[!?,]/g, " ")
    .replace(/(^|\s)(בשעה|לשעה|ב-?|ל-?|בבוקר|בערב|בצהריים|בלילה|אחהצ|אחרי הצהריים|אחר הצהריים|וחצי|ורבע|בדיוק|בערך|סביבות|בסביבות|אפשר|בבקשה)(?=\s|$)/g, " ")
    .replace(/\s+/g, " ").trim();
  return /^(ב-?|ל-?)?\d{1,2}([:.]\d{2})?$/.test(t);
}

/** Days, including the relative forms people use: "עוד שבועיים", "בעוד 3 ימים", "שבוע הבא ביום שני". */
export function parseDate(text: string, now: DateTime): string | null {
  const t = norm(dotDatesToSlash(text));
  const rel = t.match(/(?:עוד|בעוד)\s*(\d+)?\s*(שבועיים|שבוע|ימים|יום)/);
  if (rel) {
    const n = rel[1] ? +rel[1] : 1;
    const days = rel[2] === "שבועיים" ? 14 : rel[2] === "שבוע" ? 7 * n : n;
    const weekday = parseDay(t.replace(rel[0], ""), now);
    if (weekday && rel[2].startsWith("שבוע")) return DateTime.fromISO(weekday, { zone: now.zone }).plus({ days: days - 7 }).toISODate();
    return now.plus({ days }).toISODate();
  }
  const d = parseDay(t, now);
  if (d && /שבוע הבא|בשבוע הבא/.test(t)) {
    // "next week Monday": the Monday of next week, not this one
    const dt = DateTime.fromISO(d, { zone: now.zone });
    const thisWeekEnd = now.startOf("day").plus({ days: 6 - (now.weekday % 7) });
    return dt <= thisWeekEnd ? dt.plus({ days: 7 }).toISODate() : d;
  }
  return d;
}

/** "14-16", "14:00-16:00", "מ-2 עד 4" → ["14:00","16:00"] */
export function parseRange(text: string): [string, string] | null {
  const m = text.match(/(\d{1,2}(?::\d{2})?)\s*(?:-|–|עד)\s*(\d{1,2}(?::\d{2})?)/);
  if (!m) return null;
  const a = parseTime(m[1]), b = parseTime(m[2]);
  if (!a || !b) return null;
  return a < b ? [a, b] : null;
}

export function parseAmount(text: string): number | null {
  const m = norm(joinThousands(text)).match(/(\d{2,6})/);
  return m ? +m[1] : null;
}

export const METHODS: [RegExp, string][] = [
  [/ביט|bit/i, "ביט"], [/פייבוקס|paybox/i, "פייבוקס"], [/מזומן|קאש|cash/i, "מזומן"],
  [/העברה|העברה בנקאית|בנק/, "העברה בנקאית"], [/אשראי|כרטיס/, "אשראי"], [/צ'?ק|שיק/, "צ׳ק"],
];
export const parseMethod = (t: string) => METHODS.find(([re]) => re.test(t))?.[1] ?? "";

// ---------- fuzzy names ----------
function lev(a: string, b: string) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  }
  return dp[a.length][b.length];
}
// Final letters and common spelling variants should not break a match: "דני"/"דניי", "כהן"/"כוהן".
const fold = (s: string) => norm(s).replace(/ך/g, "כ").replace(/ם/g, "מ").replace(/ן/g, "נ").replace(/ף/g, "פ").replace(/ץ/g, "צ").replace(/וו/g, "ו").replace(/יי/g, "י");
const tokenScore = (q: string, n: string) => {
  if (!q || !n) return 0;
  if (q === n) return 3;
  if (n.startsWith(q) && q.length >= 2) return 2;
  const d = lev(q, n);
  return q.length >= 3 && d <= 1 ? 2 : q.length >= 5 && d <= 2 ? 1 : 0;
};

/**
 * Finds people by a name typed casually. The same function serves approve, reject, payments, cancel…
 * so a name that works for one command works for all of them.
 */
export function matchByName<T extends { firstName: string; lastName: string }>(query: string, people: T[]) {
  const q = fold(query).split(" ").filter(Boolean);
  if (!q.length) return [];
  const scored = people.map((p) => {
    const first = fold(p.firstName), last = fold(p.lastName);
    let score = 0;
    if (q.length === 1) score = Math.max(tokenScore(q[0], first) * 2, tokenScore(q[0], last) * 2 - 1);
    else {
      // Two words must both match (first + last, either order), so "שירה 23/11" never reads the date as a surname.
      const rest = q.slice(1).join(" ");
      const a1 = tokenScore(q[0], first), a2 = tokenScore(rest, last);
      const b1 = tokenScore(q[0], last), b2 = tokenScore(rest, first);
      score = Math.max(a1 && a2 ? a1 + a2 : 0, b1 && b2 ? b1 + b2 : 0) * 2;
    }
    return { p, score };
  }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score);
  if (!scored.length) return [];
  const best = scored[0].score;
  return scored.filter((x) => x.score === best).map((x) => x.p);
}

export const DAY_WORD = (iso: string, tz: string) => {
  const d = DateTime.fromISO(iso, { zone: tz });
  return `יום ${DAY_NAMES[d.weekday % 7]} ${d.toFormat("d/M")}`;
};
