import { describe, it, expect, beforeAll } from "vitest";
import { appendFileSync } from "node:fs";
import { DateTime } from "luxon";
import { asc, eq } from "drizzle-orm";
import { getDb, schema } from "@/db";
import { processInbound } from "@/engine/engine";
import { createBusiness } from "@/lib/setup";
import type { OutMsg } from "@/engine/types";

/**
 * Many conversations a customer could have with the appointments bot, at different moments of the week.
 * Every bot message is checked against rules a receptionist would never break (lint), and each scenario
 * checks what matters in it. SHOW_CHAT=1 prints every conversation.
 * Hours: Sun–Thu 09:00–17:00, Fri 09:00–13:00, Saturday closed. Lead time one hour.
 */
const Z = "Asia/Jerusalem";
const at = (iso: string) => DateTime.fromISO(iso, { zone: Z });
export const FRI = at("2026-12-11T11:33"); // the real test: Friday, nothing left today, Saturday closed
const THU_EVE = at("2026-12-10T16:20");
const SAT = at("2026-12-12T21:00");
const SUN_EARLY = at("2026-12-13T07:30");
const TUE = at("2026-12-15T10:00");

let bizId = "";
let n = 0;
type Turn = string | { tap: string } | { other: string };
type Line = { who: "לקוח" | "בוט"; msg?: OutMsg; text: string };

async function outbox(wa: string) {
  const db = await getDb();
  const [c] = await db.select().from(schema.contacts).where(eq(schema.contacts.waId, wa));
  const [conv] = await db.select().from(schema.conversations).where(eq(schema.conversations.contactId, c.id));
  const rows = await db.select().from(schema.messages).where(eq(schema.messages.conversationId, conv.id)).orderBy(asc(schema.messages.createdAt));
  return rows;
}

const buttonsOf = (m?: OutMsg) => (m?.type === "buttons" ? m.buttons.map((b) => b.title) : m?.type === "list" ? m.rows.map((r) => r.title) : []);
const idsOf = (m?: OutMsg) => (m?.type === "buttons" ? m.buttons.map((b) => b.id) : m?.type === "list" ? m.rows.map((r) => r.id) : []);

/** Runs a conversation. Returns, per customer turn, the bot messages that answered it. */
async function chat(now: DateTime, turns: Turn[], wa = `sc-${++n}`) {
  const replies: OutMsg[][] = [];
  const db = await getDb();
  const known = (await db.select().from(schema.contacts).where(eq(schema.contacts.waId, wa))).length > 0;
  let seen = known ? (await outbox(wa)).filter((m) => m.direction === "out").length : 0;
  let t = now;
  for (const turn of turns) {
    const inb = typeof turn === "string" ? { kind: "text" as const, text: turn }
      : "tap" in turn ? { kind: "reply" as const, text: turn.tap, replyId: turn.tap }
      : { kind: "other" as const, text: turn.other };
    await processInbound(bizId, wa, "", inb, t);
    t = t.plus({ seconds: 20 });
    const all = await outbox(wa);
    const out = all.filter((m) => m.direction === "out");
    replies.push(out.slice(seen).map((m) => m.payload as unknown as OutMsg));
    seen = out.length;
  }
  const transcript: Line[] = [];
  for (const m of await outbox(wa)) {
    if (m.direction === "in") transcript.push({ who: "לקוח", text: m.body });
    else transcript.push({ who: "בוט", msg: m.payload as unknown as OutMsg, text: (m.payload as unknown as OutMsg).text });
  }
  if (process.env.SHOW_CHAT) {
    const out = [`\n===== ${expect.getState().currentTestName} · ${now.toFormat("ccc dd/MM HH:mm")}`];
    for (const l of transcript) {
      const b = buttonsOf(l.msg);
      out.push(`${l.who === "לקוח" ? "👤" : "🤖"} ${l.text.replace(/\n+/g, "\n   ")}${b.length ? `\n   [${b.join(" | ")}]` : ""}`);
    }
    // a file path collects every conversation; anything else prints them
    if (process.env.SHOW_CHAT.includes("/")) appendFileSync(process.env.SHOW_CHAT, out.join("\n") + "\n");
    else console.log(out.join("\n"));
  }
  lint(transcript, replies, now);
  const lastMsg = replies.at(-1)?.at(-1);
  return { replies, transcript, last: lastMsg, wa, text: lastMsg?.text ?? "", ids: idsOf(lastMsg), titles: buttonsOf(lastMsg) };
}

/** Rules every bot message keeps, in every scenario. */
function lint(transcript: Line[], replies: OutMsg[][], now: DateTime) {
  const bot = transcript.filter((l) => l.who === "בוט");
  for (const l of bot) {
    const t = l.text;
    const where = `\n--- in: ${t}`;
    expect(t, `empty message${where}`).not.toMatch(/^\s*$/);
    expect(t, `template leftovers${where}`).not.toMatch(/\{\{|undefined|NaN|null|Invalid/);
    // "מחרתיים" makes people count days; a receptionist says the day's name
    expect(t, `relative day${where}`).not.toMatch(/מחרתיים/);
    // two questions to answer in one message read as a form
    expect((t.match(/איך אפשר לעזור|במה (עוד )?אפשר לעזור/g) ?? []).length, `double greeting question${where}`).toBeLessThanOrEqual(1);
    expect(t, `greeting question twice${where}`).not.toMatch(/לעזור\?[\s\S]*לעזור/);
    // offered times always say which day
    if (l.msg?.type === "buttons" && l.msg.buttons.some((b) => b.id.startsWith("time:"))) {
      expect(t, `times without a day${where}`).toMatch(/היום|מחר|יום (ראשון|שני|שלישי|רביעי|חמישי|שישי)/);
    }
    // never a time in the past
    for (const id of idsOf(l.msg)) {
      const m = id.match(/^slot:(\d{4}-\d{2}-\d{2}):(\d{2}:\d{2})$/);
      if (m) expect(at(`${m[1]}T${m[2]}`) > now, `past slot ${id}`).toBe(true);
    }
    if (l.msg?.type === "buttons") for (const b of l.msg.buttons) expect(b.title.length, `button too long: ${b.title}`).toBeLessThanOrEqual(20);
    if (l.msg?.type === "list") for (const r of l.msg.rows) expect(r.title.length, `row too long: ${r.title}`).toBeLessThanOrEqual(24);
  }
  // every customer message gets an answer, and one message, not a burst
  const said = transcript.filter((l) => l.who === "לקוח").map((l) => l.text);
  replies.forEach((r, i) => {
    // a bare 👍 after a finished conversation needs no answer
    if (!/^(👍|👌|אוקי|סבבה)$/.test(said[i] ?? "")) expect(r.length, `turn ${i + 1} got no answer`).toBeGreaterThan(0);
    expect(r.length, `turn ${i + 1} got ${r.length} messages`).toBeLessThanOrEqual(2);
  });
}

async function book(now: DateTime, date: string, time: string, service = "תספורת") {
  const db = await getDb();
  const [s] = (await db.select().from(schema.services).where(eq(schema.services.businessId, bizId))).filter((x) => x.name === service);
  const start = at(`${date}T${time}`);
  const [c] = await db.insert(schema.contacts).values({ businessId: bizId, waId: `busy-${date}-${time}-${Math.random()}`, name: "תפוס" }).returning();
  await db.insert(schema.appointments).values({
    businessId: bizId, contactId: c.id, customerName: "תפוס", customerPhone: c.waId, serviceId: s.id, serviceName: s.name,
    startAt: start.toJSDate(), endAt: start.plus({ minutes: s.durationMin }).toJSDate(), source: "bot",
  });
  void now;
}

beforeAll(async () => {
  const b = await createBusiness({
    name: "מספרת הדגמה", address: "הרצל 10, תל אביב",
    services: [{ name: "תספורת", durationMin: 30, price: 80 }, { name: "תספורת + זקן", durationMin: 45, price: 110 }, { name: "צבע", durationMin: 90, price: 250 }],
  });
  bizId = b.id;
  const db = await getDb();
  await db.update(schema.businesses).set({ settings: { ...b.settings, aiEnabled: false } }).where(eq(schema.businesses.id, b.id));
});

describe("days", () => {
  it("the real chat: Sunday asked by name is answered as Sunday, with its date", async () => {
    const c = await chat(FRI, ["היי בוקר טוב", "אשמח לתספורת היום הכי מוקדם שאפשר", "אז כזה ביום ראשון בצהריים בערך?"]);
    expect(c.text).toMatch(/ראשון 13\/12/);
    expect(c.text).not.toMatch(/הכי קרוב בצהריים/);
    expect(c.ids).toEqual(["time:12:00", "time:12:30", "time:13:00"]);
  });
  it("tomorrow is Saturday: says closed and offers Sunday by name", async () => {
    const c = await chat(FRI, ["אפשר תור למחר?"]);
    expect(c.text).toMatch(/שבת|סגור/);
  });
  it("Saturday asked by name", async () => {
    const c = await chat(FRI, ["יש לכם משהו בשבת?"]);
    expect(c.text).toMatch(/סגור/);
  });
  it("'today' when nothing is left today", async () => {
    const c = await chat(FRI, ["תספורת היום"]);
    expect(c.text).toMatch(/היום/);
    expect(c.text).toMatch(/ראשון/);
  });
  it("next week", async () => {
    const c = await chat(TUE, ["תספורת שבוע הבא ביום שני"]);
    expect(c.text).toMatch(/שני 21\/12/);
  });
  it("a date", async () => {
    const c = await chat(TUE, ["תספורת 17/12 ב-14:00"]);
    expect(c.text).toMatch(/17\/12/);
    expect(c.text).toMatch(/14:00/);
  });
  it("a date in the past", async () => {
    const c = await chat(TUE, ["תספורת ב-1/12"]);
    expect(c.text).not.toMatch(/1\/12\/2027|2027/);
  });
  it("a weekday on the same weekday means next week, said with the date", async () => {
    const c = await chat(TUE, ["תספורת ביום שלישי"]);
    expect(c.text).toMatch(/22\/12|היום/);
  });
  it("the customer says מחרתיים", async () => {
    const c = await chat(TUE, ["צבע מחרתיים בבוקר"]);
    expect(c.text).toMatch(/חמישי 17\/12/);
  });
  it("Saturday night asks for tomorrow (Sunday)", async () => {
    const c = await chat(SAT, ["תספורת מחר ב-10"]);
    expect(c.text).toMatch(/10:00/);
  });
  it("a day name alone where a day is asked", async () => {
    const c = await chat(TUE, ["תספורת", "רביעי"]);
    expect(c.text).toMatch(/רביעי 16\/12/);
  });
});

describe("times", () => {
  it("out of hours", async () => {
    const c = await chat(TUE, ["תספורת מחר ב-20:00"]);
    expect(c.text).toMatch(/17:00|עד|סגור|פתוחים/);
  });
  it("a time already past today", async () => {
    const c = await chat(TUE, ["תספורת היום ב-9"]);
    expect(c.text).not.toMatch(/מעולה, היום ב-9:00/);
  });
  it("evening when the place closes at five", async () => {
    const c = await chat(TUE, ["תספורת מחר בערב"]);
    expect(c.text).toMatch(/17:00|ערב/);
  });
  it("after four", async () => {
    const c = await chat(TUE, ["תספורת מחר אחרי 4"]);
    expect(c.ids[0]).toMatch(/16:00/);
  });
  it("before noon", async () => {
    const c = await chat(TUE, ["תספורת מחר לפני 12"]);
    for (const id of c.ids) expect(id.slice(-5) < "12:00").toBe(true);
  });
  it("between 10 and 12", async () => {
    const c = await chat(TUE, ["תספורת מחר בין 10 ל-12"]);
    for (const id of c.ids) { expect(id.slice(-5) >= "10:00").toBe(true); expect(id.slice(-5) < "12:00").toBe(true); }
  });
  it("around eleven", async () => {
    const c = await chat(TUE, ["תספורת מחר בסביבות 11"]);
    expect(c.text).toMatch(/11:00/);
  });
  it("half past ten in words", async () => {
    const c = await chat(TUE, ["תספורת מחר ב10 וחצי"]);
    expect(c.text).toMatch(/10:30/);
  });
  it("now", async () => {
    const c = await chat(TUE, ["יש לכם משהו עכשיו לתספורת?"]);
    expect(c.text).toMatch(/11:00|היום/);
  });
  it("Sunday before opening, soonest", async () => {
    const c = await chat(SUN_EARLY, ["תספורת הכי מוקדם שיש"]);
    expect(c.text).toMatch(/היום/);
    expect(c.ids[0]).toMatch(/09:00/);
  });
  it("Thursday after closing, soonest is Friday", async () => {
    const c = await chat(THU_EVE, ["תספורת הכי קרוב שיש"]);
    expect(c.text).toMatch(/מחר/);
    expect(c.text).toMatch(/שישי/);
  });
});

describe("the flow", () => {
  it("whole booking with taps", async () => {
    const c = await chat(TUE, ["שלום", { tap: "book" }, "1", "מחר", "ב-11", "דני", "כן"]);
    void c;
  });
  it("change of mind at the summary", async () => {
    const c = await chat(TUE, ["תספורת מחר ב-10", "דני", "רגע אפשר ב-11 במקום?"]);
    expect(c.text).toMatch(/11:00/);
  });
  it("change of service at the summary", async () => {
    const c = await chat(TUE, ["תספורת מחר ב-10", "דני", "בעצם תעשה צבע"]);
    expect(c.text).toMatch(/צבע/);
  });
  it("'no' to offered times", async () => {
    const c = await chat(TUE, ["תספורת מחר בבוקר", "לא מתאים לי"]);
    expect(c.text).not.toMatch(/לא בטוח שהבנתי/);
  });
  it("thanks in the middle", async () => {
    const c = await chat(TUE, ["תספורת מחר", "תודה"]);
    expect(c.text).toMatch(/בשמחה/);
    expect(c.last?.type).toBe("text"); // no second copy of the list
  });
  it("typos", async () => {
    const c = await chat(TUE, ["תספרת מחר בבוקר"]);
    expect(c.text).toMatch(/9:00|בבוקר/);
  });
  it("English", async () => {
    const c = await chat(TUE, ["hi, can I book a haircut tomorrow at 10?"]);
    void c;
  });
  it("a fully booked day", async () => {
    for (let h = 9; h < 17; h++) for (const m of ["00", "30"]) await book(TUE, "2026-12-17", `${String(h).padStart(2, "0")}:${m}`);
    const c = await chat(TUE, ["תספורת ביום חמישי"]);
    expect(c.text).toMatch(/חמישי/);
    expect(c.text).toMatch(/אין/);
  });
  it("name step with 'my name is'", async () => {
    const c = await chat(TUE, ["תספורת מחר ב-10", "קוראים לי דני כהן"]);
    expect(c.text).toMatch(/👤 דני כהן/);
  });
  it("a voice message", async () => {
    const c = await chat(TUE, ["תספורת מחר", { other: "[audio]" }]);
    void c;
  });
});

describe("questions and other things", () => {
  it("price first", async () => {
    const c = await chat(TUE, ["כמה עולה צבע?"]);
    expect(c.text).toMatch(/250/);
  });
  it("hours", async () => {
    const c = await chat(TUE, ["מה שעות הפתיחה?"]);
    expect(c.text).toMatch(/17:00/);
  });
  it("address", async () => {
    const c = await chat(TUE, ["איפה אתם נמצאים?"]);
    expect(c.text).toMatch(/הרצל/);
  });
  it("cancel with no appointments", async () => {
    const c = await chat(TUE, ["אני רוצה לבטל את התור"]);
    expect(c.text).toMatch(/אין לך תורים/);
  });
  it("move an appointment", async () => {
    const c = await chat(TUE, ["תספורת מחר ב-10", "רון", "כן", "אפשר להזיז את התור שלי ליום חמישי?"]);
    void c;
  });
  it("off topic", async () => {
    const c = await chat(TUE, ["מה מזג האוויר מחר?"]);
    void c;
  });
  it("off topic says it cannot answer that, kindly", async () => {
    const c = await chat(TUE, ["אתה יודע מי ניצח במשחק אתמול?"]);
    expect(c.text).toMatch(/לא יכול לענות|אין לי תשובה/);
  });
  it("greeting alone", async () => {
    const c = await chat(TUE, ["היי"]);
    expect(c.text).toMatch(/מספרת הדגמה/);
  });
  it("human", async () => {
    const c = await chat(TUE, ["אפשר לדבר עם בן אדם?"]);
    expect(c.text).toMatch(/נציג/);
  });
});

describe("more of what customers write", () => {
  it("good morning is answered with good morning", async () => {
    const c = await chat(TUE, ["היי בוקר טוב"]);
    expect(c.text).toMatch(/^בוקר טוב/);
  });
  it("a service too long to fit before closing", async () => {
    const c = await chat(TUE, ["צבע ביום שישי ב-12"]);
    expect(c.text).toMatch(/שעה וחצי/);
    expect(c.text).toMatch(/13:00/);
  });
  it("is there something today, when nothing is left", async () => {
    const c = await chat(FRI, ["יש תור היום?"]);
    expect(c.text).toMatch(/היום/);
    expect(c.text).toMatch(/ראשון 13\/12/);
  });
  it("hours of one day", async () => {
    const c = await chat(TUE, ["עד מתי אתם פתוחים ביום שישי?"]);
    expect(c.text).toMatch(/שישי 18\/12 אנחנו פתוחים מ-9:00 עד 13:00/);
  });
  it("hours asked in the middle of booking, then the same question", async () => {
    const c = await chat(TUE, ["תספורת", "עד מתי אתם פתוחים ביום שישי?"]);
    expect(c.text).toMatch(/13:00/);
    expect(c.ids[0]).toMatch(/^day:/);
  });
  it("in a week", async () => {
    const c = await chat(TUE, ["תספורת בעוד שבוע"]);
    expect(c.text).toMatch(/שלישי 22\/12/);
  });
  it("'Sunday next' said on Thursday is this coming Sunday", async () => {
    const c = await chat(THU_EVE, ["תספורת ראשון הבא בבוקר"]);
    expect(c.text).toMatch(/ראשון 13\/12/);
  });
  it("next week with no day", async () => {
    const c = await chat(TUE, ["תספורת שבוע הבא"]);
    expect(c.text).toMatch(/בשבוע הבא/);
    expect(c.text).toMatch(/ראשון 20\/12/);
  });
  it("short day name", async () => {
    const c = await chat(TUE, ["תספורת יום ה׳ ב-12"]);
    expect(c.text).toMatch(/חמישי 17\/12|חמישי/);
  });
  it("hours in words", async () => {
    const c = await chat(TUE, ["תספורת מחר בשלוש וחצי"]);
    expect(c.text).toMatch(/15:30/);
  });
  it("quarter to three", async () => {
    const c = await chat(TUE, ["תספורת מחר רבע לשלוש"]);
    expect(c.text).toMatch(/14:45|14:30|15:00/);
  });
  it("before opening", async () => {
    const c = await chat(TUE, ["תספורת מחר ב-8 בבוקר"]);
    expect(c.text).toMatch(/מ-9:00/);
  });
  it("'now' on Friday when the day is over", async () => {
    const c = await chat(FRI, ["אפשר לבוא עכשיו?"]);
    expect(c.text).toMatch(/ראשון 13\/12/);
  });
  it("name with a phone number", async () => {
    const c = await chat(TUE, ["תספורת מחר ב-12", "איתמר 0501234567"]);
    expect(c.text).toMatch(/👤 איתמר\n/);
  });
  it("just 'I want an appointment'", async () => {
    const c = await chat(TUE, ["אני רוצה לקבוע תור"]);
    expect(c.text).toMatch(/לאיזה שירות/);
  });
  it("a time of day with no service, then the service", async () => {
    const c = await chat(TUE, ["יש מקום מחר אחה\"צ?", "תספורת"]);
    expect(c.text).toMatch(/אחר הצהריים/);
    expect(c.ids[0]).toMatch(/14:00|14:30|15:00/);
  });
  it("thanks after booking gets a warm word, not the menu", async () => {
    const c = await chat(TUE, ["תספורת מחר ב-13", "דנה", "כן", "תודה!", "👍"]);
    expect(c.replies[3].at(-1)?.text).toMatch(/בשמחה/);
    expect(c.replies[4].length).toBe(0);
  });
  it("everything in one sentence, name too", async () => {
    const c = await chat(TUE, ["היי אני רוצה לקבוע תספורת וזקן ליום ראשון בסביבות 4 על שם משה"]);
    expect(c.text).toMatch(/ראשון 20\/12/);
    expect(c.ids.some((x) => x.endsWith("16:00"))).toBe(true);
  });
  it("'what?' when times are offered", async () => {
    const c = await chat(TUE, ["תספורת מחר בבוקר", "מה?"]);
    expect(c.text).toMatch(/סליחה/);
  });
  it("'other day' button from the time list", async () => {
    const c = await chat(TUE, ["תספורת מחר", { tap: "time:back" }]);
    expect(c.ids[0]).toMatch(/^day:/);
  });
  it("change date at the summary with the button", async () => {
    const c = await chat(TUE, ["תספורת מחר ב-14", "גיל", { tap: "ok:change" }]);
    expect(c.ids[0]).toMatch(/^day:/);
  });
  it("'no' at the summary cancels", async () => {
    const c = await chat(TUE, ["תספורת מחר ב-14", "גיל", "לא"]);
    expect(c.text).toMatch(/לא קבעתי/);
  });
  it("cancel a booked appointment", async () => {
    const wa = `sc-cancel`;
    await chat(TUE, ["תספורת ביום ראשון ב-9", "אבי", "כן"], wa);
    const c = await chat(TUE, ["אני רוצה לבטל את התור"], wa);
    expect(c.ids[0]).toMatch(/^cancel:/);
    const d = await chat(TUE, [{ tap: c.ids[0] }], wa);
    expect(d.text).toMatch(/בוטל/);
  });
  it("move one of two appointments, all the way", async () => {
    const wa = `sc-move2`;
    await chat(TUE, ["תספורת ביום ראשון ב-9:30", "אבישי", "כן"], wa);
    await chat(TUE, ["צבע ביום שני ב-9", "כן"], wa);
    const c = await chat(TUE, ["אפשר להזיז תור?"], wa);
    expect(c.text).toMatch(/איזה תור להזיז/);
    const d = await chat(TUE, [{ tap: c.ids[0] }, "ביום רביעי 23/12 ב-10", "כן"], wa);
    expect(d.replies[0].at(-1)?.text).toMatch(/נזיז את התור/);
    expect(d.text).toMatch(/התור הועבר/);
    expect(d.text).toMatch(/23\/12/);
    const db = await getDb();
    const all = await db.select().from(schema.appointments).where(eq(schema.appointments.customerName, "אבישי"));
    expect(all.filter((a) => a.status === "cancelled").length).toBe(1);
  });
  it("move with no appointment", async () => {
    const c = await chat(TUE, ["אני רוצה להזיז את התור שלי למחר"]);
    expect(c.text).toMatch(/לא מצאתי תור/);
  });
  it("a sticker or photo", async () => {
    const c = await chat(TUE, [{ other: "[sticker]" }]);
    expect(c.text).toMatch(/במילים/);
  });
  it("menu number and words", async () => {
    const c = await chat(TUE, ["שלום", "2"]);
    expect(c.text).toMatch(/אין לך תורים|התורים/);
  });
  it("prices list", async () => {
    const c = await chat(TUE, ["מה המחירים?"]);
    expect(c.text).toMatch(/תספורת 80 ₪/);
  });
  it("time only, no day", async () => {
    const c = await chat(TUE, ["תספורת ב-16:00"]);
    expect(c.text).toMatch(/16:00/);
    expect(c.text).toMatch(/היום|מחר/);
  });
  it("a long, messy, real sentence", async () => {
    const c = await chat(TUE, ["אהלן אחי מה קורה רציתי לשאול אם יש לך משהו לתספורת מחר אחרי העבודה בסביבות 5 ככה"]);
    expect(c.text).toMatch(/16:30|17:00|מחר/);
  });
});

/** Two people at once ("לי ולבן שלי"): two appointments back to back, one per person, under the same number. */
describe("two people", () => {
  const SUN2 = at("2027-01-03T08:00"); // Sunday morning, before opening (weeks the other scenarios never book)
  const mine = async (wa: string) => {
    const db = await getDb();
    const [c] = await db.select().from(schema.contacts).where(eq(schema.contacts.waId, wa));
    return (await db.select().from(schema.appointments).where(eq(schema.appointments.contactId, c.id)).orderBy(asc(schema.appointments.startAt)));
  };
  const active = async (wa: string) => (await mine(wa)).filter((a) => a.status === "booked" || a.status === "confirmed");
  const hhmm = (d: Date) => DateTime.fromJSDate(d, { zone: Z }).toFormat("HH:mm");
  const svc = async (name: string) => {
    const db = await getDb();
    return `svc:${(await db.select().from(schema.services).where(eq(schema.services.businessId, bizId))).find((x) => x.name === name)!.id}`;
  };

  it("me and my son tomorrow at noon: the service once, both names, two appointments in a row", async () => {
    const c = await chat(SUN2, ["אפשר תור לי ולבן שלי מחר בצהריים?", { tap: await svc("תספורת") }, { tap: "time:12:00" }, "איתמר ויוסי", { tap: "ok:yes" }]);
    expect(c.replies[0][0].text).toMatch(/לשניכם/);
    expect(c.replies[1][0].text).toMatch(/מחר \(יום שני 4\/1\) בצהריים/);
    expect(c.replies[1][0].text).toMatch(/השני מיד אחריו/);
    expect(c.replies[2][0].text).toMatch(/שלך ושל הבן שלך/);
    expect(c.replies[3][0].text).toMatch(/12:00 איתמר \(תספורת\)[\s\S]*12:30 יוסי \(תספורת\)/);
    expect(c.text).toMatch(/שני התורים נקבעו/);
    const list = await active(c.wa);
    expect(list.map((a) => [a.customerName, hhmm(a.startAt), a.serviceName])).toEqual([["איתמר", "12:00", "תספורת"], ["יוסי", "12:30", "תספורת"]]);
    expect(list[0].endAt.getTime()).toBe(list[1].startAt.getTime());
  });

  it("a different service for each, said in one sentence", async () => {
    const c = await chat(SUN2, ["לי תספורת ולבן שלי צבע ביום שלישי ב-10", "דני ועומר", "כן"]);
    expect(c.replies[1][0].text).toMatch(/10:00 דני \(תספורת\)[\s\S]*10:30 עומר \(צבע\)/);
    const list = await active(c.wa);
    expect(list.map((a) => [hhmm(a.startAt), hhmm(a.endAt), a.serviceName])).toEqual([["10:00", "10:30", "תספורת"], ["10:30", "12:00", "צבע"]]);
  });

  it("one name given: asks the second one", async () => {
    const c = await chat(SUN2, ["אני ובעלי רוצים תספורת מחר ב-15", "דנה", "רון"]);
    expect(c.replies[1][0].text).toMatch(/איך קוראים לבעלך/);
    expect(c.text).toMatch(/15:00 דנה[\s\S]*15:30 רון/);
  });

  it("a returning customer is asked only for the second name", async () => {
    const first = await chat(SUN2, ["תספורת מחר ב-9", "מיכל", "כן"]);
    const c = await chat(SUN2, ["גם לי וגם לבת שלי תספורת ביום רביעי ב-11"], first.wa);
    expect(c.text).toMatch(/איך קוראים לבת שלך/);
    const d = await chat(SUN2, ["נועה"], first.wa);
    expect(d.text).toMatch(/11:00 מיכל[\s\S]*11:30 נועה/);
  });

  it("too late in the day for two in a row: says the latest start", async () => {
    const c = await chat(SUN2, ["לי ולחבר שלי תספורת ביום שישי ב-12:30"]);
    expect(c.text).toMatch(/שני תורים ברצף לוקחים שעה ואנחנו סוגרים ב-13:00, אז הכי מאוחר להתחיל ב-12:00/);
    expect(c.ids).toContain("time:12:00");
  });

  it("two in a row do not fit at that time, but with a gap they do: booked with the gap, said plainly", async () => {
    await book(SUN2, "2027-01-05", "16:00");
    const c = await chat(SUN2, ["לשנינו תספורת ביום שלישי ב-15:30", "שגיא ונטע", "כן"]);
    expect(c.replies[0][0].text).toMatch(/ב-15:30 אין לי שני תורים צמודים, אז ביום שלישי 5\/1 זה יוצא 15:30 ו-16:30/);
    expect(c.replies[1][0].text).toMatch(/לא צמודים[\s\S]*15:30 שגיא[\s\S]*16:30 נטע/);
    const list = await active(c.wa);
    expect(list.map((a) => [a.customerName, hhmm(a.startAt)])).toEqual([["שגיא", "15:30"], ["נטע", "16:30"]]);
  });

  it("no room for everyone even with a gap: says so and offers times that fit", async () => {
    await book(SUN2, "2027-01-08", "12:30");
    const c = await chat(SUN2, ["לי ולבן שלי תספורת ביום שישי ב-12"]);
    expect(c.text).toMatch(/אין לי מקום לשני תורים, גם לא עם הפסקה ביניהם/);
    expect(c.ids).not.toContain("time:12:00");
  });

  it("someone added at the name step: the time is checked again for two, with a gap if needed", async () => {
    await book(SUN2, "2027-01-06", "13:30");
    const c = await chat(SUN2, ["תספורת ביום רביעי ב-13", "אפשר גם לבן שלי?"]);
    expect(c.replies[0][0].text).toMatch(/מעולה|שם/);
    expect(c.text).toMatch(/13:00 ו-14:00/);
    expect(c.text).toMatch(/שלך ושל הבן שלך/);
  });

  it("changed their mind at the summary: only one appointment", async () => {
    const c = await chat(SUN2, ["תספורת לי ולאשתי מחר ב-10", "יואב ושירה", "רק לי בסוף", "כן"]);
    expect(c.replies[2][0].text).toMatch(/רק תור אחד/);
    expect(c.replies[2][0].text).toMatch(/👤 יואב/);
    const list = await active(c.wa);
    expect(list.length).toBe(1);
  });

  it("cancel both at once, or only one of them", async () => {
    const c = await chat(SUN2, ["לי ולבן שלי תספורת ביום חמישי ב-10", "רוני ואלון", "כן", "אני צריך לבטל תור"]);
    expect(c.titles).toContain("שני התורים ביחד");
    const ids = c.ids;
    const both = ids.find((x) => x.startsWith("both:"))!;
    const d = await chat(SUN2, [{ tap: both }], c.wa);
    expect(d.text).toMatch(/שני התורים בוטלו/);
    expect((await active(c.wa)).length).toBe(0);

    const e = await chat(SUN2, ["לי ולבן שלי תספורת ביום חמישי ב-14", "רוני ואלון", "כן", "לבטל תור"], c.wa);
    const one = e.ids.find((x) => x.startsWith("cancel:"))!;
    await chat(SUN2, [{ tap: one }], c.wa);
    const left = await active(c.wa);
    expect(left.length).toBe(1);
    expect(left[0].notes).toBe(""); // no longer "together with"
  });

  it("move both: the same two people and services, a new time", async () => {
    const c = await chat(SUN2, ["לי ולבת שלי תספורת ביום חמישי ב-11", "גלית ומאיה", "כן", "אפשר להזיז את התורים?"]);
    expect(c.text).toMatch(/איזה תור להזיז/);
    const both = c.ids.find((x) => x.startsWith("both:"))!;
    const d = await chat(SUN2, [{ tap: both }, "ביום חמישי ב-15", "כן"], c.wa);
    expect(d.replies[0][0].text).toMatch(/נזיז את שני התורים/);
    expect(d.replies[1][0].text).toMatch(/15:00 גלית[\s\S]*15:30 מאיה/);
    expect(d.text).toMatch(/התורים הועברו/);
    const list = await active(c.wa);
    expect(list.map((a) => [a.customerName, hhmm(a.startAt)])).toEqual([["גלית", "15:00"], ["מאיה", "15:30"]]);
  });

  it("a booking just for my son is one appointment", async () => {
    const c = await chat(SUN2, ["תספורת לבן שלי מחר ב-16", "עידו", "כן"]);
    expect((await active(c.wa)).length).toBe(1);
  });
});

/** Three people and more: any size up to six, back to back where the day has room, with gaps where it does not. */
describe("groups", () => {
  const WED = at("2027-01-11T08:00"); // Monday morning, a week the other scenarios never book
  const mine = async (wa: string) => {
    const db = await getDb();
    const [c] = await db.select().from(schema.contacts).where(eq(schema.contacts.waId, wa));
    return (await db.select().from(schema.appointments).where(eq(schema.appointments.contactId, c.id)).orderBy(asc(schema.appointments.startAt)))
      .filter((a) => a.status === "booked" || a.status === "confirmed");
  };
  const hhmm = (d: Date) => DateTime.fromJSDate(d, { zone: Z }).toFormat("HH:mm");
  const svc = async (name: string) => {
    const db = await getDb();
    return `svc:${(await db.select().from(schema.services).where(eq(schema.services.businessId, bizId))).find((x) => x.name === name)!.id}`;
  };

  it("for the three of us: three names, three appointments in a row", async () => {
    const c = await chat(WED, ["אפשר תור לשלושתנו מחר ב-10?", { tap: await svc("תספורת") }, "דני, יוסי ורון", "כן"]);
    expect(c.replies[0][0].text).toMatch(/לכולכם/);
    expect(c.replies[1][0].text).toMatch(/מעולה, מחר \(יום שלישי 12\/1\) ב-10:00, 10:30 ו-11:00/);
    expect(c.replies[1][0].text).toMatch(/על איזה שמות לרשום את שלושת התורים/);
    expect(c.replies[2][0].text).toMatch(/3 תורים ברצף[\s\S]*10:00 דני[\s\S]*10:30 יוסי[\s\S]*11:00 רון/);
    expect(c.text).toMatch(/שלושת התורים נקבעו/);
    expect((await mine(c.wa)).map((a) => [a.customerName, hhmm(a.startAt)])).toEqual([["דני", "10:00"], ["יוסי", "10:30"], ["רון", "11:00"]]);
  });

  it("me, my wife and my son: asks the names by who they are, and a different service for one", async () => {
    const c = await chat(WED, ["תור לי, לאשתי ולבן שלי ביום רביעי ב-12", "תספורת לכולם ולבן שלי צבע", "אבי, רותם ונדב", "מאשר"]);
    expect(c.replies[1][0].text).toMatch(/שלך, של אשתך ושל הבן שלך/);
    expect(c.replies[2][0].text).toMatch(/12:00 אבי \(תספורת\)[\s\S]*12:30 רותם \(תספורת\)[\s\S]*13:00 נדב \(צבע\)/);
    const list = await mine(c.wa);
    expect(list.map((a) => [a.customerName, a.serviceName])).toEqual([["אבי", "תספורת"], ["רותם", "תספורת"], ["נדב", "צבע"]]);
    expect(list[0].notes).toBe("ביחד עם רותם (12:30), נדב (13:00)");
  });

  it("the whole family: asks how many first", async () => {
    const c = await chat(WED, ["אפשר תור לכל המשפחה מחר בבוקר?", { tap: "n:4" }, { tap: await svc("תספורת") }]);
    expect(c.replies[0][0].text).toMatch(/לכמה אנשים לקבוע/);
    expect(c.replies[1][0].text).toMatch(/לכולכם/);
    expect(c.text).toMatch(/וכל השאר מיד אחריו/);
    expect(c.text).toMatch(/מחר \(יום שלישי 12\/1\) בבוקר/);
  });

  it("no room for three in a row that day: each option says everyone's time", async () => {
    for (const t of ["09:30", "10:30", "11:30", "12:30", "13:30", "14:30", "15:30", "16:30"]) await book(WED, "2027-01-14", t);
    const c = await chat(WED, ["לשלושתנו תספורת ביום חמישי בבוקר"]);
    expect(c.text).toMatch(/אין לי 3 תורים צמודים, אז יש הפסקה ביניהם/);
    expect(c.text).toMatch(/• 9:00, 10:00 ו-11:00/);
    const d = await chat(WED, [{ tap: "time:09:00" }, "גל, עדי ושחר", "כן"], c.wa);
    expect(d.replies[1][0].text).toMatch(/לא צמודים[\s\S]*09:00 גל[\s\S]*10:00 עדי[\s\S]*11:00 שחר/);
    expect((await mine(c.wa)).map((a) => hhmm(a.startAt))).toEqual(["09:00", "10:00", "11:00"]);
  });

  it("a whole day with no room in a row: the list says when the others come", async () => {
    for (const t of ["09:30", "10:30", "11:30", "12:30", "13:30", "14:30", "15:30", "16:30"]) await book(WED, "2027-01-21", t);
    const c = await chat(WED, ["לשלושתנו תספורת ביום חמישי 21/1"]);
    expect(c.text).toMatch(/אין לי 3 תורים צמודים, אז ליד כל שעה כתוב מתי השאר/);
    expect(c.last?.type === "list" && c.last.rows[0].description).toBe("ואחריו 10:00 ו-11:00");
  });

  it("cancel all three at once; then one of them alone, and the other two stay together", async () => {
    const c = await chat(WED, ["לי ולשני הילדים שלי תספורת ביום שני 18/1 ב-9", "מורן, אורי ויעל", "כן", "לבטל תור"]);
    expect(c.titles).toContain("שלושת התורים ביחד");
    const d = await chat(WED, [{ tap: c.ids.find((x) => x.startsWith("both:"))! }], c.wa);
    expect(d.text).toMatch(/שלושת התורים בוטלו/);
    expect((await mine(c.wa)).length).toBe(0);

    const e = await chat(WED, ["לי ולשני הילדים שלי תספורת ביום שני 18/1 ב-14", "מורן, אורי ויעל", "כן", "לבטל תור"], c.wa);
    const yael = (await mine(c.wa)).find((a) => a.customerName === "יעל")!;
    await chat(WED, [{ tap: `cancel:${yael.id}` }], c.wa);
    const left = await mine(c.wa);
    expect(left.map((a) => a.customerName)).toEqual(["מורן", "אורי"]);
    expect(left[0].notes).toBe("ביחד עם אורי (14:30)");
    const f = await chat(WED, ["לבטל תור"], c.wa);
    expect(f.titles).toContain("שני התורים ביחד");
    void e;
  });

  it("move all three: same people and services, a new time", async () => {
    const c = await chat(WED, ["תספורת לי ולשני הבנים שלי ביום שלישי 19/1 ב-10", "אלי, בן ותום", "כן", "אפשר להזיז את התורים?"]);
    const d = await chat(WED, [{ tap: c.ids.find((x) => x.startsWith("both:"))! }, "ביום שלישי 19/1 ב-15", "כן"], c.wa);
    expect(d.replies[0][0].text).toMatch(/נזיז את שלושת התורים שלכם/);
    expect(d.text).toMatch(/התורים הועברו/);
    expect((await mine(c.wa)).map((a) => [a.customerName, hhmm(a.startAt)])).toEqual([["אלי", "15:00"], ["בן", "15:30"], ["תום", "16:00"]]);
  });

  it("one less at the summary: two appointments instead of three", async () => {
    const c = await chat(WED, ["תספורת לי, לאשתי ולבן שלי ביום רביעי 20/1 ב-10", "שי, ליאת ועמית", "בלי הבן", "ליאת", "כן"]);
    expect(c.replies[2][0].text).toMatch(/בסדר, שני תורים/);
    expect((await mine(c.wa)).length).toBe(2);
  });

  it("for my two children only: their names, not mine", async () => {
    const c = await chat(WED, ["תספורת לשני הילדים שלי ביום רביעי 20/1 ב-15", "נועם ותמר", "כן"]);
    expect(c.replies[0][0].text).toMatch(/של שני הילדים שלך/);
    expect((await mine(c.wa)).map((a) => a.customerName)).toEqual(["נועם", "תמר"]);
  });

  it("more than six: a person arranges it", async () => {
    const c = await chat(WED, ["תור ל-8 אנשים מחר"]);
    expect(c.text).toMatch(/עד 6 תורים ביחד/);
    expect(c.text).toMatch(/נציג/);
  });
});
