import { DateTime } from "luxon";
import { and, asc, eq, gt, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { getDb, schema } from "@/db";
import type { Automation, Business, Contact, Conversation, Service } from "@/db/schema";
import { hoursText } from "@/lib/defaults";
import { fixWeekday, transcript } from "@/lib/llm";
import { logEvent } from "@/lib/log";
import { dayIndex, fmtDay, fmtTime, isoDate, relativeDayLabel } from "@/lib/time";
import { aiAvailable, aiInterpret } from "./ai";
import { getOpenDays, getSlots, slotToDates } from "./availability";
import { cancelAppointment, notifyOwner, partnerOf, scheduleReminder } from "./bookings";
import { deliver } from "./deliver";
import type { ConvState, Inbound, OutMsg, Step, StepType } from "./types";
import {
  BOOK_RE, CANCEL_RE, MORE_RE, MOVE_RE, NO_RE, OTHER_DAY_RE, PARTS, PART_HE, PRICE_RE, andList, durationText, inPart, isPart,
  matchService, matchServices, nearest, orList, readWish, say, toMin, wishSaysWhen, type Wish,
} from "./understand";

const SESSION_MS = 2 * 3600_000;
const RESET_WORDS = ["תפריט", "התחל", "התחלה", "menu", "start", "0"];
const HUMAN_RE = /נציג|בן אדם|אנושי/;
const NOT_AN_ANSWER = /^(תודה( רבה)?|תנקס|סבבה|אוקי|אוקיי|בסדר|מעולה|יופי|אחלה|היי|הי|שלום|אהלן|בוקר טוב|ערב טוב|לילה טוב|צהריים טובים|👍|🙏|❤️|😊|🙂|👌)[\s!.]*$/;
const GREETING = /^(היי+|הי|שלום|שלום לך|אהלן|הלו|hello|hi|hey|בוקר טוב|ערב טוב|צהריים טובים|לילה טוב|מה נשמע|מה קורה|מה המצב)([\s,!.]+(היי|שלום|בוקר טוב|ערב טוב|מה נשמע|מה קורה|לכם|לך|אחי|אחותי|מותק))*[\s!.?🙂😊👋]*$/i;
const CONFUSED = /^(מה|מה\?+|\?+|לא הבנתי|לא מבין|לא מבינה|מה זאת אומרת|מה זה|מה עכשיו|מה לעשות|איך|huh)$/i;
const THANKS = /^(תודה|תנקס|thanks|thank you|תודה רבה|תודה לך|תודה רבה רבה)[\s!.🙏❤️😊🙂]*$/i;
/** Questions about the business that need no booking: hours, address. Answered from the business details. */
const HOURS_Q = /שעות (ה)?פתיחה|שעות (ה)?פעילות|מתי (אתם )?פתוחים|עד מתי (אתם )?(פתוחים|עובדים)|מאיזה שעה|מתי (אתם )?(נפתחים|נסגרים|עובדים)|(אתם )?פתוחים (היום|מחר|ב)|באיזה שעות|opening hours|what time do you (open|close)/i;
const ADDRESS_Q = /כתובת|איפה (אתם|זה|נמצא|העסק|המספרה|אתה)|איך מגיעים|איפה אתם נמצאים|מיקום|where are you|address/i;
const QUESTION_START = /^(מה|איפה|כמה|מתי|למה|האם|איך|יש לכם|אתם)\s/;
/** "קוראים לי דני כהן" -> "דני כהן", "דני 0501234567" -> "דני" */
function cleanName(v: string) {
  return v.replace(/^(היי|שלום)[,\s]+/, "").replace(/^(קוראים לי|שמי|השם שלי( הוא)?|השם( הוא)?|אני|זה|על (ה)?שם|תרשום|תרשמי|תרשמו|לרשום על|רשום על)\s+/, "")
    .replace(/[\s,]*\+?\d[\d\s-]{7,}$/, "").replace(/[.!]+$/, "").trim();
}
/** "איתמר ויוסי", "איתמר כהן, יוסי כהן": the names of two people, or one name when there is only one */
function splitNames(v: string): string[] {
  const parts = cleanName(v).split(/\s*[,\n]\s*|\s+ו-?(?=[\u05d0-\u05ea]{2})|\s+and\s+/i).map((x) => cleanName(x)).filter(Boolean);
  return parts.length === 2 && parts.every((x) => x.length >= 2 && x.split(/\s+/).length <= 3) ? parts : [cleanName(v)];
}
const hm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
/** Anything in a sentence that changes the booking: a service, a time, or who it is for */
const changes = (w: Wish) => !!(w.serviceId || wishSaysWhen(w) || w.two || w.one);
const norm = (s: string) => s.trim().toLowerCase().replace(/[!?.,"'״׳]/g, "");

type EnterResult = { wait: true } | { next?: string };
type InputResult = { next?: string } | { retry: true; hint?: string } | { reenter: true } | { goto: string };

export class Run {
  state: ConvState;
  services: Service[] = [];
  automations: Automation[] = [];
  automation!: Automation;
  /** Short notices and answers waiting to go out with the next question, so the customer gets one natural message. */
  pending: string[] = [];
  sent = 0;
  answered = false;

  constructor(
    public business: Business, public contact: Contact, public conversation: Conversation, public now: DateTime,
  ) {
    const s = conversation.state;
    this.state = s && this.now.toMillis() - s.at < SESSION_MS ? s : null;
  }

  // ---------- helpers ----------
  get vars() { return this.state!.vars; }
  get tz() { return this.business.timezone; }
  send(out: OutMsg) {
    if (this.pending.length && (out.type === "text" || out.type === "buttons" || out.type === "list")) {
      out = { ...out, text: [...this.pending, out.text].filter(Boolean).join("\n\n") };
      this.pending = [];
    }
    this.sent++;
    return deliver(this.business, this.conversation, this.contact, out, "bot");
  }
  text(t: string) { return this.send({ type: "text", text: this.render(t) }); }
  /** Queue a line that goes out together with the next message. */
  say(t: string) { if (t.trim()) this.pending.push(this.render(t)); }
  async flush() { if (this.pending.length) await this.send({ type: "text", text: "" }); }
  step(id?: string) { return this.automation.definition.steps.find((s) => s.id === id); }
  firstOf(type: StepType) { return this.automation.definition.steps.find((s) => s.type === type)?.id; }
  service() { return this.services.find((s) => s.id === this.state?.vars.serviceId); }
  /** Two people booking together, back to back: the second one's service (the same, unless they said otherwise). */
  service2() {
    const v = this.state?.vars;
    if (!v?._two) return undefined;
    return this.services.find((s) => s.id === v._svc2) ?? this.service();
  }
  /** Minutes the booking takes: one appointment, or two back to back. */
  dur() { return (this.service()?.durationMin ?? 0) + (this.service2()?.durationMin ?? 0); }
  /** "תספורת לוקח חצי שעה", "שני תורים ברצף לוקחים שעה" */
  lenSay(d = this.dur()) { return this.state?.vars._two ? `שני תורים ברצף לוקחים ${durationText(d)}` : `${this.service()?.name ?? "התור"} לוקח ${durationText(d)}`; }
  /** When the second appointment of two starts. */
  second(t: string) { return hm(toMin(t) + (this.service()?.durationMin ?? 0)); }
  /** "לבן שלך", "לבעלך", or "" when the bot does not know who the second person is */
  whoTo() { const w = this.state?.vars._who2; return w ? `ל${w.replace(/^ה/, "")}` : ""; }
  /**
   * The day as it sits in a sentence: "היום", "מחר (יום ראשון 13/12)", "ביום שני 14/12". Never "מחרתיים": people
   * should not have to count days, so anything past tomorrow is said by its name and date.
   */
  bDay(iso: string) {
    const rel = relativeDayLabel(iso, this.now);
    return rel === "היום" ? "היום" : rel === "מחר" ? `מחר (${fmtDay(iso, this.tz)})` : `ב${fmtDay(iso, this.tz)}`;
  }
  /** Opening ranges of a day, e.g. [["09:00","17:00"]]. */
  hoursOf(iso: string) { return this.business.hours[String(dayIndex(DateTime.fromISO(iso, { zone: this.tz })))] ?? []; }
  /** "מ-9:00 עד 17:00" */
  hoursSay(iso: string) { return this.hoursOf(iso).map(([a, b]) => `מ-${say(a)} עד ${say(b)}`).join(" ו"); }
  dayDiff(a: string, b: string) { return Math.round(DateTime.fromISO(a).diff(DateTime.fromISO(b), "days").days); }

  nextOpenDay(after: string) {
    for (let k = 1; k <= 7; k++) {
      const d = DateTime.fromISO(after, { zone: this.tz }).plus({ days: k }).toISODate()!;
      if (this.hoursOf(d).length) return d;
    }
    return undefined;
  }

  /** Why a day cannot be booked at all, in one sentence, or undefined when it is a working day. */
  dayProblem(iso: string): string | undefined {
    const today = this.now.toISODate()!;
    const d = DateTime.fromISO(iso, { zone: this.tz });
    if (iso < today) return `${d.toFormat("d/M")} כבר עבר 🙂`;
    if (this.dayDiff(iso, today) > this.business.settings.maxDaysAhead) return `אפשר לקבוע תורים עד ${this.business.settings.maxDaysAhead} ימים קדימה 🙂`;
    if (!this.hoursOf(iso).length) return `${this.bDay(iso)} אנחנו סגורים 🙂`;
    const lastClose = this.hoursOf(iso).map(([, b]) => b).sort().at(-1)!;
    if (iso === today && this.now.toFormat("HH:mm") >= lastClose) return "היום כבר סגרנו 🙂";
    return undefined;
  }

  /** Why one time on a day is not free: passed, outside the hours, too long for the service before closing, or taken. */
  timeProblem(iso: string, time: string, dur: number): string {
    const m = toMin(time);
    const ranges = this.hoursOf(iso);
    const day = this.bDay(iso);
    if (iso === this.now.toISODate()) {
      const nowMin = this.now.hour * 60 + this.now.minute;
      if (m <= nowMin) return `${say(time)} היום כבר עבר 🙂`;
      if (m < nowMin + this.business.settings.leadMinutes) return `ל-${say(time)} היום כבר מאוחר מדי לקבוע, צריך לפחות ${durationText(this.business.settings.leadMinutes)} מראש 🙂`;
    }
    const inRange = ranges.find(([a, b]) => m >= toMin(a) && m < toMin(b));
    if (!inRange) return `${day} אנחנו פתוחים ${this.hoursSay(iso)} 🙂`;
    if (m + dur > toMin(inRange[1])) {
      const last = toMin(inRange[1]) - dur;
      return `${this.lenSay(dur)} ואנחנו סוגרים ב-${say(inRange[1])}, אז הכי מאוחר להתחיל ב-${say(hm(last))}.`;
    }
    return `${say(time)} ${day} כבר תפוס.`;
  }

  /** Does the customer's time-of-day wish meet the opening hours of that day at all (bookings aside)? */
  windowOpen(iso: string, dur: number) {
    const step = Math.max(5, this.business.settings.slotMinutes);
    for (const [a, b] of this.hoursOf(iso)) {
      for (let m = toMin(a); m + dur <= toMin(b); m += step) {
        const t = `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
        if (this.fits(t)) return true;
      }
    }
    return false;
  }

  render(t: string) {
    const v = this.state?.vars ?? {};
    const tz = this.business.timezone;
    const map: Record<string, string> = {
      ...v,
      business: this.business.name,
      address: this.business.address || "—",
      hours: hoursText(this.business.hours),
      service: this.service()?.name ?? "",
      date: v.date ? fmtDay(v.date, tz) : "",
      time: v.time ?? "",
      name: v.name ?? this.contact.name ?? "",
      phone: this.contact.waId,
    };
    return t.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => map[k] ?? "");
  }

  async save() {
    const db = await getDb();
    if (this.state) this.state.at = this.now.toMillis();
    await db.update(schema.conversations).set({ state: this.state }).where(eq(schema.conversations.id, this.conversation.id));
  }

  async load() {
    const db = await getDb();
    this.services = await db.select().from(schema.services)
      .where(and(eq(schema.services.businessId, this.business.id), eq(schema.services.active, true)))
      .orderBy(asc(schema.services.sort), asc(schema.services.name));
    this.automations = await db.select().from(schema.automations)
      .where(and(eq(schema.automations.businessId, this.business.id), eq(schema.automations.enabled, true)))
      .orderBy(asc(schema.automations.createdAt));
  }

  // ---------- entry point ----------
  async handle(inb: Inbound) {
    try {
      await this.handleInner(inb);
    } finally {
      await this.flush();
    }
  }

  async handleInner(inb: Inbound) {
    await this.load();
    if (inb.replyId?.startsWith("appt:")) return this.reminderReply(inb.replyId);

    // a photo with a caption is read like text; a voice note, sticker or photo alone gets a short honest answer
    if (inb.kind === "media" && !/^\[.*\]$/.test(inb.text.trim())) inb = { ...inb, kind: "text" };
    if ((inb.kind === "media" || inb.kind === "other") && !inb.replyId) {
      const audio = /audio|voice|ptt|קול/i.test(inb.text) || /audio/.test(inb.mediaType ?? "");
      await this.text(audio ? "אני לא יכול להאזין להודעות קוליות 🙏 אפשר לכתוב לי במילים?" : "קיבלתי 🙂 אני מבין רק הודעות כתובות, אפשר לכתוב לי במילים?");
      return;
    }
    const t = norm(inb.text);
    if (inb.kind === "text" && RESET_WORDS.includes(t)) this.state = null;
    if (inb.kind === "text" && HUMAN_RE.test(t)) return this.handoff("העברתי את השיחה לנציג, נחזור אליך בהקדם 🙏");

    if (this.state) {
      const a = this.automations.find((x) => x.id === this.state!.automationId);
      const step = a?.definition.steps.find((s) => s.id === this.state!.stepId);
      if (a && step && this.state.awaiting) {
        this.automation = a;
        return this.resolve(step, await this.input(step, inb), inb);
      }
      this.state = null;
    }
    return this.start(inb);
  }

  async start(inb: Inbound) {
    const t = norm(inb.text);
    const byKeyword = inb.kind === "text"
      ? this.automations.find((a) => a.trigger.type === "keywords" && a.trigger.keywords.some((k) => k && t.includes(norm(k))))
      : undefined;
    const a = byKeyword ?? this.automations.find((x) => x.trigger.type === "default");
    if (!a) {
      await logEvent(this.business.id, "warn", "no_automation", "התקבלה הודעה אבל אין אוטומציה פעילה שמטפלת בה");
      return;
    }
    this.automation = a;
    this.state = { automationId: a.id, stepId: a.definition.start, vars: { phone: this.contact.waId }, awaiting: false, retries: 0, at: 0 };
    if (this.contact.name) this.state.vars.name = this.contact.name;
    if (!byKeyword && inb.kind === "text") {
      const raw = inb.text.trim();
      // "תודה" or "👍" after a finished conversation: a warm word, or nothing, never the whole menu again
      if (THANKS.test(raw)) { await this.text("בשמחה! 🙂"); this.state = null; return this.save(); }
      if (/^(👍|👌|🙏|❤️|😊|🙂|אוקי|אוקיי|סבבה|מעולה|אחלה|יופי)[\s!.]*$/i.test(raw)) { this.state = null; return this.save(); }
      if (GREETING.test(raw)) { this.greeting = (raw.match(/בוקר טוב|ערב טוב|צהריים טובים/) ?? raw.match(/היי|אהלן|הלו/))?.[0]; return this.runFrom(a.definition.start); }
      const faq = this.faq(raw);
      if (faq) { this.say(faq); this.answered = true; return this.runFrom(a.definition.start); }
      if (MOVE_RE.test(raw) || CANCEL_RE.test(raw)) {
        const go = await this.understandFreeTextAsync(raw);
        if (go) return this.runFrom(go);
      }
    }
    // A full sentence as the opening message ("אפשר תור מחר ב-10?") is worth understanding before showing a menu.
    if (!byKeyword && inb.kind === "text" && inb.text.trim().split(/\s+/).length >= 3 && (await this.tryAI(inb.text, true))) return;
    if (!byKeyword && inb.kind === "text") {
      const go = await this.understandFreeTextAsync(inb.text);
      if (go) return this.runFrom(go);
      // a question about something else: say so kindly instead of acting as if it was not asked
      if (/\?\s*$/.test(inb.text.trim())) this.say(`על זה אין לי תשובה 🙂 אני כאן בשביל תורים ושאלות על ${this.business.name}.`);
    }
    return this.runFrom(a.definition.start);
  }

  greeting?: string;

  /** Answers to questions about the business that need no booking: opening hours (of one day too) and the address. */
  faq(text: string): string | undefined {
    const t = norm(text);
    if (HOURS_Q.test(t)) {
      const d = readWish(text, this.services, this.now).date;
      if (d) {
        const h = this.hoursSay(d);
        return h ? `${this.bDay(d)} אנחנו פתוחים ${h}.` : `${this.bDay(d)} אנחנו סגורים.`;
      }
      return `שעות הפעילות שלנו:\n${hoursText(this.business.hours)}`;
    }
    if (ADDRESS_Q.test(t) && this.business.address) return `אנחנו ב${this.business.address} 📍`;
    if (PRICE_RE.test(t) && !matchService(text, this.services) && this.services.some((x) => x.price != null))
      return `המחירים שלנו: ${this.services.filter((x) => x.price != null).map((x) => `${x.name} ${x.price} ₪`).join(", ")}.`;
    return undefined;
  }

  /** Moving a booked appointment: the booking flow again, with the same service and name, and the old one is cancelled at the end. */
  async startMove(ids: string[]): Promise<string | undefined> {
    const list = await this.upcoming();
    const appts = ids.map((id) => list.find((x) => x.id === id)).filter((x) => !!x);
    if (!appts.length) return undefined;
    const [a, b] = appts;
    const v = this.vars;
    this.clearBooking(true);
    v._move = appts.map((x) => x.id).join(",");
    if (this.services.some((s) => s.id === a.serviceId)) v.serviceId = a.serviceId!;
    if (a.customerName) { v.name = a.customerName; v._named = "1"; }
    if (b) {
      v._two = "1";
      if (this.services.some((s) => s.id === b.serviceId)) v._svc2 = b.serviceId!;
      if (b.customerName) v.name2 = b.customerName;
    }
    const d = isoDate(a.startAt, this.tz), rel = relativeDayLabel(d, this.now);
    const from = rel === "היום" ? "מהיום" : rel === "מחר" ? `ממחר (${fmtDay(d, this.tz)})` : `מ${fmtDay(d, this.tz)}`;
    this.say(b ? `בטח 🙂 נזיז את שני התורים שלכם ${from} ב-${say(fmtTime(a.startAt, this.tz))} וב-${say(fmtTime(b.startAt, this.tz))}.`
      : `בטח 🙂 נזיז את התור שלך ${from} ב-${say(fmtTime(a.startAt, this.tz))}.`);
    return this.firstOf("pick_service");
  }

  /** Appointments of this customer that sit back to back: booked together for two people. */
  pairs<T extends { startAt: Date; endAt: Date }>(list: T[]): [T, T][] {
    const out: [T, T][] = [];
    for (let i = 0; i + 1 < list.length; i++) {
      if (list[i].endAt.getTime() === list[i + 1].startAt.getTime()) { out.push([list[i], list[i + 1]]); i++; }
    }
    return out;
  }

  /** understandFreeText, plus moving an appointment (which needs the customer's booked appointments). */
  async understandFreeTextAsync(text: string): Promise<string | undefined> {
    if (MOVE_RE.test(norm(text))) {
      const list = await this.upcoming();
      const target = (type: StepType) => {
        const a = this.automation.definition.steps.some((s) => s.type === type)
          ? this.automation : this.automations.find((x) => x.definition.steps.some((s) => s.type === type));
        if (!a) return undefined;
        if (a.id !== this.automation.id) { this.automation = a; this.state!.automationId = a.id; }
        return this.firstOf(type);
      };
      if (!list.length) {
        this.say("לא מצאתי תור קרוב על המספר הזה 🙂 אפשר לקבוע תור חדש.");
        const go = target("pick_service");
        if (go) this.applyWish(readWish(text, this.services, this.now));
        return go;
      }
      if (list.length > 1) { this.vars._mode = "move"; return target("my_appointments"); }
      if (!target("pick_service")) return undefined;
      const go = await this.startMove([list[0].id]);
      const w = readWish(text, this.services, this.now);
      delete w.serviceId;
      this.applyWish(w);
      return go;
    }
    return this.understandFreeText(text);
  }

  /**
   * Static reading of a sentence outside a booking step (the opening message, or text where a menu waits):
   * "אני רוצה תספורת מחר בצהריים" goes straight into booking with what it said; "לבטל את התור" to my appointments.
   * Returns the step to run, or undefined when the text says neither.
   */
  understandFreeText(text: string): string | undefined {
    const t = norm(text);
    const target = (type: StepType) => {
      const a = this.automation.definition.steps.some((s) => s.type === type)
        ? this.automation : this.automations.find((x) => x.definition.steps.some((s) => s.type === type));
      if (!a) return undefined;
      if (a.id !== this.automation.id) { this.automation = a; this.state!.automationId = a.id; }
      return this.firstOf(type);
    };
    if (CANCEL_RE.test(t) || /התורים שלי|התור שלי|מתי התור|מתי יש לי תור/.test(t)) return target("my_appointments");
    const w = readWish(text, this.services, this.now);
    if (!w.serviceId && !wishSaysWhen(w) && !w.two && !BOOK_RE.test(t)) return undefined;
    // "מתי אתם פתוחים מחר?" is a question about the business, not a booking ("יש לכם משהו בשבת?" is one)
    if (QUESTION_START.test(t) && !w.serviceId && !BOOK_RE.test(t) && !(wishSaysWhen(w) && /^(יש|מה יש|אפשר)/.test(t))) return undefined;
    const go = target("pick_service");
    if (!go) return undefined;
    this.applyWish(w);
    const named = text.match(/על (?:ה)?שם\s+([\u05d0-\u05ea]{2,}(?:\s+[\u05d0-\u05ea]{2,})?)/);
    if (named) { this.vars.name = named[1]; this.vars._named = "1"; }
    if (w.serviceId && PRICE_RE.test(t)) this.sayPrice(this.service()!);
    return go;
  }

  async runFrom(stepId?: string) {
    let id = stepId;
    for (let guard = 0; id && guard < 25; guard++) {
      const step = this.step(id);
      if (!step || !this.state) break;
      const r = await this.enter(step);
      if (!this.state) return this.save(); // a step ended the session (handoff)
      if ("wait" in r) {
        this.state.stepId = step.id;
        this.state.awaiting = true;
        return this.save();
      }
      id = r.next;
    }
    this.state = null;
    return this.save();
  }

  async resolve(step: Step, r: InputResult, inb: Inbound): Promise<void> {
    if (!this.state) return this.save();
    if ("goto" in r) { this.state.retries = 0; return this.runFrom(r.goto); }
    if ("reenter" in r) return this.runFrom(step.id);
    if ("retry" in r) {
      const raw = inb.kind === "text" ? inb.text.trim() : "";
      const picker = ["pick_service", "pick_day", "pick_time", "confirm_booking", "my_appointments"].includes(step.type);
      if (picker && raw && (NOT_AN_ANSWER.test(raw) || GREETING.test(raw))) {
        const first = THANKS.test(raw) ? "בשמחה 🙂" : GREETING.test(raw) ? "היי 🙂" : "👍";
        await this.text(`${first} ${step.type === "confirm_booking" ? "רק צריך לאשר את התור בכפתור למעלה, או לכתוב לי מה לשנות." : "כשנוח לך, אפשר לבחור מהאפשרויות למעלה או לכתוב לי מה מתאים."}`);
        return this.save();
      }
      // "עד מתי אתם פתוחים ביום שישי?" in the middle of booking: the answer, then the same question again
      const faq = raw ? this.faq(raw) : undefined;
      if (faq && picker) { this.say(faq); return this.runFrom(step.id); }
      if (inb.kind === "text" && (await this.tryAI(inb.text))) return;
      this.state.retries++;
      const tail = this.state.retries >= 2 ? "\nאפשר גם לכתוב \"תפריט\" להתחלה מחדש או \"נציג\" לשיחה עם נציג." : "";
      this.say((r.hint ?? "לא בטוח שהבנתי 🙂 אפשר לבחור מהאפשרויות או לכתוב לי במילים אחרות.") + tail);
      return this.runFrom(step.id);
    }
    this.state.retries = 0;
    return this.runFrom(r.next);
  }

  // ---------- what the customer wants, kept across steps ----------
  /**
   * Stores what a sentence said about the wanted appointment. Pickers re-check every value against real
   * services and free slots, so nothing here can book a slot that is not free.
   */
  applyWish(w: Wish) {
    const v = this.vars;
    if (w.two) {
      if (w.many && !v._many) { v._many = "1"; this.say("בוואטסאפ אני יכול לקבוע עד שני תורים ברצף 🙂 אקבע לכם שניים, ולעוד אנשים אפשר לכתוב \"נציג\" ונסדר."); }
      v._two = "1";
      if (w.who) v._who2 = w.who;
      if (w.serviceId2) { v.serviceId = w.serviceId!; v._svc2 = w.serviceId2; w = { ...w, serviceId: undefined }; }
    } else if (w.one && v._two) {
      for (const k of ["_two", "_svc2", "_who2", "name2", "_askName2", "_pairTold"]) delete v[k];
      this.say("בסדר, רק תור אחד 👍");
    }
    // "ולבן שלי צבע": the second person's service, not a change of the first one
    if (w.serviceId && v._two && v.serviceId && !w.serviceId2 && w.forOther) {
      if (w.serviceId !== this.service2()?.id) this.say(`בסדר, ${this.whoTo() || "לתור השני"} ${this.services.find((s) => s.id === w.serviceId)?.name ?? ""} 👍`);
      v._svc2 = w.serviceId;
      w = { ...w, serviceId: undefined };
    }
    if (w.serviceId && w.serviceId !== v.serviceId) {
      if (v.serviceId) this.say(`בסדר, ${this.services.find((s) => s.id === w.serviceId)?.name ?? ""} 👍`);
      v.serviceId = w.serviceId; // a chosen time stays: the time step checks it fits the new service's length
    }
    if (w.date) {
      if (w.date !== v.date) {
        v.date = w.date; delete v.time; delete v._soon; delete v._timePage; delete v._sawAll;
        if (v._afterX) { delete v._after; delete v._afterX; } // "later than what you saw" was about the other day
      }
      // the customer named this day: it is theirs now, not one the bot picked as "the nearest"
      delete v._auto; delete v._from;
    } else if (w.week) { v._from = w.week; delete v.date; delete v.time; delete v._auto; }
    if (w.part) { v._part = w.part; delete v._after; delete v._afterX; delete v._before; delete v._approx; if (!w.time) delete v.time; }
    if (w.after) { v._after = w.after; delete v._afterX; delete v._part; if (!w.before) delete v._before; if (!w.time) delete v.time; }
    if (w.before) { v._before = w.before; delete v._part; if (!w.after) { delete v._after; delete v._afterX; } if (!w.time) delete v.time; }
    if (w.soon) { v._soon = "1"; delete v.time; if (!w.date) { delete v.date; delete v._auto; } }
    const shown = (v._shown ?? "").split(",").filter(Boolean);
    if (w.later && shown.length) { v._after = shown.at(-1)!; v._afterX = "1"; delete v._before; delete v._part; delete v.time; }
    if (w.earlier && shown.length) { v._before = shown[0]; delete v._after; delete v._afterX; delete v._part; delete v.time; }
    // a new time of day for a day the bot picked by itself: look for the nearest day that has it
    if ((w.part || w.after || w.before || w.later || w.earlier) && !w.date && v._auto) { delete v.date; delete v._auto; }
    if (w.time) {
      v.time = w.time; delete v._part; delete v._after; delete v._afterX; delete v._before; delete v._near;
      if (w.approx) v._approx = "1"; else delete v._approx;
    }
  }

  sayPrice(s: Service) {
    this.say(`${s.name}${s.price != null ? ` עולה ${s.price} ₪` : ""} (${durationText(s.durationMin)}).`);
  }

  /** Does a time match the customer's wish for the time of day? */
  fits(t: string) {
    const v = this.vars;
    if (v._part && isPart(v._part) && !inPart(t, v._part)) return false;
    if (v._after && (v._afterX ? t <= v._after : t < v._after)) return false;
    if (v._before && t >= v._before) return false;
    return true;
  }
  hasTimeWish() { const v = this.vars; return !!(v._part || v._after || v._before); }
  wishLabel() {
    const v = this.vars;
    if (v._part && isPart(v._part)) return PART_HE[v._part];
    if (v._after && v._before && !v._afterX) return `בין ${say(v._after)} ל-${say(v._before)}`;
    if (v._after) return v._afterX ? "יותר מאוחר" : `מ-${say(v._after)} והלאה`;
    if (v._before) return `לפני ${say(v._before)}`;
    return "";
  }

  // ---------- AI (understanding only) ----------
  async tryAI(text: string, opening = false): Promise<boolean> {
    if (!aiAvailable(this.business) || !this.state) return false;
    const history = await transcript(this.conversation.id, { in: "לקוח", out: "העסק" });
    const r = await aiInterpret(this.business, this.services, text, this.now, history);
    if (!r) return false;
    const booking = !!this.state.awaiting && ["pick_service", "pick_day", "pick_time", "confirm_booking"].includes(this.step(this.state.stepId)?.type ?? "");
    if (r.intent === "human") { await this.handoff("העברתי את השיחה לנציג, נחזור אליך בהקדם 🙏"); return true; }
    if (r.intent === "smalltalk" && r.answer) {
      // a friendly word back, then the open question again (or the menu, at the start of a conversation)
      this.say(r.answer);
      this.answered = true;
      await this.runFrom(opening || !this.state.awaiting ? this.automation.definition.start : this.state.stepId);
      return true;
    }
    if (r.intent === "question" && r.answer) {
      this.say(r.answer);
      this.answered = true;
      // "כמה עולה תספורת?" in the middle of booking also tells which service they want
      if (booking && r.serviceId && this.services.some((s) => s.id === r.serviceId) && !this.vars.serviceId) this.vars.serviceId = r.serviceId;
      await this.runFrom(this.state.awaiting ? this.state.stepId : this.automation.definition.start);
      return true;
    }
    if (r.intent === "cancel" && MOVE_RE.test(norm(text))) {
      const go = await this.understandFreeTextAsync(text);
      if (go) { this.state.retries = 0; await this.runFrom(go); return true; }
    }
    const target = r.intent === "book" ? "pick_service" : r.intent === "cancel" ? "my_appointments" : null;
    if (!target) return false;
    const a = this.automation.definition.steps.some((s) => s.type === target)
      ? this.automation : this.automations.find((x) => x.definition.steps.some((s) => s.type === target));
    if (!a) return false;
    if (a.id !== this.automation.id) { this.automation = a; this.state.automationId = a.id; }
    if (r.intent === "book") {
      // Only hints. Each picker re-checks them against the real services and free slots.
      const stat = readWish(text, this.services, this.now, this.step(this.state.stepId)?.type === "pick_time");
      const date = fixWeekday(r.date ?? null, text, this.now);
      const w: Wish = {
        serviceId: r.serviceId && this.services.some((s) => s.id === r.serviceId) ? r.serviceId : stat.serviceId,
        date: date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : stat.date,
        time: r.time && /^\d{2}:\d{2}$/.test(r.time) ? r.time : stat.time,
        after: r.after ?? stat.after, before: stat.before, approx: stat.approx, week: stat.week,
        part: (isPart(r.part) ? r.part : undefined) ?? stat.part,
        soon: !!r.soonest || stat.soon,
        later: stat.later, earlier: stat.earlier,
        two: stat.two, one: stat.one, many: stat.many, who: stat.who, serviceId2: stat.serviceId2, forOther: stat.forOther,
      };
      if ((w.after || w.before) && w.part) delete w.part;
      this.applyWish(w);
      if (r.answer) this.say(r.answer);
    }
    this.state.retries = 0;
    await this.runFrom(this.firstOf(target));
    return true;
  }

  async handoff(text: string) {
    const db = await getDb();
    await this.text(text);
    await db.update(schema.conversations).set({ botPaused: true, botPausedAt: new Date(), needsHuman: true, state: null })
      .where(eq(schema.conversations.id, this.conversation.id));
    this.state = null;
    await notifyOwner(this.business, `לקוח מבקש נציג 🙋\n${this.contact.name || "ללא שם"} (${this.contact.waId})`);
  }

  // ---------- steps: what the bot sends ----------
  async enter(step: Step): Promise<EnterResult> {
    const tz = this.business.timezone;
    switch (step.type) {
      case "message":
        await this.text(step.text);
        return { next: step.next };

      case "menu": {
        // Back at the main menu after an answer or a message: no second "שלום, הגעת ל..."
        const isStart = step.id === this.automation.definition.start;
        // a friendly answer that already ends with a question ("היי! איך אפשר לעזור?") is the menu's question
        const asked = this.pending.length && /\?\s*\S{0,3}\s*$/.test(this.pending.at(-1)!) ? this.pending.pop()! : "";
        let text = asked || (isStart && (this.sent > 0 || this.answered) ? "במה עוד אפשר לעזור? 🙂"
          : isStart && this.pending.length ? "איך אפשר לעזור?" : this.render(step.text));
        if (isStart && this.greeting && !asked && /^שלום/.test(text)) text = text.replace(/^שלום/, this.greeting === "הלו" ? "היי" : this.greeting);
        if (step.options.length <= 3 && step.options.every((o) => o.label.length <= 20)) {
          await this.send({ type: "buttons", text, buttons: step.options.map((o) => ({ id: o.id, title: o.label })) });
        } else {
          await this.send({
            type: "list", text, button: step.buttonLabel || "לבחירה",
            rows: step.options.map((o) => ({ id: o.id, title: o.label, description: o.description })),
          });
        }
        return { wait: true };
      }

      case "ask":
        if (step.validate === "name" && step.saveAs === "name" && this.vars._two) return this.askNames(step);
        // the name was already given in this booking (the customer only changed the time): don't ask it twice
        if (step.validate === "name" && this.vars._named && this.vars[step.saveAs]) return { next: step.next };
        // a returning customer who booked before under this name: not asked again (the summary shows it, and it can be changed)
        if (step.validate === "name" && this.contact.name && step.saveAs === "name") {
          const db = await getDb();
          const [prev] = await db.select({ id: schema.appointments.id }).from(schema.appointments)
            .where(and(eq(schema.appointments.contactId, this.contact.id), eq(schema.appointments.customerName, this.contact.name))).limit(1);
          if (prev) {
            this.vars.name = this.contact.name; this.vars._named = "1";
            this.pending = this.pending.filter((l) => !l.startsWith("מעולה,")); // the summary that follows says it all
            return { next: step.next };
          }
        }
        await this.text(step.text);
        return { wait: true };

      case "pick_service": {
        if (!this.services.length) {
          await this.text("עדיין לא הוגדרו שירותים לקביעת תור. אפשר לכתוב \"נציג\" ונחזור אליך.");
          return {};
        }
        if (this.service()) return { next: step.next };
        if (this.services.length === 1) { this.vars.serviceId = this.services[0].id; return { next: step.next }; }
        // "אפשר תור למחר?" when tomorrow is Saturday: said now, not after the service is chosen
        const problem = this.vars.date && this.dayProblem(this.vars.date);
        if (problem) {
          const next = /סגורים/.test(problem) ? this.nextOpenDay(this.vars.date) : undefined;
          this.say(next ? `${problem} אפשר ${this.bDay(next)}.` : problem);
          delete this.vars.date; delete this.vars.time; delete this.vars._auto;
        } else if (this.vars.date) {
          const shortest = Math.min(...this.services.map((x) => x.durationMin));
          const days = await getOpenDays(this.business, shortest, this.now);
          if (!days.some((d) => d.date === this.vars.date) && days.length) {
            this.say(`${this.bDay(this.vars.date)} כבר אין תורים פנויים 😕 הכי קרוב שיש לי זה ${this.bDay(days[0].date)}.`);
            delete this.vars.date; delete this.vars.time; delete this.vars._auto;
            this.vars._soon = "1";
          }
        }
        const v0 = this.vars;
        const known = !!(v0.date || v0.time || v0._part || v0._soon || v0._after || v0._before || v0._from || v0._two);
        // an example with two services whose names do not overlap ("תספורת וצבע")
        const ex = this.services.flatMap((a) => this.services.map((b) => [a, b] as const))
          .find(([a, b]) => a !== b && !a.name.includes(b.name) && !b.name.includes(a.name));
        const ask = v0._two
          ? `לאיזה שירות לקבוע לשניכם?${ex ? ` אם כל אחד רוצה משהו אחר, אפשר לכתוב לי, למשל "${ex[0].name} ו${ex[1].name}".` : ""}`
          : this.render(step.text);
        await this.send({
          type: "list", text: `${known && !this.pending.length ? "בשמחה 🙂 " : ""}${ask}`, button: "שירותים",
          rows: this.services.slice(0, 10).map((s) => ({
            id: `svc:${s.id}`, title: s.name,
            description: `${durationText(s.durationMin)}${s.price != null ? ` · ${s.price} ₪` : ""}`,
          })),
        });
        return { wait: true };
      }

      case "pick_day": {
        const svc = this.service();
        if (!svc) return { next: this.firstOf("pick_service") };
        let days = await getOpenDays(this.business, this.dur(), this.now);
        const v = this.vars;
        let wanted: string | undefined = v._wanted;
        delete v._wanted;
        if (v.date) {
          if (days.some((d) => d.date === v.date)) return { next: step.next };
          wanted = v.date;
          this.say(this.dayProblem(v.date) ?? `${this.bDay(v.date)} כבר אין תורים פנויים 😕`);
          delete v.date; delete v._auto;
        }
        if (!days.length) { await this.text(step.noSlotsText); return {}; }
        // a time on a day that cannot be: the same time on the closest days, for the customer to choose (never booked by itself)
        if (wanted && v.time) {
          const time = v.time;
          delete v.time;
          const same = [...days].filter((d) => d.slots.includes(time))
            .sort((x, y) => Math.abs(this.dayDiff(x.date, wanted!)) - Math.abs(this.dayDiff(y.date, wanted!))).slice(0, 3)
            .sort((x, y) => (x.date < y.date ? -1 : 1));
          if (same.length) {
            return this.offerAcross(same.map((d) => ({ date: d.date, time })),
              `ב-${say(time)} יש לי ${same.map((d) => this.bDay(d.date)).join(same.length > 2 ? ", " : " או ").replace(/, ([^,]*)$/, " או $1")}. מה מתאים לך?`);
          }
        }
        if (v._from && days.some((d) => d.date >= v._from)) days = days.filter((d) => d.date >= v._from);
        // "הכי קרוב שאפשר", "בצהריים", "אחרי 5" without a day: the nearest day that has it
        if (v._soon || this.hasTimeWish() || v.time) {
          const d = (wanted ? [...days].sort((x, y) => Math.abs(this.dayDiff(x.date, wanted!)) - Math.abs(this.dayDiff(y.date, wanted!)) || (x.date < y.date ? -1 : 1)) : days)
            .find((x) => (v.time ? x.slots.includes(v.time) : x.slots.some((t) => this.fits(t)))) ?? days[0];
          v.date = d.date; v._auto = "1";
          return { next: step.next };
        }
        const page = Math.min(+(v._dayPage ?? 0), Math.floor((days.length - 1) / 9));
        const slice = days.slice(page * 9, page * 9 + 9);
        const rows = slice.map((d) => ({
          id: `day:${d.date}`, title: fmtDay(d.date, tz, true),
          description: [relativeDayLabel(d.date, this.now).replace("מחרתיים", ""), `פנוי מ-${say(d.slots[0])}`].filter(Boolean).join(" · "),
        }));
        if (days.length > page * 9 + 9) rows.push({ id: "day:more", title: "תאריכים נוספים", description: "" });
        else if (page > 0) rows.push({ id: "day:first", title: "חזרה לתאריכים הקרובים", description: "" });
        const first = days[0];
        let lead = `מתי נוח לך? הכי קרוב שיש לי זה ${this.bDay(first.date)} ב-${say(first.slots[0])}.`;
        if (wanted) {
          // the closest days to the one they asked for, before and after it
          const near = [...days].sort((x, y) => Math.abs(this.dayDiff(x.date, wanted!)) - Math.abs(this.dayDiff(y.date, wanted!))).slice(0, 2).sort((x, y) => (x.date < y.date ? -1 : 1));
          lead = `הכי קרוב לזה יש לי ${near.map((d) => this.bDay(d.date)).join(" ו")}. איזה יום נוח לך?`;
        } else if (v._from) lead = `בשבוע הבא הכי קרוב שיש לי זה ${this.bDay(first.date)} ב-${say(first.slots[0])}. איזה יום נוח לך?`;
        const text = page > 0 ? "עוד ימים פנויים:" : `${lead}\nאפשר לבחור מהרשימה או פשוט לכתוב לי, למשל "מחר בצהריים" או "הכי קרוב שיש" 🙂`;
        await this.send({ type: "list", text, button: "ימים פנויים", rows });
        return { wait: true };
      }

      case "pick_time": {
        const svc = this.service();
        const v = this.vars;
        if (!svc || !v.date) return { next: this.firstOf(svc ? "pick_day" : "pick_service") };
        const slots = await getSlots(this.business, this.dur(), v.date, this.now);
        if (!slots.length) {
          this.say(this.dayProblem(v.date) ?? `${this.bDay(v.date)} כבר אין שעות פנויות 😕`);
          const keep = v.date;
          delete v.date; delete v.time; delete v._auto;
          v._wanted = keep;
          return { next: this.firstOf("pick_day") };
        }
        const dayText = this.bDay(v.date);
        // an exact time: book it if free, otherwise offer the closest ones, like a person would
        if (v.time) {
          if (slots.includes(v.time) && !v._approx) {
            if (this.step(step.next)?.type === "ask" && !v._named) this.say(`מעולה, ${dayText} ב-${say(v.time)}${v._two ? ` וב-${say(this.second(v.time))}` : ""} 👌`);
            return { next: step.next };
          }
          const near = nearest(slots, v.time);
          const grid = Math.max(5, this.business.settings.slotMinutes);
          const offGrid = !this.hoursOf(v.date).some(([a]) => (toMin(v.time) - toMin(a)) % grid === 0);
          if (v._approx || (offGrid && !slots.includes(v.time) && !/עבר|מאוחר מדי/.test(this.timeProblem(v.date, v.time, this.dur())))) {
            delete v._approx;
            const time = v.time;
            delete v.time;
            return this.offer(near, `בסביבות ${say(time)} ${dayText} יש לי ${orList(near)}. מה מתאים לך?`);
          }
          // free for a short visit but not for this one: say it is the length, not that the time is taken
          const short = this.dur() > this.business.settings.slotMinutes
            && (await getSlots(this.business, this.business.settings.slotMinutes, v.date, this.now)).includes(v.time);
          const why = short && /תפוס/.test(this.timeProblem(v.date, v.time, this.dur()))
            ? `${this.lenSay()}, ו${dayText} מ-${say(v.time)} אין רצף פנוי כזה.`
            : this.timeProblem(v.date, v.time, this.dur());
          this.say(why);
          delete v.time;
          return this.offer(near, `הכי קרוב לזה ${why.includes(dayText) ? "" : `${dayText} `}יש לי ${orList(near)}. מה מתאים לך?`);
        }
        if (v._near) {
          const near = nearest(slots, v._near);
          delete v._near;
          return this.offer(near, `הכי קרוב לזה ${dayText} יש לי ${orList(near)}. מה מתאים לך?`);
        }
        if (this.hasTimeWish() && !v._all) {
          const label = this.wishLabel();
          const fit = slots.filter((t) => this.fits(t));
          if (fit.length && fit.length < 3 && v._auto) {
            // only one or two left on the nearest day: offer them together with the next day that has it
            const next = (await getOpenDays(this.business, this.dur(), this.now)).find((d) => d.date > v.date && d.slots.some((t) => this.fits(t)));
            if (next) {
              const more = next.slots.filter((t) => this.fits(t)).slice(0, 3 - fit.length);
              return this.offerAcross([...fit.map((t) => ({ date: v.date, time: t })), ...more.map((t) => ({ date: next.date, time: t }))],
                `${dayText} ${label} נשאר לי רק ${andList(fit)}, ו${this.bDay(next.date)} יש ${andList(more)}. מה מתאים לך?`);
            }
          }
          if (fit.length) {
            const pick = v._before && !v._after ? fit.slice(-3) : fit.slice(0, 3);
            const more = fit.length > 3 ? ` (ויש עוד עד ${say(fit.at(-1)!)})` : "";
            const head = v._auto && (v._part || v._after || v._before) && !v._afterX ? `${label} הכי קרוב שיש לי זה ${dayText}, ב-${orList(pick)}` : `${v._afterX ? `${label} ${dayText}` : `${dayText} ${label}`} יש לי ${orList(pick)}`;
            return this.offer(pick, `${head}${v._before && !v._after ? "" : more}. מה מתאים לך?`);
          }
          const mid = v._part && isPart(v._part) ? PARTS[v._part][0] : v._after ?? v._before ?? slots[0];
          const near = nearest(slots, mid);
          const outside = !this.windowOpen(v.date, this.dur());
          if (outside) this.say(`${dayText} אנחנו פתוחים ${this.hoursSay(v.date)}, אז ${label} אין 🙂`);
          else this.say(v._auto ? `${label} אין לי מקום בימים הקרובים 😕` : `${dayText} ${label} כבר אין מקום 😕`);
          const late = near.every((t) => t < mid), early = near.every((t) => t > mid);
          return this.offer(near, `${late ? "הכי מאוחר" : early ? "הכי מוקדם" : "הכי קרוב לזה"} ${outside ? "" : `${dayText} `}יש לי ${orList(near)}. מה מתאים לך?`);
        }
        if (v._soon && !v._all) {
          if (slots.length < 3) {
            const next = (await getOpenDays(this.business, this.dur(), this.now)).find((d) => d.date > v.date);
            if (next) {
              const more = next.slots.slice(0, 3 - slots.length);
              return this.offerAcross([...slots.map((t) => ({ date: v.date, time: t })), ...more.map((t) => ({ date: next.date, time: t }))],
                `התור הכי קרוב שיש לי הוא ${dayText} ב-${say(slots[0])}${slots[1] ? ` או ${say(slots[1])}` : ""}, ואחריו ${this.bDay(next.date)} ב-${orList(more)}. מה מתאים לך?`);
            }
          }
          const pick = slots.slice(0, 3);
          const rest = pick.slice(1);
          return this.offer(pick, `התור הכי קרוב שיש לי הוא ${dayText} ב-${say(pick[0])}${rest.length ? `, ויש גם ${andList(rest)}` : ""}. מה מתאים לך?`);
        }
        // no wish yet: all the times of the day, with a sentence that says the range
        delete v._all;
        const page = Math.min(+(v._timePage ?? 0), Math.floor((slots.length - 1) / 8));
        const rows = slots.slice(page * 8, page * 8 + 8).map((s) => ({ id: `time:${s}`, title: s, description: "" }));
        if (slots.length > page * 8 + 8) rows.push({ id: "time:more", title: "שעות מאוחרות יותר", description: "" });
        else if (page > 0) rows.push({ id: "time:first", title: "חזרה לשעות הראשונות", description: "" });
        rows.push({ id: "time:back", title: "יום אחר", description: "" });
        v._shown = slots.slice(page * 8, page * 8 + 8).join(",");
        v._sawAll = "1";
        const range = slots.length === 1 ? `רק ב-${say(slots[0])}` : `מ-${say(slots[0])} ועד ${say(slots.at(-1)!)}`;
        const text = page > 0 ? "עוד שעות פנויות:" : `${dayText} יש לי פנוי ${range}. איזו שעה נוחה לך?${this.pairNote(slots[0])}\nאפשר לבחור מהרשימה או לכתוב, למשל "בצהריים" או "ב-12".`;
        await this.send({ type: "list", text, button: "שעות פנויות", rows });
        return { wait: true };
      }

      case "confirm_booking": {
        const v = this.vars;
        if (v._move) this.say(v._move.includes(",") ? "ברגע שמאשרים, שני התורים הקודמים מתבטלים והחדשים נקבעים במקומם." : "ברגע שמאשרים, התור הקודם מתבטל והחדש נקבע במקומו.");
        const s1 = this.service(), s2 = this.service2();
        const text = v._two && s1 && s2 && v.date && v.time
          ? `רק לוודא, שני תורים ברצף:\n\n📅 ${fmtDay(v.date, tz)}\n🕐 ${v.time} ${v.name || "התור הראשון"} (${s1.name})\n🕐 ${this.second(v.time)} ${v.name2 || "התור השני"} (${s2.name})\n\nלקבוע?`
          : this.render(step.text);
        await this.send({
          type: "buttons", text,
          buttons: [{ id: "ok:yes", title: "אישור ✅" }, { id: "ok:change", title: "שינוי מועד" }, { id: "ok:cancel", title: "ביטול" }],
        });
        return { wait: true };
      }

      case "create_booking": {
        const svc = this.service();
        const { date, time } = this.vars;
        if (!svc || !date || !time) return { next: this.firstOf("pick_service") };
        const slots = await getSlots(this.business, this.dur(), date, this.now);
        if (!slots.includes(time)) {
          this.say(step.takenText.replace(/\s*בחר\/י שעה אחרת:?\s*$/, ""));
          this.vars._near = time;
          delete this.vars.time;
          return { next: this.firstOf("pick_time") };
        }
        if (this.vars._two) return this.createPair(step);
        const db = await getDb();
        const { start, end } = slotToDates(this.business, date, time, svc.durationMin);
        const customerName = this.vars.name || this.contact.name || "";
        const [appt] = await db.insert(schema.appointments).values({
          businessId: this.business.id, contactId: this.contact.id, customerName, customerPhone: this.contact.waId,
          serviceId: svc.id, serviceName: svc.name, startAt: start, endAt: end, source: "bot",
        }).returning();
        await scheduleReminder(this.business, appt, this.now.toJSDate());
        const moved = this.vars._move ? await cancelAppointment(this.business, this.vars._move, "moved") : null;
        if (moved) {
          await this.text(`התור הועבר ✅\n${svc.name}, ${fmtDay(date, tz)} בשעה ${time}.\nהתור הקודם (${fmtDay(isoDate(moved.startAt, tz), tz)} בשעה ${fmtTime(moved.startAt, tz)}) בוטל.`);
          await notifyOwner(this.business, `תור הוזז 🔁\n${customerName} (${this.contact.waId})\n${svc.name}: מ${fmtDay(isoDate(moved.startAt, tz), tz)} ${fmtTime(moved.startAt, tz)} ל${fmtDay(date, tz)} ${time}`);
        } else {
          await this.text(step.successText);
          await notifyOwner(this.business, `תור חדש 📅\n${customerName} (${this.contact.waId})\n${svc.name}, ${fmtDay(date, tz)} בשעה ${time}`);
        }
        this.clearBooking(true);
        return { next: step.next };
      }

      case "my_appointments": {
        const list = await this.upcoming();
        if (!list.length) { await this.text(step.emptyText); return { next: step.next }; }
        const move = this.vars._mode === "move";
        const names = new Set(list.map((a) => a.customerName)).size > 1;
        let rows = list.map((a) => ({
          id: `cancel:${a.id}`, title: `${fmtDay(isoDate(a.startAt, tz), tz, true)} ${fmtTime(a.startAt, tz)}`,
          description: `${move ? "הזזת" : "ביטול"} התור: ${a.serviceName}${names && a.customerName ? ` · ${a.customerName}` : ""}`,
        }));
        // two appointments back to back (booked together): both at once, too
        const pairs = this.pairs(list).map(([a, b]) => ({
          id: `both:${a.id},${b.id}`, title: "שני התורים ביחד",
          description: `${move ? "הזזת" : "ביטול"} ${fmtDay(isoDate(a.startAt, tz), tz, true)}, ${fmtTime(a.startAt, tz)} ו-${fmtTime(b.startAt, tz)}`,
        }));
        rows = [...rows.slice(0, 9 - pairs.length), ...pairs];
        rows.push({ id: "keep", title: move ? "לא להזיז כלום" : "לא לבטל כלום", description: "" });
        await this.send({ type: "list", text: move ? "איזה תור להזיז?" : this.render(step.text), button: "התורים שלי", rows });
        return { wait: true };
      }

      case "notify_owner":
        await notifyOwner(this.business, this.render(step.text));
        return { next: step.next };

      case "handoff":
        await this.handoff(this.render(step.text));
        return {};
    }
  }

  /** Two or three concrete times, as quick-reply buttons under a short sentence. */
  async offer(times: string[], text: string): Promise<EnterResult> {
    const v = this.vars;
    v._shown = times.join(",");
    delete v._all;
    await this.send({ type: "buttons", text: `${text}${this.pairNote(times[0])}\nאפשר גם לכתוב לי שעה או יום אחר 🙂`, buttons: times.slice(0, 3).map((t) => ({ id: `time:${t}`, title: t })) });
    return { wait: true };
  }

  /** Like offer, for times on more than one day ("היום 16:30", "מחר 9:00"). */
  async offerAcross(items: { date: string; time: string }[], text: string): Promise<EnterResult> {
    const v = this.vars;
    v._shown = items.filter((x) => x.date === v.date).map((x) => x.time).join(",");
    delete v._all;
    const title = (x: { date: string; time: string }) => `${relativeDayLabel(x.date, this.now) || fmtDay(x.date, this.tz, true)} ${x.time}`;
    await this.send({ type: "buttons", text: `${text}${this.pairNote(items[0]?.time)}\nאפשר גם לכתוב לי שעה או יום אחר 🙂`, buttons: items.slice(0, 3).map((x) => ({ id: `slot:${x.date}:${x.time}`, title: title(x) })) });
    return { wait: true };
  }

  clearBooking(all = false) {
    const keys = ["date", "time", "_dayPage", "_timePage", "_after", "_afterX", "_before", "_part", "_soon", "_auto", "_shown", "_all", "_near", "_approx", "_from", "_sawAll", "_wanted"];
    const pair = ["_two", "_svc2", "_who2", "name2", "_askName2", "_pairTold", "_many"];
    for (const k of all ? ["serviceId", "_named", "_move", "_mode", ...pair, ...keys] : keys) delete this.vars[k];
  }

  /** Once per booking for two: the offered time is the first appointment's, and the second follows it. */
  pairNote(t?: string) {
    const v = this.vars;
    if (!v._two || !t || v._pairTold) return "";
    v._pairTold = "1";
    return `\n(השעה היא של התור הראשון, והשני מיד אחריו. למשל ${say(t)} ואחריו ${say(this.second(t))}.)`;
  }

  /** The name question when two book together: both names at once, or only the second one when the first is known. */
  async askNames(step: Extract<Step, { type: "ask" }>): Promise<EnterResult> {
    const v = this.vars;
    if (!v._named && this.contact.name) {
      const db = await getDb();
      const [prev] = await db.select({ id: schema.appointments.id }).from(schema.appointments)
        .where(and(eq(schema.appointments.contactId, this.contact.id), eq(schema.appointments.customerName, this.contact.name))).limit(1);
      if (prev) { v.name = this.contact.name; v._named = "1"; }
    }
    if (v._named && v.name && v.name2) return { next: step.next };
    if (v._named && v.name) {
      v._askName2 = "1";
      await this.text(this.whoTo() ? `ואיך קוראים ${this.whoTo()}? (בשביל התור השני)` : "ועל איזה שם לרשום את התור השני?");
      return { wait: true };
    }
    await this.text(this.vars._who2 ? `על איזה שמות לרשום? שלך ושל ${this.vars._who2} 🙂` : "על איזה שמות לרשום את שני התורים? למשל \"דני ויוסי\".");
    return { wait: true };
  }

  /** Two appointments back to back, one per person, under the same phone number. */
  async createPair(step: Extract<Step, { type: "create_booking" }>): Promise<EnterResult> {
    const tz = this.tz;
    const v = this.vars;
    const s1 = this.service()!, s2 = this.service2()!;
    const date = v.date!, t1 = v.time!, t2 = this.second(t1);
    const n1 = v.name || this.contact.name || "", n2 = v.name2 || (n1 ? `${n1} (תור שני)` : "");
    const db = await getDb();
    const a = slotToDates(this.business, date, t1, s1.durationMin), b = slotToDates(this.business, date, t2, s2.durationMin);
    const base = { businessId: this.business.id, contactId: this.contact.id, customerPhone: this.contact.waId, source: "bot" as const };
    const [x, y] = await db.insert(schema.appointments).values([
      { ...base, customerName: n1, serviceId: s1.id, serviceName: s1.name, startAt: a.start, endAt: a.end, notes: `ביחד עם ${n2} (${t2})` },
      { ...base, customerName: n2, serviceId: s2.id, serviceName: s2.name, startAt: b.start, endAt: b.end, notes: `ביחד עם ${n1} (${t1})` },
    ]).returning();
    await scheduleReminder(this.business, x, this.now.toJSDate());
    await scheduleReminder(this.business, y, this.now.toJSDate());
    const old = (v._move ?? "").split(",").filter(Boolean);
    const moved = [];
    for (const id of old) { const m = await cancelAppointment(this.business, id, "moved"); if (m) moved.push(m); }
    const lines = `${fmtDay(date, tz)}:\n${t1} ${n1}, ${s1.name}\n${t2} ${n2}, ${s2.name}`;
    if (moved.length) {
      const was = moved.map((m) => fmtTime(m.startAt, tz)).join(" ו-");
      await this.text(`${moved.length > 1 ? "התורים הועברו" : "התור הועבר"} ✅\n${lines}\n${moved.length > 1 ? "התורים הקודמים" : "התור הקודם"} (${fmtDay(isoDate(moved[0].startAt, tz), tz)} ב-${was}) בוטל${moved.length > 1 ? "ו" : ""}.`);
      await notifyOwner(this.business, `תורים הוזזו 🔁\n${n1} ו${n2} (${this.contact.waId})\nמ${fmtDay(isoDate(moved[0].startAt, tz), tz)} ${was}\nל${lines}`);
    } else {
      await this.text(`שני התורים נקבעו ✅\n${lines}\n📍 ${this.business.address || "—"}\n\nנשלח תזכורת לפני התורים. לביטול: "תפריט" ← "התורים שלי".`);
      await notifyOwner(this.business, `2 תורים חדשים ברצף 📅\n${n1} ו${n2} (${this.contact.waId})\n${lines}`);
    }
    this.clearBooking(true);
    return { next: step.next };
  }

  // ---------- steps: what the customer answered ----------
  async input(step: Step, inb: Inbound): Promise<InputResult> {
    const t = norm(inb.text);
    const id = inb.replyId ?? "";
    const text = inb.kind === "text" ? inb.text : "";
    if (text && ["pick_service", "pick_day", "pick_time", "confirm_booking"].includes(step.type) && (HOURS_Q.test(t) || ADDRESS_Q.test(t))) {
      const faq = this.faq(text);
      if (faq) { this.say(faq); return { reenter: true }; }
    }
    switch (step.type) {
      case "menu": {
        const n = /^\d{1,2}$/.test(t) ? +t - 1 : -1;
        const o = step.options.find((x) => x.id === id) ?? step.options[n]
          ?? (t ? step.options.find((x) => norm(x.label) === t || (t.length >= 3 && norm(x.label).includes(t))) : undefined);
        if (o) return { next: o.next };
        if (text) {
          const go = this.understandFreeText(text);
          if (go) return { goto: go };
        }
        return { retry: true };
      }

      case "ask": {
        const v = inb.text.trim();
        if (inb.kind !== "text" || !v) return { retry: true, hint: "אשמח לתשובה בהודעת טקסט 🙂" };
        if (step.validate === "name" && this.vars.serviceId) {
          // "רגע, אפשר בעצם ב-11?" where the name is asked: a change to the booking, not a name
          const w = readWish(v, this.services, this.now);
          // names can be day names ("שני", "ראשון בתור"), so a bare day or service counts only with words of change
          const cue = /במקום|בעצם|אפשר|רגע|תשנה|לשנות|מחר|היום|מחרתיים|\?/.test(v);
          if (w.time || w.after || w.soon || w.later || w.earlier || (w.two && !this.vars._two) || (w.one && this.vars._two) || MORE_RE.test(norm(v)) || OTHER_DAY_RE.test(norm(v)) || ((w.date || w.part || w.serviceId) && cue)) {
            if (MORE_RE.test(norm(v))) { for (const k of ["time", "_part", "_after", "_afterX", "_before", "_soon", "_timePage"]) delete this.vars[k]; this.vars._all = "1"; }
            if (OTHER_DAY_RE.test(norm(v))) { this.clearBooking(); return { goto: this.firstOf("pick_day")! }; }
            this.applyWish(w);
            if (!w.time && (wishSaysWhen(w) || w.later || w.earlier || w.serviceId)) delete this.vars.time;
            return { goto: this.firstOf("pick_service")! };
          }
        }
        // "תודה!", "היי", "👍" is never the answer to a question, and a question back is not a name or a phone number
        if (step.validate === "name" && /^(כן|לא|יאללה|בטח|אישור|נכון|ok)[\s!.]*$/i.test(v)) return { retry: true, hint: "רק צריך שם 🙂" };
        if (NOT_AN_ANSWER.test(v) || (step.validate && (/\?\s*$/.test(v) || QUESTION_START.test(v)))) return { retry: true, hint: step.validate === "name" ? "רק כדי לסיים 🙂" : undefined };
        if (step.validate === "name" && step.saveAs === "name" && this.vars._two) {
          const okName = (x: string) => x.length >= 2 && x.length <= 40 && !/\d{3,}/.test(x) && x.split(/\s+/).length <= 4;
          if (this.vars._askName2) {
            const n2 = cleanName(v);
            if (!okName(n2)) return { retry: true, hint: "לא הצלחתי לקלוט את השם 🙂" };
            this.vars.name2 = n2; delete this.vars._askName2;
            return { next: step.next };
          }
          const names = splitNames(v);
          if (!names.every(okName)) return { retry: true, hint: "לא הצלחתי לקלוט את השמות 🙂" };
          const r = await this.saveAnswer(step, names[0]);
          if (names[1]) { this.vars.name2 = names[1]; return r; }
          return { reenter: true }; // the first name is in: now the second one
        }
        if (step.validate === "name") {
          const name = cleanName(v);
          if (name !== v && name.length >= 2) return this.saveAnswer(step, name);
        }
        if (step.validate === "name" && (v.length < 2 || v.length > 40 || /\d{3,}/.test(v) || v.split(/\s+/).length > 4)) return { retry: true, hint: "לא הצלחתי לקלוט את השם 🙂" };
        if (step.validate === "phone" && !/^[\d\s+-]{9,16}$/.test(v)) return { retry: true, hint: "זה לא נראה כמו מספר טלפון." };
        return this.saveAnswer(step, v);
      }

      case "pick_service": {
        const n = /^\d{1,2}$/.test(t) ? +t - 1 : -1;
        if (text) {
          const w = readWish(text, this.services, this.now);
          if (w.two || w.one) this.applyWish({ ...w, serviceId: undefined, serviceId2: w.serviceId2 });
          // "תספורת וצבע" when two book together: one service each
          const list = this.vars._two ? matchServices(text, this.services) : [];
          if (list.length >= 2) {
            this.applyWish({ ...w, serviceId: list[0].id, two: undefined, one: undefined, serviceId2: undefined });
            this.vars._svc2 = list[1].id;
            return { next: step.next };
          }
          if (w.serviceId2) return { next: step.next };
        }
        const s = this.services.find((x) => `svc:${x.id}` === id) ?? this.services[n]
          ?? (t.length >= 2 ? matchService(text, this.services) ?? this.services.find((x) => norm(x.name).includes(t)) : undefined);
        if (!s && text) { const w = readWish(text, this.services, this.now); if (w.two || w.one) return { reenter: true }; }
        if (s) {
          this.applyWish({ ...readWish(text, this.services, this.now), serviceId: s.id, two: undefined, one: undefined, serviceId2: undefined });
          if (PRICE_RE.test(t)) this.sayPrice(s);
          return { next: step.next };
        }
        if (PRICE_RE.test(t) && this.services.some((x) => x.price != null)) {
          this.say(`המחירים שלנו: ${this.services.filter((x) => x.price != null).map((x) => `${x.name} ${x.price} ₪`).join(", ")}.`);
          return { reenter: true };
        }
        return { retry: true };
      }

      case "pick_day": {
        if (id === "day:more") { this.vars._dayPage = String(+(this.vars._dayPage ?? 0) + 1); return { reenter: true }; }
        if (id === "day:first") { delete this.vars._dayPage; return { reenter: true }; }
        if (id.startsWith("day:")) { this.applyWish({ date: id.slice(4) }); return { next: step.next }; }
        if (id.startsWith("slot:")) { this.applyWish({ date: id.slice(5, 15), time: id.slice(16) }); return { goto: this.firstOf("pick_service")! }; }
        if (!text) return { retry: true };
        const w = readWish(text, this.services, this.now);
        if (changes(w)) { this.applyWish(w); return { goto: this.firstOf("pick_service")! }; }
        if (NO_RE.test(t)) return { retry: true, hint: "אין בעיה 🙂 אפשר לכתוב לי איזה יום ושעה נוחים לך, ואבדוק מה יש." };
        if (CONFUSED.test(t)) return { retry: true, hint: "סליחה אם לא הייתי ברור 🙂 צריך רק לבחור יום מהרשימה, או לכתוב לי איזה יום נוח לך." };
        return { retry: true, hint: "לא בטוח שהבנתי איזה יום 🙂 אפשר לבחור מהרשימה או לכתוב, למשל \"מחר\" או \"יום רביעי\"." };
      }

      case "pick_time": {
        const v = this.vars;
        if (id === "time:more") { v._timePage = String(+(v._timePage ?? 0) + 1); v._all = "1"; return { reenter: true }; }
        if (id === "time:first") { delete v._timePage; v._all = "1"; return { reenter: true }; }
        if (id === "time:back") { this.clearBooking(); return { goto: this.firstOf("pick_day")! }; }
        if (id.startsWith("time:")) { this.applyWish({ time: id.slice(5) }); return { goto: this.firstOf("pick_service")! }; }
        if (id.startsWith("slot:")) { this.applyWish({ date: id.slice(5, 15), time: id.slice(16) }); return { goto: this.firstOf("pick_service")! }; }
        if (!text) return { retry: true };
        if (MORE_RE.test(t)) { for (const k of ["_part", "_after", "_afterX", "_before", "_soon", "_timePage"]) delete v[k]; v._all = "1"; return { reenter: true }; }
        // "לא מתאים לי": all the times of that day; after the whole day was seen, another day
        if (NO_RE.test(t)) {
          if (v._sawAll) { this.clearBooking(); this.say("אין בעיה 🙂"); return { goto: this.firstOf("pick_day")! }; }
          for (const k of ["_part", "_after", "_afterX", "_before", "_soon", "_timePage"]) delete v[k];
          v._all = "1";
          this.say("אין בעיה 🙂 אלה כל השעות הפנויות באותו יום:");
          return { reenter: true };
        }
        if (OTHER_DAY_RE.test(t)) { this.clearBooking(); return { goto: this.firstOf("pick_day")! }; }
        const w = readWish(text, this.services, this.now, true);
        if (changes(w) || w.later || w.earlier) {
          if ((w.later || w.earlier) && !v._shown) return { retry: true };
          this.applyWish(w);
          return { goto: this.firstOf("pick_service")! };
        }
        if (CONFUSED.test(t)) return { retry: true, hint: "סליחה אם לא הייתי ברור 🙂 צריך רק לבחור שעה מהכפתורים, או לכתוב לי שעה אחרת שנוחה לך." };
        return { retry: true, hint: "לא בטוח שהבנתי איזו שעה 🙂" };
      }

      case "confirm_booking": {
        if (id === "ok:yes" || /^(כן|אישור|מאשר|מאשרת|לקבוע|סבבה|יאללה|בטח|מעולה|אחלה|סגור|נשמע טוב|מושלם|אוקי|אוקיי|בדיוק|נכון|קבע|תקבע|תקבעי|👍)/.test(t)) return { next: step.next };
        if (id === "ok:change" || /שינוי|לשנות|להזיז|מועד אחר|יום אחר|תאריך אחר/.test(t)) {
          this.clearBooking();
          return { goto: this.firstOf("pick_day")! };
        }
        if (text && !id && (readWish(text, this.services, this.now).one || readWish(text, this.services, this.now).two)) {
          this.applyWish(readWish(text, this.services, this.now));
          return { goto: this.firstOf("pick_service")! };
        }
        if (id === "ok:cancel" || /^(לא|ביטול|בטל)/.test(t)) {
          await this.text(step.cancelText);
          this.state = null;
          return {};
        }
        if (text) {
          const w = readWish(text, this.services, this.now, false);
          if (changes(w)) {
            this.applyWish(w);
            return { goto: this.firstOf("pick_service")! };
          }
        }
        return { retry: true };
      }

      case "my_appointments": {
        if (id === "keep" || /^(לא|השאר)/.test(t)) { delete this.vars._mode; await this.text("מעולה, התורים נשארים כמו שהם 👍"); return { next: step.next }; }
        const list = await this.upcoming();
        // both appointments of a pair: the row, or "את שניהם" when there is only one pair
        const pairs = this.pairs(list);
        const both = id.startsWith("both:") ? id.slice(5).split(",")
          : pairs.length === 1 && /שניהם|שתיהן|שני התורים|את שני|שנינו|כולם/.test(t) ? pairs[0].map((x) => x.id) : null;
        if (both && both.every((x) => list.some((y) => y.id === x))) {
          if (this.vars._mode === "move") {
            const go = await this.startMove(both);
            if (go) return { goto: go };
          }
          const gone = [];
          for (const x of both) { const c = await cancelAppointment(this.business, x, "customer", false); if (c) gone.push(c); }
          if (gone.length) await notifyOwner(this.business, `2 תורים בוטלו ❌\n${gone.map((g) => g.customerName).join(" ו")} (${this.contact.waId})\n${fmtDay(isoDate(gone[0].startAt, this.tz), this.tz)} ${gone.map((g) => fmtTime(g.startAt, this.tz)).join(" ו-")}`);
          await this.text("שני התורים בוטלו. נשמח לראות אתכם בפעם אחרת 🙏");
          return { next: step.next };
        }
        const n = /^\d{1,2}$/.test(t) ? +t - 1 : -1;
        const a = list.find((x) => `cancel:${x.id}` === id) ?? list[n];
        if (!a && text && MOVE_RE.test(t) && list.length) { this.vars._mode = "move"; return { reenter: true }; }
        if (!a) return { retry: true };
        if (this.vars._mode === "move") {
          const go = await this.startMove([a.id]);
          if (go) return { goto: go };
        }
        await cancelAppointment(this.business, a.id, "customer");
        await this.text(step.cancelledText);
        return { next: step.next };
      }

      default:
        return { next: (step as { next?: string }).next };
    }
  }

  async saveAnswer(step: Extract<Step, { type: "ask" }>, v: string): Promise<InputResult> {
    this.vars[step.saveAs] = v.slice(0, 500);
    if (step.saveAs === "name") {
      const db = await getDb();
      await db.update(schema.contacts).set({ name: v }).where(eq(schema.contacts.id, this.contact.id));
      this.contact.name = v;
      this.vars._named = "1";
    }
    return { next: step.next };
  }

  async upcoming() {
    const db = await getDb();
    return db.select().from(schema.appointments)
      .where(and(
        eq(schema.appointments.businessId, this.business.id), eq(schema.appointments.contactId, this.contact.id),
        inArray(schema.appointments.status, ["booked", "confirmed"]), gt(schema.appointments.startAt, this.now.toJSDate()),
      ))
      .orderBy(asc(schema.appointments.startAt)).limit(9);
  }

  /** Buttons on the reminder message: appt:ok:<id> / appt:no:<id>. Work at any point in the conversation. */
  async reminderReply(replyId: string) {
    const [, action, apptId] = replyId.split(":");
    const db = await getDb();
    const [appt] = await db.select().from(schema.appointments)
      .where(and(eq(schema.appointments.id, apptId), eq(schema.appointments.contactId, this.contact.id))).limit(1);
    if (!appt || appt.status === "cancelled" || appt.startAt < this.now.toJSDate()) {
      await this.text("התור הזה כבר לא פעיל. לקביעת תור חדש אפשר לכתוב \"תפריט\".");
      return;
    }
    // a reminder for two people booked together answers for both
    const { next } = await partnerOf(appt);
    if (action === "ok") {
      await db.update(schema.appointments).set({ status: "confirmed" }).where(inArray(schema.appointments.id, next ? [appt.id, next.id] : [appt.id]));
      await this.text(next ? "תודה, רשמתי ששניכם מגיעים. נתראה! 🙌" : "תודה, רשמתי שאת/ה מגיע/ה. נתראה! 🙌");
    } else if (next) {
      await cancelAppointment(this.business, appt.id, "customer", false);
      await cancelAppointment(this.business, next.id, "customer", false);
      await notifyOwner(this.business, `2 תורים בוטלו ❌\n${appt.customerName} ו${next.customerName} (${this.contact.waId})\n${fmtDay(isoDate(appt.startAt, this.tz), this.tz)} ${fmtTime(appt.startAt, this.tz)} ו-${fmtTime(next.startAt, this.tz)}`);
      await this.text("שני התורים בוטלו. לקביעת תור חדש אפשר לכתוב \"תפריט\".");
    } else {
      await cancelAppointment(this.business, appt.id, "customer");
      await this.text("התור בוטל. לקביעת תור חדש אפשר לכתוב \"תפריט\".");
    }
  }
}

/** Everything that arrives from WhatsApp (or the simulator) enters here. */
export async function processInbound(
  businessId: string, waId: string, profileName: string, inb: Inbound, now?: DateTime,
) {
  const db = await getDb();
  const [business] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, businessId)).limit(1);
  if (!business) return;

  await db.insert(schema.contacts).values({ businessId, waId, name: profileName }).onConflictDoNothing();
  const [contact] = await db.select().from(schema.contacts)
    .where(and(eq(schema.contacts.businessId, businessId), eq(schema.contacts.waId, waId))).limit(1);
  await db.insert(schema.conversations).values({ businessId, contactId: contact.id }).onConflictDoNothing();
  const [conversation] = await db.select().from(schema.conversations).where(eq(schema.conversations.contactId, contact.id)).limit(1);

  if (inb.waMessageId) {
    const [dup] = await db.select({ id: schema.messages.id }).from(schema.messages)
      .where(and(eq(schema.messages.waMessageId, inb.waMessageId), eq(schema.messages.conversationId, conversation.id))).limit(1);
    if (dup) return;
  }
  const at = new Date();
  await db.insert(schema.messages).values({
    businessId, conversationId: conversation.id, direction: "in", kind: inb.kind, body: inb.text,
    payload: inb.replyId || inb.mediaUrl ? { ...(inb.replyId ? { replyId: inb.replyId } : {}), ...(inb.mediaUrl ? { mediaUrl: inb.mediaUrl, mediaType: inb.mediaType } : {}) } : null,
    waMessageId: inb.waMessageId, sentBy: "customer", status: "received",
  });
  await db.update(schema.conversations).set({
    lastInboundAt: at, lastMessageAt: at, lastMessageText: inb.text.slice(0, 120), unread: sql`${schema.conversations.unread} + 1`,
  }).where(eq(schema.conversations.id, conversation.id));

  if (business.kind === "driving") {
    const { handleDriving } = await import("@/driving/entry");
    return handleDriving(business, contact, conversation, inb, now);
  }

  if (!business.botEnabled) return;

  // Two messages from the same customer can arrive at the same moment (fast taps, webhook retries).
  // Handle them one at a time so the second one sees the state the first one left behind.
  if (!(await lockConversation(conversation.id))) {
    await logEvent(businessId, "warn", "conversation_busy", "הודעה לא טופלה כי הודעה קודמת באותה שיחה עדיין בטיפול");
    return;
  }
  try {
    const [fresh] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, conversation.id)).limit(1);
    if (fresh.botPaused) {
      // A handoff nobody followed up on should not silence the bot forever.
      const since = fresh.botPausedAt ? Date.now() - fresh.botPausedAt.getTime() : 0;
      if (!fresh.botPausedAt || since < BOT_RESUME_MS) return;
      await db.update(schema.conversations).set({ botPaused: false, botPausedAt: null, needsHuman: false, state: null })
        .where(eq(schema.conversations.id, conversation.id));
      fresh.botPaused = false; fresh.state = null;
      await logEvent(businessId, "info", "bot_resumed", `הבוט חזר לענות ל-${contact.name || contact.waId} אחרי 12 שעות בלי מענה אנושי`);
    }
    const run = new Run(business, contact, fresh, now ?? DateTime.now().setZone(business.timezone));
    try {
      await run.handle(inb);
    } catch (e) {
      await logEvent(businessId, "error", "engine_error", "שגיאה בהרצת האוטומציה", { error: e instanceof Error ? e.stack : String(e) });
      await db.update(schema.conversations).set({ state: null }).where(eq(schema.conversations.id, conversation.id));
      await deliver(business, fresh, contact, { type: "text", text: "משהו השתבש אצלנו 😕 אפשר לנסות שוב או לכתוב \"נציג\"." }, "system");
    }
  } finally {
    await db.update(schema.conversations).set({ lockedUntil: null }).where(eq(schema.conversations.id, conversation.id));
  }
}

export const LOCK_MS = 25_000;
const BOT_RESUME_MS = 12 * 3600_000;
export async function lockConversation(id: string) {
  const db = await getDb();
  const deadline = Date.now() + LOCK_MS;
  while (Date.now() < deadline) {
    const now = new Date();
    const got = await db.update(schema.conversations)
      .set({ lockedUntil: new Date(now.getTime() + LOCK_MS) })
      .where(and(eq(schema.conversations.id, id), or(isNull(schema.conversations.lockedUntil), lt(schema.conversations.lockedUntil, now))))
      .returning({ id: schema.conversations.id });
    if (got.length) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}
