import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { DateTime } from "luxon";
import { and, asc, eq } from "drizzle-orm";
import { getDb, schema } from "@/db";
import { processInbound } from "@/engine/engine";
import type { OutMsg } from "@/engine/types";
import { setDrivingAiFake } from "@/driving/ai";
import { fixWeekday, hebrewCalendar } from "@/lib/llm";
import { balanceOf, bookLesson, decryptId, freeSlots, hoursFor, normPhone, validIsraeliId } from "@/driving/core";
import { runDrivingJobs } from "@/driving/jobs";
import { matchByName, parseDate } from "@/driving/parse";
import { defaultDrivingSettings, type DrivingSettings } from "@/driving/settings";
import { createBusiness } from "@/lib/setup";
import type { Business } from "@/db/schema";

process.env.DEBOUNCE_MS = "0";
process.env.WABOT_FAKE_SEND = "1";
const TZ = "Asia/Jerusalem";
// Next week's Monday 10:00, so every lesson in these tests lies in the real future.
const NOW = DateTime.now().setZone(TZ).plus({ weeks: 1 }).set({ weekday: 1, hour: 10, minute: 0, second: 0, millisecond: 0 });
const D = (days: number) => NOW.plus({ days }).toISODate()!;
const INSTRUCTOR = "972501111111";
let b: Business;
let n = 0;
const phone = () => `97252${String(1000000 + ++n).slice(-7)}`;

async function biz() {
  const db = await getDb();
  const [x] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, b.id));
  return x;
}
async function setSettings(p: Partial<DrivingSettings>) {
  const db = await getDb();
  const cur = await biz();
  await db.update(schema.businesses).set({ settings: { ...cur.settings, driving: { ...defaultDrivingSettings, ...cur.settings.driving, ...p } } }).where(eq(schema.businesses.id, b.id));
}
async function send(wa: string, inb: { kind: "text" | "reply" | "media"; text: string; replyId?: string; mediaUrl?: string }, now = NOW) {
  await processInbound(b.id, wa, "", inb, now);
  return out(wa);
}
const say = (wa: string, text: string, now = NOW) => send(wa, { kind: "text", text }, now).then((o) => o.at(-1)!);
const tap = (wa: string, id: string, now = NOW) => send(wa, { kind: "reply", text: id, replyId: id }, now).then((o) => o.at(-1)!);
const pic = (wa: string, url: string) => send(wa, { kind: "media", text: "[תמונה]", mediaUrl: url }).then((o) => o.at(-1)!);
async function out(wa: string): Promise<OutMsg[]> {
  const db = await getDb();
  const [c] = await db.select().from(schema.contacts).where(and(eq(schema.contacts.businessId, b.id), eq(schema.contacts.waId, wa)));
  if (!c) return [];
  const [conv] = await db.select().from(schema.conversations).where(eq(schema.conversations.contactId, c.id));
  const rows = await db.select().from(schema.messages).where(eq(schema.messages.conversationId, conv.id)).orderBy(asc(schema.messages.createdAt));
  return rows.filter((m) => m.direction === "out").map((m) => m.payload as unknown as OutMsg);
}
const ids = (m: OutMsg) => (m.type === "list" ? m.rows.map((r) => r.id) : m.type === "buttons" ? m.buttons.map((x) => x.id) : []);
async function student(wa: string) {
  const db = await getDb();
  const [s] = await db.select().from(schema.students).where(and(eq(schema.students.businessId, b.id), eq(schema.students.phone, wa)));
  return s;
}
async function lessonsOf(wa: string) {
  const db = await getDb();
  const s = await student(wa);
  return db.select().from(schema.lessons).where(eq(schema.lessons.studentId, s.id)).orderBy(asc(schema.lessons.startAt));
}
/** A fully registered, approved student. */
async function activeStudent(first = "תלמיד", last = `מספר${n + 1}`) {
  const wa = phone();
  const db = await getDb();
  const { contactFor } = await import("@/driving/notify");
  const { contact } = await contactFor(await biz(), wa);
  await db.insert(schema.students).values({
    businessId: b.id, contactId: contact.id, phone: wa, firstName: first, lastName: last, street: "הרצל", houseNumber: "5", city: "חולון",
    gear: "auto", idStatus: "approved", sms1Status: "approved", sms2Status: "approved", status: "active", welcomedAt: new Date(), birthDate: "2005-04-10", medicalSeenAt: new Date(),
  });
  // as if they wrote to us recently, so WhatsApp's 24-hour window is open
  await db.update(schema.conversations).set({ lastInboundAt: new Date() }).where(eq(schema.conversations.contactId, contact.id));
  return wa;
}
const instructorOut = () => out(INSTRUCTOR);
const ins = (text: string) => say(INSTRUCTOR, text);

beforeAll(async () => {
  b = await createBusiness({ name: "שימי לימוד נהיגה", kind: "driving", ownerPhone: "050-1111111" });
  await setSettings({ blockHolidays: false, quietFrom: "00:00", quietTo: "00:00", quietShabbat: false });
  b = await biz();
  await ins("עזרה"); // the instructor wrote today, so his 24-hour window is open
});
beforeEach(() => setDrivingAiFake(null));

// =====================================================================================
describe("rules from past bugs", () => {
  it("weekday words: 'שלישי' is the next Tuesday, 'שלישי הבא' is next week's (the week starts on Sunday)", () => {
    const mon = DateTime.fromISO("2026-12-07T10:00", { zone: TZ });
    const cal = hebrewCalendar(mon).split("\n");
    expect(cal.find((l) => l.startsWith("2026-12-08"))).toContain('"ביום שלישי"');
    expect(cal.find((l) => l.startsWith("2026-12-15"))).toContain('"שלישי הבא"');
    expect(cal.find((l) => l.startsWith("2026-12-13"))).toContain('"ראשון הבא"');
    const sat = DateTime.fromISO("2026-12-12T10:00", { zone: TZ });
    const tue = hebrewCalendar(sat).split("\n").find((l) => l.startsWith("2026-12-15"))!;
    expect(tue).toContain('"ביום שלישי"');
    expect(tue).toContain('"שלישי הבא"');
    // the safety net corrects only a different occurrence of the same weekday
    expect(fixWeekday("2026-12-15", "תקבע לי ליום שלישי ב 5 וחצי", mon)).toBe("2026-12-08");
    expect(fixWeekday("2026-12-15", "שלישי הבא ב-5", mon)).toBe("2026-12-15");
    expect(fixWeekday("2026-12-13", "במקום חמישי אפשר ראשון ב-10?", mon)).toBe("2026-12-13");
    expect(fixWeekday("2026-12-20", "בעוד שבועיים ביום ראשון", mon)).toBe("2026-12-20");
  });
  it("phones are normalized", () => {
    expect(normPhone("050-123 4567")).toBe("972501234567");
    expect(normPhone("+972 50 123 4567")).toBe("972501234567");
  });
  it("a weekday name is always its next occurrence, never today or the past", () => {
    const mon = NOW; // Monday
    expect(parseDate("ביום שני", mon)).toBe(mon.plus({ days: 7 }).toISODate());
    expect(parseDate("ביום שלישי", mon)).toBe(D(1));
    expect(parseDate("שבוע הבא ביום שלישי", mon)).toBe(D(8));
    expect(parseDate("עוד שבועיים", mon)).toBe(D(14));
    expect(parseDate("בעוד 3 ימים", mon)).toBe(D(3));
    expect(parseDate("מחרתיים", mon)).toBe(D(2));
  });
  it("Israeli ID check digit", () => {
    expect(validIsraeliId("000000018")).toBe(true);
    expect(validIsraeliId("123456782")).toBe(true);
    expect(validIsraeliId("123456789")).toBe(false);
    expect(validIsraeliId("000000000")).toBe(false);
  });
  it("names match the same way for every command (approve and reject used to differ)", () => {
    const people = [{ firstName: "דניאל", lastName: "כהן" }, { firstName: "דנה", lastName: "לוי" }, { firstName: "משה", lastName: "דניאלי" }];
    expect(matchByName("דניאל כהנ", people)).toEqual([people[0]]);
    expect(matchByName("דניאל", people)).toEqual([people[0]]);
    expect(matchByName("כוהן", people)).toEqual([people[0]]);
    expect(matchByName("דנה", people)).toEqual([people[1]]);
    expect(matchByName("יוסי", people)).toEqual([]);
  });
  it("holidays close the day; their eve gets Friday hours; an override wins", async () => {
    await setSettings({ blockHolidays: true });
    const x = await biz();
    expect(hoursFor(x, "2026-09-12").ranges).toEqual([]); // Rosh Hashana
    expect(hoursFor(x, "2026-09-21").closedReason).toContain("כפור"); // Yom Kippur
    expect(hoursFor(x, "2026-09-20").ranges).toEqual(x.hours["5"]); // its eve (a Sunday) → Friday hours
    await setSettings({ blockHolidays: false, dayOverrides: { "2026-09-21": [["10:00", "12:00"]] } });
    expect(hoursFor(await biz(), "2026-09-21").ranges).toEqual([["10:00", "12:00"]]);
    await setSettings({ dayOverrides: {} });
  });
  it("daylight saving change days still give correct local times", async () => {
    const x = await biz();
    const day = "2026-10-25"; // Israel back to winter time
    const slots = freeSlots(x, day, 100, [], DateTime.fromISO("2026-10-20T08:00", { zone: TZ }));
    expect(slots[0]).toBe("07:00");
    expect(slots).toContain("10:20");
  });
});

// =====================================================================================
describe("registration", () => {
  const wa = phone();
  it("welcomes once and asks for the name", async () => {
    await say(wa, "היי");
    const o = await out(wa);
    expect(o[0].text).toContain("העוזר האוטומטי");
    expect(o.at(-1)!.text).toContain("איך קוראים לך");
    await say(wa, "שלום?");
    expect((await out(wa)).filter((m) => m.text.includes("העוזר האוטומטי")).length).toBe(1);
  });
  it("collects name, address (only what is missing), birth date, gear, ID and the second SMS", async () => {
    let m = await say(wa, "דני כהן");
    expect(m.text).toContain("כתובת");
    m = await say(wa, "הרצל 5");
    expect(m.text).toContain("חסר לי: עיר");
    m = await say(wa, "חולון");
    expect(m.text).toContain("תאריך הלידה");
    m = await say(wa, "10.4.2005");
    expect((await out(wa)).at(-2)!.text).toContain("10.4.2005"); // read back
    expect(m.type).toBe("buttons");
    m = await tap(wa, "gear:auto");
    expect(m.text).toContain("תעודת הזהות");
    m = await say(wa, "123456789");
    expect(m.text).toContain("לא נראה תקין");
    m = await say(wa, "123456782");
    expect(m.text).toContain("SMS");
    m = await say(wa, "עוד לא");
    expect(m.text).toContain("תחנות הצילום");
    m = await pic(wa, "https://api.kapso.ai/media/sms2");
    expect(m.text).toContain("קיבלתי את כל הפרטים");
    const s = await student(wa);
    expect(s).toMatchObject({ firstName: "דני", lastName: "כהן", street: "הרצל", houseNumber: "5", city: "חולון", gear: "auto", status: "pending_approval", idLast4: "6782" });
    expect(s.idNumberEnc).not.toContain("123456782"); // stored encrypted
    expect(decryptId(s.idNumberEnc)).toBe("123456782");
    const io = await instructorOut();
    expect(io.some((x) => x.text.includes("תלמיד חדש") && x.text.includes("אשר דני כהן"))).toBe(true);
    expect(io.filter((x) => x.type === "image").length).toBe(1);
  });
  it("a pending student cannot book yet", async () => {
    const m = await say(wa, "תקבע לי מחר ב-10");
    expect(m.text).toContain("אצל המורה לאישור");
    expect(await lessonsOf(wa)).toEqual([]);
  });
  it("the instructor approves with a typo; pictures are not kept after the decision", async () => {
    let m = await ins("אשר דני כהנ");
    expect(m.text).toContain("ראית את ה-SMS השני של דני כהן"); // he is asked about the message itself first
    expect((await student(wa)).status).toBe("pending_approval");
    m = await tap(INSTRUCTOR, ids(m)[0]);
    expect(m.text).toContain("אישרתי");
    const s = await student(wa);
    expect(s.status).toBe("active");
    expect([s.idMediaUrl, s.sms1MediaUrl, s.sms2MediaUrl]).toEqual([null, null, null]);
    expect((await out(wa)).at(-1)!.text).toContain("אושרת");
  });
  it("reject → the student sends documents again → back to approval", async () => {
    const w2 = phone();
    await say(w2, "שלום");
    await say(w2, "דניאל לוי");
    await say(w2, "ויצמן 12 רחובות");
    await say(w2, "1/2/2004");
    await tap(w2, "gear:manual");
    await say(w2, "000000018");
    await pic(w2, "https://x/s2");
    expect((await student(w2)).status).toBe("pending_approval");
    const m = await ins("דחה דניאל לוי SMS שני לא ברור");
    expect(m.text).toContain("נדחה");
    expect((await out(w2)).at(-1)!.text).toContain("SMS שני לא ברור");
    await say(w2, "000000018");
    const r = await pic(w2, "https://x/s2b");
    expect(r.text).toContain("קיבלתי את כל הפרטים");
    expect((await student(w2)).status).toBe("pending_approval");
  });
  it("AI fills several details from one free message", async () => {
    setDrivingAiFake((kind) => kind === "registration" ? { first_name: "רונית", last_name: "אברהם", street: "סוקולוב", house_number: "8", city: "הרצליה", gear: "manual", id_number: null } : null);
    const w = phone();
    await say(w, "היי");
    const m = await say(w, "אני רונית אברהם מסוקולוב 8 בהרצליה, רוצה ללמוד על ידני");
    expect(m.text).toContain("תאריך הלידה");
    expect(await student(w)).toMatchObject({ firstName: "רונית", city: "הרצליה", gear: "manual" });
  });
});

// =====================================================================================
describe("booking", () => {
  it("'תקבע לי מחר ב-10' books at once and tells the instructor", async () => {
    const wa = await activeStudent("יוסי", "מזרחי");
    const m = await say(wa, "תקבע לי מחר ב-10");
    expect(m.text).toContain("נקבע ✅");
    const [l] = await lessonsOf(wa);
    expect(DateTime.fromJSDate(l.startAt, { zone: TZ }).toFormat("yyyy-MM-dd HH:mm")).toBe(`${D(1)} 10:00`);
    expect((l.endAt.getTime() - l.startAt.getTime()) / 60000).toBe(40);
    expect(l.pricePerUnit).toBe(180);
    expect((await instructorOut()).at(-1)!.text).toContain("יוסי מזרחי");
  });
  it("a taken time offers the nearest free times that day", async () => {
    const wa = await activeStudent();
    const m = await say(wa, "תקבע לי מחר ב-10");
    expect(m.text).toContain("כבר תפוס");
    expect(ids(m)).toContain(`slot:${D(1)}:10:40`);
    expect(ids(m)).not.toContain(`slot:${D(1)}:10:00`);
    const r = await tap(wa, `slot:${D(1)}:10:40`);
    expect(r.text).toContain("נקבע");
  });
  it("'מתי פנוי?' shows free days and books nothing", async () => {
    const wa = await activeStudent();
    const m = await say(wa, "מתי אתה פנוי?");
    expect(m.type).toBe("list");
    expect(ids(m)[0]).toMatch(/^day:/);
    expect(await lessonsOf(wa)).toEqual([]);
  });
  it("context carries between messages: 'ביום שלישי' then 'ב-5' = Tuesday 17:00", async () => {
    const wa = await activeStudent();
    let m = await say(wa, "אפשר שיעור ביום שלישי?");
    expect(m.type).toBe("list");
    m = await say(wa, "ב-5");
    expect(m.text).toContain("נקבע");
    const [l] = await lessonsOf(wa);
    expect(DateTime.fromJSDate(l.startAt, { zone: TZ }).toFormat("yyyy-MM-dd HH:mm")).toBe(`${D(1)} 17:00`);
  });
  it("'בבוקר' shows only morning times without asking which range", async () => {
    const wa = await activeStudent();
    const m = await say(wa, "מחרתיים בבוקר");
    const times = ids(m).filter((x) => x.startsWith("slot:")).map((x) => x.slice(-5));
    expect(times.length).toBeGreaterThan(0);
    expect(times.every((t) => t >= "07:00" && t < "12:00")).toBe(true);
  });
  it("a double lesson takes 80 minutes", async () => {
    const wa = await activeStudent();
    await say(wa, "שיעור כפול ביום רביעי ב-14");
    const [l] = await lessonsOf(wa);
    expect(l.units).toBe(200);
    expect((l.endAt.getTime() - l.startAt.getTime()) / 60000).toBe(80);
  });
  it("lengths not allowed for students are refused politely", async () => {
    const wa = await activeStudent();
    const m = await out(wa).then(async () => say(wa, "שיעור משולש ביום חמישי ב-9"));
    const all = await out(wa);
    expect(all.some((x) => x.text.includes("ישירות מול המורה"))).toBe(true);
    expect((await lessonsOf(wa))[0].units).toBe(100);
    expect(m.text).toContain("נקבע");
  });
  it("respects lead time today (now 10:00, 3 hours minimum)", async () => {
    const wa = await activeStudent();
    const m = await say(wa, "היום");
    const times = ids(m).filter((x) => x.startsWith("slot:")).map((x) => x.slice(-5));
    expect(times[0] >= "13:00").toBe(true);
  });
  it("max lessons per day and max open lessons", async () => {
    const wa = await activeStudent();
    await say(wa, `תקבע לי ב-${NOW.plus({ days: 3 }).toFormat("d/M")} ב-8`);
    let m = await say(wa, `תקבע לי ב-${NOW.plus({ days: 3 }).toFormat("d/M")} ב-12`);
    expect(m.text).toContain("יש לך כבר שיעור");
    await say(wa, `תקבע לי ב-${NOW.plus({ days: 7 }).toFormat("d/M")} ב-8`);
    await say(wa, `תקבע לי ב-${NOW.plus({ days: 8 }).toFormat("d/M")} ב-8`);
    m = await say(wa, `תקבע לי ב-${NOW.plus({ days: 9 }).toFormat("d/M")} ב-8`);
    expect(m.text).toContain("המקסימום");
    expect((await lessonsOf(wa)).length).toBe(3);
  });
  it("Saturday is closed", async () => {
    const wa = await activeStudent();
    const m = await say(wa, "תקבע לי בשבת ב-10");
    const all = await out(wa);
    expect(all.some((x) => x.text.includes("אין שיעורים"))).toBe(true);
    expect(m.type).toBe("list");
  });
  it("buffer between lessons", async () => {
    await setSettings({ bufferMinutes: 10 });
    const x = await biz();
    const s = await student(await activeStudent());
    await bookLesson(x, { student: s, dateISO: D(10), time: "09:00", units: 100, source: "dashboard", now: NOW });
    const { slotsOn } = await import("@/driving/core");
    const slots = await slotsOn(x, D(10), 100, NOW);
    expect(slots).not.toContain("09:40");
    expect(slots).toContain("09:50");
    await setSettings({ bufferMinutes: 0 });
  });
  it("two students tapping the same slot at the same moment: only one gets it", async () => {
    const x = await biz();
    const [s1, s2] = [await student(await activeStudent()), await student(await activeStudent())];
    const r = await Promise.all([
      bookLesson(x, { student: s1, dateISO: D(11), time: "11:00", units: 100, source: "bot", now: NOW }),
      bookLesson(x, { student: s2, dateISO: D(11), time: "11:00", units: 100, source: "bot", now: NOW }),
    ]);
    expect(r.filter((y) => y.ok).length).toBe(1);
  });
  it("a price change applies only to new lessons", async () => {
    const wa = await activeStudent();
    await say(wa, `תקבע לי ב-${NOW.plus({ days: 1 }).toFormat("d/M")} ב-19`);
    const m = await ins("מחיר 200");
    expect(m.text).toContain("200");
    await say(wa, `תקבע לי ב-${NOW.plus({ days: 2 }).toFormat("d/M")} ב-19`);
    expect((await lessonsOf(wa)).map((l) => l.pricePerUnit)).toEqual([180, 200]);
    await ins("מחיר 180");
  });
});

// =====================================================================================
describe("cancelling", () => {
  it("one lesson: confirm then cancel, and the instructor hears about it", async () => {
    const wa = await activeStudent("רון", "ביטון");
    await say(wa, `תקבע לי ב-${NOW.plus({ days: 2 }).toFormat("d/M")} ב-16`);
    let m = await say(wa, "אני צריך לבטל את השיעור");
    expect(m.type).toBe("buttons");
    m = await tap(wa, ids(m)[0]);
    expect(m.text).toContain("בוטל");
    expect((await lessonsOf(wa))[0].status).toBe("cancelled");
    expect((await instructorOut()).at(-1)!.text).toContain("רון ביטון");
  });
  it("several lessons: the student picks which", async () => {
    const wa = await activeStudent();
    await say(wa, `תקבע לי ב-${NOW.plus({ days: 2 }).toFormat("d/M")} ב-18`);
    await say(wa, `תקבע לי ב-${NOW.plus({ days: 3 }).toFormat("d/M")} ב-18`);
    const m = await say(wa, "לבטל");
    expect(m.type).toBe("list");
    expect(ids(m).length).toBe(3);
  });
  it("less than 4 hours before: refused and sent to the instructor", async () => {
    const x = await biz();
    const wa = await activeStudent("עדי", "פרץ");
    const s = await student(wa);
    const soon = DateTime.now().setZone(TZ).plus({ hours: 2 });
    await bookLesson(x, { student: s, dateISO: soon.toISODate()!, time: soon.toFormat("HH:mm"), units: 100, source: "instructor", ignoreHours: true });
    let m = await say(wa, "לבטל", DateTime.now().setZone(TZ));
    if (m.type === "buttons") m = await tap(wa, ids(m)[0], DateTime.now().setZone(TZ));
    expect(m.text).toContain("פחות מ-4 שעות");
    expect((await lessonsOf(wa))[0].status).toBe("booked");
    expect((await instructorOut()).at(-1)!.text).toContain("עדי פרץ");
  });
});

// =====================================================================================
describe("money", () => {
  let wa = "";
  it("balance = given lessons × their price − payments, recomputed from records", async () => {
    wa = await activeStudent("מיכל", "גבאי");
    const db = await getDb();
    const s = await student(wa);
    const past = DateTime.now().setZone(TZ).minus({ days: 2 }).set({ hour: 10, minute: 0 });
    for (const [i, units] of [[0, 100], [1, 200]] as const) {
      const st = past.plus({ days: i });
      await db.insert(schema.lessons).values({ businessId: b.id, studentId: s.id, startAt: st.toJSDate(), endAt: st.plus({ minutes: units * 0.4 }).toJSDate(), units, pricePerUnit: 180, source: "dashboard" });
    }
    const bal = await balanceOf(s.id);
    expect(bal).toMatchObject({ charged: 540, paid: 0, balance: 540, units: 3, lessons: 2 });
    const m = await say(wa, "כמה אני חייב?");
    expect(m.text).toContain("540");
  });
  it("the instructor records a payment by WhatsApp with a fuzzy name; the student gets a receipt message", async () => {
    const m = await ins("קיבלתי 360 ממיכל ביט");
    expect(m.text).toContain("360");
    expect(m.text).toContain("מיכל גבאי");
    const s = await student(wa);
    expect((await balanceOf(s.id)).balance).toBe(180);
    expect((await out(wa)).at(-1)!.text).toContain("קיבלנו תשלום של 360");
    const db = await getDb();
    const [p] = await db.select().from(schema.payments).where(eq(schema.payments.studentId, s.id));
    expect(p.method).toBe("ביט");
  });
  it("'מי חייב' and 'הכנסות'", async () => {
    let m = await ins("מי חייב");
    expect(m.text).toContain("מיכל גבאי: 180");
    m = await ins("הכנסות");
    expect(m.text).toContain("360");
  });
  it("no-show: the instructor decides the charge", async () => {
    const db = await getDb();
    const s = await student(wa);
    const st = DateTime.now().setZone(TZ).minus({ hours: 3 });
    await db.insert(schema.lessons).values({ businessId: b.id, studentId: s.id, startAt: st.toJSDate(), endAt: st.plus({ minutes: 40 }).toJSDate(), units: 100, pricePerUnit: 180, source: "bot" });
    const m = await ins("מיכל לא הגיעה");
    expect(m.type).toBe("buttons");
    const r = await tap(INSTRUCTOR, ids(m)[1]); // half
    expect(r.text).toContain("90");
    expect((await balanceOf(s.id)).balance).toBe(270);
  });
  it("lesson count toward the test includes lessons with a previous instructor", async () => {
    const db = await getDb();
    const s = await student(wa);
    await db.update(schema.students).set({ priorLessons: 10 }).where(eq(schema.students.id, s.id));
    // lessons he hasn't confirmed are mentioned and not counted
    expect((await say(wa, "כמה שיעורים עשיתי?")).text).toMatch(/נספרו לך 10 [\s\S]*מחכים לאישור/);
    await db.update(schema.lessons).set({ confirmedAt: new Date() }).where(eq(schema.lessons.studentId, s.id));
    const m = await say(wa, "כמה שיעורים עשיתי?");
    expect(m.text).toContain("13");
    expect(m.text).toContain("נשארו 15");
  });
});

// =====================================================================================
describe("instructor commands", () => {
  it("schedule for tomorrow and the week", async () => {
    let m = await ins("מחר");
    expect(m.text).toContain("יוסי מזרחי");
    m = await ins("השבוע");
    expect(m.text).toContain("10:00");
  });
  it("block hours and a day off remove those times from students", async () => {
    let m = await ins(`תחסום ${NOW.plus({ days: 8 }).toFormat("d/M")} 14-16`);
    expect(m.text).toContain("חסמתי");
    const x = await biz();
    const { slotsOn } = await import("@/driving/core");
    const slots = await slotsOn(x, D(8), 100, NOW);
    expect(slots).not.toContain("14:00");
    expect(slots).not.toContain("15:20");
    expect(slots).toContain("16:00");
    m = await ins(`יום חופש ${NOW.plus({ days: 9 }).toFormat("d/M")}`);
    expect(await slotsOn(x, D(9), 100, NOW)).toEqual([]);
    m = await ins(`בטל חסימה ${NOW.plus({ days: 9 }).toFormat("d/M")}`);
    expect((await slotsOn(x, D(9), 100, NOW)).length).toBeGreaterThan(0);
  });
  it("books and cancels for a student, who is told each time", async () => {
    const wa = await activeStudent("שירה", "אלון");
    let m = await ins(`תקבע לשירה ${NOW.plus({ days: 6 }).toFormat("d/M")} ב-19 כפול`);
    expect(m.text).toContain("נקבע");
    expect((await lessonsOf(wa))[0].units).toBe(200);
    expect((await out(wa)).at(-1)!.text).toContain("המורה קבע לך");
    m = await ins(`בטל לשירה ${NOW.plus({ days: 6 }).toFormat("d/M")}`);
    expect(m.text).toContain("ביטלתי");
    expect((await out(wa)).at(-1)!.text).toContain("המורה ביטל");
  });
  it("ambiguous names ask which student", async () => {
    await activeStudent("אבי", "כהן");
    await activeStudent("אבי", "לוי");
    const m = await ins("תלמיד אבי");
    expect(m.type).toBe("list");
    const r = await tap(INSTRUCTOR, ids(m)[0]);
    expect(r.text).toContain("📋 אבי");
  });
  it("messages one student and broadcasts after confirmation", async () => {
    const wa = await activeStudent("נועה", "שגב");
    let m = await ins("שלח לנועה: מחר אני מגיע ב-8 במקום 9");
    expect(m.text).toContain("נשלח");
    expect((await out(wa)).at(-1)!.text).toContain("מחר אני מגיע ב-8");
    m = await ins("שלח לכולם: אני במילואים עד ה-15");
    expect(m.type).toBe("buttons");
    m = await tap(INSTRUCTOR, ids(m)[0]);
    expect(m.text).toMatch(/נשלח ל-\d+/);
    expect((await out(wa)).at(-1)!.text).toContain("במילואים");
  });
  it("pause stops answers to students but not to the instructor", async () => {
    const wa = await activeStudent();
    await ins("עצור בוט");
    const before = (await out(wa)).length;
    await say(wa, "היי");
    expect((await out(wa)).length).toBe(before);
    const m = await ins("הפעל בוט");
    expect(m.text).toContain("חזר");
  });
  it("passed test, unknown command, AI fallback for free wording", async () => {
    await activeStudent("גל", "רוזן");
    let m = await ins("גל עבר טסט");
    expect(m.type).toBe("buttons"); // congratulating the wrong student can't be taken back quietly: always asked
    m = await tap(INSTRUCTOR, ids(m)[0]);
    expect(m.text).toContain("הטסט סומן כעבר");
    m = await ins("בלה בלה");
    expect(m.text).toContain("הפקודות שלי");
    setDrivingAiFake((kind) => kind === "instructor_command" ? { command: "payment", student: "שירה", amount: 250, method: "מזומן", date: null, time: null, time_to: null, units: null, text: null } : null);
    m = await ins("שירה הביאה לי מאתיים חמישים במזומן");
    expect(m.text).toContain("250");
  });
});

// =====================================================================================
describe("free language through the AI (fake model)", () => {
  const mustBook = async (wa: string, dateISO: string, time: string) => {
    const r = await bookLesson(await biz(), { student: await student(wa), dateISO, time, units: 100, source: "bot", now: NOW });
    if (!r.ok) throw new Error(`test setup: ${dateISO} ${time} ${r.reason}`);
  };
  const si = (x: Record<string, unknown>) => (kind: string) => kind === "student_intent"
    ? { intent: "other", date: null, time: null, after: null, before: null, day_part: null, units: null, lesson_date: null, reply: null, ...x } : null;

  it("moving a lesson to a new day and time is one step, atomic, and the instructor hears about it", async () => {
    const wa = await activeStudent("מיכל", "גבאי");
    await mustBook(wa, D(8), "18:40");
    setDrivingAiFake(si({ intent: "reschedule", lesson_date: D(8), date: D(9), time: "18:20" }));
    const m = await say(wa, "אפשר להזיז את השיעור של מחר לרביעי ב-11?");
    expect(m.text).toContain("הזזתי");
    const ls = await lessonsOf(wa);
    expect(ls.map((l) => l.status)).toEqual(["cancelled", "booked"]);
    expect(DateTime.fromJSDate(ls[1].startAt, { zone: TZ }).toFormat("yyyy-MM-dd HH:mm")).toBe(`${D(9)} 18:20`);
    expect((await instructorOut()).at(-1)!.text).toContain("הוזז");
  });

  it("moving without a time offers that day's free times, and the lesson's own time counts as free", async () => {
    const wa = await activeStudent("עדי", "פרץ");
    await mustBook(wa, D(10), "18:00");
    setDrivingAiFake(si({ intent: "reschedule", lesson_date: D(10), date: D(10) }));
    const m = await say(wa, "אפשר להזיז את השיעור של חמישי לשעה אחרת באותו יום?");
    expect(m.type).toBe("list");
    expect(m.text).toContain("יוזז");
    expect(ids(m).length).toBeGreaterThan(1);
    setDrivingAiFake(null);
    const done = await tap(wa, `slot:${D(10)}:18:20`);
    expect(done.text).toContain("הזזתי");
    expect((await lessonsOf(wa)).filter((l) => l.status === "booked")).toHaveLength(1);
  });

  it("'never mind' ends what was in progress, small talk gets a natural answer", async () => {
    const wa = await activeStudent("נועה", "רז");
    setDrivingAiFake(si({ intent: "availability" }));
    await say(wa, "מתי אתה פנוי?");
    expect((await student(wa)).flow?.flow).toBe("booking");
    setDrivingAiFake(si({ intent: "decline", reply: "אין בעיה, כשתרצי רק תכתבי 🙂" }));
    let m = await say(wa, "עזוב לא משנה");
    expect(m.text).toContain("כשתרצי");
    expect((await student(wa)).flow).toBeNull();
    setDrivingAiFake(si({ intent: "smalltalk", reply: "היי נועה! הכל טוב 🙂 איך אפשר לעזור?" }));
    m = await say(wa, "היי מה קורה");
    expect(m.text).toContain("איך אפשר לעזור");
  });

  it("cancelling 'tomorrow's lesson' goes straight to that lesson when there are several", async () => {
    const wa = await activeStudent("רון", "שגיא");
    await mustBook(wa, D(8), "19:20");
    await mustBook(wa, D(10), "19:20");
    setDrivingAiFake(si({ intent: "cancel", lesson_date: D(10) }));
    const m = await say(wa, "תבטל לי את חמישי");
    expect(m.type).toBe("buttons");
    const target = (await lessonsOf(wa))[1];
    expect(ids(m)).toContain(`cancel:${target.id}`);
  });

  it("a question in the middle of registration is answered, then the same detail is asked again", async () => {
    const w = phone();
    await say(w, "היי");
    await say(w, "גל ברק");
    await say(w, "הרצל 5 חולון");
    await say(w, "10.4.2005");
    await tap(w, "gear:auto");
    setDrivingAiFake((kind) => kind === "registration"
      ? { first_name: null, last_name: null, street: null, house_number: null, city: null, gear: null, id_number: null, kind: "question", reply: "ת״ז נדרשת רק לרישום במשרד התחבורה." } : null);
    const all = await send(w, { kind: "text", text: "למה צריך ת״ז?" });
    expect(all.at(-2)!.text).toContain("משרד התחבורה");
    expect(all.at(-1)!.text).toContain("תעודת הזהות");
  });

  it("a malformed AI answer falls back to the rules", async () => {
    const wa = await activeStudent("שקד", "לב");
    setDrivingAiFake(() => ({ intent: "fly_to_the_moon" }));
    const m = await say(wa, "כמה אני חייב?");
    expect(m.text).toMatch(/חוב|יתרה/);
  });

  it("an instructor command understood by the AI is confirmed before anything changes", async () => {
    const wa = await activeStudent("ליה", "מור");
    const s = await student(wa);
    const db = await getDb();
    const paid = async () => (await db.select().from(schema.payments).where(eq(schema.payments.studentId, s.id))).length;
    setDrivingAiFake((kind) => kind === "instructor_command" ? { command: "payment", student: "ליה מור", amount: 300, method: "ביט", date: null, time: null, time_to: null, units: null, text: null, reply: null } : null);
    let m = await ins("ליה העבירה לי שלוש מאות בביט");
    expect(m.text).toContain("הבנתי נכון");
    expect(await paid()).toBe(0);
    m = await ins("לא");
    expect(m.text).toContain("לא עשיתי כלום");
    expect(await paid()).toBe(0);
    await ins("ליה העבירה לי שלוש מאות בביט");
    setDrivingAiFake(null);
    m = await ins("כן");
    expect(m.text).toContain("נרשם");
    expect(await paid()).toBe(1);
  });
});

// =====================================================================================
describe("scheduled jobs", () => {
  it("lesson reminder: sent once, with confirm/cancel buttons", async () => {
    const x = await biz();
    const wa = await activeStudent("ליאור", "חן");
    const t = DateTime.now().setZone(TZ).plus({ hours: 20 });
    await bookLesson(x, { student: await student(wa), dateISO: t.toISODate()!, time: t.toFormat("HH:mm"), units: 100, source: "instructor", ignoreHours: true });
    const night = DateTime.now().setZone(TZ).set({ hour: 12 }).toJSDate();
    await runDrivingJobs(night.getTime() > Date.now() ? new Date() : new Date());
    const m = (await out(wa)).at(-1)!;
    expect(m.type).toBe("buttons");
    expect(m.text).toContain("תזכורת");
    const count = (await out(wa)).length;
    await runDrivingJobs();
    expect((await out(wa)).length).toBe(count);
  });
  it("payment reminder: only after the debt is old enough, and not twice in a week", async () => {
    const wa = await activeStudent("תום", "אורן");
    const db = await getDb();
    const s = await student(wa);
    const st = DateTime.now().setZone(TZ).minus({ days: 9 });
    await db.insert(schema.lessons).values({ businessId: b.id, studentId: s.id, startAt: st.toJSDate(), endAt: st.plus({ minutes: 40 }).toJSDate(), units: 100, pricePerUnit: 180, source: "bot" });
    const early = (await out(wa)).length;
    await runDrivingJobs(DateTime.now().setZone(TZ).plus({ days: 1 }).set({ hour: 11 }).toJSDate());
    expect((await out(wa)).length).toBe(early); // not confirmed by the instructor: nobody is chased for it
    await db.update(schema.lessons).set({ confirmedAt: new Date() }).where(eq(schema.lessons.studentId, s.id));
    const noon = DateTime.now().setZone(TZ).plus({ days: 1 }).set({ hour: 12 }).toJSDate();
    await runDrivingJobs(noon);
    expect((await out(wa)).at(-1)!.text).toContain("180");
    const count = (await out(wa)).length;
    await runDrivingJobs(new Date(noon.getTime() + 3600_000));
    expect((await out(wa)).length).toBe(count);
  });
  it("daily summary goes to the instructor once a day", async () => {
    // A day no other test touches (other tests may run jobs "now", which can be after 20:00).
    let evening = DateTime.now().setZone(TZ).plus({ days: 4 }).set({ hour: 20, minute: 30 });
    if (evening.weekday === 6) evening = evening.plus({ days: 1 });
    const sums = async () => (await instructorOut()).filter((m) => /^מחר/.test(m.text)).length;
    const before = await sums();
    await runDrivingJobs(evening.toJSDate());
    await runDrivingJobs(evening.plus({ minutes: 10 }).toJSDate());
    expect((await sums()) - before).toBe(1);
  });
});

// =====================================================================================
describe("robustness", () => {
  it("non-text messages from an active student get a polite answer", async () => {
    const wa = await activeStudent();
    const m = await pic(wa, "https://x/meme");
    expect(m.text.length).toBeGreaterThan(0);
  });
  it("an internal error still answers the student and alerts the instructor", async () => {
    const wa = await activeStudent("שגיא", "טל");
    setDrivingAiFake(() => { throw new Error("boom"); });
    const m = await say(wa, "משהו מוזר שדורש AI ביום שלישי");
    expect(m.text).toContain("משהו השתבש");
    expect((await instructorOut()).at(-1)!.text).toContain("תקלה");
  });
  it("several quick messages get a single answer", async () => {
    process.env.DEBOUNCE_MS = "300";
    const wa = await activeStudent();
    await Promise.all([
      processInbound(b.id, wa, "", { kind: "text", text: "היי", waMessageId: `w-${wa}-1` }, NOW),
      new Promise((r) => setTimeout(r, 50)).then(() => processInbound(b.id, wa, "", { kind: "text", text: "תקבע לי מחר ב-12", waMessageId: `w-${wa}-2` }, NOW)),
    ]);
    process.env.DEBOUNCE_MS = "0";
process.env.WABOT_FAKE_SEND = "1";
    const o = await out(wa);
    expect(o.length).toBe(1);
    expect(o[0].text).toContain("נקבע");
  });
});
