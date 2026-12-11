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

/** People a customer may bring along. Plural ones count as several people ("ולשני הילדים", "ההורים שלי"). */
const KIN_ONE = ["בן", "בת", "ילד", "ילדה", "אבא", "אמא", "אח", "אחות", "חבר", "חברה", "בעלי", "אשתי", "בןהזוג", "בתהזוג", "שותף", "שותפה", "סבא", "סבתא", "אחיין", "אחיינית", "נכד", "נכדה"];
const KIN_MANY: Record<string, number | null> = { ילדים: null, בנים: null, בנות: null, ילדות: null, חברים: null, חברות: null, אחים: null, אחיות: null, נכדים: null, הורים: 2, תאומים: 2, תאומות: 2 };
const NUM_WORD: Record<string, number> = {
  אחד: 1, אחת: 1, שניים: 2, שתיים: 2, שני: 2, שתי: 2, שלושה: 3, שלוש: 3, שלושת: 3, ארבעה: 4, ארבע: 4, ארבעת: 4,
  חמישה: 5, חמש: 5, חמשת: 5, שישה: 6, שש: 6, ששת: 6, שבעה: 7, שבע: 7, שבעת: 7, שמונה: 8, שמונת: 8, תשעה: 9, עשרה: 10,
};
/** "3", "שלושה", "ארבע": a number of people, or undefined */
export function parseCount(text: string): number | undefined {
  const t = clean(text).replace(/^(אנחנו|אנו|יש|ל|ל-)\s*/, "").replace(/\s*(אנשים|איש|נפשות|תורים)$/, "");
  if (/^\d{1,2}$/.test(t)) return +t;
  return NUM_WORD[t.replace(/^ל/, "")];
}
const MANY_WORDS = Object.keys(NUM_WORD).filter((k) => NUM_WORD[k] >= 2).join("|");
/** "לשלושתנו", "ל-3 אנשים", "4 תורים", "אנחנו חמישה": how many people, said as a number */
const COLLECTIVE: Record<string, number> = { שנינו: 2, שתינו: 2, שניהם: 2, שתיהן: 2, שניכם: 2, שלושתנו: 3, שלושתם: 3, שלושתכן: 3, שלושתכם: 3, ארבעתנו: 4, ארבעתם: 4, חמשתנו: 5, ששתנו: 6 };
const COUNT_RE = new RegExp(`(?:^|\\s)(?:ל|ל-|לכל |גם )?(?:ה)?(${Object.keys(COLLECTIVE).join("|")})(?=\\s|$)|(?:^|\\s)(?:ל-?|בשביל )?(\\d{1,2}|${MANY_WORDS}) (?:אנשים|איש|נפשות|תורים|בנאדם|חברים)(?=\\s|$)|(?:^|\\s)אנחנו (\\d{1,2}|${MANY_WORDS})(?=\\s|$)|(?:^|\\s)ל(שניים|שלושה|ארבעה|חמישה|שישה)(?=\\s|$)`);
/** "לכל המשפחה", "לכולנו": a group, but not how many */
const GROUP_RE = /לכל המשפחה|לכולנו|לכולם|למשפחה|לכל החבר(ה|ים)|תורים לכולנו/;
/** "רק לי", "רק תור אחד": back to one appointment; "בלי הבן": one person less */
export const ONE_RE = /רק (לי|אחד|אחת|תור אחד|בשבילי)|תור אחד בלבד|רק אני/;
const LESS_RE = new RegExp(`(^|\\s)בלי (ה)?(${KIN_ONE.join("|")})(?=\\s|$)`);
/** "ולבן שלי צבע", "לתור השני": the relative a service is said for ("" for "the second one"), or undefined */
export function FOR_OTHER(t: string): string | undefined {
  const m = t.replace(/בן הזוג/g, "בןהזוג").replace(/בת הזוג/g, "בתהזוג").match(new RegExp(`(?:^|\\s)(?:ו|וגם |גם )?ל(?:ה)?(${KIN_ONE.join("|")})(?=\\s|$)`));
  if (m) return whoOf(m[1], 1);
  return /לתור השני|בתור השני/.test(t) ? "" : undefined;
}

/**
 * "תספורת לכולם ולבן שלי צבע": two services, one for everyone and one for a single person.
 * Returns which service is everyone's and who gets the other one, or undefined.
 */
export function forAllAndOne(text: string, list: { id: string }[]): { all: string; one: string; who: string } | undefined {
  if (list.length !== 2) return undefined;
  const t = clean(text);
  const who = FOR_OTHER(t);
  const allAt = t.search(/(^|\s)(ל|ו|ול)?(כולם|כולנו|שאר|כל השאר|כל השאר)(?=\s|$)/);
  if (!who || allAt < 0) return undefined;
  const whoAt = t.search(new RegExp(`(^|\\s)(?:ו|וגם |גם )?ל(?:ה)?(${KIN_ONE.join("|")})(?=\\s|$)`));
  return allAt < whoAt ? { all: list[0].id, one: list[1].id, who } : { all: list[1].id, one: list[0].id, who };
}

/** How the bot says a relative back: "בעלי" -> "בעלך", "בן" -> "הבן שלך", 2 + "ילדים" -> "שני הילדים שלך". */
function whoOf(k: string, count: number | null) {
  if (k === "בעלי") return "בעלך";
  if (k === "אשתי") return "אשתך";
  if (k === "בןהזוג") return "בן הזוג שלך";
  if (k === "בתהזוג") return "בת הזוג שלך";
  if (/^(אבא|אמא|סבא|סבתא)$/.test(k)) return `${k} שלך`;
  if (k in KIN_MANY) return `${count && count > 1 && KIN_MANY[k] == null ? `${["", "", "שני", "שלושת", "ארבעת", "חמשת"][count] ?? count} ` : ""}ה${k} שלך`;
  return `ה${k} שלך`;
}

/**
 * Who a booking is for: "לי ולבן שלי" (2), "אני, אשתי והילדים" (a group, how many unknown: ask), "לשלושתנו" (3),
 * "גם לבת שלי" (one more than now), "לבן שלי ולבת שלי" (2, not the writer), "תספורת לבן שלי" (one person).
 */
export type Party = { n?: number; add?: number; ask?: number; whos: string[]; notMe?: boolean };
export function readParty(text: string): Party {
  const t = clean(text).replace(/בן הזוג/g, "בןהזוג").replace(/בת הזוג/g, "בתהזוג");
  const toks = t.split(" ");
  const kinWord = `(?:${[...KIN_ONE, ...Object.keys(KIN_MANY)].join("|")})`;
  const me = /(^|\s)(גם |וגם |ו)?(ב)?לי(\s|$)|בשבילי|(^|\s)(יחד|ביחד) עם (ה)?\S+ שלי/.test(t)
    || new RegExp(`(^|\\s)אני\\s*(,\\s*|\\sו)(ל)?(ה)?(\\S+ )?${kinWord}`).test(text.replace(/בן הזוג/g, "בןהזוג").replace(/בת הזוג/g, "בתהזוג"));
  const kin: { who: string; count: number | null; and: boolean; gam: boolean }[] = [];
  for (let i = 0; i < toks.length; i++) {
    const m = toks[i].match(/^(ו?)(ל?)(.+)$/); // "ולבן", "והילדים", "לבעלי", "להורים"
    if (!m) continue;
    const isKin = (x: string) => KIN_ONE.includes(x) || x in KIN_MANY;
    const base = isKin(m[3]) ? m[3] : m[3].startsWith("ה") ? m[3].slice(1) : m[3];
    const one = KIN_ONE.includes(base), many = base in KIN_MANY;
    if (!one && !many) continue;
    const before = toks[i - 1] ?? "";
    const num = NUM_WORD[before.replace(/^ו?ל?/, "")] ?? (/^\d$/.test(before) ? +before : undefined);
    const lead = toks[i - (num ? 2 : 1)] ?? ""; // the word before the relative (and its number)
    const mine = /^(שלי|שלנו)$/.test(toks[i + 1] ?? "") || base === "בעלי" || base === "אשתי";
    const gam = lead === "גם" || lead === "וגם";
    const and = !!m[1] || (!!num && before.startsWith("ו")) || /^(וגם|עם|ועם)$/.test(lead) || (mine && /^(גם|איתי)$/.test(toks[i + 2] ?? ""));
    // "בן" or "בת" alone may be a name ("דני ובן"); a relative is someone's, or comes after "ל"/"ו"/"גם"/a number
    if (!mine && !m[2] && !gam && !num && !(and && many)) continue;
    const count = one ? 1 : num ?? KIN_MANY[base];
    kin.push({ who: whoOf(base, count), count, and, gam });
  }
  const out: Party = { whos: kin.map((k) => k.who) };
  const c = clean(text).match(COUNT_RE);
  if (c) {
    const w = c[2] ?? c[3] ?? c[4];
    const n = c[1] ? COLLECTIVE[c[1]] : NUM_WORD[w] ?? +w;
    if (n >= 2) { out.n = n; return out; }
  }
  if (GROUP_RE.test(t)) { out.ask = 2; return out; }
  if (/שני תורים|2 תורים|תור זוגי|תורים צמודים|תורים ברצף|for (the )?two of us|for two/.test(t)) { out.n = 2; return out; }
  if (!kin.length) return out;
  const others = kin.reduce((s, k) => s + (k.count ?? 2), 0); // "הילדים": two at least
  const unknown = kin.some((k) => k.count == null);
  if (me && (kin.some((k) => k.and || k.gam) || /(^|\s)(ב)?לי ו/.test(t))) {
    if (unknown) out.ask = 1 + others; else out.n = 1 + others;
  } else if (kin.every((k) => k.gam || k.and) && kin.some((k) => k.gam)) {
    out.add = others; // "גם לבת שלי": one more than they asked for so far
    if (unknown) out.ask = others + 1;
  } else if (others >= 2) {
    if (unknown) out.ask = others; else out.n = others;
    out.notMe = true;
  }
  return out;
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
  /**
   * Booking for a group, one appointment each: how many people (n), how many more than now (add), a group of
   * unknown size (ask: at least this many), back to one (one), one less (less), who the others are (whos),
   * the services each one wants in order (serviceIds), and booking for others only (notMe)
   */
  n?: number; add?: number; ask?: number; one?: boolean; less?: boolean; whos?: string[]; serviceIds?: string[]; notMe?: boolean;
  /** "ולבן שלי צבע": a service said for one of the others (who, or "" when it does not say) */ forOther?: string;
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
  const p = readParty(text);
  if (p.n) w.n = p.n;
  if (p.add) w.add = p.add;
  if (p.ask) w.ask = p.ask;
  if (p.notMe) w.notMe = true;
  if (p.whos.length && (p.n || p.add || p.ask)) w.whos = p.whos;
  if (p.n || p.add || p.ask) {
    const list = matchServices(text, services);
    if (list.length >= 2) { w.serviceId = list[0].id; w.serviceIds = list.map((x) => x.id); }
  } else if (ONE_RE.test(t)) w.one = true;
  else if (LESS_RE.test(t)) w.less = true;
  // "ולבן שלי צבע": one service, said about someone else
  if (w.serviceId && !w.serviceIds && !w.n && !w.ask) {
    const fo = FOR_OTHER(t);
    if (fo !== undefined) w.forOther = fo;
  }
  if (SOONEST_RE.test(t)) { w.soon = true; if (/עכשיו|כרגע|(^|\s)now($|\s)/i.test(t) && !w.date) w.date = now.toISODate()!; }
  else if (LATER_RE.test(t)) w.later = true;
  else if (EARLIER_RE.test(t)) w.earlier = true;
  return w;
}

/** A sentence that changes who the booking is for */
export const party = (w: Wish) => !!(w.n || w.add || w.ask);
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
