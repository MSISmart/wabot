/**
 * What must be true before a student may sit behind the wheel, and before they may be sent to the practical test.
 * Pure rules: no database, no clock, no AI. Every date is a local "YYYY-MM-DD".
 *
 * Sources (checked 1 Jan 2027), private car, class B:
 * - Traffic Regulations 221: no lessons before 16 years and 6 months, no practical test before 16 years and 9 months.
 * - Traffic Regulations 222–223: no lessons before the confirmation that there is no medical impediment; the one who teaches is responsible.
 * - gov.il, driving licence categories (27 May 2026): theory from 15.5, at least 28 lessons.
 * - gov.il, new licence (28 Dec 2026): health declaration, eye test and theory are valid for 5 years; the fee is paid before the internal test.
 * - gov.il, instructors' responsibilities (20 Apr 2025): school registration, lesson quota, internal test and fee come before a test request.
 */
export const LESSON_AGE_MONTHS = 16 * 12 + 6;
export const TEST_AGE_MONTHS = 16 * 12 + 9;
export const VALID_YEARS = 5;

export type Facts = {
  /** The instructor accepted this student. */
  approved: boolean;
  /** Already passed the test: these rules are about learners only. */
  licensed: boolean;
  birthDate: string | null;
  /** The instructor saw, with his own eyes, the ministry message that the medical process is complete. Never set by a picture. */
  medicalSeenAt: string | Date | null;
  /** When the declaration / eye test were done, if known. Unknown = not checked, and said so. */
  medicalDate: string | null;
  theoryDate: string | null;
  /** Version of the instructor's terms the student accepted ("" = none), and whether they already had a lesson here. */
  termsVersion: string;
  hadLesson: boolean;
  schoolRegisteredAt: string | Date | null;
  /** Lessons the instructor confirmed as given, in units (a lesson = 1), prior lessons he entered included. */
  confirmedUnits: number;
  internalTestPassedAt: string | Date | null;
  feePaidAt: string | Date | null;
};
export type Rules = { minLessons: number; requireInternalTest: boolean; theoryBeforeLessons: boolean; /** null = this instructor has no terms */ termsVersion: string | null };
export type Code = "not_approved" | "terms_missing" | "birth_missing" | "too_young" | "medical_missing" | "medical_expired" | "theory_missing" | "theory_expired"
  | "instructor_docs" | "not_registered" | "lessons" | "internal_test" | "fee";
export type Blocker = { code: Code; instructor: string; from?: string };

const pad = (n: number) => String(n).padStart(2, "0");
const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;
const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

export function validDate(iso: string | null | undefined): iso is string {
  const m = iso?.match(ISO);
  return !!m && +m[2] >= 1 && +m[2] <= 12 && +m[3] >= 1 && +m[3] <= daysIn(+m[1], +m[2]);
}
/** Adds months. When the day doesn't exist there, the 1st of the next month: a gate may open a day late, never a day early. */
export function addMonths(iso: string, months: number): string {
  const [, y, m, d] = iso.match(ISO)!.map(Number);
  const t = y * 12 + (m - 1) + months;
  const yy = Math.floor(t / 12), mm = (t % 12) + 1;
  if (d <= daysIn(yy, mm)) return `${yy}-${pad(mm)}-${pad(d)}`;
  return mm === 12 ? `${yy + 1}-01-01` : `${yy}-${pad(mm + 1)}-01`;
}
export const showDate = (iso: string) => { const [, y, m, d] = iso.match(ISO)!; return `${+d}.${+m}.${y}`; };
/** Valid until the day before the same date five years on. */
const expired = (doneISO: string, onISO: string) => onISO >= addMonths(doneISO, VALID_YEARS * 12);

const MONTHS = ["ינואר", "פברואר", "מרץ", "אפריל", "מאי", "יוני", "יולי", "אוגוסט", "ספטמבר", "אוקטובר", "נובמבר", "דצמבר"];
/** A full date as people write it: 5.3.2010, 05/03/10, 5 במרץ 2010, 2010-03-05. Day before month. Null when it isn't clearly one. */
function parseFullDate(text: string, todayISO: string): string | null {
  const t = text.trim().replace(/מרס/g, "מרץ");
  let y: number, m: number, d: number;
  let x: RegExpMatchArray | null;
  if ((x = t.match(/(?<!\d)(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/))) [y, m, d] = [+x[1], +x[2], +x[3]];
  else if ((x = t.match(/(?<!\d)(\d{1,2})\s*[./-]\s*(\d{1,2})\s*[./-]\s*(\d{4}|\d{2})(?!\d)/))) [d, m, y] = [+x[1], +x[2], +x[3]];
  else if ((x = t.match(new RegExp(`(?<!\\d)(\\d{1,2})\\s*(?:ב|ל)?(${MONTHS.join("|")})\\s*,?\\s*(\\d{4}|\\d{2})(?!\\d)`)))) [d, m, y] = [+x[1], MONTHS.indexOf(x[2]) + 1, +x[3]];
  else return null;
  if (y < 100) y += y <= +todayISO.slice(2, 4) ? 2000 : 1900;
  const iso = `${y}-${pad(m)}-${pad(d)}`;
  return validDate(iso) ? iso : null;
}
export function parseBirthDate(text: string, todayISO: string): string | null {
  const iso = parseFullDate(text, todayISO);
  if (!iso) return null;
  // Someone younger than 14 or older than 100 is a typing mistake (this year's date, a missing digit), not a student.
  if (addMonths(iso, 14 * 12) > todayISO || addMonths(iso, 100 * 12) < todayISO) return null;
  return iso;
}

/** When something was done: a full date, or "3.11" for the last third of November. Never in the future. */
export function parsePastDate(text: string, todayISO: string): string | null {
  const full = parseFullDate(text, todayISO);
  if (full) return full <= todayISO ? full : null;
  const x = text.match(/(?<![\d./-])(\d{1,2})[./](\d{1,2})(?![\d./-])/);
  if (!x) return null;
  for (const y of [+todayISO.slice(0, 4), +todayISO.slice(0, 4) - 1]) {
    const iso = `${y}-${pad(+x[2])}-${pad(+x[1])}`;
    if (validDate(iso) && iso <= todayISO) return iso;
  }
  return null;
}

/** What stops a practical lesson on this date. Empty = allowed. There is no override: the instructor fixes the fact, not the rule. */
export function lessonBlockers(f: Facts, onISO: string, r: Rules): Blocker[] {
  if (!f.approved) return [{ code: "not_approved", instructor: "ההרשמה עוד לא אושרה על ידך" }];
  if (f.licensed) return [];
  const out: Blocker[] = [];
  if (!validDate(f.birthDate)) out.push({ code: "birth_missing", instructor: "חסר תאריך לידה" });
  else {
    const from = addMonths(f.birthDate, LESSON_AGE_MONTHS);
    if (onISO < from) out.push({ code: "too_young", instructor: `גיל 16 וחצי רק ב-${showDate(from)}`, from });
  }
  if (!f.medicalSeenAt) out.push({ code: "medical_missing", instructor: "לא סומן שראית את אישור משרד התחבורה להתחיל שיעורים" });
  if (validDate(f.medicalDate) && expired(f.medicalDate, onISO)) out.push({ code: "medical_expired", instructor: `האישור הרפואי מ-${showDate(f.medicalDate)} כבר לא בתוקף (5 שנים)` });
  if (r.theoryBeforeLessons) out.push(...theory(f, onISO));
  // Terms are agreed before the first lesson. Changing them later doesn't stop someone who is already learning.
  if (r.termsVersion && !f.hadLesson && f.termsVersion !== r.termsVersion) out.push({ code: "terms_missing", instructor: "התנאים שלך עוד לא אושרו" });
  return out;
}

function theory(f: Facts, onISO: string): Blocker[] {
  if (!validDate(f.theoryDate)) return [{ code: "theory_missing", instructor: "תאוריה לא סומנה" }];
  return expired(f.theoryDate, onISO) ? [{ code: "theory_expired", instructor: `התאוריה מ-${showDate(f.theoryDate)} כבר לא בתוקף (5 שנים)` }] : [];
}

/** What is still missing before a practical test on this date. The list goes to the instructor, who decides; it never says "ready" to a student. */
export function testBlockers(f: Facts, onISO: string, r: Rules): Blocker[] {
  if (!f.approved || f.licensed) return lessonBlockers(f, onISO, r);
  const out = lessonBlockers(f, onISO, { ...r, theoryBeforeLessons: true, termsVersion: null }).filter((b) => b.code !== "too_young");
  if (validDate(f.birthDate)) {
    const from = addMonths(f.birthDate, TEST_AGE_MONTHS);
    if (onISO < from) out.push({ code: "too_young", instructor: `גיל 16 ו-9 חודשים רק ב-${showDate(from)}`, from });
  }
  if (!f.schoolRegisteredAt) out.push({ code: "not_registered", instructor: "רישום בברוש לא סומן" });
  if (f.confirmedUnits < r.minLessons) out.push({ code: "lessons", instructor: `אושרו ${f.confirmedUnits} שיעורים מתוך ${r.minLessons}` });
  if (r.requireInternalTest && !f.internalTestPassedAt) out.push({ code: "internal_test", instructor: "טסט פנימי לא סומן" });
  if (!f.feePaidAt) out.push({ code: "fee", instructor: "תשלום אגרת הטסט לא סומן" });
  return out;
}

/** The instructor's licence, car licence and insurance must each have more than 14 days left, or the school can't book a test. */
export function expiringDocs(e: { licence: string; car: string; insurance: string }, onISO: string, days = 14): { what: string; until: string }[] {
  const limit = new Date(Date.parse(`${onISO}T00:00Z`) + days * 864e5).toISOString().slice(0, 10);
  return ([["רישיון הנהיגה שלך", e.licence], ["רישיון הרכב", e.car], ["ביטוח הרכב", e.insurance]] as const)
    .filter(([, d]) => validDate(d) && d <= limit).map(([what, until]) => ({ what, until }));
}

/** A test may be booked with something still open only by the instructor, and never with one of these. */
export const HARD: ReadonlySet<Code> = new Set(["not_approved", "birth_missing", "too_young", "medical_missing", "medical_expired"]);

/** What the student hears. Only what they can do about it, and never that anyone approved them. */
export function studentWhy(bs: Blocker[]): string {
  const has = (c: Code) => bs.find((b) => b.code === c);
  const young = has("too_young");
  if (has("not_approved")) return "עוד אי אפשר לקבוע שיעור, הפרטים שלך אצל המורה לאישור ⏳";
  if (has("birth_missing")) return "לפני שקובעים שיעור אני צריך את תאריך הלידה שלך. מה הוא?";
  if (young?.from) return `לפי החוק אפשר להתחיל שיעורים רק מגיל 16 וחצי, אז אצלך זה מ-${showDate(young.from)}.`;
  if (has("medical_expired")) return "האישור הרפואי שלך כבר לא בתוקף, וצריך לחדש אותו לפני השיעור. המורה יודע, ואפשר לשאול אותו.";
  if (has("medical_missing")) return "לפני השיעור הראשון המורה צריך לראות את ה-SMS ממשרד התחבורה שמאשר להתחיל ללמוד. הוא עוד לא סימן שראה אותו, אז עוד אי אפשר לקבוע.";
  if (has("theory_missing") || has("theory_expired")) return "המורה מבקש לעבור תאוריה לפני השיעור הראשון. כשתעבור, כתוב לי ואעדכן אותו.";
  if (has("terms_missing")) return "לפני השיעור הראשון צריך לקרוא את התנאים של המורה ולאשר אותם.";
  return "";
}
