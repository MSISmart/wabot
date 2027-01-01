import { DateTime } from "luxon";

export const DAY_NAMES = ["ראשון", "שני", "שלישי", "רביעי", "חמישי", "שישי", "שבת"];
const DAY_SHORT = ["א׳", "ב׳", "ג׳", "ד׳", "ה׳", "ו׳", "ש׳"];

export const dayIndex = (d: DateTime) => d.weekday % 7; // luxon: 1=Mon..7=Sun -> 0=Sun..6=Sat

export function fmtDay(iso: string, tz: string, short = false) {
  const d = DateTime.fromISO(iso, { zone: tz });
  return `יום ${short ? DAY_SHORT[dayIndex(d)] : DAY_NAMES[dayIndex(d)]} ${d.toFormat("d/M")}`;
}
export function fmtDateTime(date: Date, tz: string) {
  const d = DateTime.fromJSDate(date, { zone: tz });
  return `יום ${DAY_NAMES[dayIndex(d)]} ${d.toFormat("d/M")} בשעה ${d.toFormat("HH:mm")}`;
}
export const fmtTime = (date: Date, tz: string) => DateTime.fromJSDate(date, { zone: tz }).toFormat("HH:mm");
export const isoDate = (date: Date, tz: string) => DateTime.fromJSDate(date, { zone: tz }).toISODate()!;

export function relativeDayLabel(iso: string, now: DateTime) {
  const diff = Math.round(DateTime.fromISO(iso, { zone: now.zone }).startOf("day").diff(now.startOf("day"), "days").days);
  return diff === 0 ? "היום" : diff === 1 ? "מחר" : diff === 2 ? "מחרתיים" : "";
}

/** Static Hebrew date parsing: היום / מחר / מחרתיים / weekday names / d/m / d.m / בעוד שבוע (and today/tomorrow) */
export function parseDay(text: string, now: DateTime): string | null {
  const t = text.trim().toLowerCase();
  if (/היום|עכשיו|today|(^|\s)now($|\s)/.test(t)) return now.toISODate();
  if (/מחרתיים/.test(t)) return now.plus({ days: 2 }).toISODate();
  if (/מחר|tomorrow/.test(t)) return now.plus({ days: 1 }).toISODate();
  if (/בעוד שבוע(\s|$)|עוד שבוע מהיום/.test(t)) return now.plus({ days: 7 }).toISODate();
  const m = t.match(/(?<![\d:])(\d{1,2})[./-](\d{1,2})(?:[./-](\d{2,4}))?(?![\d:])/);
  if (m) {
    const y = m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : now.year;
    let d = DateTime.fromObject({ year: y, month: +m[2], day: +m[1] }, { zone: now.zone });
    if (!d.isValid) return null;
    // a date that passed recently is in the past (the bot says so); one long gone means next year
    if (!m[3] && d < now.startOf("day").minus({ days: 60 })) d = d.plus({ years: 1 });
    return d.toISODate();
  }
  const nextWeek = /(שבוע|בשבוע) הבא/.test(t);
  for (let i = 0; i < 7; i++) {
    if (new RegExp(`(^|\\s|ב|ל|ו)(יום\\s+)?${DAY_NAMES[i]}($|\\s|[,.!?])`).test(t) || new RegExp(`(^|\\s|ב|ל)יום\\s+${DAY_SHORT[i][0]}['׳]?($|\\s)`).test(t)) {
      // A weekday name means its next occurrence. Said on that same weekday it means next week ("היום" means today).
      for (let k = 1; k <= 7; k++) {
        const d = now.plus({ days: k });
        // "ראשון הבא" said on Thursday is still this coming Sunday; "שבוע הבא ביום שלישי" on a Sunday is in 9 days
        if (dayIndex(d) === i) return (nextWeek && dayIndex(now) < i && k < 7 && dayIndex(now) !== 6 ? d.plus({ days: 7 }) : d).toISODate();
      }
    }
  }
  return null;
}

/** "שבוע הבא" with no day: the Sunday that starts next week. */
export function parseWeek(text: string, now: DateTime): string | null {
  if (!/(^|\s)(ב)?שבוע הבא|next week/.test(text)) return null;
  return now.plus({ days: 7 - dayIndex(now) }).toISODate();
}

/** "9", "9:30", "09.30", "בשעה 14", "10 וחצי", "רבע לשלוש" -> "HH:mm" */
const HOUR_WORDS: Record<string, number> = { "אחת עשרה": 11, "אחת-עשרה": 11, "שתים עשרה": 12, "שתיים עשרה": 12, אחת: 1, שתיים: 2, שתים: 2, שלוש: 3, ארבע: 4, חמש: 5, שש: 6, שבע: 7, שמונה: 8, תשע: 9, עשר: 10 };
/** "בשלוש וחצי" -> "ב3 וחצי": hours written in words, only right after ב/ל/בשעה/רבע ל */
export function hourWordsToDigits(text: string) {
  let t = text;
  for (const [w, v] of Object.entries(HOUR_WORDS)) t = t.replace(new RegExp(`(^|\\s)(ב|ל|בשעה |לשעה |אחרי |לפני |עד |מ|ב-|ל-)${w}(?=$|\\s|[,.!?])`, "g"), `$1$2${v}`);
  return t;
}

export function parseTime(text: string): string | null {
  const t = hourWordsToDigits(text);
  const quarterTo = t.match(/רבע ל[-־ ]?(\d{1,2})(?![\d:])/);
  if (quarterTo) {
    let h = +quarterTo[1] - 1;
    if (h >= 1 && h <= 7 && !/בבוקר/.test(t)) h += 12;
    return h >= 0 && h <= 23 ? `${String(h).padStart(2, "0")}:45` : null;
  }
  const m = t.match(/(\d{1,2})(?:[:.](\d{2}))?/);
  if (!m) return null;
  let h = +m[1];
  const after = t.slice((m.index ?? 0) + m[0].length);
  const min = m[2] ? +m[2] : /^\s*וחצי/.test(after) ? 30 : /^\s*ורבע/.test(after) ? 15 : 0;
  if (h > 23 || min > 59) return null;
  // "ב-5" to a business means 17:00, not 05:00. Mornings are written as 8, 9, 10…
  // "07:40" with a leading zero is always the morning.
  if (h >= 1 && h <= 7 && !m[1].startsWith("0") && !/בבוקר|לפנות בוקר|(^|\s)am($|\s)/i.test(t)) h += 12;
  if (h >= 1 && h <= 11 && /(^|\d|\s)pm($|\s)|בלילה/i.test(t)) h += 12;
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}
