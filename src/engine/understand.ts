import type { DateTime } from "luxon";
import type { Service } from "@/db/schema";
import { hourWordsToDigits, parseDay, parseTime, parseWeek } from "@/lib/time";

/**
 * Static understanding of free text in the booking flow: what a receptionist picks up from one sentence
 * ("תספורת מחר בצהריים", "הכי קרוב שאפשר", "משהו יותר מאוחר"). The AI fills the gaps; this works without it.
 */

/** Parts of the day for a salon or a clinic. Ranges are [from, to) in "HH:mm". */
export const PARTS = {
  morning: ["00:00", "12:00"],
  noon: ["12:00", "15:00"],
  afternoon: ["14:00", "18:00"],
  evening: ["17:00", "24:00"],
} as const;
export type Part = keyof typeof PARTS;
export const PART_HE: Record<Part, string> = { morning: "בבוקר", noon: "בצהריים", afternoon: "אחר הצהריים", evening: "בערב" };
export const isPart = (v: unknown): v is Part => typeof v === "string" && v in PARTS;

const clean = (t: string) => t.replace(/[״"׳'`]/g, "").replace(/[!?.,;:()]/g, " ").replace(/\s+/g, " ").trim();

export function parsePart(text: string): Part | null {
  const t = clean(text).replace(/בוקר טוב|ערב טוב|צהריים טובים/g, "");
  if (/אחהצ|אחר הצהריים|אחרי הצהריים|אחר הצהרים|אחרי הצהרים/.test(t)) return "afternoon";
  if (/צהריים|צהרים|(^|\s)noon|lunch/i.test(t)) return "noon";
  if (/בוקר|morning/i.test(t)) return "morning";
  if (/ערב|evening|tonight/i.test(t)) return "evening";
  return null;
}

export const SOONEST_RE = /הכי (קרוב|מוקדם|מהר)|עכשיו|כרגע|בהקדם האפשרי|soonest|earliest|(^|\s)now($|\s)|כמה שיותר (מהר|מוקדם|קרוב)|מה שיותר (מוקדם|קרוב)|הקרוב ביותר|המוקדם ביותר|בהקדם|asap|דחוף|מתי שיש|מה שיש הכי/i;
export const LATER_RE = /(יותר )?מאוחר(ת)? יותר|יותר מאוחר|משהו מאוחר/;
export const EARLIER_RE = /(יותר )?מוקדם יותר|יותר מוקדם|משהו מוקדם/;
export const MORE_RE = /^(עוד|משהו אחר)$|(^|\s)(עוד (שעות|אפשרויות)|מה עוד( יש)?|שעות אחרות|כל השעות|אפשרויות אחרות|שעה אחרת)($|\s)/;
export const OTHER_DAY_RE = /יום אחר|תאריך אחר|ביום אחר|לא (מתאים|מסתדר|יכול|יכולה|טוב) (לי )?(ב?היום|ב?יום הזה|ב?תאריך הזה)/;
export const PRICE_RE = /כמה\s+(\S+\s+)?(עולה|עולים|יוצא|זה|המחיר)|כמה זה|מה המחיר|מחיר|עלות|kama ole/i;
export const BOOK_RE = /תור|לקבוע|לקבע|להזמין|להסתפר|לבוא|להגיע|פנוי|פנויה|יש מקום|יש (לכם |לך )?משהו|מה יש|book|appointment|available/i;
/** "אפשר להזיז את התור", "לדחות", "להקדים": moving a booked appointment */
export const MOVE_RE = /להזיז|לשנות (את )?(ה)?תור|להעביר (את )?(ה)?תור|לדחות (את )?(ה)?תור|להקדים (את )?(ה)?תור|הזזת (ה)?תור|לשנות מועד|reschedule/i;
export const CANCEL_RE = /לבטל|ביטול|בטל |cancel/i;
export const NO_RE = /^(לא|לא מתאים|לא מתאים לי|לא מסתדר|לא מסתדר לי|לא טוב|לא יכול|לא יכולה|אין מצב|לא נוח|לא נוח לי|זה לא מתאים|אף אחד|אף אחת|אף אחד מהם|nope|no)( לי)?( תודה)?$/i;

const PREFIX = "ובלהשמכ";
const words = (t: string) => clean(t).toLowerCase().split(" ").filter(Boolean);
/** One typo (a letter missing, extra, or swapped for another) in a word of four letters or more: "תספרת" = "תספורת". */
function near1(a: string, b: string) {
  if (a === b) return true;
  if (b.length < 4 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}
const variants = (w: string) => [w, ...(PREFIX.includes(w[0]) ? [w.slice(1)] : []), ...(PREFIX.includes(w[0]) && PREFIX.includes(w[1]) ? [w.slice(2)] : [])];
const hasWord = (ws: string[], k: string, fuzzy = false) => ws.some((w) => variants(w).some((x) => x === k || (fuzzy && near1(x, k))));

/** The service the text names: every word of the service's name appears ("תספורת וזקן" = "תספורת + זקן"). Longest name wins. */
export function matchService(text: string, services: Service[]): Service | null {
  const ws = words(text);
  let best: Service | null = null, bestLen = 0;
  for (const s of services) {
    const keys = words(s.name.replace(/[+&]/g, " ")).filter((k) => k.length >= 2 && k !== "עם");
    if (keys.length && keys.every((k) => hasWord(ws, k)) && keys.length > bestLen) { best = s; bestLen = keys.length; }
  }
  if (best) return best;
  // a typo in the name ("תספרת", "תיספורת"): only for a whole name, so "צבע" is never found in "צבעים" by accident
  for (const s of services) {
    const keys = words(s.name.replace(/[+&]/g, " ")).filter((k) => k.length >= 2 && k !== "עם");
    if (keys.length && keys.every((k) => hasWord(ws, k, true)) && keys.length > bestLen) { best = s; bestLen = keys.length; }
  }
  if (best) return best;
  const t = clean(text).toLowerCase();
  return t.length >= 2 ? services.find((s) => clean(s.name).toLowerCase() === t) ?? null : null;
}

/** People a customer may bring along, as written after "ל"/"ו": the second appointment is for them. */
const KIN = "בן|בת|ילד|ילדה|ילדים|אבא|אמא|אח|אחות|חבר|חברה|בעלי|אשתי|בן הזוג|בת הזוג|שותף|שותפה|סבא|סבתא";
/** "לי ולבן שלי", "לשנינו", "אני והחבר שלי", "שני תורים": one booking for two people, back to back. */
export const TWO_RE = new RegExp(`(^|\\s)(ב|ש)?לי ו(גם )?ל(?!א(\\s|$))|לשנינו|לשתינו|לשניים|לשניהם|לשתיהן|לשני אנשים|לשתי אנשים|שני תורים|2 תורים|תור זוגי|תורים צמודים|תורים ברצף|גם ל(ה)?(${KIN})(?=\\s|$)|אני ו(ה)?(${KIN})(?=\\s|$)|(יחד|ביחד) עם (ה)?(${KIN})(?=\\s|$)|(^|\\s)(ה)?(${KIN}) שלי (גם|איתי)|for (the )?two of us|for two`);
/** "ולבן שלי צבע", "לשני זה תספורת": said about the second person's appointment */
export const FOR_OTHER_RE = new RegExp(`(^|\\s)(ו|גם )?ל(ה)?(${KIN})(?=\\s|$)|לתור השני|בתור השני`);
/** Three people or more: the bot books up to two back-to-back appointments */
export const MANY_RE = /לשלושה|לשלושתנו|לשלושתם|לכולנו|לכל המשפחה|שלושה תורים|3 תורים|ארבעה תורים|4 תורים|לארבעה|ולשני הילדים|ולשלושת|ולשתי הבנות|ולשני הבנים/;
/** "רק לי", "רק תור אחד": back to one appointment */
export const ONE_RE = /רק (לי|אחד|אחת|תור אחד|בשבילי)|תור אחד בלבד|בלי (ה)?(בן|בת|ילד|ילדה|חבר|חברה|בעלי|אשתי)/;
/** What the second person is, as the bot says it back: "הבן שלך", "בעלך". */
export function readWho(text: string): string | undefined {
  const m = clean(text).match(new RegExp(`(?:^|\\s)(?:וגם |ו|גם |עם |אני ו)(?:ל)?(?:ה)?(${KIN})(?=\\s|$)`));
  const m2 = m ?? clean(text).match(new RegExp(`(?:^|\\s)(?:ה)?(${KIN}) שלי`));
  if (!m2) return undefined;
  const k = m2[1];
  if (k === "בעלי") return "בעלך";
  if (k === "אשתי") return "אשתך";
  if (k === "ילדים") return undefined;
  if (/^(אבא|אמא|סבא|סבתא)$/.test(k)) return `${k} שלך`;
  return `ה${k} שלך`;
}

/** Every service the text names, in the order they are written: "לי תספורת ולבן שלי צבע". */
export function matchServices(text: string, services: Service[]): Service[] {
  const ws = words(text);
  const found: { s: Service; keys: string[]; at: number }[] = [];
  for (const s of services) {
    const keys = words(s.name.replace(/[+&]/g, " ")).filter((k) => k.length >= 2 && k !== "עם");
    if (!keys.length || !keys.every((k) => hasWord(ws, k))) continue;
    const pos = keys.map((k) => ws.findIndex((w) => variants(w).includes(k)));
    found.push({ s, keys, at: Math.max(...pos) });
  }
  const count = (k: string) => ws.filter((w) => variants(w).includes(k)).length;
  // "תספורת + זקן" also contains "תספורת": the short one counts only when its words are written again
  const kept = found.filter((f) => !found.some((g) => g !== f && g.keys.length > f.keys.length && f.keys.every((k) => g.keys.includes(k)) && f.keys.some((k) => count(k) < 2)));
  return kept.sort((a, b) => a.at - b.at).map((f) => f.s);
}

export type Wish = {
  serviceId?: string; date?: string; time?: string; part?: Part; soon?: boolean; after?: string; before?: string;
  /** "בסביבות 11": close to this time, not exactly */ approx?: boolean;
  /** "שבוע הבא": the first day of that week */ week?: string;
  later?: boolean; earlier?: boolean;
  /** booking for two people back to back; who the second one is; a second service when each wants another */
  two?: boolean; one?: boolean; many?: boolean; who?: string; serviceId2?: string;
  /** "ולבן שלי צבע": a service said for the second person */ forOther?: boolean;
};

/**
 * Everything a sentence says about the appointment it wants. A bare number is a time only where the bot just
 * asked for a time (bareNumber), so "1" in a list of days is never read as 13:00.
 */
export function readWish(text: string, services: Service[], now: DateTime, bareNumber = false): Wish {
  const w: Wish = {};
  const t = clean(text);
  const svc = matchService(text, services);
  if (svc) w.serviceId = svc.id;
  const date = parseDay(text, now);
  if (date) w.date = date;
  else { const week = parseWeek(t, now); if (week) w.week = week; }
  const rest = hourWordsToDigits(text.replace(/(?<![\d:])\d{1,2}[./-]\d{1,2}([./-]\d{2,4})?(?![\d:])/g, " "));
  // "בין 10 ל-12", "מ-10 עד 12"
  const range = rest.match(/(?:בין|מ)[-־ ]?(\d{1,2}(?:[:.]\d{2})?)\s*(?:ל|עד|-|ו)[-־ ]?(\d{1,2}(?:[:.]\d{2})?)/);
  if (range) {
    const a = parseTime(range[1] + (/בבוקר/.test(rest) ? " בבוקר" : "")), b = parseTime(range[2] + (/בבוקר/.test(rest) ? " בבוקר" : ""));
    if (a && b && a < b) { w.after = a; w.before = b; }
  }
  const timeLike = /\d{1,2}:\d{2}|(^|\s)(ב|בשעה|לשעה|ל|אחרי|לפני|עד|מ|סביב|בסביבות|בסביבת|באיזור|באזור|בערך ב?|at|around|after|before)[-־ ]?\d{1,2}(\s|$|[.,!?]|am|pm)|\d{1,2}\s?(בבוקר|בערב|בצהריים|אחה|וחצי|ורבע|am|pm)|רבע ל/i.test(rest)
    || (bareNumber && /^\s*\d{1,2}([:.]\d{2})?\s*(וחצי|ורבע)?\s*$/.test(rest));
  if (timeLike && !range) {
    const time = parseTime(rest);
    if (time) {
      if (/אחרי|מאוחר מ|החל מ|לא לפני|after/i.test(rest)) w.after = time;
      else if (/לפני|(^|\s)עד[-־ ]?\d|before/i.test(rest)) w.before = time;
      else {
        w.time = time;
        if (/סביב|בסביבות|בסביבת|באיזור|באזור|בערך|בערך|around|~/.test(rest)) w.approx = true;
      }
    }
  }
  const part = parsePart(text);
  if (part && !w.time && !w.after && !w.before) w.part = part;
  if (MANY_RE.test(t)) w.many = true;
  // "לי תספורת ולבן שלי צבע": me, and someone else further on in the sentence
  const meAndOther = /(^|\s)(גם )?לי(\s|$)|(^|\s)אני\s/.test(t) && new RegExp(`(^|\\s)(וגם |ו)ל(ה)?(${KIN})(?=\\s|$)`).test(t);
  if (TWO_RE.test(t) || meAndOther || w.many) {
    w.two = true;
    const who = readWho(text);
    if (who) w.who = who;
    const list = matchServices(text, services);
    if (list.length >= 2) { w.serviceId = list[0].id; w.serviceId2 = list[1].id; }
  } else if (ONE_RE.test(t)) w.one = true;
  if (w.serviceId && !w.serviceId2 && FOR_OTHER_RE.test(t)) w.forOther = true;
  if (SOONEST_RE.test(t)) { w.soon = true; if (/עכשיו|כרגע|(^|\s)now($|\s)/i.test(t) && !w.date) w.date = now.toISODate()!; }
  else if (LATER_RE.test(t)) w.later = true;
  else if (EARLIER_RE.test(t)) w.earlier = true;
  return w;
}

export const wishSaysWhen = (w: Wish) => !!(w.date || w.time || w.part || w.soon || w.after || w.before || w.week);
export const toMin = (t: string) => +t.slice(0, 2) * 60 + +t.slice(3);
/** "09:30" -> "9:30": how people write times in a sentence. */
export const say = (t: string) => t.replace(/^0(\d)/, "$1");
/** "9:00, 9:30 או 10:00" */
export function orList(times: string[]) {
  const s = times.map(say);
  return s.length <= 1 ? s.join("") : `${s.slice(0, -1).join(", ")} או ${s.at(-1)}`;
}
export function andList(times: string[]) {
  const s = times.map(say);
  return s.length <= 1 ? s.join("") : `${s.slice(0, -1).join(", ")} ו-${s.at(-1)}`;
}
export const inPart = (t: string, p: Part) => t >= PARTS[p][0] && t < PARTS[p][1];
/** The n free times closest to a wanted time (or to a part of the day), in order. */
export function nearest(slots: string[], target: string, n = 3) {
  return [...slots].sort((a, b) => Math.abs(toMin(a) - toMin(target)) - Math.abs(toMin(b) - toMin(target))).slice(0, n).sort();
}
export function durationText(min: number) {
  if (min === 30) return "חצי שעה";
  if (min === 60) return "שעה";
  if (min === 90) return "שעה וחצי";
  if (min === 120) return "שעתיים";
  if (min === 45) return "שלושת רבעי שעה";
  return `${min} דקות`;
}
