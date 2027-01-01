import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { appendFileSync, writeFileSync } from "node:fs";
import { DateTime } from "luxon";
import { and, asc, eq, inArray } from "drizzle-orm";
import { getDb, schema } from "@/db";
import { processInbound } from "@/engine/engine";
import type { OutMsg } from "@/engine/types";
import { setDrivingAiFake, type StudentIntent } from "@/driving/ai";
import { bookLesson, hoursFor } from "@/driving/core";
import { runDrivingJobs } from "@/driving/jobs";
import { staticIntent } from "@/driving/bot";
import { norm } from "@/driving/parse";
import { defaultDrivingSettings, type DrivingSettings } from "@/driving/settings";
import { createBusiness } from "@/lib/setup";
import type { Business } from "@/db/schema";

/**
 * The driving-instructor bot, checked the way a student and a parent would use it: hundreds of real-world messages
 * (slang, typos, English, several asks at once, dates that passed or are too far, Shabbat, holidays), whole
 * conversations, taps on old buttons, and a fuzz run of random AI answers. Every bot message is linted against
 * WhatsApp's limits and wording rules. SHOW_CHAT=/path writes every conversation to that file.
 */
process.env.DEBOUNCE_MS = "0";
process.env.WABOT_FAKE_SEND = "1";
const TZ = "Asia/Jerusalem";
// Next week's Monday 10:00: every lesson lies in the real future (the code compares lessons with the real clock).
const NOW = DateTime.now().setZone(TZ).plus({ weeks: 1 }).set({ weekday: 1, hour: 10, minute: 0, second: 0, millisecond: 0 });
const D = (days: number) => NOW.plus({ days }).toISODate()!;
const INSTRUCTOR = "972502222222";
const SHOW = process.env.SHOW_CHAT && process.env.SHOW_CHAT !== "1" ? process.env.SHOW_CHAT : "";
let b: Business;
let n = 0;
const phone = () => `97253${String(1000000 + ++n).slice(-7)}`;

// ---------- helpers ----------
async function biz() {
  const db = await getDb();
  const [x] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, b.id));
  return x;
}
async function setSettings(p: Partial<DrivingSettings>) {
  const db = await getDb();
  const cur = await biz();
  await db.update(schema.businesses).set({ settings: { ...cur.settings, driving: { ...defaultDrivingSettings, ...cur.settings.driving, ...p } } }).where(eq(schema.businesses.id, b.id));
  b = await biz();
}
async function outbox(wa: string): Promise<{ dir: string; body: string; msg: OutMsg }[]> {
  const db = await getDb();
  const [c] = await db.select().from(schema.contacts).where(and(eq(schema.contacts.businessId, b.id), eq(schema.contacts.waId, wa)));
  if (!c) return [];
  const [conv] = await db.select().from(schema.conversations).where(eq(schema.conversations.contactId, c.id));
  const rows = await db.select().from(schema.messages).where(eq(schema.messages.conversationId, conv.id)).orderBy(asc(schema.messages.createdAt));
  return rows.map((m) => ({ dir: m.direction, body: m.body, msg: m.payload as unknown as OutMsg }));
}
async function student(wa: string) {
  const db = await getDb();
  const [s] = await db.select().from(schema.students).where(and(eq(schema.students.businessId, b.id), eq(schema.students.phone, wa)));
  return s;
}
async function lessonsOf(wa: string, status?: string) {
  const db = await getDb();
  const s = await student(wa);
  const all = await db.select().from(schema.lessons).where(eq(schema.lessons.studentId, s.id)).orderBy(asc(schema.lessons.startAt));
  return status ? all.filter((l) => l.status === status) : all;
}
async function activeStudent(lessons: { day: number; time: string; units?: number }[] = []) {
  const wa = phone();
  const db = await getDb();
  const { contactFor } = await import("@/driving/notify");
  const { contact } = await contactFor(b, wa);
  const [s] = await db.insert(schema.students).values({
    businessId: b.id, contactId: contact.id, phone: wa, firstName: "נוי", lastName: `בדיקה${n}`, street: "הרצל", houseNumber: "5", city: "חולון",
    gear: "auto", idStatus: "approved", sms1Status: "approved", sms2Status: "approved", status: "active", welcomedAt: new Date(), birthDate: "2005-04-10", medicalSeenAt: new Date(),
  }).returning();
  await db.update(schema.conversations).set({ lastInboundAt: new Date() }).where(eq(schema.conversations.contactId, contact.id));
  for (const l of lessons) {
    const r = await bookLesson(b, { student: s, dateISO: D(l.day), time: l.time, units: l.units ?? 100, source: "instructor", ignoreHours: true });
    if (!r.ok) throw new Error("setup lesson failed");
  }
  return wa;
}

// ---------- lint: what no message to a student may ever look like ----------
const problems: string[] = [];
function lint(m: OutMsg, where: string) {
  const bad = (why: string) => problems.push(`${where}: ${why}\n   ${JSON.stringify(m).slice(0, 300)}`);
  const text = m.text ?? "";
  if (!text.trim()) bad("empty text");
  if (/undefined|null|NaN|\[object|Invalid DateTime|function \(/.test(JSON.stringify(m))) bad("a code value leaked into the message");
  if (/[?!.]:(\s|$)/.test(text)) bad("punctuation before a colon ('?:')");
  if (/ {2,}/.test(text.replace(/\n/g, ""))) bad("double space");
  if (/ [,.?!](\s|$)/.test(text)) bad("space before punctuation");
  if (/\d{1,2}\/\d{1,2}/.test(text)) for (const [, d, mo] of text.matchAll(/(\d{1,2})\/(\d{1,2})/g)) if (+mo > 12 || +d > 31 || +d === 0) bad(`impossible date ${d}/${mo}`);
  if (/\b([01]\d|2[0-3]):[0-5]\d\b/.test(text)) for (const [t] of text.matchAll(/\b\d{2}:\d{2}\b/g)) if (+t.slice(0, 2) > 23) bad(`impossible time ${t}`);
  if (text.length > 4096) bad("text over WhatsApp's 4096 limit");
  if (m.type === "buttons") {
    if (m.buttons.length > 3 || !m.buttons.length) bad("1–3 buttons allowed");
    for (const x of m.buttons) if (x.title.length > 20) bad(`button title over 20: ${x.title}`);
    if (new Set(m.buttons.map((x) => x.id)).size !== m.buttons.length) bad("duplicate button ids");
    if (text.length > 1024) bad("interactive body over 1024");
  }
  if (m.type === "list") {
    if (m.rows.length > 10 || !m.rows.length) bad("1–10 list rows allowed");
    if (m.button.length > 20) bad("list button over 20");
    for (const r of m.rows) {
      if (r.title.length > 24) bad(`row title over 24: ${r.title}`);
      if ((r.description ?? "").length > 72) bad("row description over 72");
      if (r.id.length > 200) bad("row id too long");
    }
    if (new Set(m.rows.map((x) => x.id)).size !== m.rows.length) bad("duplicate row ids");
    if (new Set(m.rows.map((x) => x.title)).size !== m.rows.length) bad("two rows with the same title");
    if (text.length > 1024) bad("interactive body over 1024");
  }
}

type Turn = string | { tap: string } | { pic: string } | { at: DateTime };
/** Runs a conversation and returns, per turn, the messages the student got. Every one is linted. */
async function chat(wa: string, turns: Turn[], start = NOW, title = "") {
  const replies: OutMsg[][] = [];
  let seen = (await outbox(wa)).filter((m) => m.dir === "out").length;
  let t: DateTime<boolean> = start;
  for (const turn of turns) {
    if (typeof turn === "object" && "at" in turn) { t = turn.at; continue; }
    const inb = typeof turn === "string" ? { kind: "text" as const, text: turn }
      : "tap" in turn ? { kind: "reply" as const, text: turn.tap, replyId: turn.tap }
      : { kind: "media" as const, text: "[תמונה]", mediaUrl: turn.pic };
    await processInbound(b.id, wa, "", inb, t);
    t = t.plus({ seconds: 30 });
    const out = (await outbox(wa)).filter((m) => m.dir === "out");
    const fresh = out.slice(seen).map((m) => m.msg);
    seen = out.length;
    fresh.forEach((m, i) => lint(m, `${title || wa} ← "${typeof turn === "string" ? turn : JSON.stringify(turn)}" #${i}`));
    if (!fresh.length) problems.push(`${title || wa}: no answer to ${JSON.stringify(turn)}`);
    replies.push(fresh);
  }
  if (SHOW) {
    const lines = (await outbox(wa)).map((m) => `${m.dir === "in" ? "👤" : "🤖"} ${m.body}${m.msg && (m.msg.type === "list" || m.msg.type === "buttons") ? `\n    [${(m.msg.type === "list" ? m.msg.rows : m.msg.buttons).map((r) => r.title).join(" | ")}]` : ""}`);
    appendFileSync(SHOW, `\n===== ${title || wa} =====\n${lines.join("\n")}\n`);
  }
  return replies;
}
const last = (r: OutMsg[][]) => r.at(-1)!.at(-1)!;
const allText = (r: OutMsg[][]) => r.flat().map((m) => m.text).join("\n");
const ids = (m: OutMsg) => (m.type === "list" ? m.rows.map((r) => r.id) : m.type === "buttons" ? m.buttons.map((x) => x.id) : []);

/** What kind of answer the student got, from the bot's last message. */
function kind(m: OutMsg): string {
  const t = m.text;
  const i = ids(m);
  if (/^נקבע ✅/.test(t)) return "booked";
  if (/^הזזתי ✅/.test(t)) return "moved";
  if (i.some((x) => x.startsWith("slot:"))) return "slots";
  if (/להזיז/.test(t) && i.some((x) => x.startsWith("day:"))) return "move-days";
  if (i.some((x) => x.startsWith("day:"))) return "days";
  if (i.some((x) => x.startsWith("move:"))) return "move-which";
  if (i.some((x) => x.startsWith("cancel:"))) return "cancel-ask";
  if (/בוטל ✅/.test(t)) return "cancelled";
  if (/היתרה לתשלום|אין לך חוב|יש לך זכות/.test(t)) return "balance";
  if (/השיעורים הקרובים שלך|אין לך שיעורים קבועים/.test(t)) return "next";
  if (/^נספרו לך \d+ שיעורים/.test(t)) return "count";
  if (/העברתי למורה|העברתי את הבקשה למורה/.test(t)) return "human";
  if (/^המחירים/.test(t)) return "price";
  if (/^אפשר לבטל או להזיז לבד/.test(t)) return "policy";
  if (/^השעות שבהן/.test(t)) return "hours";
  if (/^בכיף/.test(t)) return "thanks";
  if (/^היי .*אפשר לכתוב לי/.test(t)) return "greeting";
  if (/^אין בעיה/.test(t)) return "decline";
  if (/במה אפשר לעזור/.test(t)) return "menu";
  return `other: ${t.slice(0, 60)}`;
}

beforeAll(async () => {
  if (SHOW) writeFileSync(SHOW, `שיחות עם בוט מורה הנהיגה (נוצר בבדיקות, ${NOW.toFormat("d/M/yyyy")})\n`);
  b = await createBusiness({ name: "שמעון לימוד נהיגה", kind: "driving", ownerPhone: "050-2222222" });
  await setSettings({ blockHolidays: false, quietFrom: "00:00", quietTo: "00:00", quietShabbat: false });
  await processInbound(b.id, INSTRUCTOR, "", { kind: "text", text: "עזרה" }, NOW);
});
beforeEach(async () => {
  setDrivingAiFake(null);
  // One instructor, one calendar: every test starts with it empty, so set-up lessons never collide.
  const db = await getDb();
  await db.delete(schema.lessons).where(eq(schema.lessons.businessId, b.id));
});

// =====================================================================================
// 1. The rules alone (AI off or down): ~200 real messages, each must land on the right answer.
// =====================================================================================
// Each student has lessons on Tuesday 10:00 (D1) and Thursday 16:00 (D3).
const RULE_CASES: [string, string | string[]][] = [
  // booking
  ["תקבע לי שיעור", "days"], ["אני רוצה לקבוע שיעור", "days"], ["אפשר שיעור?", "days"], ["רוצה שיעור", "days"],
  ["תקבע לי מחר ב-5", "other: יש לך כבר שיעור"], ["תקבע לי ביום רביעי ב-4", "booked"], ["תקבע ליום רביעי בשעה 16:00", "booked"],
  ["תקבע לי ביום רביעי בבוקר", "slots"], ["שיעור ביום רביעי אחרי 4", "slots"], ["שיעור ביום רביעי לפני 12", "slots"],
  ["יום רביעי", "slots"], ["רביעי", "slots"], ["ברביעי", "slots"], ["ביום ד", "slots"], ["ביום ד׳", "slots"],
  ["תקבע לי ב-5", "days"], ["ב-8 בבוקר", "days"], ["17:00", "days"], ["בשבע וחצי בבוקר", "days"],
  ["שיעור כפול ביום רביעי", "slots"], ["כפול ברביעי ב-10", "booked"], ["דאבל ביום רביעי", "slots"],
  ["תקבע לי שיעור בעוד שבוע", "slots"], ["שבוע הבא ביום רביעי", "slots"], [`תקבע לי ל-${NOW.plus({ days: 2 }).toFormat("d/M")}`, ["slots", "other: "]],
  ["אפשר שיעור בשבת?", "days"], ["תקבע לי ביום שישי", "slots"], ["תקבע לי היום", "slots"],
  ["תקבע לי בעוד חודש", ["days", "other: אפשר לקבוע עד"]], ["תקבע לי ל-1/1/2020", "days"],
  ["תקבע לי מחר בבוקר", "other: יש לך כבר שיעור"], ["יש מצב לשיעור ביום רביעי?", "slots"], ["בא לי שיעור ביום ראשון", "slots"],
  ["אפשר שיעור ביום רביעי בערב?", "slots"], ["אפשר שיעור ביום רביעי בצהריים?", "slots"], ["ביום רביעי אחה״צ", "slots"],
  ["ביום רביעי אחרי הצהריים", "slots"], ["תור לרביעי", "slots"], ["שיעור לרביעי ב 10", "booked"],
  ["תקבעי לי שיעור ביום רביעי ב10:20", "booked"], ["תקבע לי רביעי 10.20", "booked"], ["רביעי ב-10 וחצי", "booked"],
  ["רביעי ברבע לשלוש", "booked"], ["תקבע לי ביום רביעי ב10:30", "booked"], ["רביעי 17.40", "booked"], ["שיעור ביום ראשון 8:20 בבוקר", "booked"],
  ["תקבע לי ביום רביעי בשבע בבוקר", "booked"], ["אפשר את רביעי ב6 בערב?", "booked"], ["תקבע לי שיעור כפול ביום רביעי ב-12", "booked"], ["תקבע לי ברביעי בשלוש", "booked"], ["תקבע לי ברביעי בעשר", "booked"],
  ["אחרי 4", "days"], ["בערב", "days"], ["משהו בבוקר?", "days"], ["לפני 12 👍", "days"],
  // availability
  ["מתי אתה פנוי?", "days"], ["מתי יש מקום?", "days"], ["יש לך מקום השבוע?", "days"], ["מה יש ביום רביעי?", "slots"],
  ["מה פנוי מחר?", "other: יש לך כבר שיעור"], ["מה פנוי ביום ראשון?", "slots"], ["זמינות ליום רביעי", "slots"], ["יש זמן ביום רביעי בבוקר?", "slots"],
  // moving
  ["אפשר להזיז את השיעור?", "move-which"], ["אני רוצה להזיז שיעור", "move-which"], ["אפשר לדחות את השיעור של יום שלישי?", "move-days"],
  ["להעביר את השיעור של חמישי", "move-days"], ["אפשר לשנות את השעה של השיעור?", "move-which"], ["להקדים את השיעור של חמישי", "move-days"],
  ["לא נוח לי השעה", "move-which"], ["השעה לא מתאימה לי", "move-which"], ["לא מתאים לי השיעור ביום שלישי", "move-days"],
  ["יום חמישי לא מסתדר לי, אפשר להזיז?", "move-days"],
  // cancelling
  ["תבטל לי את השיעור", "cancel-ask"], ["אני רוצה לבטל", "cancel-ask"], ["ביטול", "cancel-ask"], ["בטל", "cancel-ask"],
  ["לא אוכל להגיע ביום חמישי", "cancel-ask"], ["לא אגיע מחר", "cancel-ask"], ["אני חולה", "cancel-ask"], ["תבטלי את השיעור של יום שלישי", "cancel-ask"],
  ["לא יכול להגיע", "cancel-ask"], ["לא יכולה להגיע ביום שלישי", "cancel-ask"],
  // info
  ["כמה אני חייב?", "balance"], ["כמה אני צריך לשלם?", "balance"], ["מה החוב שלי", "balance"], ["כמה שילמתי", "balance"], ["יתרה", "balance"],
  ["מתי השיעור הבא?", "next"], ["מתי השיעור הבא שלי", "next"], ["מה השיעורים שלי", "next"], ["מתי יש לי שיעור?", "next"], ["התורים שלי", "next"],
  ["כמה שיעורים עשיתי?", "count"], ["כמה נשאר לי לטסט?", "count"], ["מתי אני יכול לגשת לטסט?", "count"],
  ["כמה עולה שיעור?", "price"], ["מה המחיר?", "price"], ["כמה זה עולה", "price"], ["כמה זמן נמשך שיעור?", "price"], ["כמה דקות שיעור", "price"],
  ["עד מתי אפשר לבטל?", "policy"], ["מה מדיניות ביטול", "policy"],
  ["מה שעות הפעילות?", "hours"], ["באיזה שעות אתה עובד?", "hours"], ["באיזה ימים אתה עובד", "hours"],
  ["אני רוצה לדבר עם המורה", "human"], ["תתקשר אליי בבקשה", "human"], ["אפשר נציג?", "human"], ["שיחזור אלי", "human"],
  // small talk
  ["היי", "greeting"], ["שלום", "greeting"], ["מה נשמע", "greeting"], ["אהלן", "greeting"], ["בוקר טוב", "greeting"], ["מה קורה?", "greeting"],
  ["תודה", "thanks"], ["תודה רבה!", "thanks"], ["סבבה", "thanks"], ["אוקי", "thanks"], ["👍", "thanks"], ["🙏", "thanks"], ["מעולה תודה", "thanks"],
  ["לא משנה", "decline"], ["עזוב", "decline"], ["אחר כך", "decline"], ["לא צריך", "decline"], ["לא עכשיו", "decline"],
  // nonsense and things the rules cannot know: the menu, never a crash
  ["asdfgh", "menu"], ["???", "menu"], ["...", ["menu", "other: קיבלתי"]], ["מה זה טופס ירוק", "menu"], ["😂😂😂", "menu"],
];

describe("the rules alone understand real messages", () => {
  it.each(RULE_CASES)("%s → %s", async (text, want) => {
    const wa = await activeStudent([{ day: 1, time: "10:00" }, { day: 3, time: "16:00" }]);
    const r = await chat(wa, [text], NOW, `rules: ${text}`);
    const got = kind(last(r));
    const wants = Array.isArray(want) ? want : [want];
    expect(wants.some((w) => w === got || (w.startsWith("other: ") && got.startsWith(w))), `"${text}" → ${got}\n${allText(r)}`).toBe(true);
  });
  it("staticIntent never reads a question or a move as a cancellation", () => {
    for (const t of ["אפשר להזיז את השיעור", "עד מתי אפשר לבטל", "לדחות את השיעור", "לא נוח לי השעה של השיעור"]) {
      expect(staticIntent(norm(t)), t).not.toBe("cancel");
    }
  });
});

// =====================================================================================
// 2. Booking details: times, dates and rules, end to end through the rules path.
// =====================================================================================
describe("booking rules", () => {
  it("a booked lesson lands exactly where asked, picks up from home, and the instructor hears", async () => {
    const wa = await activeStudent();
    const r = await chat(wa, ["תקבע לי ביום רביעי ב-4"]);
    expect(last(r).text).toContain(`בשעה 16:00`);
    expect(last(r).text).toContain("הרצל 5, חולון");
    const [l] = await lessonsOf(wa, "booked");
    expect(DateTime.fromJSDate(l.startAt, { zone: TZ }).toFormat("yyyy-MM-dd HH:mm")).toBe(`${D(2)} 16:00`);
    const ins = (await outbox(INSTRUCTOR)).filter((m) => m.dir === "out").at(-1)!;
    expect(ins.body).toContain("שיעור חדש");
  });
  it.each([["רביעי 10.20", "10:20"], ["ביום רביעי ב10:30", "10:30"], ["רביעי ב-17:40", "17:40"], ["ברביעי ברבע לשלוש", "14:45"], ["ברביעי בשבע וחצי בבוקר", "07:30"],
    ["ביום רביעי בעוד 3 ימים ב-4", "16:00"], ["שיעור כפול 2 שיעורים ביום רביעי ב-10", "10:00"], [`ב-${NOW.plus({ days: 2 }).toFormat("d.M")} ב-10`, "10:00"]])("'%s' books exactly %s", async (text, at) => {
    const wa = await activeStudent();
    const r = await chat(wa, [`תקבע לי ${text}`]);
    expect(kind(last(r)), allText(r)).toBe("booked");
    const [l] = await lessonsOf(wa, "booked");
    expect(DateTime.fromJSDate(l.startAt, { zone: TZ }).toFormat("HH:mm")).toBe(at);
  });
  it("in a booking conversation, a range replaces a time chosen before ('17:40' then 'אחרי 4' then 'רביעי')", async () => {
    const wa = await activeStudent();
    await chat(wa, ["17:40"]);
    await chat(wa, ["אחרי 4"]);
    const r = await chat(wa, ["רביעי"]);
    expect(kind(last(r))).toBe("slots");
    expect(last(r).text).toContain("אחרי 16:00");
  });
  it("a time with no day keeps the time: the day tap books it at once", async () => {
    const wa = await activeStudent();
    const r = await chat(wa, ["תקבע לי ב-5"]);
    expect(last(r).text).toContain("17:00");
    const day = ids(last(r)).find((x) => x.startsWith("day:"))!;
    const r2 = await chat(wa, [{ tap: day }]);
    expect(kind(last(r2))).toBe("booked");
    expect(last(r2).text).toContain("17:00");
  });
  it("a day that passed is said so, then free days are offered", async () => {
    const wa = await activeStudent();
    const r = await chat(wa, [`תקבע לי ל-${NOW.minus({ days: 3 }).toFormat("d/M")}`]);
    expect(allText(r)).toContain("כבר עבר");
    expect(kind(last(r))).toBe("days");
  });
  it("a day beyond the booking window says how far ahead one can book", async () => {
    const wa = await activeStudent();
    const r = await chat(wa, [`תקבע לי ל-${NOW.plus({ days: 25 }).toFormat("d/M")}`]);
    expect(allText(r)).toContain("אפשר לקבוע עד שבועיים קדימה");
    expect(kind(last(r))).toBe("days");
    expect(await lessonsOf(wa)).toHaveLength(0);
  });
  it("Saturday: closed, and the next free days are offered", async () => {
    const wa = await activeStudent();
    const r = await chat(wa, ["תקבע לי שיעור בשבת ב-10"]);
    expect(allText(r)).toContain("שבת");
    expect(kind(last(r))).toBe("days");
    expect(await lessonsOf(wa)).toHaveLength(0);
  });
  it("Friday after 13:00 is outside the hours: the nearest Friday times are offered", async () => {
    const wa = await activeStudent();
    const r = await chat(wa, ["תקבע לי ביום שישי ב-3"]);
    expect(last(r).text).toContain("מחוץ לשעות השיעורים");
    expect(kind(last(r))).toBe("slots");
  });
  it("too soon today says why", async () => {
    const wa = await activeStudent();
    const r = await chat(wa, ["תקבע לי היום ב-11"]);
    expect(last(r).text).toMatch(/קרוב מדי|אין מקום/);
  });
  it("a lesson already that day: one a day, asks for another day", async () => {
    const wa = await activeStudent([{ day: 2, time: "09:00" }]);
    const r = await chat(wa, ["תקבע לי ביום רביעי ב-4"]);
    expect(last(r).text).toContain("ואפשר שיעור אחד ביום");
  });
  it("three lessons ahead is the maximum", async () => {
    const wa = await activeStudent([{ day: 1, time: "09:00" }, { day: 2, time: "09:00" }, { day: 3, time: "09:00" }]);
    const r = await chat(wa, ["תקבע לי ביום ראשון ב-10"]);
    expect(last(r).text).toContain("וזה המקסימום");
  });
  it("a triple lesson is not for students: the bot says so and offers a single", async () => {
    const wa = await activeStudent();
    const r = await chat(wa, ["שיעור משולש ביום רביעי"]);
    expect(allText(r)).toContain("אפשר לתאם ישירות מול המורה");
  });
  it("a double lesson keeps its length when the tap comes after the flow expired", async () => {
    const wa = await activeStudent();
    const r = await chat(wa, ["שיעור כפול ביום רביעי"]);
    const slot = ids(last(r)).find((x) => x.startsWith("slot:"))!;
    const db = await getDb();
    await db.update(schema.students).set({ flow: null }).where(eq(schema.students.phone, wa)); // the flow is gone
    await chat(wa, [{ tap: slot }]);
    const [l] = await lessonsOf(wa, "booked");
    expect(l.units).toBe(200);
  });
  it("taken time offers the nearest free times that day, each one bookable", async () => {
    const other = await activeStudent([{ day: 2, time: "16:00" }]);
    expect(other).toBeTruthy();
    const wa = await activeStudent();
    const r = await chat(wa, ["תקבע לי ביום רביעי ב-4"]);
    expect(last(r).text).toContain("כבר תפוס");
    const slot = ids(last(r)).find((x) => x.startsWith("slot:"))!;
    expect(kind(last(await chat(wa, [{ tap: slot }])))).toBe("booked");
  });
  it("'עוד ימים' pages through, and a stale page number never shows an empty list", async () => {
    const wa = await activeStudent();
    await chat(wa, ["מתי אתה פנוי?"]);
    for (let i = 0; i < 4; i++) await chat(wa, [{ tap: "more:days" }]);
  });
  it("holidays are closed (with blockHolidays on), and the day is named", async () => {
    await setSettings({ blockHolidays: true });
    try {
      const wa = await activeStudent();
      const pesachEve = DateTime.fromISO("2027-04-15T10:00", { zone: TZ });
      const r = await chat(wa, ["תקבע לי ב-22/4 ב-10"], pesachEve);
      expect(allText(r)).toMatch(/פסח/);
      expect(hoursFor(await biz(), "2027-04-21").ranges).toEqual((await biz()).hours["5"]); // its eve gets Friday hours
    } finally { await setSettings({ blockHolidays: false }); }
  });
});

// =====================================================================================
// 3. Moving and cancelling
// =====================================================================================
describe("moving and cancelling", () => {
  it("move by taps: pick the lesson, a day, a time → one lesson, moved", async () => {
    const wa = await activeStudent([{ day: 1, time: "10:00" }, { day: 3, time: "16:00" }]);
    let r = await chat(wa, ["אפשר להזיז שיעור?"]);
    const pick = ids(last(r)).find((x) => x.startsWith("move:"))!;
    r = await chat(wa, [{ tap: pick }]);
    expect(kind(last(r))).toBe("move-days");
    const day = ids(last(r)).find((x) => x.startsWith("day:"))!;
    r = await chat(wa, [{ tap: day }]);
    const slot = ids(last(r)).find((x) => x.startsWith("slot:"))!;
    r = await chat(wa, [{ tap: slot }]);
    expect(kind(last(r))).toBe("moved");
    expect(await lessonsOf(wa, "booked")).toHaveLength(2);
  });
  it("a slot tapped after the flow expired still MOVES (never a second lesson)", async () => {
    const wa = await activeStudent([{ day: 3, time: "16:00" }]);
    const r = await chat(wa, ["להעביר את השיעור של חמישי"]);
    const day = ids(last(r)).find((x) => x.startsWith("day:"))!;
    const r2 = await chat(wa, [{ tap: day }]);
    const slot = ids(last(r2)).find((x) => x.startsWith("slot:"))!;
    const db = await getDb();
    await db.update(schema.students).set({ flow: null }).where(eq(schema.students.phone, wa));
    const r3 = await chat(wa, [{ tap: slot }]);
    expect(kind(last(r3))).toBe("moved");
    expect(await lessonsOf(wa, "booked")).toHaveLength(1);
  });
  it("moving a lesson that was cancelled meanwhile does not book a new one silently", async () => {
    const wa = await activeStudent([{ day: 3, time: "16:00" }]);
    const r = await chat(wa, ["להעביר את השיעור של חמישי"]);
    const day = ids(last(r)).find((x) => x.startsWith("day:"))!;
    const r2 = await chat(wa, [{ tap: day }]);
    const slot = ids(last(r2)).find((x) => x.startsWith("slot:"))!;
    const db = await getDb();
    const [l] = await lessonsOf(wa, "booked");
    await db.update(schema.lessons).set({ status: "cancelled" }).where(eq(schema.lessons.id, l.id));
    const r3 = await chat(wa, [{ tap: slot }]);
    expect(last(r3).text).toContain("כבר לא קבוע");
    expect(await lessonsOf(wa, "booked")).toHaveLength(0);
  });
  it("'לא נוח לי השעה' right after booking moves the lesson (a real conversation)", async () => {
    const wa = await activeStudent();
    await chat(wa, ["תקבע לי ביום רביעי ב-4"]);
    const r = await chat(wa, ["לא משנה לא נוח לי השעה"]);
    expect(kind(last(r))).toBe("move-days");
  });
  it("cancel: yes by text, and the tap on the old button afterwards is harmless", async () => {
    const wa = await activeStudent([{ day: 3, time: "16:00" }]);
    const r = await chat(wa, ["תבטל לי את השיעור"]);
    const btn = ids(last(r))[0];
    const r2 = await chat(wa, ["כן"]);
    expect(kind(last(r2))).toBe("cancelled");
    const r3 = await chat(wa, [{ tap: btn }]);
    expect(last(r3).text).toContain("כבר לא פעיל");
  });
  it("cancel: 'לא' keeps it", async () => {
    const wa = await activeStudent([{ day: 3, time: "16:00" }]);
    await chat(wa, ["תבטל לי את השיעור"]);
    const r = await chat(wa, ["לא, תשאיר"]);
    expect(last(r).text).toContain("נשאר");
    expect(await lessonsOf(wa, "booked")).toHaveLength(1);
  });
  it("cancel with nothing booked", async () => {
    const wa = await activeStudent();
    expect(last(await chat(wa, ["תבטל לי את השיעור"])).text).toContain("אין לך שיעורים");
  });
  it("move with nothing booked", async () => {
    const wa = await activeStudent();
    expect(last(await chat(wa, ["אפשר להזיז את השיעור?"])).text).toContain("אין מה להזיז");
  });
  it("the reminder's 'מגיע' on a lesson that was cancelled says so", async () => {
    const wa = await activeStudent([{ day: 3, time: "16:00" }]);
    const [l] = await lessonsOf(wa, "booked");
    const db = await getDb();
    await db.update(schema.lessons).set({ status: "cancelled" }).where(eq(schema.lessons.id, l.id));
    expect(last(await chat(wa, [{ tap: `rem:ok:${l.id}` }])).text).toContain("כבר לא קבוע");
  });
  it("cancelling less than 4 hours before goes to the instructor", async () => {
    const wa = await activeStudent();
    const s = await student(wa);
    const soon = DateTime.now().setZone(TZ).plus({ hours: 2 }).startOf("hour");
    await bookLesson(b, { student: s, dateISO: soon.toISODate()!, time: soon.toFormat("HH:mm"), units: 100, source: "instructor", ignoreHours: true });
    const r = await chat(wa, ["תבטל לי את השיעור", "כן"], DateTime.now().setZone(TZ));
    expect(last(r).text).toContain("העברתי את הבקשה למורה");
    expect(await lessonsOf(wa, "booked")).toHaveLength(1);
  });
});

// =====================================================================================
// 4. Registration: typos, IDs, pictures, questions (rules path)
// =====================================================================================
describe("registration", () => {
  it("a full registration with messy answers", async () => {
    const wa = phone();
    const r = await chat(wa, ["היי", "עידו כהן", "תומר 26 זכרון יעקב", "3.4.05", "אוטומט", "012", "0123456782", { pic: "sim:sms2" }], NOW, "registration: messy");
    expect(allText(r)).toContain("9 ספרות");
    const s = await student(wa);
    expect(s.idLast4).toBe("6782"); // the leading zero was an extra digit (a real case)
    expect(s.status).toBe("pending_approval");
  });
  it("a wrong check digit is explained; a photo of the ID is not kept and the number is asked for", async () => {
    const wa = phone();
    const r = await chat(wa, ["שלום", "דנה לוי", "הגפן 3 רעננה", "3.4.2005", "ידני", "123456789", { pic: "sim:id" }]);
    expect(allText(r)).toContain("ספרת הביקורת");
    expect(last(r).text).toContain("מספיק לכתוב כאן את המספר");
    expect(await student(wa)).toMatchObject({ idStatus: "missing", idMediaUrl: null, sms2MediaUrl: null });
  });
  it("'עוד לא' at the SMS step explains the process and keeps waiting", async () => {
    const wa = phone();
    const r = await chat(wa, ["היי", "רון שמש", "ויצמן 10 כפר סבא", "3.4.2005", "אוטומט", "000000018", "עוד לא"]);
    expect(last(r).text).toContain("משרד התחבורה");
    expect((await student(wa)).status).toBe("registering");
  });
  it("a pending student who asks to book is told it waits for approval", async () => {
    const wa = phone();
    await chat(wa, ["היי", "רון שמש", "ויצמן 10 כפר סבא", "3.4.2005", "אוטומט", "000000018", { pic: "sim:2" }]);
    expect(last(await chat(wa, ["אפשר לקבוע שיעור?"])).text).toContain("לאישור");
  });
});

// =====================================================================================
// 5. Instructor side
// =====================================================================================
describe("instructor", () => {
  it("'תאשר אותו' right after a registration approves the one waiting student (a real conversation)", async () => {
    const db = await getDb();
    await db.update(schema.students).set({ status: "active" }).where(and(eq(schema.students.businessId, b.id), eq(schema.students.status, "pending_approval")));
    const wa = phone();
    await chat(wa, ["היי", "גיל אור", "הרצל 1 חולון", "3.4.2005", "ידני", "000000018", { pic: "sim:2" }]);
    await processInbound(b.id, INSTRUCTOR, "", { kind: "text", text: "תאשר אותו" }, NOW);
    expect((await student(wa)).status).toBe("pending_approval");
    await processInbound(b.id, INSTRUCTOR, "", { kind: "text", text: "כן" }, NOW); // "did you see the second SMS?"
    expect((await student(wa)).status).toBe("active");
  });
  it("day off and unblock speak proper Hebrew", async () => {
    await processInbound(b.id, INSTRUCTOR, "", { kind: "text", text: "יום חופש ביום ראשון" }, NOW);
    let o = (await outbox(INSTRUCTOR)).filter((m) => m.dir === "out").at(-1)!;
    expect(o.body).toContain("חסמתי את כל יום ראשון");
    await processInbound(b.id, INSTRUCTOR, "", { kind: "text", text: "בטל חסימה ביום ראשון" }, NOW);
    o = (await outbox(INSTRUCTOR)).filter((m) => m.dir === "out").at(-1)!;
    expect(o.body).toContain("הסרתי את החסימה");
  });
});

// =====================================================================================
// 6. The AI path: every shape of answer the model can give is handled safely (fake model)
// =====================================================================================
const si = (p: Partial<StudentIntent>) => (k: string) => (k === "student_intent" ? { intent: "unclear", date: null, time: null, after: null, before: null, day_part: null, units: null, lesson_date: null, reply: null, ...p } : null);
const AI_CASES: [string, Partial<StudentIntent>, string | string[]][] = [
  ["book exact", { intent: "book", date: D(2), time: "16:00" }, "booked"],
  ["book day only", { intent: "book", date: D(2) }, "slots"],
  ["book time only", { intent: "book", time: "17:00" }, "days"],
  ["book morning", { intent: "book", date: D(2), day_part: "morning" }, "slots"],
  ["book evening", { intent: "book", date: D(2), day_part: "evening" }, "slots"],
  ["book after 18", { intent: "book", date: D(2), after: "18:00" }, "slots"],
  ["book before 8", { intent: "book", date: D(2), before: "08:00" }, "slots"],
  ["book before 7 (nothing)", { intent: "book", date: D(2), before: "07:00" }, "days"],
  ["book past day", { intent: "book", date: D(-2), time: "10:00" }, "days"],
  ["book far day", { intent: "book", date: D(40) }, "days"],
  ["book Saturday", { intent: "book", date: D(5), time: "10:00" }, "days"],
  ["book at 3am", { intent: "book", date: D(2), time: "03:00" }, "slots"],
  ["book double", { intent: "book", date: D(2), time: "10:00", units: 200 }, "booked"],
  ["book 1.5 (not allowed)", { intent: "book", date: D(2), units: 150 }, "slots"],
  ["availability", { intent: "availability" }, "days"],
  ["availability day", { intent: "availability", date: D(2) }, "slots"],
  ["availability with a time ignores the time", { intent: "availability", date: D(2), time: "16:00" }, "slots"],
  ["reschedule exact", { intent: "reschedule", lesson_date: D(1), date: D(2), time: "16:00" }, "moved"],
  ["reschedule no lesson date (2 lessons)", { intent: "reschedule", date: D(2) }, "move-which"],
  ["reschedule wrong lesson date", { intent: "reschedule", lesson_date: D(4), date: D(2) }, "move-which"],
  ["reschedule time only", { intent: "reschedule", lesson_date: D(3), time: "12:00" }, "days"],
  ["cancel lesson date", { intent: "cancel", lesson_date: D(1) }, "cancel-ask"],
  ["cancel no date", { intent: "cancel" }, "cancel-ask"],
  ["cancel wrong date", { intent: "cancel", lesson_date: D(4) }, "cancel-ask"],
  ["balance", { intent: "balance" }, "balance"],
  ["next", { intent: "next_lesson" }, "next"],
  ["count", { intent: "lesson_count" }, "count"],
  ["question with answer", { intent: "question", reply: "שיעור עולה 180 ₪." }, "other: שיעור עולה"],
  ["question without answer goes to the instructor", { intent: "question" }, "human"],
  ["human", { intent: "human" }, "human"],
  ["smalltalk with reply", { intent: "smalltalk", reply: "היי! 🙂" }, "other: היי!"],
  ["smalltalk without reply", { intent: "smalltalk" }, "greeting"],
  ["decline", { intent: "decline" }, "decline"],
  ["unclear with question", { intent: "unclear", reply: "לאיזה יום התכוונת?" }, "other: לאיזה יום"],
  ["unclear without anything", { intent: "unclear" }, "menu"],
];
describe("AI answers of every shape are handled safely", () => {
  it.each(AI_CASES)("%s", async (_name, p, want) => {
    const wa = await activeStudent([{ day: 1, time: "10:00" }, { day: 3, time: "16:00" }]);
    setDrivingAiFake(si(p));
    const r = await chat(wa, ["(הודעה חופשית)"], NOW, `ai: ${_name}`);
    const got = kind(last(r));
    const wants = Array.isArray(want) ? want : [want];
    expect(wants.some((w) => w === got || (w.startsWith("other: ") && got.startsWith(w))), `${_name} → ${got}\n${allText(r)}`).toBe(true);
  });
  it("the AI's 'decline' for 'לא נוח לי השעה' with a lesson booked becomes a move", async () => {
    const wa = await activeStudent([{ day: 3, time: "16:00" }]);
    setDrivingAiFake(si({ intent: "decline" }));
    expect(kind(last(await chat(wa, ["לא משנה לא נוח לי השעה"])))).toBe("move-days");
  });
  it("the AI's 'unclear' for a plain price question still answers the price", async () => {
    const wa = await activeStudent();
    setDrivingAiFake(si({ intent: "unclear" }));
    expect(kind(last(await chat(wa, ["כמה עולה שיעור?"])))).toBe("price");
  });
  it("a booking conversation in steps keeps what was said (day, then part of day, then a time)", async () => {
    const wa = await activeStudent();
    setDrivingAiFake(si({ intent: "book", date: D(2) }));
    await chat(wa, ["אפשר שיעור ביום רביעי?"]);
    setDrivingAiFake(si({ intent: "book", day_part: "evening" }));
    const r = await chat(wa, ["משהו בערב?"]);
    expect(last(r).text).toContain("בערב");
    setDrivingAiFake(si({ intent: "book", time: "18:20" }));
    const r2 = await chat(wa, ["18:20"]);
    expect(kind(last(r2))).toBe("booked");
    expect(last(r2).text).toContain(D(2).slice(8).replace(/^0/, ""));
  });
});

// =====================================================================================
// 7. Fuzz: hundreds of random AI answers and random messages. Nothing crashes, every message passes the lint,
//    and the calendar never breaks a rule (overlaps, Shabbat, outside hours, too far, too many).
// =====================================================================================
function rng(seed: number) { return () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31); }
describe("fuzz", () => {
  it("400 random AI answers keep the calendar valid", async () => {
    const r = rng(42);
    const pick = <T,>(a: T[]) => a[Math.floor(r() * a.length)];
    const intents: StudentIntent["intent"][] = ["book", "availability", "reschedule", "cancel", "balance", "next_lesson", "lesson_count", "question", "human", "smalltalk", "decline", "unclear"];
    const times = [null, "06:00", "07:00", "08:20", "10:00", "12:40", "13:00", "16:00", "17:30", "19:20", "19:40", "20:00", "23:00"];
    const students = await Promise.all(Array.from({ length: 8 }, () => activeStudent()));
    for (let i = 0; i < 400; i++) {
      const wa = pick(students);
      const p: Partial<StudentIntent> = {
        intent: pick(intents), date: r() < 0.7 ? D(Math.floor(r() * 24) - 4) : null, time: pick(times),
        day_part: r() < 0.2 ? pick(["morning", "noon", "afternoon", "evening"] as const) : null,
        after: r() < 0.1 ? pick(["08:00", "15:00", "19:00"]) : null, before: r() < 0.1 ? pick(["09:00", "12:00", "18:00"]) : null,
        units: r() < 0.25 ? pick([100, 150, 200, 300]) : null, lesson_date: r() < 0.4 ? D(Math.floor(r() * 14)) : null, reply: r() < 0.5 ? "בסדר 🙂" : null,
      };
      if (p.time) { p.after = null; p.before = null; }
      setDrivingAiFake(si(p));
      const turns: Turn[] = ["(הודעה)"];
      // sometimes tap something the bot just offered, or yes to a question
      const out = (await outbox(wa)).filter((m) => m.dir === "out").at(-1)?.msg;
      if (out && r() < 0.5 && ids(out).length) turns.unshift({ tap: pick(ids(out)) });
      if (r() < 0.1) turns.push("כן");
      await chat(wa, turns, NOW.plus({ minutes: i }), `fuzz ${i}`);
    }
    setDrivingAiFake(null);
    // the calendar is valid
    const db = await getDb();
    const st = (await biz()).settings.driving!;
    const ls = await db.select().from(schema.lessons).where(and(eq(schema.lessons.businessId, b.id), inArray(schema.lessons.status, ["booked"]), eq(schema.lessons.source, "bot")));
    const byStudent = new Map<string, typeof ls>();
    for (const l of ls) byStudent.set(l.studentId, [...(byStudent.get(l.studentId) ?? []), l]);
    for (const l of ls) {
      const s = DateTime.fromJSDate(l.startAt, { zone: TZ }), e = DateTime.fromJSDate(l.endAt, { zone: TZ });
      const ranges = hoursFor(await biz(), s.toISODate()!).ranges;
      expect(ranges.some(([a, z]) => s.toFormat("HH:mm") >= a && e.toFormat("HH:mm") <= z), `lesson ${s.toISO()} outside hours`).toBe(true);
      expect(s.weekday).not.toBe(6);
      expect(s.toISODate()! <= NOW.plus({ days: 14 + 1 }).toISODate()!).toBe(true);
      expect([100, 200], "a student booked a length they may not").toContain(l.units);
    }
    const all = await db.select().from(schema.lessons).where(and(eq(schema.lessons.businessId, b.id), eq(schema.lessons.status, "booked")));
    for (const a of all) for (const x of all) if (a.id < x.id) expect(a.startAt < x.endAt && x.startAt < a.endAt, "two lessons overlap").toBe(false);
    for (const [, list] of byStudent) {
      const days = list.map((l) => DateTime.fromJSDate(l.startAt, { zone: TZ }).toISODate());
      expect(new Set(days).size, "two lessons the same day for one student").toBe(days.length);
      expect(list.length).toBeLessThanOrEqual(st.maxFutureLessons ?? 3);
    }
  });
  it("300 random messages in Hebrew, English, slang, typos and emoji always get a clean answer (rules path)", async () => {
    const r = rng(7);
    const pick = <T,>(a: T[]) => a[Math.floor(r() * a.length)];
    const parts = ["היי", "אחי", "יש מצב", "תקבע לי", "שיעור", "כפול", "מחר", "מחרתיים", "ביום שלישי", "ברביעי", "בשבת", "שבוע הבא", "בעוד שבועיים",
      "ב-5", "ב 8 בבוקר", "בערב", "אחרי 4", "לפני 12", "17:40", "10.20", "וחצי", "לבטל", "להזיז", "כמה", "חייב", "עולה", "טסט", "תודה", "סבבה",
      "😂", "👍", "?", "!!", "asap", "tomorrow", "mahar", "lesson", "שיעורר", "תקבעע", "מחח", "1/1", "32/13", "99:99", "0", "000000018",
      "אני לא יודע", "אולי", "לא", "כן", "השנייה", "את 10", "אמא של נועה כאן", "הבן שלי צריך שיעור", "😡 למה ביטלת לי", "\n", "   "];
    const students: string[] = [];
    for (let i = 0; i < 6; i++) students.push(await activeStudent([{ day: 1, time: `${String(8 + i * 2).padStart(2, "0")}:00` }]));
    for (let i = 0; i < 300; i++) {
      const text = Array.from({ length: 1 + Math.floor(r() * 4) }, () => pick(parts)).join(" ");
      const wa = pick(students);
      if (!text.trim()) continue;
      await chat(wa, [text], NOW.plus({ minutes: i }), `random ${i}`);
    }
  });
  it("no message broke a rule", () => {
    expect(problems, problems.slice(0, 15).join("\n")).toEqual([]);
  });
});

// =====================================================================================
// 8. Daily summary timing: never on Friday night or Shabbat; Saturday night it covers Sunday.
// =====================================================================================
describe("daily summary and Shabbat", () => {
  it("Friday 20:00 no summary; Saturday 20:30 none; Saturday 21:05 one, about Sunday", async () => {
    await setSettings({ quietShabbat: true, dailySummaryAt: "20:00" });
    try {
      const db = await getDb();
      const count = async () => (await db.select().from(schema.events).where(and(eq(schema.events.businessId, b.id), eq(schema.events.type, "daily_summary")))).length;
      const fri = NOW.plus({ days: 4 }).set({ hour: 20, minute: 10 });
      const before = await count();
      await runDrivingJobs(fri.toJSDate());
      expect(await count()).toBe(before);
      await runDrivingJobs(fri.plus({ days: 1 }).set({ hour: 20, minute: 30 }).toJSDate());
      expect(await count()).toBe(before);
      await runDrivingJobs(fri.plus({ days: 1 }).set({ hour: 21, minute: 5 }).toJSDate());
      expect(await count()).toBe(before + 1);
      const last = (await outbox(INSTRUCTOR)).filter((m) => m.dir === "out").at(-1)!;
      expect(last.body).toContain("יום ראשון");
    } finally { await setSettings({ quietShabbat: false }); }
  });
});


