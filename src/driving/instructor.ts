import { DateTime } from "luxon";
import { and, eq, gte, inArray, isNull, lt, ne } from "drizzle-orm";
import { getDb, schema } from "@/db";
import type { Business, Contact, Lesson, Student } from "@/db/schema";
import type { Inbound } from "@/engine/types";
import { fixWeekday, transcript } from "@/lib/llm";
import { logEvent } from "@/lib/log";
import { aiInstructorCommand, isHHMM, isISODate, type InstructorCmd } from "./ai";
import type { Ctx } from "./bot";
import { calendarChat } from "./calendar";
import { balanceOf, bookLesson, clearedToStart, fullName, lessonPrice, lessonsBetween, lessonsTowardTest, normPhone, settingsOf, studentsOf, testGaps } from "./core";
import { approvedMessage, kindLabel, passedText, sawQuestion, testDayText } from "./messages";
import { messageStudent } from "./notify";
import { weeklyInstructor } from "./weekly/instructor";
import { slotFreed } from "./weekly/week";
import { DAY_WORD, matchByName, norm, normCommand, parseTimes, parseAmount, parseDate, parseMethod, parseRange, parseUnits } from "./parse";
import { addMonths, LESSON_AGE_MONTHS, parseBirthDate, parsePastDate, showDate } from "./readiness";
import { change, lastUndoable, remember, undo, type Change } from "./undo";

export { sawQuestion };

export const isInstructor = (b: Business, c: Contact) =>
  c.waId.startsWith("sim-i-") || (!!b.ownerPhone && normPhone(b.ownerPhone) === c.waId);

/** Never says that a message went out when it didn't: a student who doesn't know is his problem to solve, today. */
const sentNote = (ok: boolean) => ok ? "שלחתי הודעה." : "\n⚠️ ההודעה לא יצאה, כי עברו יותר מ-24 שעות מאז שהתלמיד/ה כתב/ה לי. היא תימסר בפעם הבאה שיכתבו, אז כדאי לעדכן גם בטלפון.";
const nis = (n: number) => `${n.toLocaleString("he-IL")} ₪`;
const HELP = `הפקודות שלי (אפשר לכתוב חופשי, אני מבין גם ניסוחים אחרים):
👥 תלמידים · אשר דני כהן · דחה דני כהן <סיבה>
📅 היום · מחר · השבוע · יום שלישי
🚫 תחסום שלישי 14-16 · יום חופש חמישי · בטל חסימה חמישי
🚗 תקבע לדני מחר ב-10 כפול · בטל לדני מחר · דני לא הגיע · הכל התקיים
🛣 מה חסר לדני · ראיתי SMS של דני · דני עבר תאוריה 3.11 · דני רשום בברוש · דני עבר פנימי · דני שילם אגרה
🏁 טסט לדני 12/2 ב-10:20 · דני עבר טסט · דני נכשל בטסט
📝 תאריך לידה של דני 5.3.2010 · שיעורים קודמים לדני 12 · דני למד חניה
💰 קיבלתי 360 מדני ביט · מי חייב · הכנסות
📋 תלמיד דני
💬 שלח לדני: <הודעה> · שלח לכולם: <הודעה>
📆 חבר יומן גוגל · נתק יומן
↩️ בטל פעולה אחרונה
🗓 הפעל לוז שבועי · טיוטה · אשר לוז · תעביר את דני לשלישי ב-10 · למה דני?
⚙️ מחיר 190 · עצור בוט · הפעל בוט`;

/** Waiting for the instructor: a student pick (several name matches), a broadcast, or a yes/no on something the AI understood. */
type Pending = { cmd: InstructorCmd; at: number; fromAI?: boolean; confirm?: boolean; studentId?: string };

// Commands that change data or message students. When the AI (not a fixed command) understood them, he confirms first.
const MUTATING = new Set(["approve", "reject", "block", "dayoff", "unblock", "book", "cancel", "no_show", "payment", "message", "price", "passed", "pause", "resume",
  "saw_sms", "theory", "registered", "internal_passed", "fee_paid", "failed", "prior", "birth", "test", "internal_test", "topic", "lessons_ok"]);
// Asked about even when a fixed command was typed: the student hears it at once, and it is hard to take back.
const ALWAYS_ASK = new Set(["passed", "failed"]);

function describe(c: Ctx, cmd: InstructorCmd, s?: Student): string | null {
  const name = s ? fullName(s) : "";
  // a result for a test that is still ahead is most likely a slip in the name
  const early = (x?: Student) => (x?.testDate && x.testDate > c.now.toISODate()! ? `\n⚠️ ביומן הטסט רשום רק ל-${showDate(x.testDate)}.` : "");
  const day = (d: string | null) => (isISODate(d) ? DAY_WORD(d, c.tz) : "");
  switch (cmd.command) {
    case "approve": return `לאשר את ${name}?`;
    case "reject": return `לדחות את ${name}${cmd.text ? ` (סיבה: ${cmd.text})` : ""}?`;
    case "block": {
      const d = day(cmd.date) || "היום";
      if (isHHMM(cmd.time) && isHHMM(cmd.time_to)) return `לחסום ${d} ${cmd.time}–${cmd.time_to}?`;
      if (isHHMM(cmd.time_to)) return `לחסום ${d} מתחילת היום עד ${cmd.time_to}?`;
      if (isHHMM(cmd.time)) return `לחסום ${d} מ-${cmd.time} עד סוף היום?`;
      return `לחסום את כל ${d}?`;
    }
    case "dayoff": return `לחסום את כל ${day(cmd.date) || "היום"} (יום חופש)?`;
    case "unblock": return `להסיר את החסימות ב${day(cmd.date) || "היום"}?`;
    case "book": return isISODate(cmd.date) && isHHMM(cmd.time) ? `לקבוע ל${name} שיעור ב${day(cmd.date)} בשעה ${cmd.time}${cmd.units && cmd.units !== 100 ? ` (${cmd.units / 100} יחידות)` : ""}?` : null;
    case "cancel": return `לבטל ל${name} את השיעור${isISODate(cmd.date) ? ` ב${day(cmd.date)}` : " הקרוב"}?`;
    case "no_show": return `לסמן ש${name} לא הגיע/ה לשיעור האחרון?`;
    case "payment": return cmd.amount ? `לרשום תשלום של ${nis(cmd.amount)} מ${name}${cmd.method ? ` (${cmd.method})` : ""}?` : null;
    case "message": return cmd.text ? `לשלוח ל${name}:\n"${cmd.text}"` : null;
    case "price": return cmd.amount ? `לשנות את המחיר ל-${nis(cmd.amount)} ליחידה?` : null;
    case "passed": return `לסמן ש${name} עבר/ה את הטסט המעשי ולשלוח ברכה?${early(s)}`;
    case "failed": return `לסמן ש${name} נכשל/ה בטסט? לא אשלח הודעה. האגרה תסומן כלא שולמה, כי כל טסט דורש אגרה חדשה.${early(s)}`;
    case "theory": return `לסמן ש${name} עבר/ה תאוריה ב-${showDate(parsePastDate(cmd.raw ?? "", c.now.toISODate()!) ?? c.now.toISODate()!)}?`;
    case "registered": return `לסמן ש${name} רשום/ה בברוש?`;
    case "internal_passed": return `לסמן ש${name} עבר/ה טסט פנימי?`;
    case "fee_paid": return `לסמן ש${name} שילם/ה את אגרת הטסט למשרד התחבורה?`;
    case "prior": return cmd.amount !== null ? `לרשום ל${name} ${cmd.amount} שיעורים ממורה קודם?` : null;
    case "birth": { const d = parseBirthDate(cmd.raw ?? "", c.now.toISODate()!); return d ? `לרשום ל${name} תאריך לידה ${showDate(d)}?` : null; }
    case "test": case "internal_test": return isISODate(cmd.date) && isHHMM(cmd.time) ? `לקבוע ל${name} ${cmd.command === "test" ? "טסט" : "טסט פנימי"} ב${day(cmd.date)} בשעה ${cmd.time}?` : null;
    case "topic": return cmd.text ? `לסמן ש${name} למד/ה ${cmd.text}?` : null;
    case "lessons_ok": return "לסמן שכל השיעורים שהסתיימו היום התקיימו?";
    case "pause": return "להשהות את הבוט? תלמידים לא יקבלו תשובות אוטומטיות.";
    case "resume": return "להפעיל את הבוט מחדש?";
  }
  return null;
}

/** Runs a command, or first asks "did I understand right?" when the AI parsed it and it changes something. */
async function runOrConfirm(c: Ctx, cmd: InstructorCmd, s: Student | undefined, people: Student[], fromAI: boolean) {
  // Approving and "I saw the message" ask their own, stricter question, so this one would only be asked twice.
  const own = ["approve", "saw_sms"].includes(cmd.command) && !!s && !s.medicalSeenAt;
  const q = !own && (fromAI || ALWAYS_ASK.has(cmd.command)) && MUTATING.has(cmd.command) ? describe(c, cmd, s) : null;
  if (!q) return run(c, cmd, s ? [s] : [], people);
  return ask(c, { cmd, at: Date.now(), fromAI, studentId: s?.id }, fromAI ? `הבנתי נכון? ${q}` : q);
}
/**
 * One open yes/no at a time. The button carries the moment it was asked, so a tap on an older question
 * can never say yes to a newer one.
 */
async function ask(c: Ctx, p: Pending, q: string, yes = "כן", no = "לא") {
  await setPending(c, { ...p, confirm: true });
  return c.buttons(q, [{ id: `ok:yes:${p.at}`, title: yes }, { id: `ok:no:${p.at}`, title: no }]);
}

async function setPending(c: Ctx, p: Pending | null) {
  const db = await getDb();
  await db.update(schema.conversations).set({ state: p as never }).where(eq(schema.conversations.id, c.conv.id));
}

const EMPTY: InstructorCmd = { command: "unknown", student: null, date: null, time: null, time_to: null, amount: null, method: null, units: null, text: null };
const SAW = "__saw__", GAPS = "__gaps__";

// ---------- parsing ----------
/** One of HIS topics, by name or by a part of it that fits only one. */
export function findTopic(topics: string[], q: string): string | null {
  const n = norm(q).replace(/^(את|נושא) /, "").replace(/^ה(?=\S{3,})/, "");
  if (n.length < 2) return null;
  const exact = topics.filter((x) => norm(x) === n);
  const part = exact.length ? exact : topics.filter((x) => norm(x).includes(n));
  return part.length === 1 ? part[0] : null;
}

/** Splits "<name> <rest>" by trying the longest name prefix that matches a student. */
function splitName(rest: string, people: Student[]) {
  const words = rest.trim().split(/\s+/);
  for (let n = Math.min(3, words.length); n >= 1; n--) {
    const name = words.slice(0, n).join(" ").replace(/^(ל|מ|את|של)(?=\S{2,})/, "");
    const m = matchByName(name, people);
    if (m.length) return { matches: m, name, rest: words.slice(n).join(" ") };
  }
  return { matches: [] as Student[], name: words[0] ?? "", rest: words.slice(1).join(" ") };
}

function staticCommand(text: string, now: DateTime): InstructorCmd | null {
  const t = normCommand(text);
  const base = EMPTY;
  let m: RegExpMatchArray | null;
  if (/^(עזרה|פקודות|help|\?)$/.test(t)) return { ...base, command: "help" };
  if ((m = text.trim().match(/^שלח לכולם\s*:\s*([\s\S]+)/))) return { ...base, command: "broadcast", text: m[1].trim() };
  if ((m = text.trim().match(/^שלח ל\s*([^:]+):\s*([\s\S]+)/))) return { ...base, command: "message", student: m[1].trim(), text: m[2].trim() };
  if (/^(אשר|תאשר|לאשר|תאשרי)$/.test(t)) return { ...base, command: "approve", student: "" };
  if ((m = t.match(/^(?:אשר|תאשר|לאשר|תאשרי)(?: את)? (.+)/))) return { ...base, command: "approve", student: m[1].replace(/\s*(בבקשה|תודה)$/, "") };
  if ((m = t.match(/^(?:דחה|דחי|לדחות) (.+)/))) return { ...base, command: "reject", student: m[1] };
  if (/^(בטל|תבטל|לבטל|תחזיר) (את )?(ה)?(פעולה|פקודה|דבר)( ה)? ?(אחרונה|אחרון)$|^(בטל|תבטל) (את )?(מה שעשיתי|אחרון)$/.test(t)) return { ...base, command: "undo" };
  if (/^(תלמידים|רשימת (ה)?תלמידים|כל התלמידים|התלמידים שלי)$/.test(t)) return { ...base, command: "students" };
  if (/^(הכל|הכול|כולם|כל השיעורים) (התקיים|התקיימו|הגיעו|היו)( היום)?$/.test(t)) return { ...base, command: "lessons_ok" };
  if ((m = t.match(/^ראיתי (?:את )?(?:ה ?-? ?)?(?:sms|אסמס|סמס|מסרון|הודעה|אישור)(?: ה?שני)? (?:של )?(.+)/i))) return { ...base, command: "saw_sms", student: m[1] };
  if ((m = t.match(/^(?:מה (?:עוד )?חסר|מה הסטטוס) (?:ל|של )?(.+)/)) || (m = t.match(/^(?:האם )?(.+?) (?:מוכן|מוכנה) לטסט$/)) || (m = t.match(/^(?:מוכן|מוכנה) לטסט (.+)/))) return { ...base, command: "missing", student: m[1] };
  if ((m = text.trim().match(/^תאריך (?:ה)?לידה (?:של )?(.+?)[\s:,]+(\d.*)$/))) return { ...base, command: "birth", student: m[1] };
  if ((m = t.match(/^שיעורים (?:קודמים|ממורה קודם) (?:ל|של )?(.+?) (\d{1,3})$/))) return { ...base, command: "prior", student: m[1], amount: +m[2] };
  if ((m = t.match(/^(.+?) (?:עבר|עברה) (?:את )?(?:ה)?(?:מבחן )?(?:ה)?ת[יא]+ו?וריה/))) return { ...base, command: "theory", student: m[1] };
  if ((m = t.match(/^(.+?) (?:רשום|רשומה|נרשם|נרשמה) ב?ברוש$/)) || (m = t.match(/^רשמתי (?:את )?(.+?) בברוש$/))) return { ...base, command: "registered", student: m[1] };
  if ((m = t.match(/^(.+?) (?:שילם|שילמה) (?:את )?(?:ה)?אגר(?:ה|ת (?:ה)?טסט)$/))) return { ...base, command: "fee_paid", student: m[1] };
  // "לא עבר" before "עבר", and the internal test before the real one: reading either the other way round congratulates someone who failed.
  if ((m = t.match(/^(.+?) (?:לא עבר|לא עברה|נכשל|נכשלה)(?: (?:את|ב))? ?(?:ה|ב)?(?:טסט|מבחן)?( ה?פנימי)?/)) && /טסט|מבחן|פנימי|נכשל/.test(t)) {
    return /פנימי/.test(t) ? { ...base, command: "unknown", reply: `הטסט הפנימי של ${m[1]} נשאר לא מסומן, אז אין מה לשנות.` } : { ...base, command: "failed", student: m[1] };
  }
  if ((m = t.match(/^(.+?) (?:עבר|עברה) (?:את )?(?:ה)?(?:טסט |מבחן )?(?:ה|ב)?פנימי/))) return { ...base, command: "internal_passed", student: m[1] };
  if ((m = t.match(/^(?:תקבע |קבע |לקבוע |נקבע )?טסט( פנימי)? (?:ל|של )?(.+)/))) return { ...base, command: m[1] ? "internal_test" : "test", student: m[2] };
  if ((m = t.match(/^(.+?) (?:למד|למדה|סיים|סיימה) (?:את )?(.+)/))) return { ...base, command: "topic", student: m[1], text: m[2] };
  if (/^(מי חייב|חובות|חייבים|מי לא שילם)/.test(t)) return { ...base, command: "debts" };
  if (/^הכנסות/.test(t)) return { ...base, command: "income" };
  if ((m = t.match(/^מחיר (\d{2,4})/))) return { ...base, command: "price", amount: +m[1] };
  if (/^(עצור|השהה|כבה) (את )?(ה)?בוט/.test(t)) return { ...base, command: "pause" };
  if (/^(הפעל|תפעיל|החזר) (את )?(ה)?בוט/.test(t)) return { ...base, command: "resume" };
  if ((m = t.match(/^(?:בטל|תבטל|הסר) חסימה(?: ב?)?(.*)/))) return { ...base, command: "unblock", date: parseDate(m[1] || "היום", now) };
  if ((m = t.match(/^(?:יום חופש|חופש)(?: ב?)?(.*)/))) return { ...base, command: "dayoff", date: parseDate(m[1] || "היום", now) };
  if ((m = t.match(/^(?:תחסום|חסום|לחסום|תחסמי)(?: לי)? (.+)/))) {
    const r = parseRange(m[1]);
    // The hours out first: "שלישי 14-16" was read as the date 14/16, which doesn't exist, and today was blocked instead.
    const day = r ? m[1].replace(/\d{1,2}(?::\d{2})?\s*(?:-|–|עד)\s*\d{1,2}(?::\d{2})?/, " ") : m[1];
    return { ...base, command: r ? "block" : "dayoff", date: parseDate(day, now) ?? now.toISODate(), time: r?.[0] ?? null, time_to: r?.[1] ?? null };
  }
  if ((m = t.match(/^(?:קיבלתי|התקבל|התקבלו|שילם|שילמה) (.+)/))) {
    const amount = parseAmount(m[1]);
    const who = m[1].replace(/\d[\d,]*\s*(ש"?ח|שח|₪|שקל(ים)?)?/, "").replace(/\b(ביט|bit|פייבוקס|paybox|מזומן|העברה|בנקאית|אשראי|צ'?ק|שיק|ב)\b/g, " ").replace(/^\s*(מ|מאת)\s*/, "").replace(/\s+מ(?=\S)/, " ").trim();
    return amount ? { ...base, command: "payment", amount, method: parseMethod(m[1]), student: who.replace(/^מ(?=\S{2,})/, "") } : null;
  }
  if ((m = t.match(/^(.+?) לא (הגיע|הגיעה|בא|באה)/))) return { ...base, command: "no_show", student: m[1] };
  if ((m = t.match(/^(.+?) עבר(ה)? (את ה)?(טסט|מבחן)( היום| אתמול)?$/))) return { ...base, command: "passed", student: m[1] };
  if ((m = t.match(/^(?:תקבע|קבע|לקבוע)(?: שיעור)? (?:ל|את )?(.+)/))) return { ...base, command: "book", student: m[1], units: parseUnits(m[1]) };
  if ((m = t.match(/^(?:בטל|תבטל|לבטל)(?: את)?(?: ה?שיעור)? (?:ל|של |את )?(.+)/))) return { ...base, command: "cancel", student: m[1] };
  if ((m = t.match(/^(?:תלמיד|כרטיס|פרטים של|כמה שיעורים (?:יש )?ל|כמה שיעורים עשה|כמה שיעורים עשתה)\s*(.+)/))) return { ...base, command: "student", student: m[1] };
  if (/^(השבוע|לוז השבוע|מה יש (לי )?השבוע)$/.test(t)) return { ...base, command: "schedule", text: "week" };
  if (/^(לוז|מה יש לי|מה יש לי היום|היום|מחר|מחרתיים|מה יש מחר|מה יש לי מחר)$/.test(t) || /^(מה יש )?(ב)?יום \S+$/.test(t)) {
    return { ...base, command: "schedule", date: parseDate(t.replace(/^(לוז|מה יש לי|מה יש)\s*/, "") || "היום", now) ?? now.toISODate() };
  }
  return null;
}

// ---------- entry ----------
export async function handleInstructor(c: Ctx, inbs: Inbound[]) {
  const text = inbs.filter((i) => i.kind !== "media").map((i) => i.text).join("\n").trim();
  const reply = inbs.findLast((i) => i.replyId)?.replyId;
  const db = await getDb();
  const people = await studentsOf(c.b.id);

  if (reply === "seen") return; // his tap is all that was needed
  if (reply?.startsWith("charge:")) return chargeDecision(c, reply);
  const own = (id?: string) => people.find((x) => x.id === id);
  if (reply?.startsWith("saw:") || reply?.startsWith("unsaw:")) {
    const [how, sid, and] = reply.split(":");
    await setPending(c, null);
    const s = own(sid);
    if (!s) return c.text("התלמיד הזה כבר לא ברשימה.");
    return how === "saw" ? sawSms(c, s, and === "approve") : notSeen(c, s);
  }
  if (reply?.startsWith("late:")) return lateCancel(c, reply);
  if (reply?.startsWith("undo:")) return undoReply(c, reply);
  if (reply?.startsWith("conf:") || reply?.startsWith("les:")) return lessonsReply(c, reply);
  if (reply?.startsWith("tres:")) {
    const [, lid, how] = reply.split(":");
    const [l] = await db.select().from(schema.lessons).where(and(eq(schema.lessons.id, lid), eq(schema.lessons.businessId, c.b.id))).limit(1);
    const s = own(l?.studentId);
    if (!s) return c.text("הטסט הזה כבר לא ברשימה.");
    return runOrConfirm(c, { ...EMPTY, command: how === "pass" ? "passed" : "failed", student: fullName(s) }, s, people, false);
  }
  if (reply?.startsWith("bc:")) return broadcastConfirm(c, reply);
  if (await calendarChat(c, text, reply)) return;
  const weekly = await weeklyInstructor(c, text, reply, people);
  if (weekly !== false) return weekly;
  const [conv] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, c.conv.id)).limit(1);
  const pending = conv.state as unknown as Pending | null;
  const fresh = !!pending && Date.now() - pending.at < 30 * 60_000;
  if (reply?.startsWith("pick:")) {
    const [, studentId] = reply.split(":");
    const s = people.find((x) => x.id === studentId);
    await setPending(c, null);
    if (!pending || !s) return c.text("הבקשה הזאת כבר לא פעילה. אפשר לכתוב את הפקודה שוב.");
    return runOrConfirm(c, pending.cmd, s, people, !!pending.fromAI);
  }
  // "did I understand right?" answered by a tap or a plain כן / לא
  const mine = !!pending && (reply === `ok:yes:${pending.at}` || reply === `ok:no:${pending.at}`);
  if (reply?.startsWith("ok:") && !mine) return c.text("השאלה הזאת כבר לא פעילה, אז לא עשיתי כלום. אפשר לכתוב את הבקשה שוב.");
  const yes = (mine && reply!.startsWith("ok:yes")) || (fresh && pending?.confirm && /^(כן|כן כן|נכון|יאללה|סבבה|אוקי|אוקיי|בדיוק|כ|ראיתי)$/.test(norm(text)));
  const no = (mine && reply!.startsWith("ok:no")) || (fresh && pending?.confirm && /^(לא|ביטול|בטל|עזוב|טעות)$/.test(norm(text)));
  if (yes || no) {
    await setPending(c, null);
    if (!pending?.confirm || !fresh) return c.text("הבקשה הזאת כבר לא פעילה. אפשר לכתוב אותה שוב.");
    if (no && pending.cmd.text === SAW) { const s = own(pending.studentId); if (s) return notSeen(c, s); }
    if (no) return c.text("בסדר, לא עשיתי כלום. אפשר לכתוב שוב במילים אחרות 🙂");
    return run(c, pending.cmd, people.filter((p) => p.id === pending.studentId), people);
  }

  let cmd = staticCommand(text, c.now);
  // A sentence that only looks like a fixed one ("דני סיים מאוחר") is left to the AI.
  if (cmd?.command === "topic" && !findTopic(settingsOf(c.b).topics, cmd.text ?? "")) cmd = null;
  let fromAI = false;
  if (!cmd) {
    const history = await transcript(c.conv.id, { in: "מורה", out: "עוזר" }, 6);
    cmd = await aiInstructorCommand(c.b, text, c.now, { students: people.map(fullName).filter(Boolean), history });
    fromAI = !!cmd;
    if (cmd) cmd.date = fixWeekday(cmd.date, text, c.now);
    if (cmd) await logEvent(c.b.id, "info", "ai_understood", `AI הבין פקודה: ${cmd.command}${cmd.student ? ` (${cmd.student})` : ""}${cmd.amount ? ` ${cmd.amount}` : ""}`, { text: text.slice(0, 200) });
  }
  if (cmd) cmd.raw = text;
  if (cmd?.command === "unknown" && cmd.reply && !fromAI) return c.text(cmd.reply);
  if (!cmd || cmd.command === "unknown") return c.text(cmd?.reply ? `${cmd.reply}\n\n(אפשר לכתוב "עזרה" לרשימת הדברים שאני יודע לעשות)` : `לא הבנתי את הפקודה 🤔\n\n${HELP}`);

  const needsStudent = ["approve", "reject", "book", "cancel", "no_show", "payment", "student", "message", "passed", "saw_sms", "theory", "registered", "internal_passed", "fee_paid", "failed", "prior", "birth", "missing", "test", "internal_test", "topic"].includes(cmd.command);
  if (!needsStudent) return runOrConfirm(c, cmd, undefined, people, fromAI);

  // "תאשר אותו" right after a registration alert: with exactly one student waiting, that is who he means.
  if ((cmd.command === "approve" || cmd.command === "reject") && (!cmd.student || /^(אותו|אותה|אותם|אותן|אותו בבקשה|אותה בבקשה|את זה|את הזה|אותו תודה|את התלמיד|את התלמידה|את החדש|את החדשה|החדש|החדשה)$/.test(norm(cmd.student)))) {
    const waiting = people.filter((p) => p.status === "pending_approval");
    if (waiting.length === 1) return runOrConfirm(c, { ...cmd, student: fullName(waiting[0]) }, waiting[0], people, fromAI);
    if (!waiting.length) return c.text("אין כרגע תלמידים שמחכים לאישור.");
    cmd.student = "";
    await setPending(c, { cmd, at: Date.now(), fromAI });
    return c.list(`יש ${waiting.length} תלמידים שמחכים לאישור. את מי ${cmd.command === "approve" ? "לאשר" : "לדחות"}?`, "תלמידים", waiting.slice(0, 10).map((x) => ({ id: `pick:${x.id}`, title: fullName(x).slice(0, 24), description: x.phone })));
  }
  const pool = cmd.command === "approve" || cmd.command === "reject" ? people.filter((p) => p.status === "pending_approval").concat(people.filter((p) => p.status !== "pending_approval")) : people;
  const sp = splitName(cmd.student ?? "", cmd.command === "approve" || cmd.command === "reject" ? pool.filter((p) => p.status === "pending_approval").length ? pool.filter((p) => p.status === "pending_approval") : pool : pool);
  const matches = sp.matches.length ? sp.matches : matchByName(cmd.student ?? "", pool);
  if (!matches.length) return c.text(`לא מצאתי תלמיד בשם "${cmd.student}". אפשר לכתוב שם מלא, או "תלמידים" לרשימה.`);
  // what follows the name: reason / date / time
  const rest = sp.rest;
  if (cmd.command === "reject" && !cmd.text) cmd.text = rest;
  if (["book", "cancel", "test", "internal_test"].includes(cmd.command) && rest) {
    cmd.date = cmd.date ?? parseDate(rest, c.now);
    // parseTimes leaves dates, lengths and amounts alone, so "12/2/2027" or "40 דקות" is never read as an hour
    cmd.time = cmd.time ?? parseTimes(rest.replace(/אחרי הצהריים|אחר הצהריים/g, "")).time;
    // Driving tests are held in the daytime: "טסט ב-7:40" is the morning, unlike a lesson "ב-7".
    if (/^1[89]:/.test(cmd.time ?? "") && ["test", "internal_test"].includes(cmd.command) && !/1[89]|ערב/.test(rest)) cmd.time = `0${+cmd.time!.slice(0, 2) - 12}${cmd.time!.slice(2)}`;
    cmd.units = cmd.units ?? parseUnits(rest);
  }
  if (matches.length > 1) {
    await setPending(c, { cmd, at: Date.now(), fromAI });
    return c.list(`יש כמה תלמידים שמתאימים ל"${cmd.student}". למי התכוונת?`, "תלמידים", matches.slice(0, 10).map((s) => ({ id: `pick:${s.id}`, title: fullName(s).slice(0, 24), description: s.phone })));
  }
  return runOrConfirm(c, cmd, matches[0], people, fromAI);
}

// ---------- commands ----------
async function run(c: Ctx, cmd: InstructorCmd, [s]: Student[], people: Student[]): Promise<unknown> {
  const db = await getDb();
  const st = settingsOf(c.b);
  const tz = c.tz;
  switch (cmd.command) {
    case "help": return c.text(HELP);

    case "approve": {
      if (s.status === "active") return c.text(`${fullName(s)} כבר מאושר.`);
      if (!s.medicalSeenAt && cmd.text !== SAW) return askSaw(c, s, cmd, true);
      return cmd.text === SAW ? sawSms(c, s, true) : approve(c, s);
    }
    case "saw_sms": {
      if (s.medicalSeenAt) return c.text(`כבר סימנת שראית את ה-SMS השני של ${fullName(s)}.`);
      if (cmd.text !== SAW) return askSaw(c, s, cmd, false);
      return sawSms(c, s, false);
    }
    case "theory": {
      const today = c.now.toISODate()!;
      const date = parsePastDate(cmd.raw ?? "", today);
      return mark(c, s, { theoryDate: date ?? today }, `${fullName(s)}: תאוריה עברה ב-${showDate(date ?? today)}`, date ? "" : `רשמתי את התאריך של היום. אם זה היה ביום אחר כתוב: ${s.firstName} עבר תאוריה 3.11.${today.slice(0, 4)}`);
    }
    case "registered": return mark(c, s, { schoolRegisteredAt: new Date() }, `${fullName(s)}: רישום בברוש`);
    case "internal_passed": return mark(c, s, { internalTestPassedAt: new Date() }, `${fullName(s)}: טסט פנימי עבר`);
    case "fee_paid": return mark(c, s, { feePaidAt: new Date() }, `${fullName(s)}: אגרת הטסט שולמה`);
    case "prior": {
      if (cmd.amount === null || cmd.amount > 200) return c.text(`כמה שיעורים? למשל: שיעורים קודמים ל${s.firstName} 12`);
      return mark(c, s, { priorLessons: cmd.amount }, `${fullName(s)}: ${cmd.amount} שיעורים ממורה קודם`, "הם נספרים למינימום, אז חשוב שיהיה לך רישום מהמורה הקודם.");
    }
    case "birth": {
      const d = parseBirthDate(cmd.raw ?? "", c.now.toISODate()!);
      if (!d) return c.text(`לא הצלחתי לקרוא את התאריך. למשל: תאריך לידה של ${s.firstName} 5.3.2010`);
      const from = addMonths(d, LESSON_AGE_MONTHS);
      const before = await db.select().from(schema.lessons).where(and(eq(schema.lessons.studentId, s.id), eq(schema.lessons.status, "booked"), gte(schema.lessons.startAt, new Date()), lt(schema.lessons.startAt, DateTime.fromISO(from, { zone: tz }).toJSDate())));
      return mark(c, s, { birthDate: d }, `${fullName(s)}: תאריך לידה ${showDate(d)}`, `${from > c.now.toISODate()! ? `שיעורים רק מ-${showDate(from)}.` : ""}${before.length ? `\n⚠️ כבר קבועים ${before.length} שיעורים לפני התאריך הזה, וצריך לבטל אותם: ${before.map((l) => c.fmtLesson(l)).join(", ")}` : ""}`.trim());
    }
    case "topic": {
      const topic = findTopic(st.topics, cmd.text ?? "");
      if (!topic) return c.text(st.topics.length ? `לא מצאתי נושא כזה. הנושאים שלך: ${st.topics.join(", ")}` : "עוד אין רשימת נושאים. אפשר לכתוב אותה בהגדרות.");
      if (s.topics.includes(topic)) return c.text(`${topic} כבר מסומן אצל ${fullName(s)}.`);
      const done = [...s.topics, topic];
      return mark(c, s, { topics: done }, `${fullName(s)}: סומן הנושא "${topic}"`, `${done.filter((x) => st.topics.includes(x)).length} מתוך ${st.topics.length} נושאים.`);
    }
    case "missing": {
      const today = c.now.toISODate()!;
      const day = s.testDate && s.testDate >= today ? s.testDate : today;
      const start = await clearedToStart(c.b, s, day);
      const gaps = await testGaps(c.b, s, day, today);
      if (s.status === "passed") return c.text(`אצל ${fullName(s)} כבר סומן שהטסט עבר.`);
      const head = start.ok ? "אפשר לקבוע שיעורים ✅" : `⛔ עוד אסור לקבוע שיעור:\n${start.blockers.map((x) => `• ${x.instructor}`).join("\n")}`;
      const seen = new Set(start.ok ? [] : start.blockers.map((x) => x.code));
      const rest = gaps.filter((g) => !seen.has(g.code));
      return c.text(`📋 ${fullName(s)}\n${head}\n\n${rest.length ? `לפני טסט חסר:\n${rest.map((g) => `• ${g.instructor}`).join("\n")}` : "לפי מה שסימנת לא חסר כלום לטסט. ההחלטה מתי לגשת היא שלך."}`);
    }
    case "test": case "internal_test": {
      const real = cmd.command === "test", label = real ? "טסט" : "טסט פנימי";
      if (!isISODate(cmd.date) || !isHHMM(cmd.time)) return c.text(`לאיזה יום ושעה? למשל: ${label} ל${s.firstName} 12/2 ב-10:20`);
      const r = await bookLesson(c.b, { student: s, dateISO: cmd.date, time: cmd.time, units: 100, source: "instructor", ignoreHours: true, kind: real ? "external_test" : "internal_test",
        fixedPrice: real ? st.externalTestPrice : st.internalTestPrice, allowGaps: cmd.text === GAPS, now: c.now });
      if (!r.ok && r.reason === "blocked") return c.text(`לא קבעתי ${label} ל${fullName(s)}:\n${r.blockers.map((x) => `• ${x.instructor}`).join("\n")}`);
      if (!r.ok && r.reason === "gaps") return ask(c, { cmd: { ...cmd, text: GAPS }, at: Date.now(), studentId: s.id }, `לפני טסט ב${DAY_WORD(cmd.date, tz)} חסר אצל ${fullName(s)}:\n${r.blockers.map((x) => `• ${x.instructor}`).join("\n")}\n\nלקבוע בכל זאת?`, "לקבוע בכל זאת", "לא לקבוע");
      if (!r.ok) return c.text(`${cmd.time} ב${DAY_WORD(cmd.date, tz)} תפוס ביומן.`);
      const changes: Change[] = [{ table: "lessons", id: r.lesson.id, before: null, after: { status: "booked" } }];
      if (real) changes.push(await change("students", s.id, { testDate: cmd.date }));
      const when = `${DAY_WORD(cmd.date, tz)} בשעה ${cmd.time}`;
      await remember(c.b, { label: `${label} ל${fullName(s)}, ${when}`, sid: s.id, changes, tell: `ה${label} ב${when} לא קבוע ביומן. אם יש שאלה, המורה יענה.` });
      const ok = await messageStudent(c.b, s, real ? `היי ${s.firstName}, ${testDayText(when)}` : `היי ${s.firstName}, נקבע לך טסט פנימי 📅 ${when}.`, { name: st.templates.studentNotice, params: [s.firstName, `נקבע לך ${label} ב${when}`] });
      return c.text(`נקבע ${label} ✅ ${fullName(s)}, ${when}. ${sentNote(ok)}${real ? "\nזה רק ביומן שלנו. ההזמנה עצמה נעשית בברוש." : ""}`);
    }
    case "failed": {
      const label = `${fullName(s)}: הטסט לא עבר`;
      const changes = [await change("students", s.id, { testDate: null, feePaidAt: null })];
      await remember(c.b, { label, sid: s.id, changes });
      return c.text(`נרשם: ${label}. לא שלחתי הודעה.\nלטסט הבא צריך לשלם אגרה חדשה ולהגיש אותו שוב.`);
    }
    case "lessons_ok": return confirmLessons(c, await waitingLessons(c));
    case "undo": {
      const u = await lastUndoable(c.b);
      if (!u) return c.text("אין פעולה מהיממה האחרונה שאפשר לבטל. הודעות שכבר נשלחו אי אפשר להחזיר.");
      return c.buttons(`לבטל את הפעולה הזאת?\n"${u.label}" (${DateTime.fromJSDate(u.at, { zone: tz }).toFormat("d/M HH:mm")})`, [{ id: `undo:${u.id}`, title: "כן, לבטל" }, { id: "undo:no", title: "לא" }]);
    }
    case "students": {
      if (!people.length) return c.text("עוד אין תלמידים.");
      const he = { registering: "באמצע הרשמה", pending_approval: "ממתין לאישור", active: "", rejected: "נדחה", passed: "עבר טסט", inactive: "לא פעיל" };
      return c.text(`${people.length} תלמידים:\n${people.slice(0, 60).map((p) => `• ${fullName(p) || p.phone}${he[p.status] ? ` (${he[p.status]})` : !p.medicalSeenAt ? " (לא סומן SMS)" : ""}`).join("\n")}`);
    }
    case "reject": {
      const reason = (cmd.text ?? "").trim();
      await db.update(schema.students).set({
        status: "rejected", rejectReason: reason,
        idStatus: s.idStatus === "pending" ? "missing" : s.idStatus, sms1Status: s.sms1Status === "pending" ? "missing" : s.sms1Status,
        sms2Status: s.sms2Status === "pending" ? "missing" : s.sms2Status, idMediaUrl: null, sms1MediaUrl: null, sms2MediaUrl: null, idNumberEnc: null, idLast4: "",
      }).where(eq(schema.students.id, s.id));
      const ok = await messageStudent(c.b, s, `היי ${s.firstName}, המורה עבר על הפרטים ועוד אי אפשר להתחיל.${reason ? `\nהסיבה: ${reason}` : ""}\nאפשר לשלוח שוב את המסמכים כאן, ואעביר אותם לאישור.`,
        { name: st.templates.studentNotice, params: [s.firstName, `ההרשמה לא אושרה${reason ? `: ${reason}` : ""}`] });
      return c.text(`${fullName(s)} נדחה. ${sentNote(ok)}`);
    }

    case "schedule": {
      const week = cmd.text === "week";
      const from = week ? c.now.startOf("day") : DateTime.fromISO(cmd.date ?? c.now.toISODate()!, { zone: tz }).startOf("day");
      const to = week ? from.plus({ days: 7 }) : from.plus({ days: 1 });
      const rows = await lessonsBetween(c.b, from.toJSDate(), to.toJSDate());
      const blocks = await db.select().from(schema.blocks).where(and(eq(schema.blocks.businessId, c.b.id), lt(schema.blocks.startAt, to.toJSDate()), gte(schema.blocks.endAt, from.toJSDate())));
      if (!rows.length && !blocks.length) return c.text(week ? "השבוע אין שיעורים." : `אין שיעורים ב${DAY_WORD(from.toISODate()!, tz)}.`);
      const byDay = new Map<string, string[]>();
      for (const { l, s: stu } of rows) {
        const d = DateTime.fromJSDate(l.startAt, { zone: tz });
        const line = `${d.toFormat("HH:mm")}–${DateTime.fromJSDate(l.endAt, { zone: tz }).toFormat("HH:mm")} ${fullName(stu)}${kindLabel(l) ? ` (${kindLabel(l)})` : l.units !== 100 ? ` (${l.units / 100})` : ""}${l.status === "no_show" ? " ❌ לא הגיע" : ""}${l.pickup ? ` 📍${l.pickup}` : ""}`;
        byDay.set(d.toISODate()!, [...(byDay.get(d.toISODate()!) ?? []), line]);
      }
      for (const bl of blocks) {
        const d = DateTime.fromJSDate(bl.startAt, { zone: tz });
        byDay.set(d.toISODate()!, [...(byDay.get(d.toISODate()!) ?? []), `${d.toFormat("HH:mm")}–${DateTime.fromJSDate(bl.endAt, { zone: tz }).toFormat("HH:mm")} 🚫 חסום${bl.reason ? ` (${bl.reason})` : ""}`]);
      }
      const out = [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([d, lines]) => `*${DAY_WORD(d, tz)}*\n${lines.sort().join("\n")}`).join("\n\n");
      return c.text(out);
    }

    case "block": case "dayoff": {
      const date = isISODate(cmd.date) ? cmd.date : c.now.toISODate()!;
      const day = DateTime.fromISO(date, { zone: tz });
      const from = cmd.command === "block" && isHHMM(cmd.time) ? DateTime.fromISO(`${date}T${cmd.time}`, { zone: tz }) : day.startOf("day");
      const to = cmd.command === "block" && isHHMM(cmd.time_to) ? DateTime.fromISO(`${date}T${cmd.time_to}`, { zone: tz }) : day.endOf("day");
      await db.insert(schema.blocks).values({ businessId: c.b.id, startAt: from.toJSDate(), endAt: to.toJSDate(), reason: cmd.command === "dayoff" ? "יום חופש" : "" });
      const clash = (await lessonsBetween(c.b, from.toJSDate(), to.toJSDate())).filter(({ l }) => l.status === "booked" && l.endAt > from.toJSDate());
      const what = cmd.command === "dayoff" ? `את כל ${DAY_WORD(date, tz)}` : `${DAY_WORD(date, tz)} ${from.toFormat("HH:mm")}–${to.toFormat("HH:mm")}`;
      return c.text(`חסמתי ${what} 🚫${clash.length ? `\n⚠️ יש בזמן הזה ${clash.length} שיעורים שכבר נקבעו: ${clash.map(({ s: x }) => fullName(x)).join(", ")}. החסימה לא מבטלת אותם. לביטול: בטל ל<שם> ${day.toFormat("d/M")}` : ""}`);
    }
    case "unblock": {
      const date = isISODate(cmd.date) ? cmd.date : c.now.toISODate()!;
      const day = DateTime.fromISO(date, { zone: tz });
      const del = await db.delete(schema.blocks).where(and(eq(schema.blocks.businessId, c.b.id), gte(schema.blocks.startAt, day.startOf("day").toJSDate()), lt(schema.blocks.startAt, day.endOf("day").toJSDate()))).returning();
      return c.text(del.length ? `${del.length === 1 ? "הסרתי את החסימה" : `הסרתי ${del.length} חסימות`} ב${DAY_WORD(date, tz)} ✅` : `אין חסימות ב${DAY_WORD(date, tz)}.`);
    }

    case "book": {
      if (!isISODate(cmd.date) || !isHHMM(cmd.time)) return c.text(`לאיזה יום ושעה? למשל: תקבע ל${s.firstName} מחר ב-10`);
      const units = cmd.units && [100, 150, 200, 300].includes(cmd.units) ? cmd.units : 100;
      const r = await bookLesson(c.b, { student: s, dateISO: cmd.date, time: cmd.time, units, source: "instructor", ignoreHours: true });
      if (!r.ok && r.reason === "blocked") {
        const only = r.blockers.length === 1 && r.blockers[0].code === "medical_missing";
        await c.text(`לא קבעתי. ל${fullName(s)} עוד אסור שיעור ב${DAY_WORD(cmd.date, tz)}:\n${r.blockers.map((x) => `• ${x.instructor}`).join("\n")}`);
        return only ? askSaw(c, s, { ...EMPTY, command: "saw_sms", student: fullName(s) }, false) : undefined;
      }
      if (!r.ok) return c.text(`${cmd.time} ב${DAY_WORD(cmd.date, tz)} תפוס.`);
      await remember(c.b, { label: `שיעור ל${fullName(s)}, ${c.fmtLesson(r.lesson)}`, sid: s.id, changes: [{ table: "lessons", id: r.lesson.id, before: null, after: { status: "booked" } }], tell: `השיעור ב${c.fmtLesson(r.lesson)} בוטל.` });
      const ok = await messageStudent(c.b, s, `היי ${s.firstName}, המורה קבע לך שיעור 📅 ${DAY_WORD(cmd.date, tz)} בשעה ${cmd.time}.`, { name: st.templates.studentNotice, params: [s.firstName, `נקבע לך שיעור ב${DAY_WORD(cmd.date, tz)} בשעה ${cmd.time}`] });
      return c.text(`נקבע ✅ ${fullName(s)}, ${c.fmtLesson(r.lesson)}. ${sentNote(ok)}`);
    }
    case "cancel": {
      const future = await db.select().from(schema.lessons).where(and(eq(schema.lessons.studentId, s.id), eq(schema.lessons.status, "booked"), gte(schema.lessons.startAt, (cmd.date === c.now.toISODate() ? c.now.startOf("day") : c.now).toJSDate()))).orderBy(schema.lessons.startAt);
      const l = isISODate(cmd.date) ? future.find((x) => DateTime.fromJSDate(x.startAt, { zone: tz }).toISODate() === cmd.date) : future[0];
      if (!l) return c.text(`ל${fullName(s)} אין שיעור${isISODate(cmd.date) ? ` ב${DAY_WORD(cmd.date, tz)}` : " קרוב"}.`);
      const ch = await change("lessons", l.id, { status: "cancelled", cancelledAt: new Date(), cancelledBy: "instructor", charge: 0 });
      const chs = l.kind === "external_test" ? [ch, await change("students", s.id, { testDate: null })] : [ch];
      await remember(c.b, { label: `ביטול השיעור של ${fullName(s)}, ${c.fmtLesson(l)}`, sid: s.id, changes: chs, tell: `השיעור ב${c.fmtLesson(l)} לא בוטל, הוא נשאר קבוע.` });
      const ok = await messageStudent(c.b, s, { type: "buttons", text: `היי ${s.firstName}, המורה ביטל את השיעור ב${c.fmtLesson(l)} 🙏\nלקבוע מועד אחר?`, buttons: [{ id: "act:book", title: "לקבוע מועד אחר" }, { id: "act:later", title: "לא עכשיו" }] },
        { name: st.templates.studentNotice, params: [s.firstName, `השיעור ב${c.fmtLesson(l)} בוטל על ידי המורה`] });
      await c.text(`ביטלתי ✅ ${fullName(s)}, ${c.fmtLesson(l)}. ${sentNote(ok)}${l.kind === "external_test" ? "\n⚠️ זה ביטל רק את הרישום ביומן. בברוש הטסט עדיין קבוע." : ""}`);
      return slotFreed(c.b, l, c.now);
    }
    case "no_show": {
      const [l] = await db.select().from(schema.lessons).where(and(eq(schema.lessons.studentId, s.id), inArray(schema.lessons.status, ["booked", "completed"]), lt(schema.lessons.startAt, new Date()))).orderBy(schema.lessons.startAt).then((r) => r.reverse());
      if (!l) return c.text(`לא מצאתי שיעור של ${fullName(s)} שכבר התחיל.`);
      return applyAbsence(c, s, l, "no_show");
    }
    case "payment": {
      if (!cmd.amount || cmd.amount <= 0) return c.text("כמה התקבל? למשל: קיבלתי 360 מדני ביט");
      const [pay] = await db.insert(schema.payments).values({ businessId: c.b.id, studentId: s.id, amount: cmd.amount, method: cmd.method ?? "", receivedBy: "whatsapp" }).returning();
      await remember(c.b, { label: `תשלום ${nis(cmd.amount)} מ${fullName(s)}`, sid: s.id, changes: [{ table: "payments", id: pay.id, before: null, after: { amount: cmd.amount } }], tell: `התשלום של ${nis(cmd.amount)} נרשם בטעות ובוטל.` });
      const bal = await balanceOf(s.id);
      const ok = await messageStudent(c.b, s, `היי ${s.firstName}, קיבלנו תשלום של ${nis(cmd.amount)}${cmd.method ? ` ב${cmd.method}` : ""} 🙏\n${bal.balance > 0 ? `יתרה לתשלום: ${nis(bal.balance)}` : bal.balance < 0 ? `יש לך זכות של ${nis(-bal.balance)}` : "אין יתרה פתוחה 👌"}`,
        { name: st.templates.studentNotice, params: [s.firstName, `התקבל תשלום של ${nis(cmd.amount)}`] });
      return c.text(`נרשם ✅ ${nis(cmd.amount)} מ${fullName(s)}${cmd.method ? ` (${cmd.method})` : ""}.\n${bal.balance > 0 ? `עוד חייב ${nis(bal.balance)}` : bal.balance < 0 ? `יש זכות של ${nis(-bal.balance)}` : "הכל שולם 👌"}. ${sentNote(ok)}`);
    }
    case "debts": {
      const rows = (await Promise.all(people.map(async (p) => ({ p, bal: await balanceOf(p.id) })))).filter((x) => x.bal.balance > 0).sort((a, b) => b.bal.balance - a.bal.balance);
      if (!rows.length) return c.text("אף אחד לא חייב 🎉");
      return c.text(`מי חייב (סה״כ ${nis(rows.reduce((a, x) => a + x.bal.balance, 0))}):\n${rows.map((x) => `• ${fullName(x.p)}: ${nis(x.bal.balance)}`).join("\n")}`);
    }
    case "income": {
      const from = c.now.startOf("month").toJSDate(), to = c.now.endOf("month").toJSDate();
      const ps = await db.select().from(schema.payments).where(and(eq(schema.payments.businessId, c.b.id), gte(schema.payments.paidAt, from), lt(schema.payments.paidAt, to)));
      const past = (await lessonsBetween(c.b, from, new Date())).filter(({ l }) => l.endAt < new Date() && ["booked", "completed"].includes(l.status) && l.kind !== "external_test");
      const given = past.filter(({ l }) => l.confirmedAt), open = past.length - given.length;
      const byMethod = new Map<string, number>();
      for (const p of ps) byMethod.set(p.method || "אחר", (byMethod.get(p.method || "אחר") ?? 0) + p.amount);
      return c.text(`הכנסות ${c.now.toFormat("M/yyyy")}: ${nis(ps.reduce((a, p) => a + p.amount, 0))} (${ps.length} תשלומים)\n${[...byMethod].map(([m, v]) => `• ${m}: ${nis(v)}`).join("\n")}\nשיעורים שאישרת החודש: ${given.reduce((a, { l }) => a + l.units, 0) / 100}${open ? ` (ועוד ${open} מחכים לאישור)` : ""}`);
    }
    case "student": {
      const bal = await balanceOf(s.id);
      const next = await db.select().from(schema.lessons).where(and(eq(schema.lessons.studentId, s.id), eq(schema.lessons.status, "booked"), gte(schema.lessons.startAt, new Date()))).orderBy(schema.lessons.startAt).limit(1);
      const total = lessonsTowardTest(s, bal, st);
      const statusHe = { registering: "באמצע הרשמה", pending_approval: "ממתין לאישור", active: "פעיל", rejected: "נדחה", passed: "עבר טסט", inactive: "לא פעיל" }[s.status];
      const d = (v: Date | null) => (v ? showDate(DateTime.fromJSDate(v, { zone: tz }).toISODate()!) : "לא סומן");
      // The full ID number is never written into a chat. It is in the panel, behind a tap.
      return c.text(`📋 ${fullName(s)} · ${s.phone}\nסטטוס: ${statusHe}\n${s.street} ${s.houseNumber}, ${s.city} · ${s.gear === "auto" ? "אוטומט" : s.gear === "manual" ? "ידני" : ""}\nתאריך לידה: ${s.birthDate ? showDate(s.birthDate) : "חסר"}${s.idLast4 ? ` · ת״ז מסתיימת ב-${s.idLast4}` : ""}\nSMS שני: ${d(s.medicalSeenAt)} · תאוריה: ${s.theoryDate ? showDate(s.theoryDate) : "לא סומן"} · ברוש: ${d(s.schoolRegisteredAt)}\nפנימי: ${d(s.internalTestPassedAt)} · אגרה: ${d(s.feePaidAt)}${s.testDate ? ` · טסט: ${showDate(s.testDate)}` : ""}\nשיעורים שאישרת: ${total} מתוך ${st.minLessonsForTest}${s.priorLessons ? ` (כולל ${s.priorLessons} ממורה קודם)` : ""}${bal.waitingLessons ? `, ועוד ${bal.waitingLessons} מחכים לאישור שלך` : ""}${st.topics.length ? `\nנושאים: ${s.topics.filter((x) => st.topics.includes(x)).length} מתוך ${st.topics.length}` : ""}\nיתרה: ${nis(bal.balance)} (שולם ${nis(bal.paid)})\nשיעור הבא: ${next[0] ? c.fmtLesson(next[0]) : "אין"}`);
    }
    case "message": {
      if (!cmd.text) return c.text("מה לשלוח? למשל: שלח לדני: מחר אני מגיע ב-8");
      const ok = await messageStudent(c.b, s, `הודעה מהמורה:\n${cmd.text}`, { name: st.templates.studentNotice, params: [s.firstName, cmd.text] });
      return c.text(ok ? `נשלח ל${fullName(s)} ✅` : `ההודעה ל${fullName(s)} לא יצאה. ${sentNote(false).trim()}`);
    }
    case "broadcast": {
      if (!cmd.text) return c.text("מה לשלוח לכולם?");
      const n = people.filter((p) => p.status === "active").length;
      const at = Date.now();
      await setPending(c, { cmd, at });
      return c.buttons(`לשלוח ל-${n} התלמידים הפעילים?\n\n"${cmd.text}"`, [{ id: `bc:yes:${at}`, title: "כן, לשלוח" }, { id: `bc:no:${at}`, title: "ביטול" }]);
    }
    case "price": {
      if (!cmd.amount || cmd.amount < 30 || cmd.amount > 2000) return c.text("מה המחיר החדש ליחידת שיעור? למשל: מחיר 190");
      const settings = { ...c.b.settings, driving: { ...st, unitPrice: cmd.amount } };
      await db.update(schema.businesses).set({ settings }).where(eq(schema.businesses.id, c.b.id));
      return c.text(`המחיר עודכן ל-${nis(cmd.amount)} ליחידה ✅\nשיעורים שכבר נקבעו נשארים במחיר הקודם.`);
    }
    case "passed": {
      const ch = await change("students", s.id, { status: "passed" });
      await remember(c.b, { label: `${fullName(s)}: הטסט עבר`, sid: s.id, changes: [ch], tell: "ההודעה שעברת את הטסט נשלחה בטעות. התוצאה הקובעת היא זו שמגיעה ב-SMS ממשרד התחבורה." });
      const ok = await messageStudent(c.b, s, passedText(s, c.now.toISODate()!), { name: st.templates.studentNotice, params: [s.firstName, "מזל טוב על הטסט! אסור לנהוג לפני תשלום על הרישיון"] });
      const left = await db.select().from(schema.lessons).where(and(eq(schema.lessons.studentId, s.id), eq(schema.lessons.status, "booked"), gte(schema.lessons.startAt, new Date()))).orderBy(schema.lessons.startAt);
      return c.text(`${fullName(s)}: הטסט סומן כעבר 🎉 ${sentNote(ok)}${left.length ? `\nעוד קבוע ביומן: ${left.map((l) => c.fmtLesson(l)).join(", ")}. לביטול: בטל ל${s.firstName}` : ""}`);
    }
    case "pause": case "resume": {
      await db.update(schema.businesses).set({ botEnabled: cmd.command === "resume" }).where(eq(schema.businesses.id, c.b.id));
      return c.text(cmd.command === "resume" ? "הבוט חזר לענות לתלמידים ✅" : "הבוט מושהה ⏸ תלמידים לא יקבלו תשובות אוטומטיות. פקודות שלך עדיין עובדות. להפעלה: הפעל בוט");
    }
  }
  return c.text(HELP);
}

// ---------- the student's path ----------
/** Writes a mark he made, with what was there before. */
async function mark(c: Ctx, s: Student, patch: Partial<Student>, label: string, extra = "") {
  const ch = await change("students", s.id, patch);
  await remember(c.b, { label, sid: s.id, changes: [ch] });
  return c.text(`נרשם ✅ ${label}.${extra ? `\n${extra}` : ""}`);
}

async function askSaw(c: Ctx, s: Student, cmd: InstructorCmd, approving: boolean) {
  await setPending(c, { cmd: { ...cmd, text: SAW }, at: Date.now(), confirm: true, studentId: s.id });
  if (s.sms2Status === "missing") await c.text(`${fullName(s)} עוד לא שלח כאן צילום של ה-SMS השני. אם ראית אותו בדרך אחרת אפשר לסמן.`);
  return c.send(sawQuestion(s, approving));
}

/** "I saw the second SMS and it is this student's": the only thing that opens lessons, and only he can say it. */
async function sawSms(c: Ctx, s: Student, andApprove: boolean) {
  const db = await getDb();
  if (!s.medicalSeenAt) {
    const now = new Date();
    const ch = await change("students", s.id, { medicalSeenAt: now, sms2Status: "approved" });
    await db.update(schema.students).set({ sms2MediaUrl: null }).where(eq(schema.students.id, s.id)); // the picture is not kept
    await remember(c.b, { label: `ראית את ה-SMS השני של ${fullName(s)}`, sid: s.id, changes: [ch] });
    s = { ...s, medicalSeenAt: now, sms2Status: "approved", sms2MediaUrl: null };
  }
  if (andApprove && s.status !== "active") return approve(c, s);
  if (s.status === "pending_approval") return c.text(`סימנתי שראית את ה-SMS של ${fullName(s)} ✅\nההרשמה עוד מחכה לאישור שלך. לאישור כתוב: אשר ${fullName(s)}`);
  const m = approvedMessage(c.b, s);
  const ok = s.status === "active" && await messageStudent(c.b, s, m.out, { name: settingsOf(c.b).templates.studentNotice, params: [s.firstName, m.short] });
  return c.text(`סימנתי שראית את ה-SMS של ${fullName(s)} ✅${s.status === "active" ? ` ${sentNote(ok)}` : ""}`);
}

async function notSeen(c: Ctx, s: Student) {
  const db = await getDb();
  if (s.medicalSeenAt) return c.text(`כבר סימנת קודם שראית את ה-SMS של ${fullName(s)}. אם זאת טעות כתוב: בטל פעולה אחרונה`);
  await db.update(schema.students).set({ sms2Status: "missing", sms2MediaUrl: null }).where(eq(schema.students.id, s.id));
  await messageStudent(c.b, s, `היי ${s.firstName}, לפני שיעור ראשון המורה צריך לראות את ה-SMS השני ממשרד התחבורה, זה שכתוב בו שבדיקות הראייה תקינות ואפשר להתחיל בלימודי הנהיגה המעשיים.\nכשיש לך אותו, שלח לי כאן צילום מסך.`,
    { name: settingsOf(c.b).templates.studentNotice, params: [s.firstName, "המורה צריך צילום של ה-SMS השני ממשרד התחבורה"] });
  return c.text(`לא סימנתי, ו${fullName(s)} לא יכול/ה לקבוע שיעור. ביקשתי צילום של ה-SMS השני.`);
}

async function approve(c: Ctx, s: Student) {
  const db = await getDb();
  const ch = await change("students", s.id, { status: "active", idStatus: s.idNumberEnc ? "approved" : "missing", rejectReason: "" });
  await db.update(schema.students).set({ idMediaUrl: null, sms1MediaUrl: null, sms2MediaUrl: null }).where(eq(schema.students.id, s.id)); // pictures are not kept after the decision
  await remember(c.b, { label: `אישור ההרשמה של ${fullName(s)}`, sid: s.id, changes: [ch], tell: "האישור נשלח בטעות, והפרטים שלך עוד אצל המורה." });
  const now = { ...s, status: "active" as const };
  const m = approvedMessage(c.b, now);
  const ok = await messageStudent(c.b, s, m.out, { name: settingsOf(c.b).templates.studentNotice, params: [s.firstName, m.short] });
  const may = await clearedToStart(c.b, now, c.now.toISODate()!);
  return c.text(`אישרתי את ${fullName(s)} ✅ ${sentNote(ok)}${may.ok ? "" : `\nעוד לפני שיעור ראשון:\n${may.blockers.map((x) => `• ${x.instructor}`).join("\n")}`}${s.idNumberEnc ? "" : "\nחסר מספר תעודת זהות, וצריך אותו לספר התלמידים."}\nלא לשכוח לרשום גם בברוש. אחרי זה כתוב: רשמתי את ${fullName(s)} בברוש`);
}

// ---------- did the lessons take place? ----------
/** Lessons that ended in the last two months and he hasn't said anything about. Tests are asked about apart. */
export async function waitingLessons(c: Pick<Ctx, "b">, now = new Date()) {
  const db = await getDb();
  return db.select({ l: schema.lessons, s: schema.students }).from(schema.lessons).innerJoin(schema.students, eq(schema.students.id, schema.lessons.studentId))
    .where(and(eq(schema.lessons.businessId, c.b.id), inArray(schema.lessons.status, ["booked", "completed"]), isNull(schema.lessons.confirmedAt), ne(schema.lessons.kind, "external_test"),
      lt(schema.lessons.endAt, now), gte(schema.lessons.endAt, new Date(now.getTime() - 60 * 864e5)))).orderBy(schema.lessons.startAt);
}
async function confirmLessons(c: Ctx, rows: Awaited<ReturnType<typeof waitingLessons>>) {
  if (!rows.length) return c.text("אין שיעורים שמחכים לאישור 👌");
  const changes: Change[] = [];
  for (const { l } of rows) changes.push(await change("lessons", l.id, { status: "completed", confirmedAt: new Date() }));
  await remember(c.b, { label: rows.length === 1 ? `אישור השיעור של ${fullName(rows[0].s)}` : `אישור ${rows.length} שיעורים`, changes });
  return c.text(`אישרתי ${rows.length === 1 ? "שיעור אחד" : `${rows.length} שיעורים`} ✅\n${rows.map(({ l, s }) => `• ${fullName(s)}, ${c.fmtLesson(l)}`).join("\n")}`);
}
async function lessonsReply(c: Ctx, reply: string): Promise<unknown> {
  const db = await getDb();
  const [what, how, id] = reply.split(":");
  const rows = await waitingLessons(c);
  if (what === "conf") {
    // Only the lessons that were on the list he answered, never one that ended since.
    const [e] = await db.select().from(schema.events).where(and(eq(schema.events.id, id), eq(schema.events.businessId, c.b.id))).limit(1);
    const ids = new Set((e?.data?.ids as string[] | undefined) ?? []);
    const open = rows.filter(({ l }) => ids.has(l.id));
    if (how === "all") return confirmLessons(c, open);
    if (!open.length) return c.text("אין שיעורים שמחכים לאישור 👌");
    return c.list("באיזה שיעור היה שינוי?", "שיעורים", [...open.slice(0, 9).map(({ l, s }) => {
      const d = DateTime.fromJSDate(l.startAt, { zone: c.tz });
      return { id: `les:one:${l.id}:${id}`, title: `${fullName(s)}`.slice(0, 24), description: `${DAY_WORD(d.toISODate()!, c.tz)} ${d.toFormat("HH:mm")}` };
    }), { id: `conf:all:${id}`, title: "כל השאר התקיימו" }]);
  }
  const [, , lid, ev] = reply.split(":");
  const row = rows.find(({ l }) => l.id === lid);
  if (!row) return c.text("על השיעור הזה כבר עניתי לך קודם. לתיקון אפשר לכתוב: בטל פעולה אחרונה");
  const title = `${fullName(row.s)}, ${c.fmtLesson(row.l)}`;
  if (how === "one") return c.buttons(`${title}: מה קרה?`, [{ id: `les:yes:${lid}:${ev}`, title: "התקיים" }, { id: `les:no:${lid}:${ev}`, title: "לא הגיע" }, { id: `les:off:${lid}:${ev}`, title: "בוטל, בלי חיוב" }]);
  if (how === "yes") await confirmLessons(c, [row]);
  else if (how === "no") await applyAbsence(c, row.s, row.l, "no_show");
  else {
    const ch = await change("lessons", lid, { status: "cancelled", cancelledAt: new Date(), cancelledBy: "instructor", charge: 0 });
    await remember(c.b, { label: `${title} סומן כבוטל`, sid: row.s.id, changes: [ch] });
    await c.text(`סימנתי שבוטל בלי חיוב: ${title}.`);
  }
  return (await waitingLessons(c)).length && ev ? lessonsReply(c, `conf:some:${ev}`) : undefined;
}

async function undoReply(c: Ctx, reply: string) {
  if (reply === "undo:no") return c.text("בסדר, הכול נשאר כמו שהוא.");
  const r = await undo(c.b, reply.slice(5));
  if (r.ok) return c.text(`החזרתי את המצב לקדמותו ↩️\n"${r.label}" כבר לא בתוקף.${r.told ? " שלחתי לתלמיד תיקון." : r.told === false && r.meant ? `\n${sentNote(false).trim()}` : ""}`);
  return c.text(r.why === "changed" ? `לא ביטלתי: "${r.label}" כבר השתנה מאז. אפשר לתקן בפאנל.` : r.why === "taken" ? "לא ביטלתי: השעה הזאת כבר תפוסה ביומן." : "הפעולה הזאת כבר בוטלה או שעברה יממה, אז אי אפשר לבטל אותה מכאן.");
}

/** A student asked to cancel too late. He decides, and the student hears the decision. */
async function lateCancel(c: Ctx, reply: string) {
  const [, lid, how] = reply.split(":");
  const db = await getDb();
  const [row] = await db.select({ l: schema.lessons, s: schema.students }).from(schema.lessons).innerJoin(schema.students, eq(schema.students.id, schema.lessons.studentId)).where(and(eq(schema.lessons.id, lid), eq(schema.lessons.businessId, c.b.id))).limit(1);
  if (!row || row.l.status !== "booked") return c.text("השיעור הזה כבר לא קבוע.");
  const { l, s } = row;
  const tell = (t: string) => messageStudent(c.b, s, `היי ${s.firstName}, ${t}`, { name: settingsOf(c.b).templates.studentNotice, params: [s.firstName, t] });
  if (how === "keep") return c.text(`השיעור נשאר קבוע. ${sentNote(await tell(`השיעור ב${c.fmtLesson(l)} נשאר קבוע.`))}`);
  if (how === "free") {
    const ch = await change("lessons", l.id, { status: "cancelled", cancelledAt: new Date(), cancelledBy: "student_late", charge: 0 });
    await remember(c.b, { label: `ביטול השיעור של ${fullName(s)}, ${c.fmtLesson(l)}`, sid: s.id, changes: [ch], tell: `השיעור ב${c.fmtLesson(l)} לא בוטל, הוא נשאר קבוע.` });
    const ok = await tell(`השיעור ב${c.fmtLesson(l)} בוטל בלי חיוב.`);
    return c.text(`ביטלתי בלי חיוב: ${fullName(s)}, ${c.fmtLesson(l)}. ${sentNote(ok)}`);
  }
  const charge = await applyAbsence(c, s, l, "late_cancel");
  const ok = await tell(`השיעור ב${c.fmtLesson(l)} בוטל.${charge ? ` לפי התנאים יש חיוב של ${nis(charge)}.` : charge === 0 ? " בלי חיוב." : " לגבי חיוב, המורה יחליט."}`);
  if (!ok) await c.text(sentNote(false).trim());
}

/** A late cancellation or a no-show: charged by the instructor's rule, or he is asked (then null is returned). */
export async function applyAbsence(c: Ctx, s: Student, l: Lesson, kind: "no_show" | "late_cancel"): Promise<number | null> {
  const st = settingsOf(c.b);
  const rule = kind === "no_show" ? st.noShowCharge : st.lateCancelCharge;
  const full = lessonPrice(l);
  const charge = rule === "full" ? full : rule === "half" ? Math.round(full / 2) : 0;
  const what = `${fullName(s)}, ${c.fmtLesson(l)}`, head = kind === "no_show" ? "שלא הגיע" : "ביטול מאוחר";
  const ch = await change("lessons", l.id, { status: kind === "no_show" ? "no_show" : "cancelled", confirmedAt: null, cancelledAt: new Date(), cancelledBy: kind === "no_show" ? "no_show" : "student_late", charge: rule === "ask" ? null : charge });
  await remember(c.b, { label: `סימון ${head}: ${what}`, sid: s.id, changes: [ch] });
  if (rule === "ask") {
    await c.buttons(`סימנתי ${head}: ${what}.\nלחייב על השיעור?`, [
      { id: `charge:${l.id}:full`, title: `מלא (${full} ₪)` }, { id: `charge:${l.id}:half`, title: `חצי (${Math.round(full / 2)} ₪)` }, { id: `charge:${l.id}:none`, title: "לא לחייב" },
    ]);
    return null;
  }
  await c.text(`סימנתי ${head}: ${what}. ${charge ? `חיוב: ${charge} ₪` : "בלי חיוב"}.`);
  return charge;
}

async function chargeDecision(c: Ctx, reply: string) {
  const [, lessonId, how] = reply.split(":");
  const db = await getDb();
  const [l] = await db.select().from(schema.lessons).where(and(eq(schema.lessons.id, lessonId), eq(schema.lessons.businessId, c.b.id))).limit(1);
  if (!l) return c.text("השיעור לא נמצא.");
  if (l.status !== "no_show" && l.status !== "cancelled") return c.text("השיעור הזה כבר לא מסומן כביטול או אי הגעה, אז לא שיניתי חיוב.");
  const full = lessonPrice(l);
  const charge = how === "full" ? full : how === "half" ? Math.round(full / 2) : 0;
  const ch = await change("lessons", l.id, { charge });
  await remember(c.b, { label: charge ? `חיוב של ${charge} ₪` : "ויתור על חיוב", sid: l.studentId, changes: [ch] });
  return c.text(charge ? `נרשם חיוב של ${charge} ₪ ✅` : "בלי חיוב ✅");
}

async function broadcastConfirm(c: Ctx, reply: string) {
  const [, how, at] = reply.split(":");
  const db = await getDb();
  const [conv] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, c.conv.id)).limit(1);
  const p = conv.state as unknown as Pending | null;
  if (p && String(p.at) !== at) return c.text("ההודעה הזאת כבר לא ממתינה, לא נשלח כלום.");
  await setPending(c, null);
  if (how !== "yes" || !p || p.cmd.command !== "broadcast" || !p.cmd.text) return c.text("בוטל, לא נשלח כלום.");
  const st = settingsOf(c.b);
  const actives = (await studentsOf(c.b.id)).filter((s) => s.status === "active");
  let ok = 0;
  for (const s of actives) if (await messageStudent(c.b, s, `הודעה מהמורה:\n${p.cmd.text}`, { name: st.templates.studentNotice, params: [s.firstName, p.cmd.text] })) ok++;
  return c.text(`נשלח ל-${ok} מתוך ${actives.length} תלמידים ✅${ok < actives.length ? "\nהשאר יקבלו אותה כשיכתבו לי שוב, כי עברו יותר מ-24 שעות מההודעה האחרונה שלהם." : ""}`);
}
