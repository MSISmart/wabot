import type { DateTime } from "luxon";
import type { Service } from "@/db/schema";
import { parseDay, parseTime } from "@/lib/time";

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
  if (/צהריים|צהרים/.test(t)) return "noon";
  if (/בוקר/.test(t)) return "morning";
  if (/ערב/.test(t)) return "evening";
  return null;
}

export const SOONEST_RE = /הכי (קרוב|מוקדם|מהר)|כמה שיותר (מהר|מוקדם|קרוב)|מה שיותר (מוקדם|קרוב)|הקרוב ביותר|המוקדם ביותר|בהקדם|asap|דחוף|מתי שיש|מה שיש הכי/i;
export const LATER_RE = /(יותר )?מאוחר(ת)? יותר|יותר מאוחר|משהו מאוחר/;
export const EARLIER_RE = /(יותר )?מוקדם יותר|יותר מוקדם|משהו מוקדם/;
export const MORE_RE = /^(עוד|משהו אחר)$|(^|\s)(עוד (שעות|אפשרויות)|מה עוד( יש)?|שעות אחרות|כל השעות|אפשרויות אחרות|שעה אחרת)($|\s)/;
export const OTHER_DAY_RE = /יום אחר|תאריך אחר|ביום אחר|לא (מתאים|מסתדר|יכול|יכולה|טוב) (לי )?(ב?היום|ב?יום הזה|ב?תאריך הזה)/;
export const PRICE_RE = /כמה\s+(\S+\s+)?(עולה|עולים|יוצא|זה|המחיר)|כמה זה|מה המחיר|מחיר|עלות|kama ole/i;
export const BOOK_RE = /תור|לקבוע|לקבע|להזמין|להסתפר|לבוא|להגיע|פנוי|פנויה|יש מקום/;

const PREFIX = "ובלהשמכ";
const words = (t: string) => clean(t).toLowerCase().split(" ").filter(Boolean);
const hasWord = (ws: string[], k: string) => ws.some((w) => w === k || (w.length > k.length && PREFIX.includes(w[0]) && w.slice(1) === k) || (w.length > k.length + 1 && PREFIX.includes(w[0]) && PREFIX.includes(w[1]) && w.slice(2) === k));

/** The service the text names: every word of the service's name appears ("תספורת וזקן" = "תספורת + זקן"). Longest name wins. */
export function matchService(text: string, services: Service[]): Service | null {
  const ws = words(text);
  let best: Service | null = null, bestLen = 0;
  for (const s of services) {
    const keys = words(s.name.replace(/[+&]/g, " ")).filter((k) => k.length >= 2 && k !== "עם");
    if (keys.length && keys.every((k) => hasWord(ws, k)) && keys.length > bestLen) { best = s; bestLen = keys.length; }
  }
  if (best) return best;
  const t = clean(text).toLowerCase();
  return t.length >= 2 ? services.find((s) => clean(s.name).toLowerCase() === t) ?? null : null;
}

export type Wish = { serviceId?: string; date?: string; time?: string; part?: Part; soon?: boolean; after?: string; later?: boolean; earlier?: boolean };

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
  const rest = text.replace(/\d{1,2}[./-]\d{1,2}([./-]\d{2,4})?/g, " ");
  const timeLike = /\d{1,2}:\d{2}|(^|\s)(ב|בשעה|לשעה|ל|אחרי|מ)[-־ ]?\d{1,2}(\s|$|[.,!?])|\d{1,2}\s?(בבוקר|בערב|בצהריים|אחה)/.test(rest)
    || (bareNumber && /^\s*\d{1,2}([:.]\d{2})?\s*(וחצי|ורבע)?\s*$/.test(rest));
  if (timeLike) {
    const time = parseTime(rest);
    if (time) {
      if (/אחרי|מאוחר מ|החל מ|לא לפני/.test(rest)) w.after = time;
      else w.time = time;
    }
  }
  const part = parsePart(text);
  if (part && !w.time) w.part = part;
  if (SOONEST_RE.test(t)) w.soon = true;
  else if (LATER_RE.test(t)) w.later = true;
  else if (EARLIER_RE.test(t)) w.earlier = true;
  return w;
}

export const wishSaysWhen = (w: Wish) => !!(w.date || w.time || w.part || w.soon || w.after);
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
