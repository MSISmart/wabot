import { describe, it, expect, beforeEach } from "vitest";
import { appendFileSync } from "node:fs";
import { DateTime } from "luxon";
import { and, asc, eq } from "drizzle-orm";
import { getDb, schema } from "@/db";
import type { Business, Student } from "@/db/schema";
import { processInbound } from "@/engine/engine";
import type { OutMsg } from "@/engine/types";
import { setDrivingAiFake } from "@/driving/ai";
import { runDrivingJobs } from "@/driving/jobs";
import { contactFor } from "@/driving/notify";
import { defaultDrivingSettings, type DrivingSettings, type WeeklySettings } from "@/driving/settings";
import { checkPlan } from "@/driving/weekly/plan";
import { planOf, readWeek, withPinned } from "@/driving/weekly/week";
import { createBusiness } from "@/lib/setup";

/** The weekly timetable end to end: real messages in, real rows in the diary, every message to a student checked. SHOW_CHAT=/path writes the chats. */
process.env.DEBOUNCE_MS = "0";
process.env.WABOT_FAKE_SEND = "1";
const TZ = "Asia/Jerusalem";
const SHOW = process.env.SHOW_CHAT ?? "";
// An ordinary week at least a week ahead of the real clock, with no holiday on its Friday or in the week planned (checked below).
const MON = DateTime.fromISO("2027-02-01T10:00", { zone: TZ });
if (MON < DateTime.now()) throw new Error("move MON forward");
const WS = MON.plus({ days: 6 }).toISODate()!; // Sunday 7/2
const at = (day: number, t: string) => MON.plus({ days: day - 1 }).set({ hour: +t.slice(0, 2), minute: +t.slice(3) }); // 1 = Monday … 5 = Friday, 6 = Saturday, 7 = the planned Sunday
const BOSS = "972502222222";
let b: Business, n = 0;

const biz = async () => (await (await getDb()).select().from(schema.businesses).where(eq(schema.businesses.id, b.id)))[0];
async function set(p: Partial<DrivingSettings>, w: Partial<WeeklySettings> = {}) {
  const cur = (await biz()).settings;
  const driving = { ...defaultDrivingSettings, ...cur.driving, ...p };
  await (await getDb()).update(schema.businesses).set({ settings: { ...cur, driving: { ...driving, weekly: { ...driving.weekly, ...w } } } }).where(eq(schema.businesses.id, b.id));
  b = await biz();
}
async function out(wa: string): Promise<OutMsg[]> {
  const db = await getDb();
  const { conversation } = await contactFor(b, wa);
  return (await db.select().from(schema.messages).where(and(eq(schema.messages.conversationId, conversation.id), eq(schema.messages.direction, "out"))).orderBy(asc(schema.messages.createdAt))).map((m) => m.payload as unknown as OutMsg);
}
const seen = new Map<string, number>();
const fresh = async (wa: string) => { const all = await out(wa); const from = seen.get(wa) ?? 0; seen.set(wa, all.length); return all.slice(from); };
const show = (who: string, t: string) => { if (SHOW) appendFileSync(SHOW, `${who} ${t}\n`); };
function print(m: OutMsg[]) { for (const x of m) show("🤖", `${x.text}${x.type === "buttons" ? `\n   [${x.buttons.map((q) => q.title).join(" | ")}]` : x.type === "list" ? `\n   [${x.rows.map((q) => q.title).join(" | ")}]` : ""}`); }
async function say(wa: string, text: string | { tap: string }, t: DateTime): Promise<OutMsg[]> {
  await fresh(wa);
  await processInbound(b.id, wa, "", typeof text === "string" ? { kind: "text", text } : { kind: "reply", text: text.tap, replyId: text.tap }, t as DateTime<true>);
  const m = await fresh(wa);
  show(wa === BOSS ? "👨‍🏫" : "👤", typeof text === "string" ? text : `(${text.tap.split(":")[0]})`); print(m);
  return m;
}
const txt = (m: OutMsg[]) => m.map((x) => x.text).join("\n---\n");
const btn = (m: OutMsg[], title: string) => { for (const x of [...m].reverse()) if (x.type === "buttons") { const q = x.buttons.find((y) => y.title.includes(title)); if (q) return { tap: q.id }; } throw new Error(`no button "${title}" in ${txt(m)}`); };
async function student(first: string, p: Partial<Student> = {}) {
  const wa = `97253${String(1000000 + ++n).slice(-7)}`;
  const { contact } = await contactFor(b, wa);
  const [s] = await (await getDb()).insert(schema.students).values({
    businessId: b.id, contactId: contact.id, phone: wa, firstName: first, lastName: `כהן${n}`, street: "הרצל", houseNumber: "5", city: "חולון", gear: "auto", status: "active", welcomedAt: new Date(),
    idStatus: "approved", sms1Status: "approved", sms2Status: "approved", birthDate: "2009-01-01", medicalSeenAt: new Date(), ...p,
  }).returning();
  await (await getDb()).update(schema.conversations).set({ lastInboundAt: new Date() }).where(eq(schema.conversations.contactId, contact.id));
  return { wa, s };
}
async function lessons(s: Student, status = "booked") {
  return (await (await getDb()).select().from(schema.lessons).where(eq(schema.lessons.studentId, s.id)).orderBy(asc(schema.lessons.startAt))).filter((l) => l.status === status)
    .map((l) => DateTime.fromJSDate(l.startAt, { zone: TZ }).toFormat("c HH:mm"));
}
/** As if they last wrote 30 hours ago. */
const away = async (contactId: string) => { await (await getDb()).update(schema.conversations).set({ lastInboundAt: new Date(Date.now() - 30 * 3600_000) }).where(eq(schema.conversations.contactId, contactId)); };
const all = async () => (await getDb()).select().from(schema.lessons).where(and(eq(schema.lessons.businessId, b.id), eq(schema.lessons.status, "booked")));
/** Writes a request and confirms it. */
async function wish(x: { wa: string }, text: string, t = at(2, "10:00"), title = "לשבוע הבא") { const m = await say(x.wa, text, t); return say(x.wa, btn(m, title), t.plus({ minutes: 1 })); }
const jobs = async (t: DateTime) => { await fresh(BOSS); await runDrivingJobs(t.toJSDate()); const m = await fresh(BOSS); show("⏰", t.toFormat("ccc HH:mm")); print(m); return m; };

beforeEach(async (ctx) => {
  seen.clear();
  setDrivingAiFake(null);
  const r = await createBusiness({ name: "בית ספר לנהיגה", kind: "driving" } as never);
  b = r as Business;
  const H = { "0": [["08:00", "18:00"]], "1": [["08:00", "18:00"]], "2": [["08:00", "18:00"]], "3": [["08:00", "18:00"]], "4": [["08:00", "18:00"]], "5": [["08:00", "12:00"]], "6": [] } as never;
  await (await getDb()).update(schema.businesses).set({ ownerPhone: BOSS, hours: H }).where(eq(schema.businesses.id, b.id));
  await set({ dailySummaryAt: "", quietShabbat: false, paymentReminderDays: 0 }, { on: true });
  await contactFor(b, BOSS);
  const { conversation } = await contactFor(b, BOSS);
  await (await getDb()).update(schema.conversations).set({ lastInboundAt: new Date() }).where(eq(schema.conversations.id, conversation.id));
  show("\n=====", ctx.task.name);
});

describe("the whole week", () => {
  it("requests → draft on Friday evening → a question, a change → approval → each student hears only their own hour", async () => {
    const uri = await student("אורי"), noa = await student("נועה"), dan = await student("דן", { testDate: "2027-02-10" }), yuval = await student("יובל"), shira = await student("שירה"), silent = await student("גל");
    const m = await say(uri.wa, "היי, אני יכול רק בימי שישי", at(2, "10:00"));
    expect(txt(m)).toContain("שישי: כל היום");
    await say(uri.wa, btn(m, "לכל שבוע"), at(2, "10:01"));
    await wish(noa, "אחרי ארבע, לא שלישי");
    await wish(dan, "ראשון או שני בבוקר, עדיף שני");
    await wish(yuval, "מתי שנוח לך, שיעור כפול");
    await wish(shira, "שישי ב-10 או חמישי אחרי 15:00");
    expect(await all()).toHaveLength(0);
    expect(await jobs(at(5, "17:50"))).toHaveLength(0);
    const draft = await jobs(at(5, "18:05"));
    expect(txt(draft)).toMatch(/אורי .*רק בשישי/);
    expect(txt(draft)).toMatch(/דן .*טסט ב-10\/2/);
    expect(txt(draft)).toContain("לא שלחו בקשה:* גל");
    expect(await all()).toHaveLength(0);
    for (const x of [uri, noa, dan, yuval, shira, silent]) expect(txt(await fresh(x.wa))).not.toMatch(/השיעור שלך/);
    expect(txt(await say(BOSS, "למה אורי בשישי?", at(5, "18:10")))).toContain("אפשרי רק בשישי");
    const e = await say(BOSS, "תעביר את יובל לשלישי ב-10:20", at(5, "18:12"));
    expect(txt(e)).toContain("שלישי 10:20");
    // the button of the first draft no longer counts
    const old = await say(BOSS, btn(draft, "מאשר"), at(5, "18:13"));
    expect(txt(old)).toContain("עוד לא שלחתי כלום");
    expect(await all()).toHaveLength(0);
    const ok = await say(BOSS, btn(old, "מאשר"), at(5, "18:14"));
    expect(txt(ok)).toContain("נקבעו 5 שיעורים");
    expect(await lessons(uri.s)).toHaveLength(1);
    expect((await lessons(uri.s))[0]).toMatch(/^5 /);
    expect(await lessons(yuval.s)).toEqual(["2 10:20"]);
    expect(await lessons(silent.s)).toEqual([]);
    for (const x of [uri, noa, dan, yuval, shira]) {
      const t = txt(await fresh(x.wa)); show("→", `${x.s.firstName}: ${t}`);
      expect(t).toMatch(/השיעור שלך לשבוע הבא: יום \S+ \d+\/2 בשעה \d\d:\d\d/);
      for (const y of [uri, noa, dan, yuval, shira]) if (y !== x) expect(t).not.toContain(y.s.firstName);
    }
    // approving twice changes nothing
    expect(txt(await say(BOSS, btn(old, "מאשר"), at(5, "18:20")))).toContain("כבר נשלח");
    expect(await all()).toHaveLength(5);
  });

  it("nobody gets an hour by writing, tapping old buttons or asking to move: only through the instructor", async () => {
    const a = await student("רון");
    for (const t of ["תקבע לי מחר ב-10", "אפשר שיעור בשלישי ב-12?", "מתי אתה פנוי?", "בא לי שיעור", { tap: `slot:${WS}:10:00` }, { tap: "act:book" }, { tap: `day:${WS}` }]) await say(a.wa, t, at(2, "10:00"));
    expect(await all()).toHaveLength(0);
  });

  it("what a student hears in the ordinary conversation still works", async () => {
    const a = await student("רון");
    expect(txt(await say(a.wa, "כמה אני חייב?", at(2, "10:00")))).toContain("חוב");
    expect(txt(await say(a.wa, "כמה עולה שיעור?", at(2, "10:01")))).toContain("המחירים");
    expect(txt(await say(a.wa, "תודה", at(2, "10:02")))).toContain("בכיף");
    expect(txt(await say(a.wa, "מתי השיעור הבא שלי?", at(2, "10:03")))).toContain("אחרי שהמורה יסגור");
  });
});

describe("requests", () => {
  it("vague, contradictory, changed, added, skipped, not understood", async () => {
    const a = await student("רון");
    expect(txt(await say(a.wa, "רק שישי, לא בשישי", at(2, "10:00")))).toContain("לא נשאר יום");
    expect(txt(await say(a.wa, "שבת בבוקר", at(2, "10:01")))).toContain("המורה לא עובד");
    await wish(a, "שלישי אחרי 4");
    expect(txt(await say(a.wa, "גם ברביעי בבוקר", at(2, "11:00")))).toMatch(/שלישי: מ-16:00[\s\S]*רביעי: 07:00/);
    expect(txt(await say(a.wa, "בעצם רק חמישי", at(3, "11:00")))).not.toContain("שלישי");
    expect(txt(await say(a.wa, "כן", at(3, "11:01")))).toContain("רשמתי");
    expect(txt(await say(a.wa, "לא יכול שבוע הבא", at(4, "11:00")))).toContain("לא אשבץ");
    const d = await jobs(at(5, "18:05"));
    expect(txt(d)).toContain("ביקשו בלי שיעור השבוע:* רון");
  });
  it("words the bot can't place are shown to the student and never turned into hours", async () => {
    const a = await student("רון");
    expect(txt(await say(a.wa, "אחרי האימון ביום שני", at(2, "10:00")))).toContain("לא הייתי בטוח");
    const c = await student("טל");
    await say(c.wa, "רוצה לקבוע שיעור", at(2, "10:00"));
    expect(txt(await say(c.wa, "כשאני חוזר מהבסיס בדרך כלל", at(2, "10:01")))).toContain("לא הבנתי");
    expect(txt(await jobs(at(5, "18:05")))).toMatch(/לא הבנתי את הבקשה[\s\S]*טל: "כשאני חוזר/);
  });
  it("the AI reads what the rules can't, and a broken answer is not used", async () => {
    const a = await student("רון");
    setDrivingAiFake((kind) => (kind === "weekly_wish" ? { about: "request", days: [{ day: 1, from: "18:00", to: "24:00", exact: null, prefer: false }], count: null, units: null, unclear: null } : null));
    await set({}, {}); // hours end at 18:00, so Monday evening is outside them
    expect(txt(await say(a.wa, "אחרי האימון ביום שני", at(2, "10:00")))).toContain("המורה לא עובד");
    setDrivingAiFake((kind) => (kind === "weekly_wish" ? { about: "request", days: [{ day: 9, from: "xx", to: "24:00", exact: null, prefer: false }], count: null, units: null, unclear: null } : null));
    expect(txt(await say(a.wa, "אחרי האימון ביום רביעי", at(2, "10:05")))).toContain("לא הייתי בטוח");
  });
  it("a request after the cutoff goes last, and the instructor hears about one that comes after the draft", async () => {
    await set({}, {});
    const db = await getDb();
    await db.update(schema.businesses).set({ hours: { "0": [["08:00", "08:40"]], "1": [], "2": [], "3": [], "4": [], "5": [], "6": [] } as never }).where(eq(schema.businesses.id, b.id)); b = await biz();
    const late = await student("לי"), early = await student("מור");
    await wish(early, "ראשון בבוקר", at(3, "10:00"));
    await wish(late, "ראשון בבוקר", at(5, "13:00"));
    const d = await jobs(at(5, "18:05"));
    expect(txt(d)).toMatch(/08:00 מור/);
    expect(txt(d)).toMatch(/לא נכנסו[\s\S]*לי /);
    const later = await student("עדי");
    await fresh(BOSS);
    await wish(later, "ראשון", at(5, "19:00"));
    const u = await fresh(BOSS);
    expect(txt(u)).toContain("אין מקום בלי להזיז אחרים");
    expect(u.at(-1)?.type).toBe("buttons");
  });
});

describe("the draft against a changing week", () => {
  it("a lesson booked by hand, a block and a changed request after the draft: nothing goes out until he sees the new one", async () => {
    const a = await student("רון"), c = await student("טל"), x = await student("מאיה");
    await wish(a, "ראשון ב-10"); await wish(c, "שני בבוקר");
    const d = await jobs(at(5, "18:05"));
    await say(BOSS, "תקבע למאיה ראשון ב-10", at(5, "18:30"));
    await say(BOSS, "תחסום שני 08:00-11:00", at(5, "18:31"));
    const r = await say(BOSS, btn(d, "מאשר"), at(5, "18:40"));
    expect(txt(r)).toContain("עוד לא שלחתי כלום");
    expect(await lessons(a.s)).toEqual([]);
    expect(await lessons(x.s)).toEqual(["7 10:00"]);
    const r2 = await say(BOSS, btn(r, "מאשר"), at(5, "18:41"));
    expect(txt(r2)).toContain("נקבע");
    expect(await lessons(a.s)).toEqual([]);
    expect((await lessons(c.s))[0] >= "1 11:00").toBe(true);
  });
  it("blocking hours by the day's name blocks that day, not today", async () => {
    for (const [t, day] of [["תחסום שלישי 14-16", 9], ["תחסום שני 08:00-11:00", 8], ["תחסום רביעי 9-11", 10], ["תחסום 11/2 10:00-12:00", 11], ["תחסום 14-16", 5]] as [string, number][]) expect(txt(await say(BOSS, t, at(5, "10:00")))).toContain(`${day}/2`);
  });
  it("edits: a clash is refused with other hours, a swap, a removal that sticks, a student with no request", async () => {
    const a = await student("רון"), c = await student("טל"), x = await student("מאיה");
    await wish(a, "ראשון ב-10"); await wish(c, "ראשון ב-12"); 
    await jobs(at(5, "18:05"));
    const bad = txt(await say(BOSS, "תעביר את טל לראשון ב-10:20", at(5, "18:10")));
    expect(bad).toMatch(/תפוסה: רון[\s\S]*פנוי באותו יום/);
    expect(txt(await say(BOSS, "תחליף בין רון לטל", at(5, "18:11")))).toMatch(/רון: ראשון 12:00[\s\S]*טל: ראשון 10:00/);
    expect(txt(await say(BOSS, "תוסיף את מאיה לשני ב-9", at(5, "18:12")))).toMatch(/מאיה: שני 09:00[\s\S]*לא הגיעה בקשה/);
    expect(txt(await say(BOSS, "תוריד את טל", at(5, "18:13")))).toContain("טל: יצא/ה מהלו״ז");
    const s = await say(BOSS, "תסדר מחדש", at(5, "18:14"));
    expect(txt(s)).toContain("הוצאת מהלו״ז:* טל");
    await say(BOSS, btn(s, "מאשר"), at(5, "18:15"));
    expect([await lessons(a.s), await lessons(c.s), await lessons(x.s)]).toEqual([["7 12:00"], [], ["1 09:00"]]);
  });
  it("never approved: three reminders, nothing booked, and it closes by itself", async () => {
    const a = await student("רון");
    await wish(a, "רביעי בבוקר");
    await jobs(at(5, "18:05"));
    let n = 0;
    for (const t of [at(5, "20:00"), at(6, "10:00"), at(6, "21:10"), at(7, "08:10"), at(7, "12:00"), at(8, "09:00"), at(9, "09:00")]) if (txt(await jobs(t)).includes("מחכה לאישור")) n++;
    expect(n).toBe(3);
    expect(txt(await jobs(at(11, "10:00")))).toContain("לא אושרה");
    expect(await all()).toHaveLength(0);
    expect(txt(await fresh(a.wa))).not.toContain("השיעור שלך");
  });
});

describe("after it is out", () => {
  async function full() {
    await (await getDb()).update(schema.businesses).set({ hours: { "0": [], "1": [["08:00", "12:00"]], "2": [], "3": [], "4": [], "5": [["10:00", "10:40"]], "6": [] } as never }).where(eq(schema.businesses.id, b.id)); b = await biz();
    const win = await student("רון", { testDate: "2027-02-15" }), lose = await student("טל");
    await wish(win, "רק שישי"); await wish(lose, "רק שישי");
    const d = await jobs(at(5, "18:05"));
    await say(BOSS, btn(d, "מאשר"), at(5, "18:10"));
    return { win, lose };
  }
  it("left out: told kindly; a cancellation offers the hour to them only after the instructor's tap", async () => {
    const { win, lose } = await full();
    expect(await lessons(win.s)).toEqual(["5 10:00"]);
    expect(txt(await fresh(lose.wa))).toContain("לא נשאר מקום בזמנים שביקשת");
    await fresh(BOSS);
    const w = await say(win.wa, "צריך לבטל את השיעור", at(8, "10:00"));
    await say(win.wa, btn(w, "לבטל"), at(8, "10:01"));
    expect(await lessons(win.s)).toEqual([]);
    const offer = await fresh(BOSS); print(offer);
    expect(txt(offer)).toMatch(/התפנה יום שישי[\s\S]*טל, 10:00/);
    expect(txt(await fresh(lose.wa))).toBe("");
    await say(BOSS, btn(offer, "להציע לטל"), at(8, "10:05"));
    const o = await fresh(lose.wa); print(o);
    await say(lose.wa, btn(o, "כן, לקבוע"), at(8, "10:10"));
    expect(await lessons(lose.s)).toEqual(["5 10:00"]);
    await say(win.wa, { tap: (btn(o, "כן, לקבוע")).tap }, at(8, "10:11"));
    expect(await lessons(win.s)).toEqual([]);
  });
  it("refuses the hour: the lesson stays until the instructor approves another", async () => {
    const { win } = await full();
    const m = await fresh(win.wa);
    const q = await say(win.wa, btn(m, "לא מתאים"), at(6, "21:00"));
    expect(txt(q)).toContain("השיעור נשאר");
    await fresh(BOSS);
    expect(txt(await say(win.wa, "שני בבוקר", at(6, "21:01")))).toContain("שלחתי למורה לאישור");
    expect(await lessons(win.s)).toEqual(["5 10:00"]);
    const o = await fresh(BOSS); print(o);
    await say(BOSS, btn(o, "שני"), at(6, "21:05"));
    expect((await lessons(win.s)).length).toBe(1);
    expect((await lessons(win.s))[0]).toMatch(/^1 /);
  });
  it("the one who was left out comes first the week after", async () => {
    const { win, lose } = await full();
    const t = (d: number, h: string) => at(d + 7, h);
    await wish(win, "רק שישי", t(2, "10:00")); await wish(lose, "רק שישי", t(2, "11:00"));
    const d = await jobs(t(5, "18:05"));
    expect(txt(d)).toMatch(/10:00 טל .*בלי שיעור בשבוע שעבר/);
    void win;
  });
  it("cut in the middle of sending: the next run finishes, and nobody is booked or told twice", async () => {
    const a = await student("רון"), c = await student("טל");
    await wish(a, "ראשון"); await wish(c, "שני");
    const d = await jobs(at(5, "18:05"));
    await say(BOSS, btn(d, "מאשר"), at(5, "18:10"));
    await fresh(a.wa); await fresh(c.wa);
    // as if it stopped after Ron was told and before Tal was
    await (await getDb()).update(schema.weekPlans).set({ status: "publishing", told: [a.s.id], updatedAt: at(5, "18:10").toJSDate() }).where(eq(schema.weekPlans.businessId, b.id));
    await (await getDb()).delete(schema.lessons).where(eq(schema.lessons.studentId, c.s.id));
    await jobs(at(5, "18:20"));
    expect([(await lessons(a.s)).length, (await lessons(c.s)).length]).toEqual([1, 1]);
    expect(await fresh(a.wa)).toHaveLength(0);
    expect(txt(await fresh(c.wa))).toContain("השיעור שלך לשבוע הבא");
    expect((await planOf(b, WS))!.status).toBe("published");
  });
  it("outside WhatsApp's 24 hours with no template: the lesson is booked and the instructor is told who didn't hear", async () => {
    const a = await student("רון");
    await wish(a, "ראשון");
    const d = await jobs(at(5, "18:05"));
    await away(a.s.contactId!);
    expect(txt(await say(BOSS, btn(d, "מאשר"), at(5, "18:10")))).toMatch(/ההודעה לא הגיעה ל: רון/);
    expect(await lessons(a.s)).toHaveLength(1);
    // they write again: the hour comes first, before the answer
    expect((await say(a.wa, "היי", at(6, "21:00")))[0].text).toMatch(/לא הצלחתי לשלוח לך[\s\S]*השיעור שלך לשבוע הבא/);
    expect(txt(await say(a.wa, "תודה", at(6, "21:01")))).not.toContain("השיעור שלך לשבוע הבא");
  });
  it("the instructor is outside the 24 hours when a student asks for another hour: the question waits for him with its buttons", async () => {
    const { win } = await full();
    await say(win.wa, btn(await fresh(win.wa), "לא מתאים"), at(6, "21:00"));
    const { contact } = await contactFor(b, BOSS);
    await away(contact.id);
    await say(win.wa, "שני בבוקר", at(6, "21:01"));
    expect(await fresh(BOSS)).toHaveLength(0);
    const o = await say(BOSS, "היום", at(6, "21:30"));
    await away(win.s.contactId!);
    expect(txt(await say(BOSS, btn(o, "שני"), at(6, "21:31")))).toContain("ההודעה לא יצאה"); // and it doesn't claim the student was told
    expect((await lessons(win.s))[0]).toMatch(/^1 /);
  });
  it("a request to write is not handed over days later", async () => {
    const a = await student("רון"), c = await student("טל");
    await wish(c, "ראשון");
    await away(a.s.contactId!);
    await jobs(at(4, "18:05"));
    expect(txt(await say(a.wa, "היי", at(8, "10:00")))).not.toContain("אוספים בקשות עד");
  });
});

describe("rules that must hold", () => {
  it("not cleared, too young until Wednesday, a test that week, a debt", async () => {
    const no = await student("אור", { medicalSeenAt: null }), young = await student("בר", { birthDate: "2010-08-10" }), test = await student("דן", { testDate: "2027-02-09" }), debt = await student("חן");
    expect(txt(await say(no.wa, "מתי שנוח", at(2, "10:00")))).toContain("SMS");
    await wish(young, "כל יום בבוקר"); await wish(test, "כל השבוע"); await wish(debt, "חמישי");
    await set({}, { debt: "block", debtOver: 100 });
    await (await getDb()).insert(schema.lessons).values({ businessId: b.id, studentId: debt.s.id, startAt: new Date(Date.now() - 9 * 864e5), endAt: new Date(Date.now() - 9 * 864e5 + 2400e3), units: 100, pricePerUnit: 180, status: "completed", confirmedAt: new Date() });
    const d = await jobs(at(5, "18:05"));
    expect(txt(d)).toMatch(/חן: יתרה 180/);
    await say(BOSS, btn(d, "מאשר"), at(5, "18:10"));
    expect((await lessons(young.s))[0] >= "3").toBe(true);
    expect(["7", "1"]).toContain((await lessons(test.s))[0][0]);
    expect([await lessons(no.s), await lessons(debt.s)]).toEqual([[], []]);
    expect(txt(await say(BOSS, "תעביר את אור לשלישי ב-10", at(5, "18:20")))).not.toContain("הוזז ✅");
  });
  it("an instructor who keeps Shabbat gets the draft on Friday at 13:00, and a holiday on Friday moves it back a day", async () => {
    await set({ quietShabbat: true });
    const a = await student("רון");
    await wish(a, "ראשון");
    expect(await jobs(at(5, "12:30"))).toHaveLength(0);
    expect(txt(await jobs(at(5, "13:05")))).toContain("טיוטת לו״ז");
    for (const t of [at(5, "17:00"), at(5, "21:00"), at(6, "10:00"), at(6, "18:00")]) expect(await jobs(t)).toHaveLength(0);
    expect(txt(await jobs(at(6, "21:05")))).toContain("מחכה לאישור");
    const { moments } = await import("@/driving/weekly/week");
    expect(moments(b, "2027-06-13").cutoff.toISODate()).toBe("2027-06-10"); // Friday 11/6/2027 is Shavuot
  });
  it("asks those who haven't written, once, on Thursday", async () => {
    const a = await student("רון"), c = await student("טל");
    await wish(a, "ראשון");
    await jobs(at(4, "18:05")); await jobs(at(4, "18:10"));
    expect(txt(await fresh(a.wa))).not.toContain("מתי נוח לך");
    const t = await fresh(c.wa); print(t);
    expect(t).toHaveLength(1);
  });
  it("switching the mode on and off in chat; off = instant booking as before", async () => {
    await set({}, { on: false });
    const a = await student("רון");
    expect(txt(await say(a.wa, "תקבע לי לשלישי ב-12", at(1, "10:00")))).toContain("נקבע ✅");
    expect(txt(await say(BOSS, "הפעל לוז שבועי", at(1, "11:00")))).toContain("פעיל ✅");
    b = await biz();
    await say(a.wa, "תקבע לי לחמישי ב-12", at(1, "12:00"));
    expect(await all()).toHaveLength(1);
    expect(txt(await say(BOSS, "כבה לוז שבועי", at(1, "13:00")))).toContain("כיביתי");
  });
  it("a crowded random week through the real diary: the draft has no broken rule and every approved lesson is booked", async () => {
    const texts = ["רק שישי", "ראשון או שני בבוקר", "אחרי ארבע", "לא לפני 10, לא שלישי", "מתי שנוח", "חמישי ב-9", "שלישי בערך ב-15:00", "פעמיים בשבוע, בבוקר", "שיעור כפול ברביעי", "א-ג אחרי 14:00", "שישי עד 10", "שני 12-16"];
    const people = [];
    for (let i = 0; i < 24; i++) people.push(await student(`תלמיד${i}`, { city: ["חולון", "בת ים", "חולון"][i % 3] }));
    for (const [i, x] of people.entries()) await wish(x, texts[i % texts.length], at(2, "10:00").plus({ minutes: i * 3 }));
    await say(BOSS, "תקבע לתלמיד3 ראשון ב-9", at(4, "10:00"));
    const d = await jobs(at(5, "18:05"));
    const p = (await planOf(b, WS))!;
    const w = withPinned(await readWeek(b, WS, at(5, "18:05")), p.data);
    expect(checkPlan(w.input, p.data.placements)).toEqual([]);
    for (const m of d) expect(m.text.length).toBeLessThan(4096);
    for (const m of d) if (m.type === "buttons") { expect(m.text.length).toBeLessThan(1024); for (const q of m.buttons) expect(q.title.length).toBeLessThanOrEqual(20); }
    const ok = await say(BOSS, btn(d, "מאשר"), at(5, "18:10"));
    expect(txt(ok)).not.toContain("לא הצלחתי");
    expect(await all()).toHaveLength(p.data.placements.length + 1);
  });
});
