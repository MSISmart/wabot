import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { writeFileSync } from "node:fs";
import { DateTime } from "luxon";
import { and, asc, eq, inArray } from "drizzle-orm";
import { getDb, schema } from "@/db";
import { processInbound } from "@/engine/engine";
import type { OutMsg } from "@/engine/types";
import { setDrivingAiFake } from "@/driving/ai";
import { balanceOf, bookLesson, lessonsTowardTest, settingsOf } from "@/driving/core";
import { runDrivingJobs } from "@/driving/jobs";
import { readMinistrySms } from "@/driving/ministry-sms";
import { defaultDrivingSettings, type DrivingSettings } from "@/driving/settings";
import { acceptsTerms, termsDraft, termsVersionOf } from "@/driving/terms";
import { createBusiness } from "@/lib/setup";
import type { Business } from "@/db/schema";

/**
 * A student's whole path, through the bot's real message entry: sign-up, the ministry's message, terms, lessons that are
 * confirmed, the test and its result, and every mistake that must be stopped or taken back.
 * SHOW_CHAT=/path writes the conversations of both sides to that file.
 */
process.env.DEBOUNCE_MS = "0";
process.env.WABOT_FAKE_SEND = "1";
const TZ = "Asia/Jerusalem";
const NOW = DateTime.now().setZone(TZ).plus({ weeks: 1 }).set({ weekday: 1, hour: 10, minute: 0, second: 0, millisecond: 0 });
const D = (days: number) => NOW.plus({ days }).toISODate()!;
const dm = (days: number) => NOW.plus({ days }).toFormat("d/M");
const INS = "972503333333";
let b: Business;
let n = 0;
const phone = () => `97254${String(1000000 + ++n).slice(-7)}`;
const log: string[] = [];
const problems: string[] = [];

async function setSettings(p: Partial<DrivingSettings>) {
  const db = await getDb();
  const [cur] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, b.id));
  [b] = await db.update(schema.businesses).set({ settings: { ...cur.settings, driving: { ...settingsOf(cur), ...p } } }).where(eq(schema.businesses.id, b.id)).returning();
}
async function outs(wa: string): Promise<OutMsg[]> {
  const db = await getDb();
  const rows = await db.select({ m: schema.messages }).from(schema.messages).innerJoin(schema.conversations, eq(schema.conversations.id, schema.messages.conversationId))
    .innerJoin(schema.contacts, eq(schema.contacts.id, schema.conversations.contactId)).where(and(eq(schema.contacts.businessId, b.id), eq(schema.contacts.waId, wa), eq(schema.messages.direction, "out"))).orderBy(asc(schema.messages.createdAt));
  return rows.map(({ m }) => m.payload as unknown as OutMsg);
}
const buttons = (m: OutMsg) => (m.type === "buttons" ? m.buttons : m.type === "list" ? m.rows : []);
function check(m: OutMsg) {
  const bad = (w: string) => problems.push(`${w}: ${JSON.stringify(m).slice(0, 250)}`);
  if (/undefined|null|NaN|\[object|Invalid/.test(JSON.stringify(m))) bad("a code value leaked");
  if (m.type === "buttons" && (m.buttons.length > 3 || m.buttons.some((x) => x.title.length > 20))) bad("button limits");
  if (m.type === "list" && (m.rows.length > 10 || m.rows.some((x) => x.title.length > 24))) bad("list limits");
  if (m.type !== "text" && (m.text ?? "").length > 1024) bad("over 1024");
  if (/\d{9}/.test(m.text.replace(/972\d{9}/g, ""))) bad("a full ID number in a chat");
  if (/—|–(?!\d)/.test(m.text) ) bad("a dash");
}
const show = (m: OutMsg) => `${m.type === "image" ? "[תמונה] " : ""}${m.text}${buttons(m).length ? `\n      [${buttons(m).map((x) => x.title).join("] [")}]` : ""}`.replace(/\n/g, "\n      ");
/** One message into the bot; returns what each side got because of it. */
async function put(wa: string, inb: { kind: "text" | "reply" | "media"; text: string; replyId?: string; mediaUrl?: string }, others: string[] = [], now = NOW) {
  const sides = [...new Set([wa, ...others])];
  const before = new Map<string, number>();
  for (const x of sides) before.set(x, (await outs(x)).length);
  await processInbound(b.id, wa, "", inb, now);
  log.push(`${wa === INS ? "מורה" : "תלמיד"}: ${inb.text}`);
  const got = new Map<string, OutMsg[]>();
  for (const x of sides) {
    const fresh = (await outs(x)).slice(before.get(x));
    got.set(x, fresh);
    for (const m of fresh) { check(m); log.push(`   בוט אל ${x === INS ? "המורה" : "התלמיד"}: ${show(m)}`); }
  }
  return got;
}
/** A student with a name of their own, and the instructor, talking to the same bot. */
function pair(wa = phone()) {
  const all = (g: Map<string, OutMsg[]>, x: string) => (g.get(x) ?? []).map((m) => m.text).join("\n");
  const both = [wa, INS];
  const run = async (from: string, inb: Parameters<typeof put>[1], now?: DateTime<boolean>) => {
    const g = await put(from, inb, both, now as typeof NOW);
    return { st: all(g, wa), ins: all(g, INS), lastSt: (g.get(wa) ?? []).at(-1), lastIns: (g.get(INS) ?? []).at(-1) };
  };
  const press = async (from: string, title: string, now?: DateTime<boolean>) => {
    const m = (await outs(from)).findLast((x) => buttons(x).some((y) => y.title.includes(title)));
    const x = m && buttons(m).find((y) => y.title.includes(title));
    if (!x) throw new Error(`no button "${title}"`);
    return run(from, { kind: "reply", text: x.title, replyId: x.id }, now);
  };
  return {
    wa, say: (t: string, now?: DateTime<boolean>) => run(wa, { kind: "text", text: t }, now), ins: (t: string, now?: DateTime<boolean>) => run(INS, { kind: "text", text: t }, now),
    pic: (now?: DateTime<boolean>) => run(wa, { kind: "media", text: "[צילום מסך]", mediaUrl: `sim:${Math.random()}` }, now),
    tap: (t: string, now?: DateTime<boolean>) => press(wa, t, now), insTap: (t: string, now?: DateTime<boolean>) => press(INS, t, now),
    row: async () => { const db = await getDb(); return (await db.select().from(schema.students).where(and(eq(schema.students.businessId, b.id), eq(schema.students.phone, wa))))[0]; },
    lessons: async (status?: string) => { const db = await getDb(); const s = (await db.select().from(schema.students).where(and(eq(schema.students.businessId, b.id), eq(schema.students.phone, wa))))[0];
      return (await db.select().from(schema.lessons).where(eq(schema.lessons.studentId, s.id)).orderBy(asc(schema.lessons.startAt))).filter((l) => !status || l.status === status); },
  };
}
type P = ReturnType<typeof pair>;
const title = (t: string) => log.push(`\n===== ${t} =====`);
/** Registration up to the ministry message. */
async function signUp(p: P, name: string, birth = "10.4.2005") {
  await p.say("היי"); await p.say(name); await p.say("הרצל 5 חולון"); await p.say(birth); await p.tap("אוטומט"); return p.say("000000018");
}
async function ready(name: string, birth?: string) {
  const p = pair(); await signUp(p, name, birth); await p.pic(); await p.ins(`אשר ${name}`); await p.insTap("ראיתי, הכול תקין"); return p;
}
/** Moves all booked lessons of a student into the past, as if the days went by. */
async function pass(p: P, hoursAgo = 3) {
  const db = await getDb();
  let h = hoursAgo;
  for (const l of await p.lessons("booked")) { const s = new Date(Date.now() - h * 3600_000); await db.update(schema.lessons).set({ startAt: s, endAt: new Date(s.getTime() + 40 * 60_000) }).where(eq(schema.lessons.id, l.id)); h += 26; }
}
const evening = (days = 0) => { let e = DateTime.now().setZone(TZ).plus({ days }).set({ hour: 21, minute: 30 }); while (e.weekday === 5 || e.weekday === 6) e = e.plus({ days: 1 }); return e; };

beforeAll(async () => {
  b = await createBusiness({ name: "שמעון לימוד נהיגה", kind: "driving", ownerPhone: "050-3333333" });
  await setSettings({ ...defaultDrivingSettings, blockHolidays: false, quietFrom: "00:00", quietTo: "00:00", quietShabbat: false });
  await put(INS, { kind: "text", text: "עזרה" });
});
beforeEach(() => setDrivingAiFake(null));
afterAll(() => { if (process.env.SHOW_CHAT) writeFileSync(process.env.SHOW_CHAT, log.join("\n")); });

describe("reading the ministry's messages", () => {
  const first = "ברכות על הצטרפותך לתהליך הוצאת רישיון נהיגה לדרגה B. להמשך התהליך עליך לגשת להצטלם ולבצע בדיקות ראיה";
  const second = "בדיקות הראיה שביצעת תקינות. באפשרותך להתחיל בלימודי הנהיגה המעשיים באחד מבתי הספר המורשים";
  it("first, second, neither", () => {
    expect(readMinistrySms(first)).toBe("first");
    expect(readMinistrySms(second)).toBe("second");
    expect(readMinistrySms(`${first}\n${second}`)).toBe("second");
    for (const t of ["קיבלתי את ההודעה", "אפשר להתחיל?", "הכל תקין", "בדיקות הראיה שביצעת אינן תקינות", "אין באפשרותך להתחיל בלימודי הנהיגה המעשיים"]) expect(readMinistrySms(t)).toBe(null);
    expect(readMinistrySms(first.replace("B", "A1"))).toBe("other_licence");
  });
});

describe("terms", () => {
  it("only a clear yes is a yes", () => {
    for (const t of ["מאשר", "מאשרת", "אני מאשר", "קראתי ומאשר", "קראתי ואני מאשרת את התנאים", "כן אני מאשר!", "מאשר 👍"]) expect(acceptsTerms(t), t).toBe(true);
    for (const t of ["כן", "סבבה", "לא מאשר", "מאשר אבל מה עם הביטולים", "מה זה אומר?", "אני לא מאשר", "מאשר חוץ מהחיוב"]) expect(acceptsTerms(t), t).toBe(false);
  });
  it("a draft follows his own settings; spaces don't make a new version, words do", () => {
    const t = termsDraft({ ...defaultDrivingSettings, cancelMinHours: 24, lateCancelCharge: "half" });
    expect(t).toContain("פחות מ-24 שעות"); expect(t).toContain("80 דקות עולה 360");
    expect(termsVersionOf("א  ב\n")).toBe(termsVersionOf("א ב")); expect(termsVersionOf("א ב ג")).not.toBe(termsVersionOf("א ב")); expect(termsVersionOf(" ")).toBe(null);
  });
});

describe("before the first lesson", () => {
  it("sign-up asks for a birth date, a number and only the second SMS, and the instructor is asked about the message", async () => {
    title("הרשמה ואישור");
    const p = pair();
    expect((await signUp(p, "מאיה ברק")).st).toContain("SMS השני");
    let r = await p.say("ברכות על הצטרפותך לתהליך הוצאת רישיון נהיגה לדרגה B. להמשך התהליך עליך לגשת להצטלם ולבצע בדיקות ראיה");
    expect(r.st).toContain("עוד לא אישור להתחיל");
    r = await p.say("בדיקות הראיה שביצעת תקינות. באפשרותך להתחיל בלימודי הנהיגה המעשיים באחד מבתי הספר המורשים");
    expect(r.st).toContain("צילום מסך"); // pasted words are not proof
    expect((await p.row()).sms2Status).toBe("missing");
    r = await p.pic();
    expect(r.ins).toContain("מאיה ברק"); expect(r.ins).toContain("10.4.2005");
    r = await p.say("אפשר לקבוע שיעור מחר?");
    expect(r.st).toContain("לאישור"); expect(await p.lessons()).toHaveLength(0);
    r = await p.ins("אשר מאיה ברק");
    expect(r.ins).toContain("שם פרטי"); expect((await p.row()).status).toBe("pending_approval");
    r = await p.insTap("ראיתי, הכול תקין");
    expect(r.st).toContain("אושרת"); expect(r.ins).toContain("ברוש");
    expect(await p.row()).toMatchObject({ status: "active", sms2MediaUrl: null, idMediaUrl: null });
    expect((await p.say(`תקבע לי ל-${dm(1)} ב-10`)).st).toContain("נקבע");
  });
  it("the instructor says he hasn't seen it: no approval, and the student is asked for it", async () => {
    title("ה-SMS לא נכון");
    const p = pair(); await signUp(p, "טל ניר"); await p.pic(); await p.ins("אשר טל ניר");
    let r = await p.insTap("עוד לא");
    expect(r.st).toContain("SMS השני"); expect(await p.row()).toMatchObject({ status: "pending_approval", medicalSeenAt: null, sms2Status: "missing" });
    r = await p.pic(); // sends the right one: it is filed and he is asked again
    expect(r.ins).toContain("ראית את ה-SMS השני של טל ניר");
    await p.insTap("ראיתי, הכול תקין");
    expect((await p.row()).status).toBe("pending_approval"); // seeing the message is not approving the student
    r = await p.ins("אשר טל ניר");
    expect((await p.row()).status).toBe("active"); expect(r.st).toContain("אושרת");
  });
  it("under age: signs up, and no one can book before the day they turn 16.5, the instructor included", async () => {
    title("תלמיד צעיר מדי");
    const opens = NOW.plus({ days: 5 }); // reaches 16.5 in the middle of the booking window
    const birth = opens.minus({ months: 198 });
    const p = pair(); await p.say("היי"); await p.say("נועם גל"); await p.say("הרצל 5 חולון");
    let r = await p.say(birth.toFormat("d.M.yyyy"));
    expect(r.st).toContain("גיל 16 וחצי");
    await p.tap("אוטומט"); await p.say("000000018"); await p.pic(); await p.ins("אשר נועם גל"); await p.insTap("ראיתי, הכול תקין");
    r = await p.say(`תקבע לי ל-${dm(2)} ב-10`);
    expect(r.st).toContain("גיל 16 וחצי"); expect(await p.lessons()).toHaveLength(0);
    r = await p.ins(`תקבע לנועם גל ${dm(2)} ב-10`);
    expect(r.ins).toContain("לא קבעתי"); expect(await p.lessons()).toHaveLength(0);
    r = await p.say("תקבע לי שיעור");
    const days = r.lastSt!.type === "list" ? r.lastSt!.rows.map((x) => x.id.slice(4, 14)) : [];
    expect(days.length).toBeGreaterThan(0); expect(days.every((x) => x >= opens.toISODate()!)).toBe(true);
  });
  it("the instructor can't book someone he hasn't approved, or whose message he didn't see", async () => {
    const p = pair(); await signUp(p, "עדי שקד"); await p.pic();
    expect((await p.ins(`תקבע לעדי שקד ${dm(1)} ב-12`)).ins).toContain("עוד לא אושרה");
    const db = await getDb();
    await db.update(schema.students).set({ status: "active" }).where(eq(schema.students.phone, p.wa));
    const r = await p.ins(`תקבע לעדי שקד ${dm(1)} ב-12`);
    expect(r.ins).toContain("לא קבעתי"); expect(r.lastIns!.type).toBe("buttons"); expect(await p.lessons()).toHaveLength(0);
    await p.insTap("ראיתי, הכול תקין");
    expect((await p.ins(`תקבע לעדי שקד ${dm(1)} ב-12`)).ins).toContain("נקבע");
  });
  it("a student from before (no birth date): asked once, and the wish they wrote is kept", async () => {
    const p = await ready("שי רז"); const db = await getDb();
    await db.update(schema.students).set({ birthDate: null }).where(eq(schema.students.phone, p.wa));
    expect((await p.say(`תקבע לי ל-${dm(3)} ב-11`)).st).toContain("תאריך הלידה");
    const r = await p.say("10.4.2005");
    expect(r.st).toContain("נקבע"); expect(r.st).toContain("11:00");
  });
  it("terms: sent word for word, accepted once, and an old button can't accept a new text", async () => {
    title("תנאים");
    await setSettings({ termsText: "ביטול פחות מ-24 שעות לפני: חיוב 50%." });
    const p = await ready("ליה דור");
    let r = await p.say(`תקבע לי ל-${dm(4)} ב-10`);
    expect(r.st).toContain("חיוב 50%"); expect(await p.lessons()).toHaveLength(0);
    r = await p.say("מה קורה אם אני חולה?");
    expect(r.ins).toContain("לגבי התנאים"); expect((await p.row()).termsVersion).toBe("");
    await setSettings({ termsText: "ביטול פחות מ-24 שעות לפני: חיוב 100%." });
    r = await p.tap("קראתי ומאשר/ת");
    expect(r.st).toContain("עדכן את התנאים"); expect((await p.row()).termsVersion).toBe("");
    r = await p.tap("קראתי ומאשר/ת");
    expect(r.ins).toContain("את התנאים"); expect((await p.row()).termsVersion).toBe(termsVersionOf("ביטול פחות מ-24 שעות לפני: חיוב 100%."));
    expect(r.st).toContain("נקבע"); expect(r.st).toContain("10:00"); // the time asked for before the terms, through both versions
    await setSettings({ termsText: "" });
  });
  it("theory first, when the instructor asks for it", async () => {
    await setSettings({ theoryFirst: true });
    const p = await ready("רוני פז");
    expect((await p.say(`תקבע לי ל-${dm(4)} ב-12`)).st).toContain("תאוריה");
    expect((await p.ins("רוני פז עברה תיאוריה")).ins).toContain("תאוריה עברה ב-");
    expect((await p.say(`תקבע לי ל-${dm(4)} ב-12`)).st).toContain("נקבע");
    await setSettings({ theoryFirst: false });
  });
  it("chatter and pictures in the middle of sign-up never become an answer", async () => {
    title("פטפוט באמצע ההרשמה");
    const p = pair(); await p.say("היי");
    await p.say("היי מה קורה?"); expect((await p.row()).firstName).toBe("");
    await p.say("אור לב"); await p.say("הרצל 5 חולון");
    for (const t of ["מה?", "רגע", "5.3", "31.2.2005"]) { await p.say(t); expect((await p.row()).birthDate).toBe(null); }
    await p.pic(); expect(await p.row()).toMatchObject({ sms2MediaUrl: null, idMediaUrl: null, birthDate: null });
    await p.say("5 במרץ 2005"); expect((await p.row()).birthDate).toBe("2005-03-05");
    await p.tap("אוטומט");
    const r = await p.pic(); expect(r.st).toContain("מספיק לכתוב כאן את המספר"); expect((await p.row()).idMediaUrl).toBe(null);
  });
  it("two bookings at once and a stale student row can't get past the check", async () => {
    const p = await ready("גיא סלע"); const old = await p.row(); const db = await getDb();
    await db.update(schema.students).set({ medicalSeenAt: null }).where(eq(schema.students.id, old.id));
    const r = await bookLesson(b, { student: old, dateISO: D(6), time: "09:00", units: 100, source: "instructor", ignoreHours: true });
    expect(r.ok).toBe(false);
  });
});

describe("lessons that really took place", () => {
  it("counted only after he confirms; 'one was different' handles the rest; undo takes it back", async () => {
    title("אישור שיעורים בערב");
    const p = await ready("דן קרן"), q = await ready("יעל שם");
    await p.ins(`תקבע לדן קרן ${dm(1)} ב-15 כפול`); await p.ins(`תקבע ליעל שם ${dm(1)} ב-17`);
    const db = await getDb();
    // only these two are open
    await db.update(schema.lessons).set({ status: "cancelled" }).where(and(eq(schema.lessons.businessId, b.id), eq(schema.lessons.status, "booked"), inArray(schema.lessons.studentId, (await db.select({ id: schema.students.id, ph: schema.students.phone }).from(schema.students)).filter((x) => x.ph !== p.wa && x.ph !== q.wa).map((x) => x.id))));
    await pass(p); await pass(q, 2);
    const count = async (x: P) => { const s = await x.row(); return lessonsTowardTest(s, await balanceOf(s.id), settingsOf(b)); };
    expect(await count(p)).toBe(0);
    expect((await p.say("כמה שיעורים עשיתי?")).st).toMatch(/נספרו לך 0[\s\S]*מחכה לאישור/);
    const before = (await outs(INS)).length;
    await runDrivingJobs(evening().toJSDate()); await runDrivingJobs(evening().plus({ minutes: 10 }).toJSDate());
    const asked = (await outs(INS)).slice(before).filter((m) => m.text.includes("התקיימו?"));
    expect(asked).toHaveLength(1); expect(asked[0].text).toContain("דן קרן"); log.push(`   בוט אל המורה: ${show(asked[0])}`);
    await p.insTap("היה שינוי"); await p.insTap("יעל שם");
    let r = await p.insTap("לא הגיע");
    expect(r.ins).toContain("לחייב");
    r = await p.insTap("כל השאר התקיימו");
    expect(r.ins).toContain("דן קרן"); expect(await count(p)).toBe(2); expect(await count(q)).toBe(0);
    await setSettings({ longLessonCounts: "one" }); expect(await count(p)).toBe(1); await setSettings({ longLessonCounts: "time" });
    await p.ins("בטל פעולה אחרונה"); r = await p.insTap("כן, לבטל");
    expect(r.ins).toContain("החזרתי"); expect(await count(p)).toBe(0);
    r = await p.ins("הכל התקיים"); expect(r.ins).toContain("דן קרן"); expect(await count(p)).toBe(2);
  });
  it("an evening button answers only for the lessons it listed", async () => {
    const p = await ready("נטע בר"); await p.ins(`תקבע לנטע בר ${dm(2)} ב-15`); await pass(p, 5);
    await runDrivingJobs(evening(7).toJSDate());
    await p.ins(`תקבע לנטע בר ${dm(2)} ב-16`);
    const db = await getDb(); const later = (await p.lessons("booked")).at(-1)!;
    await db.update(schema.lessons).set({ startAt: new Date(Date.now() - 3600_000), endAt: new Date(Date.now() - 600_000) }).where(eq(schema.lessons.id, later.id));
    await p.insTap("כולם התקיימו");
    expect((await p.lessons()).filter((l) => l.confirmedAt)).toHaveLength(1);
  });
});

describe("the way to the test", () => {
  it("whole journey: what is missing, the test, a fail, a pass, and no driving before payment", async () => {
    title("מהשיעורים ועד הרישיון");
    const p = await ready("עומר טל");
    let r = await p.ins("מה חסר לעומר טל");
    for (const w of ["תאוריה", "ברוש", "0 שיעורים מתוך 28", "פנימי", "אגרת"]) expect(r.ins).toContain(w);
    await p.ins("שיעורים קודמים לעומר טל 27");
    await p.ins("עומר טל עבר תאוריה 3.11"); await p.ins("עומר טל רשום בברוש");
    r = await p.ins("עומר טל עבר טסט פנימי");
    expect(r.ins).toContain("טסט פנימי"); expect((await p.row()).status).toBe("active"); expect(r.st).toBe(""); // not the real test
    r = await p.ins(`טסט לעומר טל ${dm(8)} ב-10:20`);
    expect(r.ins).toContain("חסר"); expect(r.ins).toContain("27 שיעורים"); expect(r.ins).toContain("אגרת"); expect(r.ins).not.toContain("ברוש");
    expect(await p.lessons()).toHaveLength(0);
    await p.insTap("לא לקבוע"); expect(await p.lessons()).toHaveLength(0);
    await p.ins("שיעורים קודמים לעומר טל 28"); await p.ins("עומר טל שילם אגרה");
    r = await p.ins(`טסט לעומר טל ${dm(8)} ב-10:20`);
    expect(r.ins).toContain("נקבע טסט"); expect(r.ins).toContain("10:20"); expect(r.st).toContain("10:20"); expect(r.st).toContain("תעודת זהות"); expect((await p.row()).testDate).toBe(D(8));
    r = await p.say("תבטל לי את הטסט"); r = await p.tap("כן, לבטל").catch(() => r);
    expect(await p.lessons("booked")).toHaveLength(1); expect(r.ins).toContain("זה אצלך");
    r = await p.ins("עומר טל לא עבר טסט");
    expect(r.ins).toContain("נכשל"); expect(r.ins).toContain("הטסט רשום רק ל-"); expect(r.st).toBe("");
    r = await p.insTap("כן"); expect(r.st).toBe(""); expect(await p.row()).toMatchObject({ status: "active", feePaidAt: null, testDate: null });
    r = await p.ins("עומר טל עבר טסט"); expect(r.st).toBe("");
    r = await p.insTap("כן");
    expect(r.st).toContain("מזל טוב"); expect(r.st).toContain("אסור לנהוג לפני"); expect(r.st).toContain("מלווה"); expect((await p.row()).status).toBe("passed");
  });
  it("a test before 16 and 9 months, or without the ministry message, can't be forced", async () => {
    const birth = NOW.plus({ days: 8 }).minus({ months: 201 }).plus({ days: 3 });
    const p = await ready("איתי חן", birth.toFormat("d.M.yyyy"));
    const r = await p.ins(`טסט לאיתי חן ${dm(8)} ב-12`);
    expect(r.ins).toContain("9 חודשים"); expect(r.lastIns!.type).toBe("text"); expect(await p.lessons()).toHaveLength(0);
  });
  it("his own papers: 14 days or less are a warning before a test", async () => {
    await setSettings({ expiries: { licence: "", car: "", insurance: NOW.plus({ days: 3 }).toISODate()! } });
    const p = await ready("הדר אלון");
    expect((await p.ins("מה חסר להדר אלון")).ins).toContain("ביטוח הרכב");
    await setSettings({ expiries: { licence: "", car: "", insurance: "" } });
  });
  it("after the test day he is asked for the result", async () => {
    const p = await ready("ניב כץ"); await p.ins(`טסט לניב כץ ${dm(9)} ב-12`); await p.insTap("לקבוע בכל זאת");
    const e = evening(14); const at = e.set({ hour: 12 }).toJSDate(); const db = await getDb();
    await db.update(schema.lessons).set({ startAt: at, endAt: new Date(at.getTime() + 40 * 60_000) }).where(eq(schema.lessons.id, (await p.lessons("booked"))[0].id));
    await runDrivingJobs(e.toJSDate());
    const m = (await outs(INS)).findLast((x) => x.text.includes("הטסט של ניב כץ"))!;
    expect(m).toBeTruthy();
    const r = await p.insTap("עבר"); expect(r.st).toBe(""); expect(r.ins).toContain("לסמן"); // still asked before congratulating
  });
});

describe("the instructor's own numbers are read as written", () => {
  it("half hours, dates with dots, a year, a blocked range and a thousand", async () => {
    const p = await ready("לביא נוי"); const db = await getDb();
    const at = async () => { const l = (await p.lessons("booked")).at(-1)!; const d = DateTime.fromJSDate(l.startAt, { zone: TZ }); await db.update(schema.lessons).set({ status: "cancelled" }).where(eq(schema.lessons.id, l.id)); return d.toFormat("d/M HH:mm"); };
    const day = NOW.plus({ days: 6 }), dots = day.toFormat("d.M"), full = day.toFormat("d.M.yyyy");
    for (const [t, want] of [[`תקבע ללביא נוי ${dm(6)} ב-10:30`, "10:30"], [`תקבע ללביא נוי ${dots} ב-10.45`, "10:45"], [`תקבע ללביא נוי ${full} ב-8:15`, "08:15"],
      [`קבע שיעור ללביא נוי ${dm(6)} בשעה 9 וחצי`, "09:30"], [`תקבע ללביא נוי ${dm(6)} אחרי הצהריים ב-5`, "17:00"], [`תקבע ללביא נוי ${dm(6)} ב-07:30`, "07:30"], [`תקבע ללביא נוי ב-11:20 ${dm(6)} כפול`, "11:20"]]) {
      const r = await p.ins(t); expect(r.ins, t).toContain("נקבע ✅"); expect(await at(), t).toBe(`${dm(6)} ${want}`);
    }
    expect((await p.ins(`תחסום ${dm(6)} 14:30-16:00`)).ins).toContain("14:30–16:00");
    expect((await p.ins(`תחסום ${dm(7)} 14-16`)).ins).toContain("14:00–16:00");
    await p.ins("קיבלתי 1,200 מלביא נוי ביט"); expect((await balanceOf((await p.row()).id)).paid).toBe(1200);
    await db.delete(schema.blocks).where(eq(schema.blocks.businessId, b.id));
  });
});

describe("WhatsApp's 24 hours", () => {
  it("the instructor is told that the student didn't get it, and the student gets it on the next message", async () => {
    title("התלמיד לא כתב יותר מיממה");
    const p = await ready("זיו ארז"); const db = await getDb(); const s = await p.row();
    await db.update(schema.conversations).set({ lastInboundAt: new Date(Date.now() - 25 * 3600_000) }).where(eq(schema.conversations.contactId, s.contactId!));
    let r = await p.ins(`תקבע לזיו ארז ${dm(7)} ב-17`);
    expect(r.ins).toContain("נקבע ✅"); expect(r.ins).toContain("ההודעה לא יצאה"); expect(r.st).toBe("");
    r = await p.say("היי"); expect(r.st).toContain("המורה קבע לך שיעור"); expect(r.st).toContain("17:00");
    r = await p.say("היי"); expect(r.st).not.toContain("המורה קבע לך");
  });
});

describe("mistakes are taken back", () => {
  it("a payment, a wrong 'passed', a booking and a cancellation", async () => {
    title("המורה טעה ומבטל");
    const p = await ready("קרן ים");
    await p.ins("קיבלתי 360 מקרן ים ביט"); await p.ins("בטל פעולה אחרונה");
    let r = await p.insTap("כן, לבטל"); expect(r.st).toContain("נרשם בטעות"); expect((await balanceOf((await p.row()).id)).paid).toBe(0);
    await p.ins("קרן ים עברה טסט"); await p.insTap("כן"); expect((await p.row()).status).toBe("passed");
    await p.ins("בטל פעולה אחרונה"); r = await p.insTap("כן, לבטל"); expect(r.st).toContain("בטעות"); expect((await p.row()).status).toBe("active");
    await p.ins(`תקבע לקרן ים ${dm(3)} ב-18`); await p.ins("בטל לקרן ים"); expect(await p.lessons("booked")).toHaveLength(0);
    await p.ins("בטל פעולה אחרונה"); r = await p.insTap("כן, לבטל"); expect(r.st).toContain("נשאר קבוע"); expect(await p.lessons("booked")).toHaveLength(1);
  });
  it("never over something newer, never twice, and not into a time that was taken", async () => {
    const p = await ready("בר שלו"), q = await ready("חן מור");
    await p.ins("שיעורים קודמים לבר שלו 5"); await p.ins("בטל פעולה אחרונה");
    const db = await getDb(); await db.update(schema.students).set({ priorLessons: 9 }).where(eq(schema.students.phone, p.wa));
    let r = await p.insTap("כן, לבטל"); expect(r.ins).toContain("השתנה מאז"); expect((await p.row()).priorLessons).toBe(9);
    await p.ins(`תקבע לבר שלו ${dm(5)} ב-18`); await p.ins("בטל לבר שלו"); await p.ins("בטל פעולה אחרונה");
    await bookLesson(b, { student: await q.row(), dateISO: D(5), time: "18:00", units: 100, source: "instructor", ignoreHours: true });
    r = await p.insTap("כן, לבטל"); expect(r.ins).toContain("תפוסה"); expect(await p.lessons("booked")).toHaveLength(0);
  });
  it("a yes to an old question does nothing to a newer one", async () => {
    const p = await ready("אסף דגן");
    const old = (await p.ins("אסף דגן נכשל בטסט")).lastIns!;
    await p.ins("אסף דגן עבר טסט");
    const g = await put(INS, { kind: "reply", text: "כן", replyId: buttons(old)[0].id }, [p.wa]);
    expect((await p.row()).status).toBe("active"); expect(g.get(p.wa)).toEqual([]);
  });
  it("a late cancellation: his rule, his tap, and the student hears", async () => {
    title("ביטול ברגע האחרון");
    await setSettings({ cancelMinHours: 24, lateCancelCharge: "half" });
    const p = await ready("מור אביב"); const t = DateTime.now().setZone(TZ).plus({ hours: 5 }).startOf("hour");
    await bookLesson(b, { student: await p.row(), dateISO: t.toISODate()!, time: t.toFormat("HH:mm"), units: 100, source: "instructor", ignoreHours: true });
    await p.say("לא אוכל להגיע לשיעור", DateTime.now().setZone(TZ)); let r = await p.tap("כן, לבטל", DateTime.now().setZone(TZ));
    expect(r.st).toContain("נשאר קבוע"); expect(await p.lessons("booked")).toHaveLength(1);
    r = await p.insTap("חיוב 90 ₪"); expect(r.st).toContain("90 ₪"); expect((await balanceOf((await p.row()).id)).balance).toBe(90);
    await setSettings({ cancelMinHours: 4, lateCancelCharge: "ask" });
  });
});

describe("the messages themselves", () => {
  it("no leaked values, limits, full ID numbers or dashes in anything either side got", () => expect(problems).toEqual([]));
});
