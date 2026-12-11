import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { DateTime } from "luxon";
import { asc, desc, eq } from "drizzle-orm";
import { getDb, schema } from "@/db";
import { processInbound } from "@/engine/engine";
import { setAiOverride } from "@/engine/ai";
import { createBusiness } from "@/lib/setup";
import { matchService, parsePart, readWish } from "@/engine/understand";
import type { Service } from "@/db/schema";
import type { OutMsg } from "@/engine/types";

/**
 * The booking bot should talk like a receptionist: understand free text in context, never ask again for what it
 * already knows, and offer two or three concrete times in one short sentence.
 * Thursday 2026-12-03 13:30 in Israel (the day of the real test chat). Sun–Thu 09:00–17:00, Fri 09:00–13:00.
 */
const NOW = DateTime.fromISO("2026-12-03T13:30", { zone: "Asia/Jerusalem" });
let bizId = "";
let n = 0;
const newUser = () => `sim-r${++n}`;

async function say(wa: string, text: string, now = NOW) {
  await processInbound(bizId, wa, "", { kind: "text", text }, now);
  return last(wa);
}
async function tap(wa: string, replyId: string, now = NOW) {
  await processInbound(bizId, wa, "", { kind: "reply", text: replyId, replyId }, now);
  return last(wa);
}
async function outbox(wa: string) {
  const db = await getDb();
  const [c] = await db.select().from(schema.contacts).where(eq(schema.contacts.waId, wa));
  const [conv] = await db.select().from(schema.conversations).where(eq(schema.conversations.contactId, c.id));
  const rows = await db.select().from(schema.messages).where(eq(schema.messages.conversationId, conv.id)).orderBy(asc(schema.messages.createdAt));
  return rows.filter((m) => m.direction === "out").map((m) => m.payload as unknown as OutMsg);
}
const last = async (wa: string) => (await outbox(wa)).at(-1)!;
const rows = (m: OutMsg) => (m.type === "list" ? m.rows.map((r) => r.id) : m.type === "buttons" ? m.buttons.map((b) => b.id) : []);
const svcId = async (name: string) => {
  const db = await getDb();
  return (await db.select().from(schema.services).where(eq(schema.services.businessId, bizId))).find((s) => s.name === name)!.id;
};
async function lastAppt() {
  const db = await getDb();
  const [a] = await db.select().from(schema.appointments).where(eq(schema.appointments.businessId, bizId)).orderBy(desc(schema.appointments.createdAt)).limit(1);
  return a;
}
const local = (d: Date) => DateTime.fromJSDate(d, { zone: "Asia/Jerusalem" }).toFormat("yyyy-MM-dd HH:mm");

beforeAll(async () => {
  const b = await createBusiness({
    name: "מספרת הדגמה", address: "הרצל 10",
    services: [{ name: "תספורת", durationMin: 30, price: 80 }, { name: "תספורת + זקן", durationMin: 45, price: 110 }, { name: "צבע", durationMin: 90, price: 250 }],
  });
  bizId = b.id;
});
afterEach(async () => {
  setAiOverride(null);
  // SHOW_CHAT=1 prints each test's last conversation, to read the bot's wording
  if (process.env.SHOW_CHAT && n) for (const x of await outbox(`sim-r${n}`)) console.log(`--- ${x.type}${x.type === "buttons" ? ` [${x.buttons.map((b) => b.title).join(" | ")}]` : ""}\n${x.text}`);
});

describe("static understanding", () => {
  const svcs = [
    { id: "a", name: "תספורת" }, { id: "b", name: "תספורת + זקן" }, { id: "c", name: "צבע" },
  ] as Service[];
  it("finds the service a sentence names", () => {
    expect(matchService("אני רוצה כזה תספורת יפה וכמה היא עולה?", svcs)?.id).toBe("a");
    expect(matchService("תספורת פשוט", svcs)?.id).toBe("a");
    expect(matchService("תספורת וזקן בבקשה", svcs)?.id).toBe("b");
    expect(matchService("בא לי לצבע", svcs)?.id).toBe("c");
    expect(matchService("מתי אתם פתוחים", svcs)).toBeNull();
  });
  it("reads parts of the day, 'soonest' and times", () => {
    expect(parsePart("כזה בצהריים נראלי")).toBe("noon");
    expect(parsePart("אחרי הצהריים")).toBe("afternoon");
    expect(parsePart("בוקר טוב")).toBeNull();
    expect(readWish("הכי קרוב שאפשר", svcs, NOW)).toMatchObject({ soon: true });
    expect(readWish("מחר ב-10", svcs, NOW)).toMatchObject({ date: "2026-12-04", time: "10:00" });
    expect(readWish("1", svcs, NOW)).toEqual({}); // a bare number is not a time where a day is asked
    expect(readWish("12", svcs, NOW, true)).toMatchObject({ time: "12:00" });
    expect(readWish("משהו יותר מאוחר", svcs, NOW, true)).toMatchObject({ later: true });
  });
});

describe("the conversation from the screenshot", () => {
  it("never asks again for the service, understands 'soonest' and 'noon', and offers real times", async () => {
    const w = newUser();
    await say(w, "Hello");
    let m = await say(w, "לקבוע תור");
    expect(m.type).toBe("list"); // which service?
    expect(rows(m)[0]).toMatch(/^svc:/);

    // the service and a price question in one sentence: answered, and the bot moves on to the day
    m = await say(w, "אני רוצה כזה תספורת יפה וכמה היא עולה?");
    expect(m.text).toContain("80 ₪");
    expect(m.text).toContain("מתי נוח לך");
    expect(rows(m)[0]).toMatch(/^day:/);
    expect((await outbox(w)).filter((x) => x.text.includes("לאיזה שירות")).length).toBe(1); // asked once only

    // "as soon as possible": the nearest slots, said in a sentence, as buttons
    m = await say(w, "הכי קרוב שאפשר");
    expect(m.type).toBe("buttons");
    expect(m.text).toContain("הכי קרוב");
    expect(m.text).toContain("14:30"); // now 13:30 + one hour lead time
    expect(rows(m)).toEqual(["time:14:30", "time:15:00", "time:15:30"]);

    // "around noon I think": a different answer, with noon times. Today only 14:30 is left at noon, so tomorrow's too.
    m = await say(w, "כזה בצהריים נראלי");
    expect(m.type).toBe("buttons");
    expect(m.text).toContain("בצהריים");
    expect(rows(m)).toEqual(["slot:2026-12-03:14:30", "slot:2026-12-04:12:00", "slot:2026-12-04:12:30"]);
    expect(m.type === "buttons" && m.buttons.map((b) => b.title)).toEqual(["היום 14:30", "מחר 12:00", "מחר 12:30"]);

    m = await tap(w, "slot:2026-12-04:12:30");
    expect(m.text).toContain("על איזה שם");
    m = await say(w, "איתמר");
    expect(m.text).toContain("12:30");
    m = await say(w, "יאללה");
    expect(m.text).toContain("התור נקבע");
    const a = await lastAppt();
    expect(a.serviceName).toBe("תספורת");
    expect(local(a.startAt)).toBe("2026-12-04 12:30");
  });
});

describe("talking like a receptionist", () => {
  it("one opening sentence with service, day and part of the day goes straight to times", async () => {
    const w = newUser();
    const m = await say(w, "אפשר תספורת וזקן ביום ראשון בצהריים?");
    expect(m.type).toBe("buttons");
    expect(m.text).toContain("ראשון");
    expect(m.text).toContain("בצהריים");
    expect(rows(m)).toEqual(["time:12:00", "time:12:30", "time:13:00"]);
  });

  it("a taken time gets the closest free ones, not a repeated menu", async () => {
    const w = newUser();
    await say(w, "תספורת ביום ראשון ב-12:30");
    await say(w, "דני");
    await say(w, "כן");
    const w2 = newUser();
    const m = await say(w2, "תספורת ביום ראשון ב-12:30");
    expect(m.text).toContain("12:30");
    expect(m.text).toContain("תפוס");
    expect(rows(m)).toContain("time:12:00");
    expect(rows(m)).toContain("time:13:00");
    expect(rows(m)).not.toContain("time:12:30");
  });

  it("'later', 'and tomorrow?', 'more times' and a change of service all work while times are offered", async () => {
    const w = newUser();
    let m = await say(w, "צבע ביום שני בבוקר");
    expect(rows(m)).toEqual(["time:09:00", "time:09:30", "time:10:00"]);
    m = await say(w, "משהו יותר מאוחר");
    expect(rows(m)).toEqual(["time:10:30", "time:11:00", "time:11:30"]);
    m = await say(w, "ומה עם יום שלישי?");
    expect(m.text).toContain("שלישי");
    expect(m.type).toBe("list"); // "later than what you saw" was about Monday: Tuesday shows the whole day
    expect(rows(m)[0]).toBe("time:09:00");
    m = await say(w, "בעצם רק תספורת");
    expect(m.text).toContain("בסדר, תספורת");
    const db = await getDb();
    const [c] = await db.select().from(schema.contacts).where(eq(schema.contacts.waId, w));
    const [conv] = await db.select().from(schema.conversations).where(eq(schema.conversations.contactId, c.id));
    expect(conv.state?.vars.serviceId).toBe(await svcId("תספורת"));
    m = await say(w, "ב-16:30"); // 16:30 fits a 30 minute haircut, not a 90 minute color
    expect(m.text).toContain("על איזה שם");
    // a change of mind where the name is asked is not taken as a name
    m = await say(w, "רגע אפשר בעצם ב-11?");
    expect(m.text).toContain("11:00");
    expect(m.text).toContain("על איזה שם");
    m = await say(w, "שירה");
    expect(m.text).toContain("11:00");
    expect(m.text).toContain("שירה");
  });

  it("a price question while choosing a service lists the prices and asks again in the same message", async () => {
    const w = newUser();
    await say(w, "היי");
    await tap(w, "book");
    const m = await say(w, "כמה זה עולה?");
    expect(m.type).toBe("list");
    expect(m.text).toContain("תספורת 80 ₪");
    expect(m.text).toContain("צבע 250 ₪");
  });

  it("a new time at the summary changes it without asking the name again", async () => {
    const w = newUser();
    await say(w, "תספורת ביום ראשון ב-10");
    let m = await say(w, "נועה");
    expect(m.text).toContain("10:00");
    m = await say(w, "אפשר ב-11 במקום?");
    expect(m.type).toBe("buttons");
    expect(m.text).toContain("11:00");
    expect(m.text).toContain("נועה");
  });

  it("the AI fills what the static reading misses (and its hints are still checked)", async () => {
    const w = newUser();
    await say(w, "תספורת ביום ראשון");
    setAiOverride(async () => ({ intent: "book", part: "afternoon" }));
    let m = await say(w, "משהו אחרי העבודה שלי");
    expect(m.type).toBe("buttons");
    expect(rows(m)[0]).toBe("time:14:00");
    // a question in the middle is answered and the same question comes back in one message
    setAiOverride(async () => ({ intent: "question", answer: "יש חניה חינם מאחורי הבניין." }));
    m = await say(w, "יש חניה?");
    expect(m.text).toContain("חניה חינם");
    expect(m.type).toBe("buttons");
    expect((await outbox(w)).at(-2)!.text).not.toContain("חניה");
  });

  it("the driving-school style 'soonest' for a service with a long duration still fits the day", async () => {
    const w = newUser();
    const m = await say(w, "מתי הכי מוקדם שאפשר לצבע?");
    expect(m.type).toBe("buttons");
    // 13:30 now + 60 min lead → 14:30; a 90 minute color must end by 17:00
    expect(rows(m)).toEqual(["time:14:30", "time:15:00", "time:15:30"]);
  });
});
