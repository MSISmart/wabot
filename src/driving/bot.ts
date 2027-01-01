import { DateTime } from "luxon";
import { and, eq, gt } from "drizzle-orm";
import { getDb, schema } from "@/db";
import type { Business, Contact, Conversation, FlowState, Lesson, Student } from "@/db/schema";
import { deliver } from "@/engine/deliver";
import type { Inbound, OutMsg } from "@/engine/types";
import { logEvent } from "@/lib/log";
import { fixWeekday, transcript } from "@/lib/llm";
import { aiRegistration, aiStudentIntent, drivingAiOn, type RegFields, type StudentContext, type StudentIntent } from "./ai";
import {
  balanceOf, bookLesson, clearedOn, encryptId, fullName, hadLesson, lessonPrice, lessonsTowardTest, nowIn, openDays, settingsOf, slotsOn, studentRuleCheck,
  upcomingLessons, validIsraeliId, hoursFor, fullDays, timeFreeOn,
} from "./core";
import { handleInstructor, isInstructor, sawQuestion } from "./instructor";
import { kindLabel } from "./messages";
import { readMinistrySms } from "./ministry-sms";
import { alertInstructor } from "./notify";
import { askWeekly, changeLesson, weeklyReply, weeklyText } from "./weekly/student";
import { slotFreed } from "./weekly/week";
import { addMonths, LESSON_AGE_MONTHS, parseBirthDate, showDate } from "./readiness";
import { acceptsTerms, termsVersionOf } from "./terms";
import { hoursText } from "@/lib/defaults";
import { DAY_PARTS, DAY_WORD, isBareTime, norm, parseDate, parseDayPart, parseTimes, parseUnits, type DayPart } from "./parse";

const FLOW_TTL = 3 * 3600_000;
// Note: JavaScript's \b does not treat Hebrew letters as word characters, so word ends are spelled out.
const GREETING = /^(היי|הי|שלום|אהלן|הלו|מה נשמע|מה קורה|בוקר טוב|ערב טוב|צהריים טובים)(\s|$)/;
const nis = (n: number) => `${n.toLocaleString("he-IL")} ₪`;
const unitsLabel = (u: number) => (u === 100 ? "שיעור" : u === 200 ? "שיעור כפול" : u === 150 ? "שיעור וחצי" : u === 300 ? "שיעור משולש" : `${u / 100} שיעורים`);

export class Ctx {
  constructor(public b: Business, public contact: Contact, public conv: Conversation, public now: DateTime<boolean>) {}
  get tz() { return this.b.timezone; }
  get st() { return settingsOf(this.b); }
  send(out: OutMsg) { return deliver(this.b, this.conv, this.contact, out, "bot"); }
  text(t: string) { return this.send({ type: "text", text: t }); }
  buttons(t: string, buttons: { id: string; title: string }[]) { return this.send({ type: "buttons", text: t, buttons }); }
  list(t: string, button: string, rows: { id: string; title: string; description?: string }[]) { return this.send({ type: "list", text: t, button, rows }); }
  fmtLesson(l: Lesson) {
    const s = DateTime.fromJSDate(l.startAt, { zone: this.tz });
    return `${DAY_WORD(s.toISODate()!, this.tz)} בשעה ${s.toFormat("HH:mm")} (${kindLabel(l) ? `${kindLabel(l)}, ` : l.units === 100 ? "" : `${unitsLabel(l.units)}, `}${Math.round((l.endAt.getTime() - l.startAt.getTime()) / 60000)} דק׳)`;
  }
}

async function saveStudent(s: Student, patch: Partial<Student>) {
  const db = await getDb();
  Object.assign(s, patch);
  await db.update(schema.students).set(patch).where(eq(schema.students.id, s.id));
}
const setFlow = (s: Student, flow: FlowState["flow"], data: Record<string, unknown> = {}) =>
  saveStudent(s, { flow: flow === "idle" ? null : { flow, data, at: Date.now() } });

// =====================================================================================
// entry
// =====================================================================================
export async function handleDrivingMessage(c: Ctx, inbs: Inbound[]) {
  if (isInstructor(c.b, c.contact)) return handleInstructor(c, inbs);
  const db = await getDb();
  let [student] = await db.select().from(schema.students).where(and(eq(schema.students.businessId, c.b.id), eq(schema.students.phone, c.contact.waId))).limit(1);
  if (!student) {
    [student] = await db.insert(schema.students).values({ businessId: c.b.id, contactId: c.contact.id, phone: c.contact.waId, status: "registering" }).onConflictDoNothing().returning();
    if (!student) [student] = await db.select().from(schema.students).where(and(eq(schema.students.businessId, c.b.id), eq(schema.students.phone, c.contact.waId))).limit(1);
  }
  if (student.flow && Date.now() - student.flow.at > FLOW_TTL) await setFlow(student, "idle");

  const media = inbs.filter((i) => i.kind === "media");
  const text = inbs.filter((i) => i.kind !== "media").map((i) => i.text).join("\n").trim();
  const reply = inbs.findLast((i) => i.replyId)?.replyId;

  switch (student.status) {
    case "registering": return registration(c, student, text, media, reply);
    case "rejected": await saveStudent(student, { status: "registering" }); return registration(c, student, text, media, reply);
    case "pending_approval": return pendingApproval(c, student, text, media);
    case "passed": case "inactive":
      if (/שיעור|לקבוע|תקבע/.test(text)) return c.text("התיק שלך אצלנו סגור כרגע. כתבתי למורה שפנית, והוא יחזור אליך 🙏")
        .then(() => alertInstructor(c.b, `${fullName(student)} (${student.phone}), תלמיד לא פעיל, ביקש לקבוע שיעור.`));
      return active(c, student, text, reply, media);
    default: return active(c, student, text, reply, media);
  }
}

// =====================================================================================
// registration
// =====================================================================================
type Need = "first_name" | "last_name" | "address" | "birth" | "gear" | "id" | "sms2";
function missing(c: Ctx, s: Student): Need[] {
  const out: Need[] = [];
  if (!s.firstName) out.push("first_name");
  if (!s.lastName) out.push("last_name");
  if (!s.street || !s.houseNumber || !s.city) out.push("address");
  if (!s.birthDate) out.push("birth");
  if (!s.gear) out.push("gear");
  if (!s.idNumberEnc) out.push("id");
  if (c.st.requireSms && s.sms2Status === "missing") out.push("sms2");
  return out;
}

function question(c: Ctx, s: Student, need: Need): OutMsg {
  switch (need) {
    case "first_name": return { type: "text", text: "איך קוראים לך? שם פרטי ושם משפחה 🙂" };
    case "last_name": return { type: "text", text: `נעים מאוד ${s.firstName}! ומה שם המשפחה?` };
    case "address": {
      const have = [s.street && `רחוב ${s.street}`, s.houseNumber && `מספר ${s.houseNumber}`, s.city && `עיר ${s.city}`].filter(Boolean);
      const lack = [!s.street && "רחוב", !s.houseNumber && "מספר בית", !s.city && "עיר"].filter(Boolean).join(", ");
      return { type: "text", text: have.length ? `רשמתי ${have.join(", ")}. חסר לי: ${lack}.` : "מה הכתובת שלך? רחוב, מספר בית ועיר (משם אאסוף אותך לשיעורים)." };
    }
    case "gear": return { type: "buttons", text: "על איזה רכב הלימודים?", buttons: [{ id: "gear:manual", title: "ידני (גיר רגיל)" }, { id: "gear:auto", title: "אוטומט" }] };
    case "birth": return { type: "text", text: BIRTH_Q };
    case "id": return { type: "text", text: "מה מספר תעודת הזהות שלך? רק המספר, בלי תמונה.\nהמורה צריך אותו לרישום שלך ולספר התלמידים, והוא נשמר מוצפן." };
    case "sms2": return { type: "text", text: `כמעט סיימנו. ${SMS2_ASK}\nעוד לא קיבלת? כתוב "עוד לא" ואסביר מה עושים.` };
  }
}

const BIRTH_Q = "מה תאריך הלידה שלך? למשל 5.3.2010\n(שיעורים מותרים רק מגיל 16 וחצי)";
const SMS2_ASK = "שלח צילום מסך של ה-SMS השני ממשרד התחבורה, זה שכתוב בו שבדיקות הראייה תקינות ואפשר להתחיל בלימודי הנהיגה המעשיים.";
const SMS_STEPS = "ככה זה עובד:\n1. מגישים באתר משרד התחבורה בקשה לרישיון והצהרת בריאות, ומקבלים SMS ראשון. הוא עוד לא אישור להתחיל.\n2. מצטלמים ועושים בדיקת ראייה באחת מתחנות הצילום.\n3. מגיע SMS שני: בדיקות הראייה תקינות ואפשר להתחיל בלימודים המעשיים. את זה המורה צריך לראות.\nלא הגיע? מוקד משרד התחבורה הוא 4515*";
/** Where a ministry message the student pasted puts them. Pasted words are not proof, so a screenshot is still asked for. */
function smsReply(text: string): string | null {
  switch (readMinistrySms(text)) {
    case "first": return "זה ה-SMS הראשון. הוא עוד לא אישור להתחיל שיעורים: עכשיו צריך להצטלם ולעשות בדיקת ראייה, ואז יגיע SMS שני.";
    case "second": return "מעולה, זה ה-SMS השני 👍 המורה צריך לראות אותו כמו שהגיע, אז שלח לי צילום מסך שלו.";
    case "other_licence": return "ההודעה הזאת היא לסוג רישיון אחר, לא לרכב פרטי. כדאי לבדוק את הבקשה באתר משרד התחבורה, או במוקד 4515*.";
    default: return null;
  }
}

async function registration(c: Ctx, s: Student, text: string, media: Inbound[], reply?: string) {
  const justWelcomed = !s.welcomedAt;
  if (!s.welcomedAt) {
    await saveStudent(s, { welcomedAt: new Date() });
    const name = c.contact.name ? ` ${c.contact.name.split(" ")[0]}` : "";
    await c.text(`היי${name}! 👋 כאן העוזר האוטומטי של ${c.b.name}.\nכדי להתחיל ללמוד צריך כמה פרטים קצרים, וזה לוקח שתי דקות.`);
    if (!text && !media.length) { await setFlow(s, "registering", { asking: "first_name" }); return c.send(question(c, s, "first_name")); }
    if (GREETING.test(norm(text)) && text.length < 25) {
      await setFlow(s, "registering", { asking: "first_name" });
      return c.send(question(c, s, "first_name"));
    }
  }
  const asking = ((s.flow?.flow === "registering" && s.flow.data.asking) || missing(c, s)[0] || "first_name") as Need;
  const patch: Partial<Student> = {};
  let problem = "";

  // The only picture the bot needs is the second ministry SMS, and only when it asked for it. It never keeps an ID card.
  if (media.length) {
    if (asking === "sms2") Object.assign(patch, { sms2MediaUrl: media.at(-1)!.mediaUrl, sms2Status: "pending" as const });
    else if (!text) {
      await setFlow(s, "registering", { asking });
      await c.text(asking === "id" ? "אין צורך בתמונה של התעודה, ועדיף למחוק אותה מהשיחה. מספיק לכתוב כאן את המספר." : "קיבלתי תמונה, אבל עוד לא הגענו לזה 🙂 קודם עוד פרט אחד:");
      return asking === "id" ? undefined : c.send(question(c, s, asking));
    }
  }

  const t = norm(text);
  let aiReply: string | null = null;
  if (reply?.startsWith("gear:")) patch.gear = reply.slice(5) as Student["gear"];
  else if (text) {
    const sms = smsReply(text);
    if (sms) { await setFlow(s, "registering", { asking }); await c.text(sms); return asking === "sms2" ? undefined : c.send(question(c, s, asking)); }
    if (asking === "sms2" && /עוד לא|אין לי|לא קיבלתי|מה זה/.test(t)) {
      await setFlow(s, "registering", { asking });
      return c.text(`אין בעיה 🙂 ${SMS_STEPS}\nכשיגיע ה-SMS השני, שלח לי צילום מסך ונמשיך. בינתיים אפשר לשאול אותי כל שאלה.`);
    }
    // A birth date is read by code, never by the AI, and read back to them.
    const birth = asking === "birth" || !s.birthDate ? parseBirthDate(text, c.now.toISODate()!) : null;
    if (birth) patch.birthDate = birth;
    else if (asking === "birth" && /\d/.test(text)) problem = "לא הצלחתי לקרוא את התאריך. אפשר לכתוב אותו ככה: יום.חודש.שנה, למשל 5.3.2010";
    // ID numbers are checked by code (check digit), never by the AI
    // A 10-digit answer that starts with 0 is a 9-digit ID with an extra leading zero (a real case).
    let digits = birth ? undefined : text.replace(/[\s-]/g, "").match(/\d{5,12}/)?.[0];
    if (asking === "id" && digits && digits.length > 9 && digits.replace(/^0+/, "").length <= 9) digits = digits.replace(/^0+/, "");
    if (!digits && asking === "id" && /^\d{1,4}$/.test(text.replace(/[\s-]/g, ""))) problem = "מספר תעודת זהות הוא 9 ספרות (כולל ספרת הביקורת). אפשר לבדוק ולשלוח שוב.";
    const setId = (d: string) => {
      if (validIsraeliId(d)) Object.assign(patch, { idNumberEnc: encryptId(d.padStart(9, "0")), idLast4: d.slice(-4), idStatus: "pending" as const });
      else if (asking === "id") problem = d.length > 9
        ? "מספר תעודת זהות הוא עד 9 ספרות, כולל ספרת הביקורת. אפשר לבדוק ולשלוח שוב."
        : "מספר תעודת הזהות לא נראה תקין (ספרת הביקורת לא מתאימה). אפשר לבדוק ולשלוח שוב.";
    };
    if (digits && (asking === "id" || digits.length === 9)) setId(digits);

    // Free text: the AI reads it in context (names, address, questions, worries); code checks every field.
    let r: RegFields | null = null;
    if (drivingAiOn(c.b) && !birth && !/^[\d\s./-]+$/.test(text.trim())) {
      r = await aiRegistration(c.b, text, { asking: ASKING[asking], have: haveText(s), history: await transcript(c.conv.id, { in: "תלמיד", out: "עוזר" }) });
    }
    if (r) {
      const word = (v: string | null) => (v && /^[\p{L}'׳"״ -]{1,40}$/u.test(v) ? v.trim() : null);
      let first = word(r.first_name), last = word(r.last_name);
      if (asking === "last_name" && first && !last && s.firstName && first !== s.firstName) { last = first; first = null; }
      if (first && !s.firstName) patch.firstName = first;
      if (last && !s.lastName) patch.lastName = last;
      const addr = asking === "address";
      if (r.street && (addr || !s.street)) patch.street = r.street;
      if (r.house_number && /^\d{1,4}[א-ת]?$/.test(r.house_number) && (addr || !s.houseNumber)) patch.houseNumber = r.house_number;
      if (r.city && (addr || !s.city)) patch.city = r.city;
      if (r.gear) patch.gear = r.gear;
      if (r.id_number && !patch.idNumberEnc && !problem && r.id_number !== digits) setId(r.id_number);
      // An answer to a question or a worry is sent; a reply to small talk is not (the next question says enough).
      if ((r.kind === "question" || r.kind === "refuse") && r.reply) aiReply = r.reply;
    } else {
      // static understanding of the field we asked for
      if (asking === "first_name" || asking === "last_name") {
        const words = GREETING.test(norm(text)) ? [] : text.replace(/^(אני|שמי|קוראים לי|השם שלי)\s+/, "").trim().split(/\s+/).filter((w) => /^[\p{L}'׳-]+$/u.test(w));
        if (asking === "first_name" && words.length >= 1 && words.length <= 4) { patch.firstName = words[0]; if (words.length > 1) patch.lastName = words.slice(1).join(" "); }
        else if (asking === "last_name" && words.length >= 1 && words.length <= 3) patch.lastName = words.join(" ");
      }
      if (asking === "address") {
        const m = text.match(/^(?:רחוב\s+|רח'?\s+)?(.+?)\s+(\d+[א-ת]?)(?:\s*\/\s*\d+)?\s*,?\s*(.*)$/);
        if (m) { patch.street = m[1].replace(/,$/, ""); patch.houseNumber = m[2]; if (m[3]) patch.city = m[3].replace(/^ב/, "").trim(); }
        else if (s.street && s.houseNumber && !s.city && text.split(/\s+/).length <= 3) patch.city = text.trim();
      }
      if (asking === "gear" || /ידני|אוטומט/.test(t)) {
        if (/ידני|גיר רגיל|רגיל/.test(t)) patch.gear = "manual";
        else if (/אוטומט/.test(t)) patch.gear = "auto";
      }
    }
  }
  if (Object.keys(patch).length) await saveStudent(s, patch);
  if (problem) return c.text(problem);

  const left = missing(c, s);
  if (patch.birthDate) await birthNote(c, s);
  if (aiReply) await c.text(aiReply);
  if (!left.length) return finishRegistration(c, s);
  if (!aiReply && !justWelcomed && left[0] === asking && !Object.keys(patch).length && (text || media.length)) await c.text("לא הצלחתי להבין 🙈");
  await setFlow(s, "registering", { asking: left[0] });
  return c.send(question(c, s, left[0]));
}

/** Reads the date back, and says at once when lessons may start if that is still ahead. */
async function birthNote(c: Ctx, s: Student) {
  const from = addMonths(s.birthDate!, LESSON_AGE_MONTHS);
  return c.text(`רשמתי תאריך לידה ${showDate(s.birthDate!)}.${from > c.now.toISODate()! ? ` לפי החוק אפשר להתחיל שיעורים מגיל 16 וחצי, אז אצלך זה מ-${showDate(from)}. אפשר להשלים את ההרשמה כבר עכשיו.` : ""}`);
}

const ASKING: Record<Need, string> = {
  first_name: "the student's first and last name", last_name: "the student's last name",
  address: "home address (street, house number, city) for pickups", gear: "manual or automatic car",
  birth: "date of birth", id: "Israeli ID number",
  sms2: "a screenshot of the second SMS from the Ministry of Transport (eye test fine, practical lessons may begin)",
};
const haveText = (s: Student) => [s.firstName && `first name ${s.firstName}`, s.lastName && `last name ${s.lastName}`,
  s.street && `street ${s.street} ${s.houseNumber}`, s.city && `city ${s.city}`, s.gear && `gear ${s.gear}`, s.birthDate && "birth date", s.idNumberEnc && "ID"].filter(Boolean).join(", ");

async function finishRegistration(c: Ctx, s: Student) {
  await setFlow(s, "idle");
  const needApproval = c.st.requireApproval;
  await saveStudent(s, { status: needApproval ? "pending_approval" : "active" });
  const gear = s.gear === "auto" ? "אוטומט" : "ידני";
  const name = fullName(s);
  const from = addMonths(s.birthDate!, LESSON_AGE_MONTHS);
  const young = from > c.now.toISODate()!;
  const text = `תלמיד חדש נרשם 🆕\n${name}, ${s.phone}\n${s.street} ${s.houseNumber}, ${s.city}\nתאריך לידה: ${showDate(s.birthDate!)}${young ? ` ⚠️ שיעורים רק מ-${showDate(from)}` : ""}\nרכב: ${gear}\nת״ז: מסתיימת ב-${s.idLast4}\n${s.sms2MediaUrl ? "SMS שני: צילום מסך מצורף, צריך שתבדוק אותו" : "SMS שני ממשרד התחבורה: עוד לא התקבל"}\n\n${needApproval ? `לאישור כתוב: אשר ${name}\nלדחייה: דחה ${name} <סיבה>` : `לפני השיעור הראשון צריך שתראה את ה-SMS השני. אחרי שראית כתוב: ראיתי SMS של ${name}`}`;
  await alertInstructor(c.b, text);
  if (s.sms2MediaUrl) await alertInstructor(c.b, { type: "image", link: s.sms2MediaUrl, caption: `SMS שני: ${name}`, text: `SMS שני: ${name}` });
  if (!needApproval) return c.text(`תודה ${s.firstName}, ההרשמה הושלמה ✅\nאחרי שהמורה יראה את ה-SMS ממשרד התחבורה אעדכן אותך, ואז נקבע שיעור ראשון.`);
  return c.text(`תודה ${s.firstName}! ✅ קיבלתי את כל הפרטים.\nהמורה יעבור עליהם, ואעדכן אותך כאן ברגע שתאושר. אז נוכל לקבוע שיעור ראשון.`);
}

/**
 * A picture from a student who is already registered. While the ministry message is still open it is filed as that, and the
 * instructor decides what it shows. Any other picture just goes to him.
 */
async function passPicture(c: Ctx, s: Student, media: Inbound[]) {
  const name = fullName(s) || s.phone;
  const open = !s.medicalSeenAt && s.status !== "passed";
  if (open && media.at(-1)?.mediaUrl) await saveStudent(s, { sms2MediaUrl: media.at(-1)!.mediaUrl, sms2Status: "pending" });
  for (const m of media) if (m.mediaUrl) await alertInstructor(c.b, { type: "image", link: m.mediaUrl, caption: `מ-${name}`, text: `תמונה מ-${name}` });
  if (open) await alertInstructor(c.b, sawQuestion(s));
  else await alertInstructor(c.b, `${name} שלח תמונה.`);
  return c.text("קיבלתי, תודה. העברתי למורה 👍");
}

async function pendingApproval(c: Ctx, s: Student, text: string, media: Inbound[]) {
  if (media.length) return passPicture(c, s, media);
  const sms = text ? smsReply(text) : null;
  if (sms) return c.text(sms);
  if (text && drivingAiOn(c.b)) {
    const r = await aiStudentIntent(c.b, text, c.now, await studentContext(c, s, "the student finished registering and is WAITING for the instructor to approve; lessons cannot be booked yet"));
    if (r?.intent === "question" && r.reply) return c.text(r.reply + "\n\n(הפרטים שלך אצל המורה לאישור, אעדכן ברגע שיאושרו.)");
    if (r?.intent === "human") return humanHandoff(c, s, text);
    if (r?.intent === "smalltalk" && r.reply) return c.text(r.reply);
  }
  return c.text("הפרטים שלך אצל המורה לאישור ⏳ אעדכן אותך כאן ברגע שיאושרו, ואז נקבע שיעור ראשון.");
}

// =====================================================================================
// active students
// =====================================================================================
type StaticIntent = StudentIntent["intent"] | "greeting" | "thanks" | "price" | "policy" | "hours" | "unsuitable";
/** Rule-based understanding, used when the AI is off or failed. Order matters: the more specific asks come first. */
export function staticIntent(t: string): StaticIntent | null {
  const short = t.split(" ").length <= 4;
  if (/(לא (נוח|מתאים|מסתדר|טוב) לי|לא מתאימה לי|לא מסתדרת לי)/.test(t) && /(שעה|שיעור|תור|יום|זמן|מועד)/.test(t)) return "unsuitable"; // before "לא משנה": "לא משנה, לא נוח לי השעה" moves the lesson
  if (/^(לא משנה|עזוב|עזבי|עזוב את זה|אחר כך|אחכ|לא צריך|לא עכשיו|אני אחשוב|אחשוב על זה|נדבר אחר כך)( |$)/.test(t)) return "decline";
  if (/לדבר עם|נציג|בן אדם|תתקשר|תתקשרי|שיחזור אלי|שיתקשר|תחזור אלי/.test(t)) return "human";
  if (/כמה (אני )?(חייב|צריך לשלם|נשאר לשלם|שילמתי)|יתרה|מה החוב|חוב שלי|חשבון שלי|מצב (ה)?תשלומים/.test(t)) return "balance";
  if (/כמה (עולה|זה עולה|עולים|כסף)|מחיר|עלות|מה התעריף|כמה זמן (נמשך|לוקח)? ?(ה)?שיעור|כמה דקות|כמה זמן שיעור/.test(t)) return "price";
  if (/עד מתי (אפשר|ניתן|מותר) (לבטל|להזיז)|מדיניות ביטול|כמה זמן מראש (לבטל|להזיז)/.test(t)) return "policy";
  if (/שעות (ה)?פעילות|באיזה שעות|באילו שעות|אילו ימים אתה עובד|באיזה ימים|עד מתי אתה עובד|מתי אתה עובד/.test(t)) return "hours";
  if (/כמה שיעורים|כמה נשאר (לי )?(עד|ל)ה?טסט|כמה עשיתי|מתי (אני )?(יכול|אוכל|אפשר) (לגשת |ללכת )?(ל)?טסט|מתי (ה)?טסט/.test(t)) return "lesson_count";
  if (/מתי (ה)?שיעור (ה)?הבא|השיעור הבא שלי|מתי יש לי שיעור|מה השיעורים שלי|התורים שלי|השיעורים שלי|מתי אני (נוהג|נוהגת)/.test(t)) return "next_lesson";
  if (/להזיז|לדחות|להעביר|להקדים|לשנות (את )?(ה)?(שיעור|שעה|יום|תור)|להחליף (את )?(ה)?(שיעור|שעה|יום|תור)|במקום (ה)?(שיעור|תור)/.test(t)) return "reschedule";
  if (/לבטל|ביטול|תבטל|תבטלי|בטל |^בטל$|לא אוכל להגיע|לא אגיע|לא יכול להגיע|לא יכולה להגיע|לא אהיה|חולה/.test(t)) return "cancel";
  if (/מתי (אתה |את )?פנוי|מתי יש מקום|יש (לך )?מקום|מה פנוי|זמינות|מה יש פנוי|יש זמן|מה יש (ב|ל)/.test(t) && !/תקבע|לקבוע|קבע/.test(t)) return "availability";
  if (/תקבע|תקבעי|לקבוע|קבע לי|אפשר שיעור|רוצה שיעור|בא לי שיעור|שיעור (ב|ל)|תור|שיעור כפול|כפול (ב|ל)/.test(t)) return "book";
  if (short && /^(היי|הי|שלום|אהלן|הלו|מה נשמע|מה קורה|מה המצב|בוקר טוב|ערב טוב|צהריים טובים|יו)( |$)/.test(t)) return "greeting";
  if (short && /^(תודה|תודה רבה|תנקס|אוקי|אוקיי|אוקיי תודה|אוקי תודה|סבבה|מעולה|בסדר|יופי|אחלה|מגניב|👍|🙏|❤️|😊|🙂|קיבלתי|הבנתי|ok|okay)( |$)/i.test(t)) return "thanks";
  return null;
}

const lessonDay = (c: Ctx, l: Lesson) => DateTime.fromJSDate(l.startAt, { zone: c.tz }).toISODate()!;

/** What the AI needs to understand a message in context: the conversation, the student's lessons, what is in progress. */
async function studentContext(c: Ctx, s: Student, flow?: string): Promise<StudentContext> {
  const up = await upcomingLessons(s.id, 6);
  return {
    firstName: s.firstName,
    upcoming: up.map((l) => `${lessonDay(c, l)} ${DateTime.fromJSDate(l.startAt, { zone: c.tz }).toFormat("HH:mm")} (${unitsLabel(l.units)})`),
    flow: flow ?? flowText(s),
    history: await transcript(c.conv.id, { in: "תלמיד", out: "עוזר" }),
  };
}
function flowText(s: Student) {
  const f = s.flow;
  if (!f) return "";
  const d = f.data as BookData;
  if (f.flow === "booking") {
    const so = { date: d.date ?? null, after: d.after ?? null, before: d.before ?? null, day_part: d.dayPart ?? null, units: d.units ?? 100 };
    return `helping the student pick a lesson time${d.moveFrom ? " (MOVING an existing lesson to a new time)" : ""}. Chosen so far: ${JSON.stringify(so)}`;
  }
  if (f.flow === "cancelling") return "asked the student to confirm cancelling a lesson";
  if (f.flow === "moving") return "asked the student which lesson to move";
  return "";
}

async function menu(c: Ctx, s: Student) {
  await setFlow(s, "idle");
  return c.list(`היי ${s.firstName}, במה אפשר לעזור?`, "אפשרויות", [
    { id: "act:book", title: "לקבוע שיעור" }, { id: "menu:next", title: "השיעורים שלי" }, { id: "menu:cancel", title: "לבטל או להזיז שיעור" },
    { id: "menu:balance", title: "כמה אני חייב" }, { id: "menu:human", title: "לדבר עם המורה" },
  ]);
}

async function active(c: Ctx, s: Student, text: string, reply?: string, media: Inbound[] = []) {
  const t = norm(text);
  if (media.length) { await passPicture(c, s, media); if (!text && !reply) return; }
  // taps on buttons and list rows
  if (reply) {
    const fd = (s.flow?.data ?? {}) as BookData;
    const weekly = await weeklyReply(c, s, reply);
    if (weekly !== false) return weekly;
    if (reply.startsWith("terms:ok:")) return termsAccepted(c, s, reply.slice(9));
    if (reply === "terms:ask") { await setFlow(s, "idle"); return humanHandoff(c, s, "יש לי שאלה על התנאים"); }
    if (reply.startsWith("menu:")) return handleMenuReply(c, s, reply);
    if (reply === "act:book") return booking(c, s, {});
    if (reply === "act:later") { await setFlow(s, "idle"); return c.text("אין בעיה. כשמתאים, פשוט כתוב לי מתי נוח לך 🙂"); }
    if (reply === "act:other") return booking(c, s, { moveFrom: fd.moveFrom, units: fd.units });
    // Day and slot rows carry the lesson length and the lesson being moved, so a late tap (after the flow expired)
    // still books the right length and moves instead of adding a second lesson.
    if (reply.startsWith("day:")) {
      const [, date, u, mv] = reply.split(":");
      return booking(c, s, { ...fd, ...tapExtras(u, mv), date, time: fd.time && !fd.date ? fd.time : null, browse: false });
    }
    if (reply.startsWith("slot:")) { const [, date, hh, mm, u, mv] = reply.split(":"); return booking(c, s, { ...fd, ...tapExtras(u, mv), date, time: `${hh}:${mm}` }); }
    if (reply === "more:days") return booking(c, s, { ...fd, date: null, page: (fd.page ?? 0) + 1 });
    if (reply.startsWith("cancel:")) return cancelLesson(c, s, reply.slice(7));
    if (reply.startsWith("move:")) return startMove(c, s, reply.slice(5), ((s.flow?.data as { wish?: BookData } | undefined)?.wish ?? {}));
    if (reply === "keep") { await setFlow(s, "idle"); return c.text("מעולה, השיעור נשאר כמו שהוא 👍"); }
    if (reply.startsWith("rem:ok:")) {
      const l = await ownLesson(s, reply.slice(7));
      if (!l || l.status !== "booked") return c.text("השיעור הזה כבר לא קבוע. רוצה לקבוע מועד חדש? כתוב לי מתי נוח לך 🙂");
      return c.text("מעולה, נתראה! 🚗");
    }
    if (reply.startsWith("rem:no:")) return cancelLesson(c, s, reply.slice(7));
  }
  if (!t) return c.text("קיבלתי 👍");

  const sms = s.medicalSeenAt ? null : smsReply(text);
  if (sms) return c.text(sms);
  // the two things the student can settle alone on the way to a first lesson
  if (s.flow?.flow === "confirm" && s.flow.data.ask === "birth") {
    const birth = parseBirthDate(text, c.now.toISODate()!);
    if (birth) {
      const wish = (s.flow.data.wish ?? {}) as BookData;
      await saveStudent(s, { birthDate: birth });
      await birthNote(c, s);
      return booking(c, s, wish);
    }
    if (/^[\d\s./-]+$/.test(text.trim())) return c.text("לא הצלחתי לקרוא את התאריך. אפשר לכתוב אותו ככה: יום.חודש.שנה, למשל 5.3.2010");
  }
  if (s.flow?.flow === "confirm" && s.flow.data.ask === "terms") {
    if (acceptsTerms(text)) return termsAccepted(c, s, s.flow.data.version as string);
    if (/^לא( |$)|תנאי|למה|\?/.test(text.trim())) return humanHandoff(c, s, `לגבי התנאים: ${text}`);
  }

  // a plain yes/no to the question the bot just asked
  if (s.flow?.flow === "cancelling" && /^(כן|לבטל|בטל)/.test(t) && s.flow.data.lessonId) return cancelLesson(c, s, s.flow.data.lessonId as string);
  if (s.flow?.flow === "cancelling" && /^(לא|השאר|עזוב)/.test(t)) { await setFlow(s, "idle"); return c.text("מעולה, השיעור נשאר 👍"); }

  if (c.st.weekly.on) {
    const r = await weeklyText(c, s, text, staticIntent(t), await upcomingLessons(s.id));
    if (r !== false) return r;
  }

  // Free text: the AI reads it with the whole conversation; code decides what happens.
  if (drivingAiOn(c.b)) {
    const ai = await aiStudentIntent(c.b, text, c.now, await studentContext(c, s));
    if (ai) return act(c, s, ai, text);
  }
  return activeStatic(c, s, text);
}

async function act(c: Ctx, s: Student, ai: StudentIntent, text: string): Promise<unknown> {
  const t = norm(text);
  ai = { ...ai, date: fixWeekday(ai.date, text, c.now) };
  const fd = (s.flow?.flow === "booking" ? s.flow.data : {}) as BookData;
  // "לא נוח לי השעה" about a lesson they have is a wish to move it, not "never mind" (a real conversation, Dec 3).
  if (["decline", "unclear", "smalltalk"].includes(ai.intent) && staticIntent(t) === "unsuitable" && (await upcomingLessons(s.id)).length) {
    return reschedule(c, s, { ...ai, intent: "reschedule", reply: null }, text);
  }
  switch (ai.intent) {
    case "book": case "availability": {
      const d: BookData = { ...fd };
      if (ai.date && ai.date !== d.date) { d.date = ai.date; d.time = null; }
      if (!ai.date && !d.date) d.date = parseDate(text, c.now); // safety net for a date the AI missed
      if (ai.time) d.time = ai.time;
      if (ai.after || ai.before || ai.day_part) { d.after = ai.after; d.before = ai.before; d.dayPart = ai.day_part; d.page = 0; if (!ai.time) d.time = null; }
      if (ai.units) d.units = ai.units;
      d.browse = ai.intent === "availability";
      if (d.browse) d.time = null;
      return booking(c, s, d);
    }
    case "reschedule": return reschedule(c, s, ai, text);
    case "cancel": {
      const up = await upcomingLessons(s.id);
      const pick = ai.lesson_date ? up.filter((l) => lessonDay(c, l) === ai.lesson_date) : [];
      if (pick.length === 1) return confirmCancel(c, s, pick[0]);
      if (ai.lesson_date && up.length && !pick.length) await c.text(`אין לך שיעור ב${DAY_WORD(ai.lesson_date, c.tz)}.`);
      return cancelFlow(c, s);
    }
    case "balance": return balanceReply(c, s);
    case "next_lesson": return nextLessons(c, s);
    case "lesson_count": return lessonCount(c, s);
    case "question": return ai.reply ? c.text(ai.reply) : humanHandoff(c, s, text);
    case "human": return humanHandoff(c, s, text);
    case "smalltalk": return c.text(ai.reply || (/תודה/.test(t) ? "בכיף! 🙂" : `היי ${s.firstName}! 👋 אפשר לכתוב לי מתי נוח לך לשיעור, לבטל או להזיז שיעור, או לשאול כמה נשאר לשלם.`));
    case "decline": await setFlow(s, "idle"); return c.text(ai.reply || "אין בעיה 🙂 כשמתאים, פשוט כתוב לי.");
    default: {
      // "unclear": the rules may still know it (a price, a policy); otherwise the AI's one clarifying question, or the menu.
      const known = staticIntent(t);
      if (known && !["book", "availability", "greeting", "thanks", "decline"].includes(known)) return activeStatic(c, s, text);
      return ai.reply ? c.text(ai.reply) : menu(c, s);
    }
  }
}

/** Without AI (or when it failed): the original rule-based understanding. */
async function activeStatic(c: Ctx, s: Student, text: string) {
  const t = norm(text);
  // continuing a booking conversation: "ביום שלישי" then "ב-5"
  if (s.flow?.flow === "booking") {
    const date = parseDate(text, c.now), dayPart = parseDayPart(t), units = parseUnits(t);
    const { time, after, before } = parseTimes(text);
    const anyIntent = staticIntent(t);
    if ((date || time || dayPart || after || before || units) && (!anyIntent || anyIntent === "book" || anyIntent === "availability")) {
      const d = s.flow.data as BookData;
      // A new range ("אחרי 4", "בערב") replaces a time picked before; a new exact time replaces the range.
      const range = after || before || dayPart ? { after, before, dayPart, page: 0 } : time ? { after: null, before: null, dayPart: null } : {};
      return booking(c, s, { ...d, ...(date ? { date } : {}), ...range, time: time ?? (date || after || before || dayPart ? null : d.time), ...(units ? { units } : {}) });
    }
  }
  let intent = staticIntent(t);
  const parsedDate = parseDate(text, c.now);
  // A short message that only says when ("ב-5", "אחרי 4", "בערב", "מחר") is a wish to book.
  if (!intent && (parsedDate || isBareTime(text) || (t.split(" ").length <= 4 && (parseDayPart(t) || parseTimes(text).after || parseTimes(text).before)))) intent = "book";
  switch (intent) {
    case "book": case "availability": {
      const dayPart = parseDayPart(t);
      const { time, after, before } = parseTimes(text);
      return booking(c, s, { date: parsedDate, time: intent === "availability" ? null : time, after, before, dayPart, units: parseUnits(t), browse: intent === "availability" });
    }
    case "reschedule": case "unsuitable": {
      const up = await upcomingLessons(s.id);
      if (!up.length) return intent === "unsuitable" ? booking(c, s, {}) : c.text("אין לך שיעורים קבועים קדימה, אז אין מה להזיז. רוצה לקבוע? כתוב לי מתי נוח לך 🙂");
      const onDay = parsedDate ? up.filter((l) => lessonDay(c, l) === parsedDate) : [];
      return reschedule(c, s, { ...EMPTY_INTENT, intent: "reschedule", lesson_date: onDay.length === 1 ? parsedDate : null }, text);
    }
    case "cancel": {
      const up = await upcomingLessons(s.id);
      const onDay = parsedDate ? up.filter((l) => lessonDay(c, l) === parsedDate) : [];
      if (onDay.length === 1) return confirmCancel(c, s, onDay[0]);
      return cancelFlow(c, s);
    }
    case "decline": await setFlow(s, "idle"); return c.text("אין בעיה 🙂 כשמתאים, פשוט כתוב לי.");
    case "balance": return balanceReply(c, s);
    case "next_lesson": return nextLessons(c, s);
    case "lesson_count": return lessonCount(c, s);
    case "human": return humanHandoff(c, s, text);
    case "price": return c.text(priceText(c));
    case "policy": return c.text(`אפשר לבטל או להזיז לבד עד ${c.st.cancelMinHours} שעות לפני השיעור. אחרי זה צריך לדבר עם המורה.`);
    case "hours": return c.text(`השעות שבהן אפשר לקבוע שיעורים:\n${hoursText(c.b.hours)}`);
    case "thanks": return c.text("בכיף! 🙂");
    case "greeting": return c.text(`היי ${s.firstName}! 👋 אפשר לכתוב לי מתי נוח לך לשיעור, לבטל או להזיז שיעור, או לשאול כמה נשאר לשלם.`);
    default: return menu(c, s);
  }
}

const EMPTY_INTENT: StudentIntent = { intent: "unclear", date: null, time: null, after: null, before: null, day_part: null, units: null, lesson_date: null, reply: null };
function priceText(c: Ctx) {
  const st = c.st;
  const lines = [`שיעור (${st.unitMinutes} דק׳): ${nis(st.unitPrice)}`];
  if (st.studentUnits.includes(200)) lines.push(`שיעור כפול (${st.unitMinutes * 2} דק׳): ${nis(st.unitPrice * 2)}`);
  if (st.studentUnits.includes(150)) lines.push(`שיעור וחצי (${st.unitMinutes * 1.5} דק׳): ${nis(Math.round(st.unitPrice * 1.5))}`);
  return `המחירים:\n${lines.join("\n")}`;
}
async function confirmCancel(c: Ctx, s: Student, l: Lesson) {
  await setFlow(s, "cancelling", { lessonId: l.id });
  return c.buttons(`לבטל את השיעור ב${c.fmtLesson(l)}?`, [{ id: `cancel:${l.id}`, title: "כן, לבטל" }, { id: "keep", title: "לא, להשאיר" }]);
}

export async function handleMenuReply(c: Ctx, s: Student, id: string) {
  if (id === "menu:next") return nextLessons(c, s);
  if (id === "menu:cancel") return cancelFlow(c, s);
  if (id === "menu:balance") return balanceReply(c, s);
  if (id === "menu:human") return humanHandoff(c, s, "");
}

// ---------- moving a lesson ----------
async function reschedule(c: Ctx, s: Student, ai: StudentIntent, text: string): Promise<unknown> {
  const up = await upcomingLessons(s.id);
  const wish: BookData = { date: ai.date, time: ai.time, after: ai.after, before: ai.before, dayPart: ai.day_part, units: ai.units };
  if (!up.length) return act(c, s, { ...ai, intent: "book" }, text); // nothing to move: just book
  let cands = ai.lesson_date ? up.filter((l) => lessonDay(c, l) === ai.lesson_date) : up;
  if (!cands.length) cands = up;
  if (cands.length > 1) {
    await setFlow(s, "moving", { wish });
    return c.list("איזה שיעור להזיז?", "השיעורים שלך", [...cands.slice(0, 9).map((l) => {
      const st = DateTime.fromJSDate(l.startAt, { zone: c.tz });
      return { id: `move:${l.id}`, title: `${DAY_WORD(st.toISODate()!, c.tz)} ${st.toFormat("HH:mm")}`, description: unitsLabel(l.units) };
    }), { id: "keep", title: "לא להזיז" }]);
  }
  return startMove(c, s, cands[0].id, wish);
}

async function startMove(c: Ctx, s: Student, lessonId: string, wish: BookData) {
  const db = await getDb();
  const [l] = await db.select().from(schema.lessons).where(and(eq(schema.lessons.id, lessonId), eq(schema.lessons.studentId, s.id))).limit(1);
  if (!l || l.status !== "booked" || l.startAt < new Date()) { await setFlow(s, "idle"); return c.text("השיעור הזה כבר לא פעיל."); }
  if (l.kind !== "lesson") return testIsHis(c, s, l, "להזיז");
  if ((l.startAt.getTime() - Date.now()) / 3600_000 < c.st.cancelMinHours) {
    await setFlow(s, "idle");
    await alertInstructor(c.b, `${fullName(s)} ביקש להזיז את השיעור ב${c.fmtLesson(l)} (פחות מ-${c.st.cancelMinHours} שעות לפני).`);
    return c.text(`אי אפשר להזיז לבד פחות מ-${c.st.cancelMinHours} שעות לפני השיעור. העברתי את הבקשה למורה, והוא יחזור אליך 🙏`);
  }
  if (c.st.weekly.on) return changeLesson(c, s, [l], null);
  return booking(c, s, { ...wish, units: wish.units ?? l.units, moveFrom: l.id });
}

// ---------- before the first lesson ----------
/** Asks for the one thing that is missing, or explains what is being waited for. The wish is kept, so they don't start over. */
async function notCleared(c: Ctx, s: Student, no: Extract<ReturnType<typeof clearedOn>, { ok: false }>, wish: BookData): Promise<unknown> {
  const has = (code: string) => no.blockers.some((b) => b.code === code);
  if (has("birth_missing")) { await setFlow(s, "confirm", { ask: "birth", wish }); return c.text(no.forStudent); }
  if (has("too_young")) { await setFlow(s, "idle"); return c.text(no.forStudent); }
  if (has("medical_missing")) {
    await setFlow(s, "idle");
    const waiting = s.sms2Status === "pending";
    await c.text(waiting ? "ה-SMS ששלחת אצל המורה, והוא עוד לא סימן שבדק אותו. אעדכן אותך כשיסמן, ואז נקבע שיעור ראשון." : `${no.forStudent}\n${SMS2_ASK}`);
    if (waiting && !(await remindedToday(c, s))) { await logEvent(c.b.id, "info", "sms_waiting", `${fullName(s)} מחכה שהמורה יבדוק את ה-SMS`, { sid: s.id }); return alertInstructor(c.b, sawQuestion(s)); }
    return;
  }
  if (no.blockers.every((b) => b.code === "terms_missing")) return sendTerms(c, s, wish);
  await setFlow(s, "idle");
  await alertInstructor(c.b, `${fullName(s)} רוצה לקבוע שיעור, ועוד אי אפשר:\n${no.forInstructor}`);
  return c.text(no.forStudent);
}
async function remindedToday(c: Ctx, s: Student) {
  const db = await getDb();
  const rows = await db.select({ data: schema.events.data }).from(schema.events).where(and(eq(schema.events.businessId, c.b.id), eq(schema.events.type, "sms_waiting"), gt(schema.events.createdAt, new Date(Date.now() - 20 * 3600_000))));
  return rows.some((r) => r.data?.sid === s.id);
}
/** His terms, word for word as he saved them. The button carries the version, so an old button can't accept a new text. */
export async function sendTerms(c: Ctx, s: Student, wish: BookData = {}) {
  const version = termsVersionOf(c.st.termsText)!;
  await setFlow(s, "confirm", { ask: "terms", version, wish });
  await c.text(`התנאים של ${c.b.name}:\n\n${c.st.termsText.trim()}`);
  return c.buttons("קראת ואפשר להתחיל?", [{ id: `terms:ok:${version}`, title: "קראתי ומאשר/ת" }, { id: "terms:ask", title: "יש לי שאלה" }]);
}
async function termsAccepted(c: Ctx, s: Student, version: string) {
  const now = termsVersionOf(c.st.termsText);
  // the time they asked for before they read the terms, so they don't ask again
  const wish = (s.flow?.flow === "confirm" && s.flow.data.ask === "terms" ? s.flow.data.wish ?? {} : {}) as BookData;
  if (!now) { await setFlow(s, "idle"); return booking(c, s, wish); }
  if (version !== now) { await c.text("המורה עדכן את התנאים בינתיים, אז צריך לאשר את הנוסח החדש:"); return sendTerms(c, s, wish); }
  if (s.termsVersion !== now) {
    await saveStudent(s, { termsVersion: now, termsAcceptedAt: new Date() });
    // the exact text they accepted, kept with the time
    await logEvent(c.b.id, "info", "terms_accepted", `${fullName(s)} אישר את התנאים`, { sid: s.id, version: now, text: c.st.termsText.trim() });
    await alertInstructor(c.b, `${fullName(s)} קרא/ה ואישר/ה את התנאים ✅`);
  }
  await setFlow(s, "idle");
  await c.text("תודה, רשמתי שאישרת ✅");
  return booking(c, s, wish);
}

// ---------- booking ----------
type BookData = {
  date?: string | null; time?: string | null; after?: string | null; before?: string | null; dayPart?: DayPart | null;
  units?: number | null; browse?: boolean; page?: number; moveFrom?: string;
  /** Not saved: the student was just told that the day had nothing in their range. */
  rangeNoted?: boolean;
};
/** Extra fields written into day/slot row ids: ":<units>:<lesson being moved>". */
const tapSuffix = (units: number, moveFrom?: string) => (units !== 100 || moveFrom ? `:${units}:${moveFrom ?? ""}` : "");
function tapExtras(u?: string, mv?: string): BookData {
  const out: BookData = {};
  if (u && [100, 150, 200, 300].includes(+u)) out.units = +u;
  if (mv && /^[0-9a-f-]{36}$/.test(mv)) out.moveFrom = mv;
  return out;
}
async function ownLesson(s: Student, id: string) {
  if (!/^[0-9a-f-]{36}$/.test(id)) return undefined;
  const db = await getDb();
  const [l] = await db.select().from(schema.lessons).where(and(eq(schema.lessons.id, id), eq(schema.lessons.studentId, s.id))).limit(1);
  return l;
}

async function booking(c: Ctx, s: Student, dIn: BookData): Promise<unknown> {
  // Weekly timetable: no road from a student's message leads to a lesson without the instructor.
  if (c.st.weekly.on) return askWeekly(c, s);
  const { rangeNoted, ...d0 } = dIn;
  let d: BookData = d0;
  const st = c.st;
  let units = d.units ?? 100;
  // A moved lesson keeps its length (the instructor may have set a long one); a student can't turn it into one.
  const movingUnits = d.moveFrom ? (await ownLesson(s, d.moveFrom))?.units : undefined;
  if (movingUnits && !st.studentUnits.includes(units)) units = movingUnits;
  if (units !== movingUnits && !st.studentUnits.includes(units)) {
    await c.text(`${unitsLabel(units)} אפשר לתאם ישירות מול המורה. בינתיים אקבע לך ${unitsLabel(st.studentUnits[0] ?? 100)}.`);
    units = st.studentUnits[0] ?? 100;
  }
  // Days the bot can never offer: one that already passed, or one beyond how far ahead students may book.
  const today = c.now.toISODate()!;
  const lastDay = c.now.plus({ days: st.maxDaysAhead }).toISODate()!;
  if (d.date && d.date < today) {
    await c.text(`${DAY_WORD(d.date, c.tz)} כבר עבר 🙂`);
    d = { ...d, date: null, time: null };
  } else if (d.date && d.date > lastDay) {
    await c.text(`אפשר לקבוע עד ${aheadLabel(st.maxDaysAhead)} קדימה, כלומר עד ${DAY_WORD(lastDay, c.tz)}.`);
    d = { ...d, date: null, time: null };
  }
  const rule = await studentRuleCheck(c.b, s, d.date ?? today, d.moveFrom);
  if (rule?.startsWith("max:")) { await setFlow(s, "idle"); return c.text(`יש לך כבר ${rule.slice(4)} שיעורים קבועים קדימה, וזה המקסימום. אחרי השיעור הבא אפשר לקבוע עוד 🙂`); }
  if (rule?.startsWith("day:") && d.date) {
    await setFlow(s, "booking", { ...d, units, date: null, time: null });
    return c.text(`יש לך כבר שיעור ב${DAY_WORD(d.date, c.tz)}, ואפשר שיעור אחד ביום. איזה יום אחר נוח לך?`);
  }
  if (rule === "notActive") return c.text("עוד אי אפשר לקבוע שיעור, הפרטים שלך אצל המורה לאישור ⏳");
  // May they drive at all, and from when? Asked before any time is offered. bookLesson asks again when it books.
  const had = await hadLesson(s.id);
  const now = clearedOn(c.b, s, d.date ?? today, had);
  const may = now.ok || d.date ? now : clearedOn(c.b, s, lastDay, had); // no day yet: enough that some day in reach is allowed
  if (!may.ok) return notCleared(c, s, may, { date: d.date, time: d.time, after: d.after, before: d.before, dayPart: d.dayPart, units: d.units, moveFrom: d.moveFrom });

  const range = d.dayPart ? DAY_PARTS[d.dayPart] : null;
  const fits = (slots: string[]) => slots.filter((t) => (!d.after || t >= d.after) && (!d.before || t < d.before) && (!range || (t >= range[0] && t < range[1])));
  const partLabel = d.after ? ` אחרי ${d.after}` : d.before ? ` לפני ${d.before}` : d.dayPart ? { morning: " בבוקר", noon: " בצהריים", afternoon: " אחה״צ", evening: " בערב" }[d.dayPart] : "";
  const sfx = tapSuffix(units, d.moveFrom);
  const db = await getDb();

  if (d.date && d.time) {
    const [old] = d.moveFrom ? await db.select().from(schema.lessons).where(eq(schema.lessons.id, d.moveFrom)).limit(1) : [];
    if (old && (old.status !== "booked" || old.startAt < new Date())) { await setFlow(s, "idle"); return c.text("השיעור שרצית להזיז כבר לא קבוע, אז אין מה להזיז. רוצה לקבוע שיעור חדש? כתוב לי מתי נוח לך 🙂"); }
    const r = await bookLesson(c.b, { student: s, dateISO: d.date, time: d.time, units, source: "bot", now: c.now, replaces: d.moveFrom, pickup: old?.pickup || undefined });
    if (r.ok) {
      await setFlow(s, "idle");
      if (old) {
        await c.text(`הזזתי ✅ השיעור עבר ל${c.fmtLesson(r.lesson)}.\n(במקום ${c.fmtLesson(old)})\n📍 איסוף מ${r.lesson.pickup || `${s.street} ${s.houseNumber}, ${s.city}`}`);
        if (st.notifyOnBooking || st.notifyOnCancel) await alertInstructor(c.b, `שיעור הוזז 🔁 ${fullName(s)}: מ${c.fmtLesson(old)} ל${c.fmtLesson(r.lesson)}`);
        return;
      }
      const first = (await db.select({ id: schema.lessons.id }).from(schema.lessons).where(eq(schema.lessons.studentId, s.id))).length === 1;
      await c.text(`נקבע ✅ ${c.fmtLesson(r.lesson)}.\n📍 איסוף מ${r.lesson.pickup || `${s.street} ${s.houseNumber}, ${s.city}`}\n${first ? "בהצלחה בשיעור הראשון! " : ""}אשלח תזכורת לפני. לביטול או הזזה פשוט כתוב לי.`);
      if (st.notifyOnBooking) await alertInstructor(c.b, `שיעור חדש 📅 ${fullName(s)}: ${c.fmtLesson(r.lesson)}`);
      return;
    }
    if (r.reason === "blocked") { const no = clearedOn(c.b, s, d.date, had); return no.ok ? c.text(r.forStudent) : notCleared(c, s, no, d); }
    const all = await slotsOn(c.b, d.date, units, c.now, d.moveFrom);
    const near = [...all].sort((a, b) => Math.abs(toMin(a) - toMin(d.time!)) - Math.abs(toMin(b) - toMin(d.time!))).slice(0, 6).sort();
    const closed = hoursFor(c.b, d.date).closedReason;
    const earliest = c.now.plus({ hours: st.minLeadHours });
    const tooSoon = DateTime.fromISO(`${d.date}T${d.time}`, { zone: c.tz }) < earliest;
    const why = r.reason === "taken" ? "כבר תפוס" : tooSoon ? `קרוב מדי, צריך לקבוע לפחות ${st.minLeadHours} שעות מראש` : "מחוץ לשעות השיעורים";
    if (near.length) {
      await setFlow(s, "booking", { ...d, units, time: null });
      return c.list(`${d.time} ב${DAY_WORD(d.date, c.tz)} ${why}. הכי קרוב שיש באותו יום:`, "שעות פנויות", [
        ...near.map((t) => ({ id: `slot:${d.date}:${t}${sfx}`, title: t, description: unitsLabel(units) })), { id: "act:other", title: "יום אחר" },
      ]);
    }
    await c.text(closed ? `ב${DAY_WORD(d.date, c.tz)} אין שיעורים (${closed}).` : `ב${DAY_WORD(d.date, c.tz)} כבר אין מקום.`);
    return booking(c, s, { ...d, date: null, time: null, units });
  }

  if (d.date) {
    const all = await slotsOn(c.b, d.date, units, c.now, d.moveFrom);
    const slots = fits(all);
    if (!slots.length) {
      const closed = hoursFor(c.b, d.date).closedReason;
      await c.text(closed && !all.length ? `ב${DAY_WORD(d.date, c.tz)} אין שיעורים (${closed}).` : `ב${DAY_WORD(d.date, c.tz)}${all.length ? partLabel : ""} אין מקום פנוי.`);
      return booking(c, s, { ...d, date: null, time: null, units, rangeNoted: !!all.length });
    }
    await setFlow(s, "booking", { ...d, units, time: null });
    const shown = slots.length > 9 ? spread(slots, 9) : slots;
    return c.list(`השעות הפנויות ב${DAY_WORD(d.date, c.tz)}${partLabel} (${unitsLabel(units)}). בוחרים שעה ${d.moveFrom ? "והשיעור יוזז" : "והשיעור נקבע"}:`, "שעות פנויות", [
      ...shown.map((t) => ({ id: `slot:${d.date}:${t}${sfx}`, title: t })), { id: "act:other", title: "יום אחר" },
    ]);
  }

  // Days that have free time the student can take: not a day they already have their lesson(s) on.
  const full = await fullDays(c.b, s, d.moveFrom);
  const open = (await openDays(c.b, units, c.now, 30, d.moveFrom)).filter((x) => !full.has(x.date) && clearedOn(c.b, s, x.date, had).ok);
  const days = open.map((x) => ({ ...x, slots: fits(x.slots) })).filter((x) => x.slots.length);
  // Nothing in the range they asked ("לפני 7", "בערב") but other times are free: say so and offer those.
  if (!days.length && open.length && (d.after || d.before || d.dayPart)) {
    if (!rangeNoted) await c.text(`${partLabel.trim()} אין מקום פנוי ${withinLabel(st.maxDaysAhead)}, אבל יש בשעות אחרות.`);
    return booking(c, s, { ...d, after: null, before: null, dayPart: null, time: null, page: 0 });
  }
  // A time without a day ("תקבע לי ב-5"): the days where exactly that time is free.
  if (d.time) {
    const withTime: typeof days = [];
    for (const x of days) if (x.slots.includes(d.time) || (await timeFreeOn(c.b, x.date, d.time, units, c.now, d.moveFrom))) withTime.push(x);
    if (withTime.length) {
      await setFlow(s, "booking", { ...d, units, date: null, page: 0 });
      return c.list(`באיזה יום ב-${d.time}? אלה הימים שהשעה הזאת פנויה בהם:`, "ימים פנויים", [
        ...withTime.slice(0, 9).map((x) => ({ id: `day:${x.date}${sfx}`, title: DAY_WORD(x.date, c.tz), description: `פנוי ב-${d.time}` })),
        { id: "act:other", title: "שעה אחרת" },
      ]);
    }
    const inHours = days.some((x) => hoursFor(c.b, x.date).ranges.some(([a, z]) => d.time! >= a && d.time! < z));
    if (days.length) await c.text(inHours ? `ב-${d.time} אין מקום פנוי ${withinLabel(st.maxDaysAhead)}.` : `ב-${d.time} אין שיעורים, זה מחוץ לשעות השיעורים.`);
    d = { ...d, time: null };
  }
  if (!days.length) {
    await setFlow(s, "idle");
    await c.text(`אין כרגע מקום פנוי${partLabel} ${withinLabel(st.maxDaysAhead)} 😕 כתבתי למורה, והוא יחזור אליך.`);
    return alertInstructor(c.b, `${fullName(s)} מחפש שיעור${partLabel} ואין מקום פנוי ${withinLabel(st.maxDaysAhead)}.`);
  }
  const page = Math.min(d.page ?? 0, Math.max(0, Math.ceil(days.length / 8) - 1));
  const pageDays = days.slice(page * 8, page * 8 + 8);
  await setFlow(s, "booking", { ...d, units, date: null, time: null, page });
  const head = d.moveFrom ? `לאיזה יום להזיז${partLabel}?` : d.browse ? `הימים עם מקום פנוי${partLabel}:` : `באיזה יום נוח לך${partLabel}?`;
  return c.list(head, "ימים פנויים", [
    ...pageDays.map((x) => ({ id: `day:${x.date}${sfx}`, title: DAY_WORD(x.date, c.tz), description: `${x.slots.length === 1 ? "שעה פנויה אחת" : `${x.slots.length} שעות פנויות`}, מ-${x.slots[0]}` })),
    ...(days.length > (page + 1) * 8 ? [{ id: "more:days", title: "עוד ימים" }] : []),
  ]);
}
/** "14 ימים" reads better as "שבועיים". */
const withinLabel = (n: number) => (n === 7 ? "בשבוע הקרוב" : n === 14 ? "בשבועיים הקרובים" : n === 1 ? "מחר" : `ב-${n} הימים הקרובים`);
const aheadLabel = (n: number) => (n === 7 ? "שבוע" : n === 14 ? "שבועיים" : n === 21 ? "שלושה שבועות" : n === 1 ? "יום אחד" : `${n} ימים`);
const toMin = (t: string) => +t.slice(0, 2) * 60 + +t.slice(3);
const spread = (a: string[], n: number) => Array.from({ length: n }, (_, i) => a[Math.round((i * (a.length - 1)) / (n - 1))]).filter((x, i, arr) => arr.indexOf(x) === i);

// ---------- cancel ----------
async function cancelFlow(c: Ctx, s: Student) {
  const list = await upcomingLessons(s.id);
  if (!list.length) { await setFlow(s, "idle"); return c.text("אין לך שיעורים קבועים קדימה. רוצה לקבוע? כתוב לי מתי נוח לך 🙂"); }
  if (list.length === 1) return confirmCancel(c, s, list[0]);
  await setFlow(s, "cancelling", {});
  return c.list("איזה שיעור לבטל?", "השיעורים שלך", [...list.slice(0, 9).map((l) => {
    const st = DateTime.fromJSDate(l.startAt, { zone: c.tz });
    return { id: `cancel:${l.id}`, title: `${DAY_WORD(st.toISODate()!, c.tz)} ${st.toFormat("HH:mm")}`, description: unitsLabel(l.units) };
  }), { id: "keep", title: "לא לבטל" }]);
}

/** A test is booked at the ministry, and a missed one costs the student the fee: the bot never moves or cancels it. */
async function testIsHis(c: Ctx, s: Student, l: Lesson, verb: string) {
  await setFlow(s, "idle");
  await alertInstructor(c.b, `⚠️ ${fullName(s)} ביקש ${verb} ${c.fmtLesson(l)}. לא שיניתי כלום, זה אצלך.`);
  return c.text(`${kindLabel(l)} אי אפשר ${verb} דרכי, והוא עדיין קבוע. העברתי למורה, והוא יחזור אליך 🙏`);
}

async function cancelLesson(c: Ctx, s: Student, lessonId: string) {
  const db = await getDb();
  const [l] = await db.select().from(schema.lessons).where(and(eq(schema.lessons.id, lessonId), eq(schema.lessons.studentId, s.id))).limit(1);
  await setFlow(s, "idle");
  if (!l || l.status !== "booked" || l.startAt < new Date()) return c.text("השיעור הזה כבר לא פעיל.");
  if (l.kind !== "lesson") return testIsHis(c, s, l, "לבטל");
  const hoursLeft = (l.startAt.getTime() - Date.now()) / 3600_000;
  if (hoursLeft < c.st.cancelMinHours) {
    const full = lessonPrice(l);
    const charge = c.st.lateCancelCharge === "full" ? full : c.st.lateCancelCharge === "half" ? Math.round(full / 2) : 0;
    await alertInstructor(c.b, { type: "buttons", text: `${fullName(s)} ביקש לבטל את השיעור ב${c.fmtLesson(l)}, פחות מ-${c.st.cancelMinHours} שעות לפני.`, buttons: [
      { id: `late:${l.id}:rule`, title: c.st.lateCancelCharge === "ask" ? "לבטל ולשאול חיוב" : charge ? `לבטל, חיוב ${charge} ₪` : "לבטל בלי חיוב" },
      ...(charge || c.st.lateCancelCharge === "ask" ? [{ id: `late:${l.id}:free`, title: "לבטל בלי חיוב" }] : []), { id: `late:${l.id}:keep`, title: "השיעור נשאר" },
    ] });
    return c.text(`אי אפשר לבטל לבד פחות מ-${c.st.cancelMinHours} שעות לפני השיעור. העברתי את הבקשה למורה, והשיעור נשאר קבוע עד שהוא יחליט 🙏`);
  }
  await db.update(schema.lessons).set({ status: "cancelled", cancelledAt: new Date(), cancelledBy: "student" }).where(eq(schema.lessons.id, l.id));
  await c.buttons(`השיעור ב${c.fmtLesson(l)} בוטל ✅\nלקבוע מועד אחר?`, [{ id: "act:book", title: "לקבוע מועד אחר" }, { id: "act:later", title: "לא עכשיו" }]);
  if (c.st.notifyOnCancel) await alertInstructor(c.b, `שיעור בוטל ❌ ${fullName(s)}: ${c.fmtLesson(l)}`);
  await slotFreed(c.b, l, c.now);
}

// ---------- info ----------
async function balanceReply(c: Ctx, s: Student) {
  const bal = await balanceOf(s.id);
  if (bal.balance <= 0) return c.text(bal.balance === 0 ? `אין לך חוב פתוח 👌 (${bal.lessons} שיעורים, שולם ${nis(bal.paid)})` : `יש לך זכות של ${nis(-bal.balance)} 👌`);
  return c.text(`היתרה לתשלום: ${nis(bal.balance)}\nשיעורים שהתקיימו: ${bal.units} (${nis(bal.charged)})\nשולם עד היום: ${nis(bal.paid)}${bal.waitingLessons ? `\n(${bal.waitingLessons === 1 ? "שיעור אחד מתוכם עוד מחכה" : `${bal.waitingLessons} מהשיעורים עוד מחכים`} לאישור של המורה)` : ""}`);
}
async function nextLessons(c: Ctx, s: Student) {
  const list = await upcomingLessons(s.id, 5);
  if (!list.length) return c.text(`אין לך שיעורים קבועים קדימה. ${c.st.weekly.on ? "השעה לשבוע הבא תגיע אחרי שהמורה יסגור את הלו״ז. אם עוד לא כתבת מתי נוח לך, אפשר לכתוב לי עכשיו 🙂" : "רוצה לקבוע? כתוב לי מתי נוח לך 🙂"}`);
  return c.text(`השיעורים הקרובים שלך:\n${list.map((l) => `• ${c.fmtLesson(l)}`).join("\n")}`);
}
async function lessonCount(c: Ctx, s: Student) {
  const bal = await balanceOf(s.id);
  const total = lessonsTowardTest(s, bal, c.st);
  const need = c.st.minLessonsForTest;
  const wait = bal.waitingLessons ? `\nעוד ${bal.waitingLessons === 1 ? "שיעור אחד מחכה" : `${bal.waitingLessons} שיעורים מחכים`} לאישור של המורה ועוד לא ${bal.waitingLessons === 1 ? "נספר" : "נספרו"}.` : "";
  return c.text(`נספרו לך ${total} שיעורים${s.priorLessons ? ` (כולל ${s.priorLessons} אצל מורה קודם)` : ""}.${wait}\n${total >= need ? `זה המינימום (${need}), אבל רוב התלמידים צריכים יותר. המורה מחליט מתי ניגשים לטסט.` : `עד המינימום לטסט (${need}) נשארו ${need - total}.`}`);
}
async function humanHandoff(c: Ctx, s: Student, text: string) {
  await alertInstructor(c.b, `${fullName(s) || s.phone} רוצה לדבר איתך${text ? `:\n"${text.slice(0, 300)}"` : "."}`);
  return c.text("העברתי למורה, והוא יחזור אליך בהקדם 🙏");
}
