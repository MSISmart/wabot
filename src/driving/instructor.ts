import { DateTime } from "luxon";
import { and, eq, gte, inArray, lt } from "drizzle-orm";
import { getDb, schema } from "@/db";
import type { Business, Contact, Lesson, Student } from "@/db/schema";
import type { Inbound } from "@/engine/types";
import { fixWeekday, transcript } from "@/lib/llm";
import { logEvent } from "@/lib/log";
import { parseTime } from "@/lib/time";
import { aiInstructorCommand, isHHMM, isISODate, type InstructorCmd } from "./ai";
import type { Ctx } from "./bot";
import { calendarCommand } from "./calendar";
import { balanceOf, bookLesson, decryptId, fullName, lessonsBetween, lessonsTowardTest, normPhone, settingsOf, studentsOf } from "./core";
import { messageStudent } from "./notify";
import { DAY_WORD, matchByName, norm, parseAmount, parseDate, parseMethod, parseRange, parseUnits } from "./parse";

export const isInstructor = (b: Business, c: Contact) =>
  c.waId.startsWith("sim-i-") || (!!b.ownerPhone && normPhone(b.ownerPhone) === c.waId);

const nis = (n: number) => `${n.toLocaleString("he-IL")} ₪`;
const HELP = `הפקודות שלי (אפשר לכתוב חופשי, אני מבין גם ניסוחים אחרים):
👥 אשר דני כהן · דחה דני כהן <סיבה>
📅 היום · מחר · השבוע · יום שלישי
🚫 תחסום שלישי 14-16 · יום חופש חמישי · בטל חסימה חמישי
🚗 תקבע לדני מחר ב-10 כפול · בטל לדני מחר · דני לא הגיע
💰 קיבלתי 360 מדני ביט · מי חייב · הכנסות
📋 תלמיד דני · דני עבר טסט
💬 שלח לדני: <הודעה> · שלח לכולם: <הודעה>
📆 חבר יומן גוגל · נתק יומן
⚙️ מחיר 190 · עצור בוט · הפעל בוט`;

/** Waiting for the instructor: a student pick (several name matches), a broadcast, or a yes/no on something the AI understood. */
type Pending = { cmd: InstructorCmd; at: number; fromAI?: boolean; confirm?: boolean; studentId?: string };

// Commands that change data or message students. When the AI (not a fixed command) understood them, he confirms first.
const MUTATING = new Set(["approve", "reject", "block", "dayoff", "unblock", "book", "cancel", "no_show", "payment", "message", "price", "passed", "pause", "resume"]);

function describe(c: Ctx, cmd: InstructorCmd, s?: Student): string | null {
  const name = s ? fullName(s) : "";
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
    case "no_show": return `לסמן ש${name} לא הגיע לשיעור האחרון?`;
    case "payment": return cmd.amount ? `לרשום תשלום של ${nis(cmd.amount)} מ${name}${cmd.method ? ` (${cmd.method})` : ""}?` : null;
    case "message": return cmd.text ? `לשלוח ל${name}:\n"${cmd.text}"` : null;
    case "price": return cmd.amount ? `לשנות את המחיר ל-${nis(cmd.amount)} ליחידה?` : null;
    case "passed": return `לסמן ש${name} עבר טסט ולשלוח לו ברכה?`;
    case "pause": return "להשהות את הבוט? תלמידים לא יקבלו תשובות אוטומטיות.";
    case "resume": return "להפעיל את הבוט מחדש?";
  }
  return null;
}

/** Runs a command, or first asks "did I understand right?" when the AI parsed it and it changes something. */
async function runOrConfirm(c: Ctx, cmd: InstructorCmd, s: Student | undefined, people: Student[], fromAI: boolean) {
  const q = fromAI && MUTATING.has(cmd.command) ? describe(c, cmd, s) : null;
  if (!q) return run(c, cmd, s ? [s] : [], people);
  await setPending(c, { cmd, at: Date.now(), fromAI, confirm: true, studentId: s?.id });
  return c.buttons(`הבנתי נכון? ${q}`, [{ id: "ok:yes", title: "כן" }, { id: "ok:no", title: "לא" }]);
}

async function setPending(c: Ctx, p: Pending | null) {
  const db = await getDb();
  await db.update(schema.conversations).set({ state: p as never }).where(eq(schema.conversations.id, c.conv.id));
}

// ---------- parsing ----------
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
  const t = norm(text);
  const base: InstructorCmd = { command: "unknown", student: null, date: null, time: null, time_to: null, amount: null, method: null, units: null, text: null };
  let m: RegExpMatchArray | null;
  if (/^(עזרה|פקודות|help|\?)$/.test(t)) return { ...base, command: "help" };
  if ((m = text.trim().match(/^שלח לכולם\s*:\s*([\s\S]+)/))) return { ...base, command: "broadcast", text: m[1].trim() };
  if ((m = text.trim().match(/^שלח ל\s*([^:]+):\s*([\s\S]+)/))) return { ...base, command: "message", student: m[1].trim(), text: m[2].trim() };
  if (/^(אשר|תאשר|לאשר|תאשרי)$/.test(t)) return { ...base, command: "approve", student: "" };
  if ((m = t.match(/^(?:אשר|תאשר|לאשר|תאשרי)(?: את)? (.+)/))) return { ...base, command: "approve", student: m[1].replace(/\s*(בבקשה|תודה)$/, "") };
  if ((m = t.match(/^(?:דחה|דחי|לדחות) (.+)/))) return { ...base, command: "reject", student: m[1] };
  if (/^(מי חייב|חובות|חייבים|מי לא שילם)/.test(t)) return { ...base, command: "debts" };
  if (/^הכנסות/.test(t)) return { ...base, command: "income" };
  if ((m = t.match(/^מחיר (\d{2,4})/))) return { ...base, command: "price", amount: +m[1] };
  if (/^(עצור|השהה|כבה) (את )?(ה)?בוט/.test(t)) return { ...base, command: "pause" };
  if (/^(הפעל|תפעיל|החזר) (את )?(ה)?בוט/.test(t)) return { ...base, command: "resume" };
  if ((m = t.match(/^(?:בטל|תבטל|הסר) חסימה(?: ב?)?(.*)/))) return { ...base, command: "unblock", date: parseDate(m[1] || "היום", now) };
  if ((m = t.match(/^(?:יום חופש|חופש)(?: ב?)?(.*)/))) return { ...base, command: "dayoff", date: parseDate(m[1] || "היום", now) };
  if ((m = t.match(/^(?:תחסום|חסום|לחסום|תחסמי)(?: לי)? (.+)/))) {
    const r = parseRange(m[1]);
    return { ...base, command: r ? "block" : "dayoff", date: parseDate(m[1], now) ?? now.toISODate(), time: r?.[0] ?? null, time_to: r?.[1] ?? null };
  }
  if ((m = t.match(/^(?:קיבלתי|התקבל|התקבלו|שילם|שילמה) (.+)/))) {
    const amount = parseAmount(m[1]);
    const who = m[1].replace(/\d[\d,]*\s*(ש"?ח|שח|₪|שקל(ים)?)?/, "").replace(/\b(ביט|bit|פייבוקס|paybox|מזומן|העברה|בנקאית|אשראי|צ'?ק|שיק|ב)\b/g, " ").replace(/^\s*(מ|מאת)\s*/, "").replace(/\s+מ(?=\S)/, " ").trim();
    return amount ? { ...base, command: "payment", amount, method: parseMethod(m[1]), student: who.replace(/^מ(?=\S{2,})/, "") } : null;
  }
  if ((m = t.match(/^(.+?) לא (הגיע|הגיעה|בא|באה)/))) return { ...base, command: "no_show", student: m[1] };
  if ((m = t.match(/^(.+?) עבר(ה)? (את ה)?טסט/))) return { ...base, command: "passed", student: m[1] };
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

  if (reply?.startsWith("charge:")) return chargeDecision(c, reply);
  if (reply === "bc:yes" || reply === "bc:no") return broadcastConfirm(c, reply === "bc:yes");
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
  const yes = reply === "ok:yes" || (fresh && pending?.confirm && /^(כן|כן כן|נכון|יאללה|סבבה|אוקי|אוקיי|בדיוק|כ)$/.test(norm(text)));
  const no = reply === "ok:no" || (fresh && pending?.confirm && /^(לא|ביטול|בטל|עזוב|טעות)$/.test(norm(text)));
  if (yes || no) {
    await setPending(c, null);
    if (!pending?.confirm || !fresh) return c.text("הבקשה הזאת כבר לא פעילה. אפשר לכתוב אותה שוב.");
    if (no) return c.text("בסדר, לא עשיתי כלום. אפשר לכתוב שוב במילים אחרות 🙂");
    return run(c, pending.cmd, people.filter((p) => p.id === pending.studentId), people);
  }

  const cal = await calendarCommand(c.b, text);
  if (cal) return c.text(cal);

  let cmd = staticCommand(text, c.now);
  let fromAI = false;
  if (!cmd) {
    const history = await transcript(c.conv.id, { in: "מורה", out: "עוזר" }, 6);
    cmd = await aiInstructorCommand(c.b, text, c.now, { students: people.map(fullName).filter(Boolean), history });
    fromAI = !!cmd;
    if (cmd) cmd.date = fixWeekday(cmd.date, text, c.now);
    if (cmd) await logEvent(c.b.id, "info", "ai_understood", `AI הבין פקודה: ${cmd.command}${cmd.student ? ` (${cmd.student})` : ""}${cmd.amount ? ` ${cmd.amount}` : ""}`, { text: text.slice(0, 200) });
  }
  if (!cmd || cmd.command === "unknown") return c.text(cmd?.reply ? `${cmd.reply}\n\n(אפשר לכתוב "עזרה" לרשימת הדברים שאני יודע לעשות)` : `לא הבנתי את הפקודה 🤔\n\n${HELP}`);

  const needsStudent = ["approve", "reject", "book", "cancel", "no_show", "payment", "student", "message", "passed"].includes(cmd.command);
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
  if (["book", "cancel"].includes(cmd.command) && rest) {
    cmd.date = cmd.date ?? parseDate(rest, c.now);
    const r = rest.replace(/\d{1,2}[./-]\d{1,2}/, "");
    cmd.time = cmd.time ?? (/\d/.test(r) ? parseTime(r) : null);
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
      await db.update(schema.students).set({
        status: "active", idStatus: s.idStatus === "missing" ? "missing" : "approved",
        sms1Status: s.sms1Status === "missing" ? "missing" : "approved", sms2Status: s.sms2Status === "missing" ? "missing" : "approved",
        idMediaUrl: null, sms1MediaUrl: null, sms2MediaUrl: null, rejectReason: "", // pictures are not kept after the decision
      }).where(eq(schema.students.id, s.id));
      await messageStudent(c.b, s, { type: "buttons", text: `מעולה ${s.firstName}, אושרת ✅\nאפשר לקבוע שיעור ראשון. מתי נוח לך?`, buttons: [{ id: "act:book", title: "לקבוע שיעור" }, { id: "act:later", title: "אחר כך" }] },
        { name: st.templates.studentNotice, params: [s.firstName, "ההרשמה אושרה, אפשר לקבוע שיעור ראשון"] });
      return c.text(`${fullName(s)} אושר ✅ שלחתי לו הודעה.`);
    }
    case "reject": {
      const reason = (cmd.text ?? "").trim();
      await db.update(schema.students).set({
        status: "rejected", rejectReason: reason,
        idStatus: s.idStatus === "pending" ? "missing" : s.idStatus, sms1Status: s.sms1Status === "pending" ? "missing" : s.sms1Status,
        sms2Status: s.sms2Status === "pending" ? "missing" : s.sms2Status, idMediaUrl: null, sms1MediaUrl: null, sms2MediaUrl: null, idNumberEnc: null, idLast4: "",
      }).where(eq(schema.students.id, s.id));
      await messageStudent(c.b, s, `היי ${s.firstName}, המורה עבר על הפרטים ועוד אי אפשר להתחיל.${reason ? `\nהסיבה: ${reason}` : ""}\nאפשר לשלוח שוב את המסמכים כאן, ואעביר אותם לאישור.`,
        { name: st.templates.studentNotice, params: [s.firstName, `ההרשמה לא אושרה${reason ? `: ${reason}` : ""}`] });
      return c.text(`${fullName(s)} נדחה. שלחתי לו הודעה${reason ? " עם הסיבה" : ""}.`);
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
        const line = `${d.toFormat("HH:mm")}–${DateTime.fromJSDate(l.endAt, { zone: tz }).toFormat("HH:mm")} ${fullName(stu)}${l.units !== 100 ? ` (${l.units / 100})` : ""}${l.status === "no_show" ? " ❌ לא הגיע" : ""}${l.pickup ? ` 📍${l.pickup}` : ""}`;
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
      if (!r.ok) return c.text(`${cmd.time} ב${DAY_WORD(cmd.date, tz)} תפוס.`);
      await messageStudent(c.b, s, `היי ${s.firstName}, המורה קבע לך שיעור 📅 ${DAY_WORD(cmd.date, tz)} בשעה ${cmd.time}.`, { name: st.templates.studentNotice, params: [s.firstName, `נקבע לך שיעור ב${DAY_WORD(cmd.date, tz)} בשעה ${cmd.time}`] });
      return c.text(`נקבע ✅ ${fullName(s)}, ${c.fmtLesson(r.lesson)}. שלחתי לו הודעה.`);
    }
    case "cancel": {
      const future = await db.select().from(schema.lessons).where(and(eq(schema.lessons.studentId, s.id), eq(schema.lessons.status, "booked"), gte(schema.lessons.startAt, c.now.startOf("day").toJSDate()))).orderBy(schema.lessons.startAt);
      const l = isISODate(cmd.date) ? future.find((x) => DateTime.fromJSDate(x.startAt, { zone: tz }).toISODate() === cmd.date) : future[0];
      if (!l) return c.text(`ל${fullName(s)} אין שיעור${isISODate(cmd.date) ? ` ב${DAY_WORD(cmd.date, tz)}` : " קרוב"}.`);
      await db.update(schema.lessons).set({ status: "cancelled", cancelledAt: new Date(), cancelledBy: "instructor", charge: 0 }).where(eq(schema.lessons.id, l.id));
      await messageStudent(c.b, s, { type: "buttons", text: `היי ${s.firstName}, המורה ביטל את השיעור ב${c.fmtLesson(l)} 🙏\nלקבוע מועד אחר?`, buttons: [{ id: "act:book", title: "לקבוע מועד אחר" }, { id: "act:later", title: "לא עכשיו" }] },
        { name: st.templates.studentNotice, params: [s.firstName, `השיעור ב${c.fmtLesson(l)} בוטל על ידי המורה`] });
      return c.text(`ביטלתי ✅ ${fullName(s)}, ${c.fmtLesson(l)}. שלחתי לו הודעה.`);
    }
    case "no_show": {
      const [l] = await db.select().from(schema.lessons).where(and(eq(schema.lessons.studentId, s.id), inArray(schema.lessons.status, ["booked", "completed"]), lt(schema.lessons.startAt, new Date()))).orderBy(schema.lessons.startAt).then((r) => r.reverse());
      if (!l) return c.text(`לא מצאתי שיעור של ${fullName(s)} שכבר התחיל.`);
      return applyAbsence(c, s, l, "no_show");
    }
    case "payment": {
      if (!cmd.amount || cmd.amount <= 0) return c.text("כמה התקבל? למשל: קיבלתי 360 מדני ביט");
      await db.insert(schema.payments).values({ businessId: c.b.id, studentId: s.id, amount: cmd.amount, method: cmd.method ?? "", receivedBy: "whatsapp" });
      const bal = await balanceOf(s.id);
      await messageStudent(c.b, s, `היי ${s.firstName}, קיבלנו תשלום של ${nis(cmd.amount)}${cmd.method ? ` ב${cmd.method}` : ""} 🙏\n${bal.balance > 0 ? `יתרה לתשלום: ${nis(bal.balance)}` : bal.balance < 0 ? `יש לך זכות של ${nis(-bal.balance)}` : "אין יתרה פתוחה 👌"}`,
        { name: st.templates.studentNotice, params: [s.firstName, `התקבל תשלום של ${nis(cmd.amount)}`] });
      return c.text(`נרשם ✅ ${nis(cmd.amount)} מ${fullName(s)}${cmd.method ? ` (${cmd.method})` : ""}.\n${bal.balance > 0 ? `עוד חייב ${nis(bal.balance)}` : bal.balance < 0 ? `יש לו זכות של ${nis(-bal.balance)}` : "הכל שולם 👌"}. שלחתי לו אישור.`);
    }
    case "debts": {
      const rows = (await Promise.all(people.map(async (p) => ({ p, bal: await balanceOf(p.id) })))).filter((x) => x.bal.balance > 0).sort((a, b) => b.bal.balance - a.bal.balance);
      if (!rows.length) return c.text("אף אחד לא חייב 🎉");
      return c.text(`מי חייב (סה״כ ${nis(rows.reduce((a, x) => a + x.bal.balance, 0))}):\n${rows.map((x) => `• ${fullName(x.p)}: ${nis(x.bal.balance)}`).join("\n")}`);
    }
    case "income": {
      const from = c.now.startOf("month").toJSDate(), to = c.now.endOf("month").toJSDate();
      const ps = await db.select().from(schema.payments).where(and(eq(schema.payments.businessId, c.b.id), gte(schema.payments.paidAt, from), lt(schema.payments.paidAt, to)));
      const given = (await lessonsBetween(c.b, from, new Date())).filter(({ l }) => l.status !== "no_show");
      const byMethod = new Map<string, number>();
      for (const p of ps) byMethod.set(p.method || "אחר", (byMethod.get(p.method || "אחר") ?? 0) + p.amount);
      return c.text(`הכנסות ${c.now.toFormat("M/yyyy")}: ${nis(ps.reduce((a, p) => a + p.amount, 0))} (${ps.length} תשלומים)\n${[...byMethod].map(([m, v]) => `• ${m}: ${nis(v)}`).join("\n")}\nשיעורים שהתקיימו החודש: ${given.reduce((a, { l }) => a + l.units, 0) / 100}`);
    }
    case "student": {
      const bal = await balanceOf(s.id);
      const next = await db.select().from(schema.lessons).where(and(eq(schema.lessons.studentId, s.id), eq(schema.lessons.status, "booked"), gte(schema.lessons.startAt, new Date()))).orderBy(schema.lessons.startAt).limit(1);
      const total = lessonsTowardTest(s, bal);
      const statusHe = { registering: "באמצע הרשמה", pending_approval: "ממתין לאישור", active: "פעיל", rejected: "נדחה", passed: "עבר טסט", inactive: "לא פעיל" }[s.status];
      return c.text(`📋 ${fullName(s)} · ${s.phone}\nסטטוס: ${statusHe}\n${s.street} ${s.houseNumber}, ${s.city} · ${s.gear === "auto" ? "אוטומט" : s.gear === "manual" ? "ידני" : ""}\nשיעורים: ${total}${s.priorLessons ? ` (כולל ${s.priorLessons} ממורה קודם)` : ""}, עד ${st.minLessonsForTest}: ${Math.max(0, st.minLessonsForTest - total)}\nיתרה: ${nis(bal.balance)} (שולם ${nis(bal.paid)})\nשיעור הבא: ${next[0] ? c.fmtLesson(next[0]) : "אין"}${s.idNumberEnc ? `\nת״ז: ${decryptId(s.idNumberEnc)}` : ""}`);
    }
    case "message": {
      if (!cmd.text) return c.text("מה לשלוח? למשל: שלח לדני: מחר אני מגיע ב-8");
      const ok = await messageStudent(c.b, s, `הודעה מהמורה:\n${cmd.text}`, { name: st.templates.studentNotice, params: [s.firstName, cmd.text] });
      return c.text(ok ? `נשלח ל${fullName(s)} ✅` : `לא הצלחתי לשלוח ל${fullName(s)}: עברו 24 שעות מההודעה האחרונה שלו, ואין תבנית מאושרת להודעות יזומות.`);
    }
    case "broadcast": {
      if (!cmd.text) return c.text("מה לשלוח לכולם?");
      const n = people.filter((p) => p.status === "active").length;
      await setPending(c, { cmd, at: Date.now() });
      return c.buttons(`לשלוח ל-${n} התלמידים הפעילים?\n\n"${cmd.text}"`, [{ id: "bc:yes", title: "כן, לשלוח" }, { id: "bc:no", title: "ביטול" }]);
    }
    case "price": {
      if (!cmd.amount || cmd.amount < 30 || cmd.amount > 2000) return c.text("מה המחיר החדש ליחידת שיעור? למשל: מחיר 190");
      const settings = { ...c.b.settings, driving: { ...st, unitPrice: cmd.amount } };
      await db.update(schema.businesses).set({ settings }).where(eq(schema.businesses.id, c.b.id));
      return c.text(`המחיר עודכן ל-${nis(cmd.amount)} ליחידה ✅\nשיעורים שכבר נקבעו נשארים במחיר הקודם.`);
    }
    case "passed": {
      await db.update(schema.students).set({ status: "passed" }).where(eq(schema.students.id, s.id));
      await messageStudent(c.b, s, `מזל טוב ${s.firstName}!!! 🎉🚗 עברת את הטסט. שמחנו ללמד אותך, סע בזהירות!`, { name: st.templates.studentNotice, params: [s.firstName, "מזל טוב על הטסט!"] });
      return c.text(`${fullName(s)} סומן כ"עבר טסט" 🎉 ושלחתי לו ברכה.`);
    }
    case "pause": case "resume": {
      await db.update(schema.businesses).set({ botEnabled: cmd.command === "resume" }).where(eq(schema.businesses.id, c.b.id));
      return c.text(cmd.command === "resume" ? "הבוט חזר לענות לתלמידים ✅" : "הבוט מושהה ⏸ תלמידים לא יקבלו תשובות אוטומטיות. פקודות שלך עדיין עובדות. להפעלה: הפעל בוט");
    }
  }
  return c.text(HELP);
}

/** A late cancellation or a no-show: charged by the instructor's rule, or he is asked. */
export async function applyAbsence(c: Ctx, s: Student, l: Lesson, kind: "no_show" | "late_cancel") {
  const db = await getDb();
  const st = settingsOf(c.b);
  const rule = kind === "no_show" ? st.noShowCharge : st.lateCancelCharge;
  const full = l.fixedPrice ?? Math.round((l.units * l.pricePerUnit) / 100);
  const charge = rule === "full" ? full : rule === "half" ? Math.round(full / 2) : 0;
  await db.update(schema.lessons).set({ status: kind === "no_show" ? "no_show" : "cancelled", cancelledAt: new Date(), cancelledBy: kind === "no_show" ? "no_show" : "student_late", charge: rule === "ask" ? null : charge }).where(eq(schema.lessons.id, l.id));
  const what = `${fullName(s)}, ${c.fmtLesson(l)}`;
  if (rule === "ask") {
    return c.buttons(`סימנתי ${kind === "no_show" ? "שלא הגיע" : "ביטול מאוחר"}: ${what}.\nלחייב על השיעור?`, [
      { id: `charge:${l.id}:full`, title: `מלא (${full} ₪)` }, { id: `charge:${l.id}:half`, title: `חצי (${Math.round(full / 2)} ₪)` }, { id: `charge:${l.id}:none`, title: "לא לחייב" },
    ]);
  }
  return c.text(`סימנתי ${kind === "no_show" ? "שלא הגיע" : "ביטול מאוחר"}: ${what}. ${charge ? `חיוב: ${charge} ₪` : "בלי חיוב"}.`);
}

async function chargeDecision(c: Ctx, reply: string) {
  const [, lessonId, how] = reply.split(":");
  const db = await getDb();
  const [l] = await db.select().from(schema.lessons).where(and(eq(schema.lessons.id, lessonId), eq(schema.lessons.businessId, c.b.id))).limit(1);
  if (!l) return c.text("השיעור לא נמצא.");
  const full = l.fixedPrice ?? Math.round((l.units * l.pricePerUnit) / 100);
  const charge = how === "full" ? full : how === "half" ? Math.round(full / 2) : 0;
  await db.update(schema.lessons).set({ charge }).where(eq(schema.lessons.id, l.id));
  return c.text(charge ? `נרשם חיוב של ${charge} ₪ ✅` : "בלי חיוב ✅");
}

async function broadcastConfirm(c: Ctx, yes: boolean) {
  const db = await getDb();
  const [conv] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, c.conv.id)).limit(1);
  const p = conv.state as unknown as Pending | null;
  await setPending(c, null);
  if (!yes || !p || p.cmd.command !== "broadcast" || !p.cmd.text) return c.text("בוטל, לא נשלח כלום.");
  const st = settingsOf(c.b);
  const actives = (await studentsOf(c.b.id)).filter((s) => s.status === "active");
  let ok = 0;
  for (const s of actives) if (await messageStudent(c.b, s, `הודעה מהמורה:\n${p.cmd.text}`, { name: st.templates.studentNotice, params: [s.firstName, p.cmd.text] })) ok++;
  return c.text(`נשלח ל-${ok} מתוך ${actives.length} תלמידים ✅${ok < actives.length ? "\nחלק לא קיבלו כי עברו 24 שעות מההודעה האחרונה שלהם ואין תבנית מאושרת." : ""}`);
}
