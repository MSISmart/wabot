import { hourWordsToDigits } from "@/lib/time";
import { intersect, type DayWins, type Win } from "./plan";

/**
 * "רק שישי", "אחרי ארבע, לא שלישי", "שני או רביעי בבוקר, עדיף רביעי": what a student writes about the coming week,
 * turned into hours per day. Rules only, no AI. What the rules don't understand is returned in `unknown` and never
 * guessed at; the student always sees describeWish() of the result and confirms it before it counts.
 */
export type Wish = {
  /** skip = no lesson this week, on purpose */
  kind: "times" | "skip";
  allow: DayWins;
  prefer: DayWins | null;
  count: number;
  /** Lesson length ×100, null = the usual one */
  units: number | null;
};
export type Parsed = {
  wish: Wish | null;
  /** Words that looked like a condition and weren't understood. Not empty = ask, or let the AI read it. */
  unknown: string;
  /** "בימי שישי", "תמיד", "כל שבוע": they mean every week */
  standing: boolean;
  /** "גם ברביעי": add to what was asked before instead of replacing it */
  adds: boolean;
  /** The request contradicts itself: nothing is left of the week */
  empty: boolean;
};

const WEEK = [0, 1, 2, 3, 4, 5, 6];
const NAMES = ["ראשון", "שני", "שלישי", "רביעי", "חמישי", "שישי", "שבת"];
const LETTERS = ["א", "ב", "ג", "ד", "ה", "ו", "ש"];
const END = 1440;
const PART: Record<string, [number, number]> = { בוקר: [420, 720], צהריים: [720, 900], אחהצ: [900, 1080], ערב: [1080, END] };

// ---------- words → tokens ----------
type Cond = { op: "after" | "before" | "range" | "at" | "about" | "part" | "allday"; a: number; b: number };
type Tok =
  | { t: "days"; days: number[]; all?: boolean }
  | { t: "time"; c: Cond }
  | { t: "not" } | { t: "except" } | { t: "only" } | { t: "prefer" } | { t: "else" } | { t: "or" } | { t: "and" } | { t: "sep" } | { t: "but" } | { t: "can" }
  | { t: "word"; w: string };

const B = "(?<![\\u0590-\\u05FF\\d:])", E = "(?![\\u0590-\\u05FF\\d:])";
const DAY_ALT = NAMES.join("|");
const CLOCK = "(\\d{1,2})(?:[:.](\\d{2}))?(\\s*(?:וחצי|ורבע))?(\\s*(?:בבוקר|בצהריים|אחהצ|בערב|בלילה))?";
type Rule = [RegExp, (m: RegExpExecArray) => Tok | Tok[] | null];

/** A clock time as people say it. Hours 1–7 are afternoon unless they say morning; `min` = it must be later than this. */
function clock(h: string, m?: string, half?: string, part?: string, min = -1): number | null {
  let hh = +h;
  const mm = m ? +m : half?.includes("וחצי") ? 30 : half?.includes("ורבע") ? 15 : 0;
  if (hh > 24 || mm > 59) return null;
  const p = part ?? "";
  if (p.includes("בבוקר")) { if (hh === 12) hh = 0; }
  else if (p && hh < 12 && !(p.includes("בצהריים") && hh >= 10)) hh += 12;
  else if (!p && !/^0/.test(h) && hh >= 1 && hh <= 6) hh += 12;
  else if (!p && !/^0/.test(h) && hh === 7) hh += 12;
  let v = hh * 60 + mm;
  if (v <= min && hh < 12) v += 720;
  return v <= END ? v : null;
}
const time = (c: Cond): Tok => ({ t: "time", c });
function range(m: RegExpExecArray): Tok | null {
  // "8-12" is a morning, "4-7" an afternoon, "10-2" crosses noon; "8-10 בערב" gives both sides the evening.
  const evening = /בערב|בלילה/.test(m[8] ?? "") && !m[4];
  const morning = /בבוקר/.test(m[8] ?? "") && !m[4];
  const a = clock(m[1], m[2], m[3], m[4] ?? (evening ? "בערב" : morning ? "בבוקר" : undefined));
  if (a === null) return null;
  let b = clock(m[5], m[6], m[7], m[8], a);
  if (b === null) return null;
  // "7-9" / "7-12" are mornings when read as written
  if (b <= a || (!m[4] && !m[8] && a >= 1140 && +m[1] === 7)) { const a2 = +m[1] * 60 + (a % 60); b = clock(m[5], m[6], m[7], m[8] ?? "בבוקר", a2) ?? b; return b > a2 ? time({ op: "range", a: a2, b }) : null; }
  return time({ op: "range", a, b });
}
const dayList = (s: string) => NAMES.map((n, i) => (new RegExp(`${B}[בוהל]{0,2}${n}${E}`).test(s) ? i : -1)).filter((i) => i >= 0);
const span = (a: number, b: number) => (a <= b ? WEEK.slice(a, b + 1) : []);

const RULES: Rule[] = [
  // ----- days -----
  [new RegExp(`^(?:מ-?|בין )?(?:יום |ימים )?(?:מ-?)?(${DAY_ALT})\\s*(?:-|–|עד|ל-?|ועד)\\s*(?:יום )?(${DAY_ALT})${E}`), (m) => ({ t: "days", days: span(NAMES.indexOf(m[1]), NAMES.indexOf(m[2])) })],
  [/^(?:ימים |יום |ב)?([א-ו])[ -–]*(?:-|–|עד)[ ]*([א-וש])(?![\u0590-\u05FF\d])/, (m) => ({ t: "days", days: span(LETTERS.indexOf(m[1]), LETTERS.indexOf(m[2])) })],
  [/^(?:ב|ה)?ימים ((?:[א-וש](?:\s*[,+]\s*|\s+ו?-?|\s*ו-?\s*))*[א-וש])(?![\u0590-\u05FF\d])/, (m) => ({ t: "days", days: [...new Set(m[1].replace(/\sו-?(?=[א-וש](?![\u0590-\u05FF]))/g, " ").split(/[\s,+-]+/).map((x) => LETTERS.indexOf(x)).filter((i) => i >= 0))] })],
  [/^ו?(?:ב|ל|ה)?יום ([א-וש])(?![\u0590-\u05FF\d])/, (m) => ({ t: "days", days: [LETTERS.indexOf(m[1])] })],
  [/^(?:כל היום|יום שלם|כל שעה|(?:מתי|איפה|באיזה שעה|איזה שעה|באיזו שעה) ש(?:נוח|בא|מתאים|יוצא)(?: לך| לכם| לו| למורה)?|כל השעות|בכל שעה|השעה לא משנה|לא משנה (?:לי )?ה?שעה|לא משנה (?:לי )?באיזה שעה)(?! (?:ראשון|שני|שלישי|רביעי|חמישי|שישי|חוץ|מלבד))(?![\u0590-\u05FF])/, () => time({ op: "allday", a: 0, b: END })],
  [/^ב?(?:כל השבוע|כל הימים|כל יום|כל אחד מהימים|יום יום|איזה יום שנוח(?: לך)?|לא משנה(?: לי)?(?: ה?יום| באיזה יום| מתי)?|הכל (?:מתאים|טוב|פתוח|זורם)(?: לי)?|גמיש(?:ה)?(?: לגמרי)?|פתוח(?:ה)? להכל|מתי שיש|תמיד פנוי(?:ה)?)(?![\u0590-\u05FF])/, () => ({ t: "days", days: WEEK, all: true })],
  [/^ב?(?:אמצע (?:ה)?שבוע)(?![\u0590-\u05FF])/, () => ({ t: "days", days: [1, 2, 3, 4] })],
  [/^ב?(?:תחילת (?:ה)?שבוע)(?![\u0590-\u05FF])/, () => ({ t: "days", days: [0, 1, 2] })],
  [/^ב?(?:סוף (?:ה)?שבוע|סופש|סופשים|סופי שבוע)(?![\u0590-\u05FF])/, () => ({ t: "days", days: [5, 6] })],
  [new RegExp(`^ו?[בלה]?(?:יום |ימי )?[בה]?(${DAY_ALT})(?: ה?(?:הבא|הקרוב))?${E}`), (m) => ({ t: "days", days: [NAMES.indexOf(m[1])] })],
  // ----- hours -----
  [new RegExp(`^(?:מ-?|בין (?:ה-?)?|ב-?|משעה |בין השעות )?${CLOCK}\\s*(?:-|–|עד|ל-?|ועד|לבין)\\s*(?:שעה |ה-?)?${CLOCK}${E}`), range],
  [new RegExp(`^(?:רק )?(?:אחרי|לאחר|החל מ|מאוחר מ|לא לפני|לא יותר מוקדם מ)-?\\s*(?:השעה |שעה |ה-?)?${CLOCK}${E}(?: והלאה| ואילך| ומעלה)?`), (m) => { const a = clock(m[1], m[2], m[3], m[4]); return a === null ? null : time({ op: "after", a, b: END }); }],
  [new RegExp(`^(?:לפני|עד|לא אחרי|לא יותר מאוחר מ|מוקדם מ)-?\\s*(?:השעה |שעה |ה-?)?${CLOCK}${E}`), (m) => { const b = clock(m[1], m[2], m[3], m[4]); return b === null ? null : time({ op: "before", a: 0, b }); }],
  [new RegExp(`^מ-?\\s*(?:השעה |שעה |ה-?)?${CLOCK}${E}(?: והלאה| ואילך| ומעלה)?`), (m) => { const a = clock(m[1], m[2], m[3], m[4]); return a === null ? null : time({ op: "after", a, b: END }); }],
  [new RegExp(`^(?:בסביבות|סביבות|בערך|סביב|באזור|באיזור|איזור|אזור|פחות או יותר|משהו כמו)(?: ב)?-?\\s*(?:השעה |שעה |ה-?)?${CLOCK}${E}`), (m) => { const a = clock(m[1], m[2], m[3], m[4]); return a === null ? null : time({ op: "about", a, b: a }); }],
  [new RegExp(`^(?:ב-?|בשעה |ל-?|לשעה |שעה )?\\s*${CLOCK}${E}( בערך| פחות או יותר| בקירוב)?`), (m) => { const a = clock(m[1], m[2], m[3], m[4]); return a === null ? null : time({ op: m[5] ? "about" : "at", a, b: a }); }],
  [/^ו?[בה]{0,2}(?:שעות ה)?(?:אחהצ|אחר הצהריים|אחרי הצהריים|אחרי צהריים|אחר צהריים)(?![\u0590-\u05FF])/, () => time({ op: "part", a: PART.אחהצ[0], b: PART.אחהצ[1] })],
  [/^ו?[בה]{0,2}(?:שעות ה)?(?:בוקר|בקרים)(?![\u0590-\u05FF])/, () => time({ op: "part", a: PART.בוקר[0], b: PART.בוקר[1] })],
  [/^ו?[בה]{0,2}(?:שעות ה)?צהריים(?![\u0590-\u05FF])/, () => time({ op: "part", a: PART.צהריים[0], b: PART.צהריים[1] })],
  [/^ו?[בה]{0,2}(?:שעות ה)?(?:ערב|ערבים)(?![\u0590-\u05FF])/, () => time({ op: "part", a: PART.ערב[0], b: PART.ערב[1] })],
  [/^מוקדם (?=ב?בוקר)/, () => []],
  // ----- connecting words -----
  [/^(?:ו?אם לא(?: אז)?|ו?אם אין(?: אז)?|לחלופין|במקרה הכי גרוע|ברירת מחדל|אחרת)(?![\u0590-\u05FF])/, () => ({ t: "else" })],
  [/^(?:חוץ מ|מלבד|פרט ל|למעט|להוציא|בלי)-?\s?/, () => ({ t: "except" })],
  // "אני עובד עד 3", "לומדת בבוקר": busy then, so not then
  [/^(?:אני )?(?:עובד|עובדת|לומד|לומדת|בעבודה|בלימודים|בבית ספר|בבית הספר|בצבא|בבסיס|באימון|תפוס|תפוסה|עסוק|עסוקה)(?![\u0590-\u05FF])/, () => ({ t: "not" })],
  [/^(?:אבל|רק ש|אלא|אז|לכן|ולכן)(?![\u0590-\u05FF])/, () => ({ t: "but" })],
  [/^ו?(?:רק|אך ורק)(?![\u0590-\u05FF])/, () => ({ t: "only" })],
  [/^ו?(?:הכי (?:טוב|נוח|מתאים|עדיף)|עדיפות ל?|(?:ב)?עדיפות|עדיף|מעדיף|מעדיפה|הייתי מעדיף|הייתי מעדיפה|רצוי|אם אפשר|אם יש(?: אפשרות)?|אשמח(?: ל)?|הלוואי|בשאיפה|כדאי)(?![\u0590-\u05FF])-?/, () => ({ t: "prefer" })],
  [/^ו?(?:לא (?:יכול|יכולה|אוכל|פנוי|פנויה|מסתדר|מתאים|נוח|זמין|זמינה|טוב|אפשרי|רלוונטי)|אי אפשר|אין (?:לי )?(?:מצב|סיכוי|אפשרות)|לא)(?: לי)?(?![\u0590-\u05FF])/, () => ({ t: "not" })],
  [/^ו?(?:כן |אני )?(?:יכול|יכולה|אוכל|פנוי|פנויה|זמין|זמינה|מתאים|מסתדר|אפשרי|סבבה|אפשר|נוח|טוב|בסדר)(?: לי)?(?![\u0590-\u05FF])/, () => ({ t: "can" })],
  [/^או(?![\u0590-\u05FF])/, () => ({ t: "or" })],
  [/^(?:וגם|גם|בנוסף|פלוס)(?![\u0590-\u05FF])/, () => ({ t: "and" })],
  [/^[,.;\n!?()|/+]+/, () => ({ t: "sep" })],
  [/^ו-?(?=[\u0590-\u05FF\d])/, () => ({ t: "and" })],
];
/** Words that carry no condition. Anything else that is left over counts as "not understood". */
const FILLER = new RegExp(`^(?:${[
  "היי", "הי", "שלום", "אהלן", "בוקר טוב", "ערב טוב", "שבוע טוב", "שבת שלום", "מה נשמע", "מה קורה", "אחי", "גבר", "בבקשה", "תודה", "תודה רבה", "מראש", "יאללה", "אוקיי", "אוקי", "כן", "טוב", "אז", "הנה", "פשוט", "בעצם", "וואלה", "נו",
  "אני", "לי", "לך", "שלי", "שלך", "אותי", "זה", "זאת", "יש", "הוא", "היא", "את", "אתה", "של", "עם", "על", "אם", "כי", "כל", "ה", "ב", "ל", "מ", "ש", "הם", "היה", "יהיה", "תהיה", "להיות", "עדיין", "כרגע", "בדיוק", "ממש", "קצת", "יותר", "בשבילי", "מבחינתי",
  "שבוע", "השבוע", "בשבוע", "לשבוע", "הבא", "הקרוב", "הקרובה", "הבאה", "השבוע הבא", "שבוע הבא", "יום", "ימים", "בימים", "ביום", "הימים", "שעה", "שעות", "בשעות", "השעות", "בשעה", "בין", "שעתיים",
  "רוצה", "ארצה", "אשמח", "מבקש", "מבקשת", "צריך", "צריכה", "אבקש", "לקבוע", "תקבע", "קבע", "תשים", "לשים", "תשבץ", "לשבץ", "שבץ", "תרשום", "לרשום", "קביעה", "בקשה", "הבקשה", "בקשות", "אילוצים", "האילוצים", "שיעור", "השיעור", "שיעורים", "תור", "נהיגה", "מפגש", "לוז", "ללוז", "מועד",
  "בא לי", "היתה", "מאוד", "הכי", "טובה", "תמיד", "קבוע", "בקבוע", "באופן קבוע", "בדרך כלל", "כל שבוע", "ימי", "בימי", "באמת", "גם", "עוד", "אחד", "בודד", "רגיל", "פעם", "אחת",
  "דקות", "דק", "מתי", "אפשר", "לעשות", "עושה", "יהיה טוב", "יכולים", "נוכל", "פנויים", "חופשי", "חופשיה", "חופשייה", "פנוי", "פנויה", "סתם", "בלבד", "ואילך", "והלאה", "הכל", "מוקדם ככל האפשר",
].sort((a, b) => b.length - a.length).join("|")})(?![\\u0590-\\u05FF\\d])`);

function tokenize(text: string): Tok[] {
  let s = text;
  const out: Tok[] = [];
  outer: while (s) {
    const sp = s.match(/^[ \t]+/);
    if (sp) { s = s.slice(sp[0].length); continue; }
    for (const [re, make] of RULES) {
      const m = new RegExp(re.source, re.flags).exec(s);
      if (!m || !m[0]) continue;
      const tok = make(m);
      if (!tok || (!Array.isArray(tok) && tok.t === "days" && !tok.days.length)) continue;
      out.push(...(Array.isArray(tok) ? tok : [tok]));
      s = s.slice(m[0].length);
      continue outer;
    }
    const f = FILLER.exec(s);
    if (f) { s = s.slice(f[0].length); continue; }
    const w = s.match(/^[\u0590-\u05FF\w]+|^./u)![0];
    if (/[\u0590-\u05FF\w]/.test(w)) out.push({ t: "word", w });
    s = s.slice(w.length);
  }
  return out;
}

// ---------- tokens → clauses ----------
type Clause = { days: number[] | null; all: boolean; conds: Cond[][]; neg: boolean; prefer: boolean; /** the time came before the day */ timeFirst: boolean; afterOr: boolean };
const fresh = (neg = false, prefer = false): Clause => ({ days: null, all: false, conds: [], neg, prefer, timeFirst: false, afterOr: false });

function clauses(toks: Tok[]): Clause[] {
  const out: Clause[] = [];
  let c = fresh();
  let joiner: "or" | "and" | "sep" | null = null;
  let latest: number[] = []; // days since the last comma: "ראשון או שני. שני עדיף" prefers only the last
  const used = (x: Clause) => x.days !== null || x.conds.length > 0;
  const close = (neg = false, prefer = false) => { if (used(c)) out.push(c); c = fresh(neg, prefer); };
  toks.forEach((k, i) => {
    switch (k.t) {
      case "days": {
        const complete = c.days !== null && c.conds.length > 0;
        // "שלישי אחרי 4 רביעי בבוקר": a new day after day+time starts a new clause; "אחרי 4 בשלישי ורביעי" keeps collecting days
        // "חוץ משלישי, ובשישי כל היום": a day with its own hours after an excluded day is a day they can
        if (c.neg && c.days !== null && !c.conds.length && joiner !== null) {
          const next = toks.slice(i + 1).find((x) => x.t !== "days" && x.t !== "and");
          if (next?.t === "time" && (joiner === "sep" || next.c.op === "allday")) close();
        }
        if (complete && !(c.timeFirst && joiner !== "sep")) close(c.neg, false);
        else if (c.days === null && c.conds.length && joiner === "sep") close(c.neg, false); // "אחרי ארבע, שלישי": the hours were a rule for the whole week
        if (c.days === null && c.conds.length) c.timeFirst = true;
        c.days = [...new Set([...(c.days ?? []), ...k.days])].sort();
        latest = joiner === "sep" ? k.days : [...latest, ...k.days];
        c.all ||= !!k.all;
        joiner = null;
        break;
      }
      case "time": {
        if (c.timeFirst && c.days) close(c.neg, false);
        if (!used(c) && joiner === "or" && out.length && out.at(-1)!.conds.length && !c.neg && !c.prefer) { c = out.pop()!; }
        const lastGroup = c.conds.at(-1);
        // "אחרי 4 ולפני 7" narrows; "בבוקר או בערב", "ב-4, ב-5" widens
        const narrows = lastGroup && lastGroup.length === 1 && joiner !== "or" && ((lastGroup[0].op === "after" && k.c.op === "before" && k.c.b > lastGroup[0].a) || (lastGroup[0].op === "before" && k.c.op === "after" && k.c.a < lastGroup[0].b)
          || (lastGroup[0].op === "part" && ["after", "before", "at", "about", "range"].includes(k.c.op)));
        if (narrows) lastGroup.push(k.c); else c.conds.push([k.c]);
        joiner = null;
        break;
      }
      case "not": close(true); joiner = null; break;
      case "except": close(true); joiner = null; break;
      case "only": close(); joiner = null; break;
      case "but": case "can": if (c.neg || k.t === "but") close(); joiner = null; break;
      // "עדיף בבוקר" opens a wish; "בבוקר עדיף" closes one that stands right before it
      case "prefer": if (used(c) && joiner === null && !c.neg && !c.prefer) {
          if (c.days && latest.length && latest.length < c.days.length) { out.push(c); c = { ...c, days: latest }; }
          c.prefer = true; close();
        } else close(false, true); joiner = null; break;
      case "else": close(); joiner = null; c.afterOr = true; break;
      case "or": joiner = "or"; if (c.prefer && used(c)) { close(); c.afterOr = true; } break;
      case "and": joiner ??= "and"; break;
      case "sep": joiner = "sep"; if (c.prefer && used(c)) close(); break;
      case "word": break;
    }
  });
  close();
  return out;
}

// ---------- clauses → hours ----------
const winOf = (c: Cond): Win[] =>
  c.op === "at" ? [{ from: c.a, to: END, lastStart: c.a }]
  : c.op === "about" ? [{ from: Math.max(0, c.a - 60), to: END, lastStart: c.a + 60 }]
  : [{ from: c.a, to: c.b }];
const winsOf = (conds: Cond[][]): Win[] => merge(conds.flatMap((g) => g.map(winOf).reduce((a, b) => {
  const x = intersect(a, b);
  // "בבוקר ב-8", "בערב עד 9": fine. "בבוקר ב-5" read as 17:00 → the same hour in the morning.
  return x;
})));
export function merge(w: Win[]): Win[] {
  const s = [...w].sort((a, b) => a.from - b.from || b.to - a.to);
  const out: Win[] = [];
  for (const x of s) {
    const p = out.at(-1);
    if (p && p.lastStart === undefined && x.from <= p.to && (x.lastStart === undefined || x.to <= p.to)) p.to = Math.max(p.to, x.to);
    else if (!(p && p.from === x.from && p.to === x.to && p.lastStart === x.lastStart)) out.push({ ...x });
  }
  return out;
}
/** What is left of some hours after taking others away. Times said as an exact start keep only that start. */
export function subtract(w: Win[], cut: Win[]): Win[] {
  let out = w;
  for (const c of cut) {
    const a = c.from, b = c.lastStart !== undefined ? c.lastStart + 1 : c.to;
    out = out.flatMap((x) => {
      const r: Win[] = [];
      if (x.from < a) r.push({ ...x, to: Math.min(x.to, a) });
      if (x.to > b) { const from = Math.max(x.from, b); if (x.lastStart === undefined || x.lastStart >= from) r.push({ ...x, from }); }
      return r.filter((y) => y.to > y.from);
    });
  }
  return out;
}
const FULL: Win = { from: 0, to: END };

const SKIP = /(?:לא (?:יכול|יכולה|אוכל|פנוי|פנויה|מגיע|מגיעה|צריך|צריכה|רוצה|בא לי|אהיה)|אין לי זמן|מוותר|מוותרת|מדלג|מדלגת|בלי שיעור|אין צורך)/;
const AWAY = /(?:בחול|בחוץ לארץ|מילואים|טס ל|טסה ל|בחופש(?:ה)?|חולה|הבראה)/;

/** Takes out dates, counts and lengths, which the day and hour rules would misread ("שני שיעורים" is not Monday). */
function prepare(text: string, weekStart?: string): { s: string; count: number | null; units: number | null; otherWeek: boolean } {
  let s = ` ${text} `.replace(/[״"׳'`’”]/g, "").replace(/[\u200e\u200f]/g, "").replace(/אחה ?צ/g, "אחהצ").replace(/צהרים|צוהריים|צהרייים/g, "צהריים").replace(/[–—־]/g, "-").replace(/\s*\n\s*/g, "\n");
  s = s.replace(/(^|[^\u0590-\u05FF])(ב|ל|ה|ו|וב|ול)?(?:ששי|שיישי)(?![\u0590-\u05FF])/g, "$1$2שישי").replace(/(^|[^\u0590-\u05FF])(ב|ל|ה|ו|וב|ול)?(?:רבעי|רביעיי)(?![\u0590-\u05FF])/g, "$1$2רביעי").replace(/(^|[^\u0590-\u05FF])(ב|ל|ה|ו|וב|ול)?(?:חמישיי|חמשי)(?![\u0590-\u05FF])/g, "$1$2חמישי").replace(/(^|[^\u0590-\u05FF])(ב|ל|ה|ו|וב|ול)?(?:שלישיי|שלשי)(?![\u0590-\u05FF])/g, "$1$2שלישי");
  let units: number | null = null, count: number | null = null, otherWeek = false;
  const take = (re: RegExp, f: () => void) => { if (re.test(s)) { f(); s = s.replace(re, " "); } };
  take(/(?<![\u0590-\u05FF])(?:שני|2|שתי) (?:שיעורים|יחידות) (?:ברצף|רצופים|צמודים|ביחד|אחד אחרי השני|יחד)/, () => { units = 200; });
  take(/(?<![\u0590-\u05FF])(?:שיעור |אחד )?משולש(?![\u0590-\u05FF])/, () => { units = 300; });
  take(/(?<![\u0590-\u05FF])(?:שיעור וחצי|אחד וחצי)(?![\u0590-\u05FF])/, () => { units = 150; });
  take(/(?<![\u0590-\u05FF])(?:שיעורים כפולים)(?![\u0590-\u05FF])/, () => { units = 200; });
  take(/(?<![\u0590-\u05FF])(?:שיעור )?(?:כפול|דאבל)(?![\u0590-\u05FF])/, () => { units = 200; });
  take(/(?<![\u0590-\u05FF])(?:שיעור )(?:אחד|בודד|יחיד|רגיל)(?![\u0590-\u05FF])/, () => { count ??= 1; });
  take(/(?<![\u0590-\u05FF\d])(?:פעמיים|שני (?:שיעורים|מפגשים|תורים|ימים)|2 (?:שיעורים|מפגשים|פעמים|ימים)|שתי פעמים|שיעורים? נוסף|עוד שיעור|יומיים)(?: בשבוע| השבוע)?(?![\u0590-\u05FF])/, () => { count = 2; });
  take(/(?<![\u0590-\u05FF\d])(?:שלוש פעמים|שלושה (?:שיעורים|מפגשים|ימים)|3 (?:שיעורים|מפגשים|פעמים|ימים))(?: בשבוע| השבוע)?(?![\u0590-\u05FF])/, () => { count = 3; });
  s = s.replace(/(?:אם אפשר|אם יש אפשרות|אם יש מקום|אם מתאים לך|אם זה בסדר)[\s.!?,]*(?:תודה(?: רבה)?|בבקשה)?[\s.!?,]*$/, " "); // politeness at the end, not a preference
  s = s.replace(/ה?שיעור ה?(?:ראשון|שני|שלישי)(?: שלי)?(?![\u0590-\u05FF])/g, " "); // "my first lesson" is not Sunday
  // dates: 5/1, 5.1, 5/1/27 → the day of this week they fall on
  s = s.replace(/(?<![\d:.])(\d{1,2})([./])(\d{1,2})(?:[./](\d{2,4}))?(?![\d:])/g, (m, d: string, sepr: string, mo: string) => {
    if (!weekStart || +mo < 1 || +mo > 12 || +d < 1 || +d > 31) return m;
    if (sepr === "." && /^(00|15|20|30|40|45|50)$/.test(mo)) return m;
    const [y, mm, dd] = weekStart.split("-").map(Number);
    for (let i = 0; i < 7; i++) {
      const x = new Date(Date.UTC(y, mm - 1, dd + i));
      if (x.getUTCDate() === +d && x.getUTCMonth() + 1 === +mo) return ` ${NAMES[i]} `;
    }
    otherWeek = true;
    return " ";
  });
  // "שלישי שלישי" after a date next to its own day name
  s = s.replace(new RegExp(`(${DAY_ALT})(\\s+(?:ב|ה)?-?\\s*)\\1(?![\\u0590-\\u05FF])`, "g"), "$1");
  s = hourWordsToDigits(s).replace(/(אחרי|לפני|עד|בין|סביבות|בערך|ל|מ|ב)-?(\s?)(אחת עשרה|שתים עשרה|שתיים עשרה|אחת|שתיים|שלוש|ארבע|חמש|שש|שבע|שמונה|תשע|עשר)(?![\u0590-\u05FF])/g,
    (_, p: string, sp: string, w: string) => `${p}${sp}${({ "אחת עשרה": 11, "שתים עשרה": 12, "שתיים עשרה": 12, אחת: 1, שתיים: 2, שלוש: 3, ארבע: 4, חמש: 5, שש: 6, שבע: 7, שמונה: 8, תשע: 9, עשר: 10 } as Record<string, number>)[w]}`);
  return { s: s.trim(), count, units, otherWeek };
}

/** weekStart = the Sunday of the week they write about (for dates such as 5/1). */
export function parseWish(text: string, weekStart?: string): Parsed & { otherWeek: boolean } {
  const { s, count, units, otherWeek } = prepare(text, weekStart);
  const standing = /(?<![\u0590-\u05FF])(?:כל שבוע|תמיד|קבוע|בימי|ימי|באופן קבוע|בדרך כלל|כל יום (?:ראשון|שני|שלישי|רביעי|חמישי|שישי)|סופשים|בקבוע)(?![\u0590-\u05FF])/.test(s);
  const adds = /^(?:אה,? ?)?(?:ו?גם|בנוסף|אפשר גם|ואפשר|שכחתי)(?![\u0590-\u05FF])/.test(s.trim());
  const body = s.replace(/(?<![\u0590-\u05FF])(?:כל שבוע|ב?כל (?=יום (?:ראשון|שני|שלישי|רביעי|חמישי|שישי)))/g, " ");
  const toks = tokenize(body);
  const unknown = toks.filter((t): t is { t: "word"; w: string } => t.t === "word").map((t) => t.w).join(" ");
  const cl = clauses(toks);
  const base = { standing, adds, otherWeek };
  const none = (): Parsed & { otherWeek: boolean } => ({ wish: null, unknown, empty: false, ...base });
  const sk = (): Parsed & { otherWeek: boolean } => ({ wish: { kind: "skip", allow: {}, prefer: null, count: 0, units: null }, unknown: "", empty: false, ...base });
  const saysDays = cl.some((c) => c.days !== null), saysTime = cl.some((c) => c.conds.length);
  if (!saysDays && !saysTime) {
    if (SKIP.test(s) || AWAY.test(s)) return sk();
    return none();
  }
  // "לא יכול כל השבוע" / "כל השבוע אני במילואים"
  if (cl.every((c) => c.all && !c.conds.length) && (cl.some((c) => c.neg) || AWAY.test(s)) && !cl.some((c) => !c.neg && !AWAY.test(s))) return sk();

  const pos = cl.filter((c) => !c.neg && !c.prefer), neg = cl.filter((c) => c.neg), pref = cl.filter((c) => c.prefer);
  const everyDay = (): DayWins => Object.fromEntries(WEEK.map((d) => [d, [FULL]]));
  const dayTime = (c: Clause): Win[] => (c.conds.length ? winsOf(c.conds) : [FULL]);

  // Hours with no day are a rule for the whole week; days with their own hours keep them.
  const globals = pos.filter((c) => c.days === null);
  const withDays = pos.filter((c) => c.days !== null);
  let global: Win[] = globals.length ? merge(globals.flatMap(dayTime)) : [FULL];
  if (globals.length > 1) { const x = globals.map(dayTime).reduce((a, b) => intersect(a, b)); if (x.length) global = x; }
  let allow: DayWins = {};
  if (!withDays.length) { for (const d of WEEK) allow[d] = global; }
  else for (const c of withDays) for (const d of c.days!) allow[d] = merge([...(allow[d] ?? []), ...(c.conds.length ? dayTime(c) : global)]);
  // "עדיף שלישי, אם לא אז חמישי": the preferred days are possible too. "עדיף שלישי" alone leaves the week open.
  const prefer: DayWins = {};
  const prefOnly = pref.length > 0 && !withDays.length && !globals.length;
  const alternatives = withDays.length > 0;
  for (const c of pref) for (const d of c.days ?? WEEK) {
    const w = c.conds.length ? dayTime(c) : allow[d] ?? global;
    if (c.days !== null && alternatives) allow[d] = merge([...(allow[d] ?? []), ...w]);
    prefer[d] = merge([...(prefer[d] ?? []), ...w]);
  }
  if (prefOnly) allow = everyDay();
  for (const c of neg) for (const d of c.days ?? WEEK) {
    if (!allow[d]) continue;
    allow[d] = c.conds.length ? subtract(allow[d], dayTime(c).map((w) => (w.from === PART.בוקר[0] ? { ...w, from: 0 } : w))) : [];
  }
  for (const d of WEEK) if (!allow[d]?.length) delete allow[d];
  let pr: DayWins | null = null;
  for (const d of WEEK) if (prefer[d] && allow[d]) { const w = intersect(allow[d], prefer[d]); if (w.length) (pr ??= {})[d] = w; }
  if (pr && JSON.stringify(pr) === JSON.stringify(allow)) pr = null;
  const empty = !Object.keys(allow).length;
  return { wish: empty ? null : { kind: "times", allow, prefer: pr, count: Math.min(count ?? 1, 3), units }, unknown, empty, ...base };
}

/** "גם ברביעי" after an earlier request: everything from both. */
export function addWish(a: Wish, b: Wish): Wish {
  if (a.kind === "skip") return b;
  if (b.kind === "skip") return b;
  const join = (x: DayWins, y: DayWins) => { const out: DayWins = { ...x }; for (const d of WEEK) if (y[d]) out[d] = merge([...(x[d] ?? []), ...y[d]]); return out; };
  const full = Object.keys(a.allow).length === 7 && WEEK.every((d) => a.allow[d]?.[0]?.from === 0 && a.allow[d][0].to === END && a.allow[d][0].lastStart === undefined);
  return { kind: "times", allow: full ? b.allow : join(a.allow, b.allow), prefer: a.prefer || b.prefer ? join(a.prefer ?? {}, b.prefer ?? {}) : null, count: Math.max(a.count, b.count), units: b.units ?? a.units };
}

// ---------- hours → Hebrew ----------
export const hm = (m: number) => `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
function winText(w: Win): string {
  if (w.lastStart !== undefined) return w.lastStart === w.from ? `בדיוק ב-${hm(w.from)}` : `מתחיל בין ${hm(w.from)} ל-${hm(w.lastStart)}`;
  if (w.from <= 0 && w.to >= END) return "כל היום";
  if (w.to >= END) return `מ-${hm(w.from)}`;
  if (w.from <= 0) return `עד ${hm(w.to)}`;
  return `${hm(w.from)}–${hm(w.to)}`;
}
export function describeDays(w: DayWins): string[] {
  const groups = new Map<string, number[]>();
  for (const d of WEEK) if (w[d]?.length) { const k = w[d].map(winText).join(" או "); groups.set(k, [...(groups.get(k) ?? []), d]); }
  return [...groups].map(([t, ds]) => {
    const names = ds.length === 7 || (ds.length === 6 && !ds.includes(6)) ? "כל יום" : ds.length >= 3 && ds.at(-1)! - ds[0] === ds.length - 1 ? `${NAMES[ds[0]]} עד ${NAMES[ds.at(-1)!]}` : ds.map((d) => NAMES[d]).join(", ");
    return `${names}: ${t}`;
  });
}
/** The request in plain words, for the student to confirm and for the instructor to read. `open` = the days the instructor works. */
export function describeWish(w: Wish, open: number[] = WEEK): string {
  if (w.kind === "skip") return "בלי שיעור בשבוע הזה";
  const only = (x: DayWins): DayWins => { const y = Object.fromEntries(Object.entries(x).filter(([d]) => open.includes(+d))); return Object.keys(y).length ? y : x; };
  const a = only(w.allow);
  const free = open.length >= 3 && open.every((d) => a[d]?.some((x) => x.from <= 0 && x.to >= END && x.lastStart === undefined));
  const lines = free ? ["• כל יום ובכל שעה"] : describeDays(a).map((x) => `• ${x}`);
  if (w.prefer) lines.push(`הכי נוח: ${describeDays(only(w.prefer)).join("; ")}`);
  return lines.join("\n");
}
/** One short line, for lists. */
export const wishLine = (w: Wish) => (w.kind === "skip" ? "לא השבוע" : describeDays(w.allow).join("; "));
