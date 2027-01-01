import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { writeFileSync } from "node:fs";
import { DateTime } from "luxon";
import { and, asc, eq, gte, inArray } from "drizzle-orm";
import { getDb, schema } from "@/db";
import { processInbound } from "@/engine/engine";
import type { OutMsg } from "@/engine/types";
import type { Business } from "@/db/schema";
import { calendarLink } from "@/driving/calendar";
import { balanceOf, lessonsTowardTest, settingsOf } from "@/driving/core";
import { runDrivingJobs } from "@/driving/jobs";
import { createBusiness } from "@/lib/setup";
import { ACCOUNT, fakeGoogle, g } from "./fake-google";

/**
 * A season on a moving clock: an instructor and students go from the first "היי" to a licence, day by day, with the cron
 * running, lessons confirmed in the evening, and the Google calendar compared with the bot's own after every step.
 * Everything goes through the real message entry. JOURNEY=/path writes the chats.
 */
process.env.DEBOUNCE_MS = "0";
process.env.WABOT_FAKE_SEND = "1";
const TZ = "Asia/Jerusalem", INS = "972504444444";
let b: Business;
const log: string[] = [];
const at = (d: DateTime) => vi.setSystemTime(d.toJSDate());
const now = () => DateTime.now().setZone(TZ);

async function outs(wa: string): Promise<OutMsg[]> {
  const db = await getDb();
  const rows = await db.select({ p: schema.messages.payload }).from(schema.messages).innerJoin(schema.conversations, eq(schema.conversations.id, schema.messages.conversationId))
    .innerJoin(schema.contacts, eq(schema.contacts.id, schema.conversations.contactId)).where(and(eq(schema.contacts.businessId, b.id), eq(schema.contacts.waId, wa), eq(schema.messages.direction, "out"))).orderBy(asc(schema.messages.createdAt));
  return rows.map((r) => r.p as unknown as OutMsg);
}
const btns = (m?: OutMsg) => (m?.type === "buttons" ? m.buttons : m?.type === "list" ? m.rows : []);
const seen = new Map<string, number>();
async function news(wa: string) {
  const all = await outs(wa), fresh = all.slice(seen.get(wa) ?? 0); seen.set(wa, all.length);
  for (const m of fresh) log.push(`   בוט → ${wa === INS ? "מורה" : "תלמיד"}: ${m.text.replace(/\n/g, "\n      ")}${btns(m).length ? `\n      [${btns(m).map((x) => x.title).join("] [")}]` : ""}`);
  return fresh;
}
async function say(wa: string, text: string) {
  log.push(`${now().toFormat("d/M HH:mm")} ${wa === INS ? "מורה" : "תלמיד"}: ${text}`);
  await processInbound(b.id, wa, "", { kind: "text", text }); vi.setSystemTime(Date.now() + 20_000);
  return (await news(wa)).map((m) => m.text).join("\n");
}
async function pic(wa: string) { await processInbound(b.id, wa, "", { kind: "media", text: "", mediaUrl: `sim:${Date.now()}` }); vi.setSystemTime(Date.now() + 20_000); return (await news(wa)).map((m) => m.text).join("\n"); }
async function tap(wa: string, title: string) {
  const m = (await outs(wa)).findLast((x) => btns(x).some((y) => y.title.includes(title)));
  const x = btns(m).find((y) => y.title.includes(title));
  if (!x) throw new Error(`no button ${title}`);
  log.push(`${now().toFormat("d/M HH:mm")} ${wa === INS ? "מורה" : "תלמיד"} לוחץ: ${title}`);
  await processInbound(b.id, wa, "", { kind: "reply", text: x.title, replyId: x.id }); vi.setSystemTime(Date.now() + 20_000);
  return (await news(wa)).map((y) => y.text).join("\n");
}
const row = async (wa: string) => (await (await getDb()).select().from(schema.students).where(and(eq(schema.students.businessId, b.id), eq(schema.students.phone, wa))))[0];
const lessons = async (wa: string) => { const s = await row(wa); return (await getDb()).select().from(schema.lessons).where(eq(schema.lessons.studentId, s.id)).orderBy(asc(schema.lessons.startAt)); };
const counted = async (wa: string) => { const s = await row(wa); return lessonsTowardTest(s, await balanceOf(s.id), settingsOf(b)); };
/** What Google shows from today on is exactly what the bot has. */
async function sameInGoogle(where: string) {
  const db = await getDb();
  const mine = (await db.select().from(schema.lessons).where(and(eq(schema.lessons.businessId, b.id), gte(schema.lessons.startAt, now().startOf("day").toJSDate()), inArray(schema.lessons.status, ["booked", "completed", "no_show"])))).map((l) => `${l.id.replace(/-/g, "")} ${l.startAt.toISOString()}`).sort();
  const cal = g.cals.get((await calendarLink(b.id))!.calendarId)!;
  const theirs = [...cal.values()].filter((e) => e.status !== "cancelled" && Date.parse(e.start.dateTime) >= now().startOf("day").toMillis()).map((e) => `${e.id} ${new Date(e.start.dateTime).toISOString()}`).sort();
  expect(theirs, where).toEqual(mine);
  const live = (await db.select().from(schema.lessons).where(and(eq(schema.lessons.businessId, b.id), eq(schema.lessons.status, "booked")))).sort((x, y) => +x.startAt - +y.startAt);
  for (let i = 1; i < live.length; i++) expect(+live[i].startAt, `${where}: two lessons at once`).toBeGreaterThanOrEqual(+live[i - 1].endAt);
}
async function signUp(wa: string, name: string, birth: string) {
  await say(wa, "היי"); await say(wa, name); await say(wa, "הרצל 5 חולון"); await say(wa, birth); await tap(wa, "אוטומט"); await say(wa, "000000018"); await pic(wa); await news(INS);
}
/** The cron, every quarter of an hour. */
async function until(t: DateTime) { while (now() < t) { at(DateTime.min(now().plus({ minutes: 15 }), t)); await runDrivingJobs(); } }

beforeAll(async () => {
  process.env.GOOGLE_SERVICE_ACCOUNT = ACCOUNT;
  vi.stubGlobal("fetch", fakeGoogle);
  vi.useFakeTimers({ toFake: ["Date"] });
  let start = now().plus({ weeks: 1 }).set({ weekday: 7, hour: 9, minute: 0, second: 0, millisecond: 0 }); at(start); start = now();
  b = await createBusiness({ name: "בית ספר דרך טובה", kind: "driving", ownerPhone: INS });
  const db = await getDb(); const cur = settingsOf(b);
  [b] = await db.update(schema.businesses).set({ settings: { ...b.settings, driving: { ...cur, blockHolidays: false, termsText: "ביטול פחות מ-24 שעות לפני: חצי מחיר. תשלום כל כמה שיעורים.", cancelMinHours: 24, lateCancelCharge: "half", topics: ["חניה", "כביש מהיר"] } } }).where(eq(schema.businesses.id, b.id)).returning();
});
afterAll(() => { vi.useRealTimers(); vi.unstubAllGlobals(); delete process.env.GOOGLE_SERVICE_ACCOUNT; if (process.env.JOURNEY) writeFileSync(process.env.JOURNEY, log.join("\n")); });

describe("a season, booked lesson by lesson", () => {
  it("from the first message to a licence, with the calendar always equal", async () => {
    const A = "972545000001", B = "972545000002";
    await say(INS, "חבר יומן גוגל"); await say(INS, "moreh@gmail.com"); expect(await tap(INS, "כן, לשתף")).toContain("שיתפתי");
    await signUp(A, "נועה לוי", "1.2.2008");
    await signUp(B, "יובל דגן", now().minus({ months: 198 }).plus({ days: 9 }).toFormat("d.M.yyyy")); // 16.5 in nine days
    await say(INS, "אשר נועה לוי"); await tap(INS, "ראיתי"); await say(INS, "אשר יובל דגן"); await tap(INS, "ראיתי");
    await news(A); await news(B);
    expect(await say(A, "אפשר שיעור ביום שלישי ב-10:30?")).toContain("חצי מחיר");
    expect(await tap(A, "קראתי")).toMatch(/נקבע ✅[\s\S]*10:30/);
    expect(await say(B, "תקבע לי מחר ב-12")).toContain("16 וחצי");
    await sameInGoogle("after the first booking");

    let days = 0;
    const fails: string[] = [];
    while ((await counted(A)) < 28 && days < 90) {
      days++;
      const d = now(), weekday = d.weekday;
      if (weekday !== 6) {
        // the next lesson, two days ahead; every fourth one is a double
        const day = d.plus({ days: 2 }); const upcoming = (await lessons(A)).filter((l) => l.status === "booked" && +l.startAt > Date.now()).length;
        if (day.weekday < 6 && upcoming < 2) { const r = await say(A, `תקבע לי ${days % 4 === 0 ? "שיעור כפול" : "שיעור"} ל-${day.toFormat("d/M")} ב-${days % 2 ? "9" : "11:20"}`); if (!/נקבע|שיעור אחד ביום/.test(r)) { const list = (await outs(A)).at(-1); if (btns(list).length && /^\d/.test(btns(list)[0].title)) await tap(A, btns(list)[0].title); else fails.push(r); } }
        if (day.weekday < 5 && days % 3 === 0) { const r = await say(B, `אפשר ב-${day.toFormat("d/M")} ב-14?`); expect(/נקבע/.test(r)).toBe(day.toISODate()! >= (await row(B)).birthDate! && day >= DateTime.fromISO((await row(B)).birthDate!, { zone: TZ }).plus({ months: 198 }) ? /נקבע/.test(r) : false); if (/התנאים של/.test(r)) await tap(B, "קראתי"); }
      }
      await sameInGoogle(`day ${days}, after booking`);
      if (days === 10) { const r = await say(A, "אני צריכה להזיז את השיעור"); expect(r).toMatch(/איזה|באיזה|יום/); await say(A, "עזוב"); }
      await until(d.set({ hour: 21, minute: 45 }));
      const silent = days >= 20 && days < 26; // a week in which he doesn't touch the phone
      const got = await news(INS);
      const q = silent ? undefined : got.findLast((m) => m.text.includes("התקיימו?"));
      if (days === 24) expect(got, "the window is closed: WhatsApp would refuse").toEqual([]);
      if (days === 26) {
        const r = await say(INS, "היום");
        expect(r).toContain("מה שלא הצלחתי לשלוח"); expect(r).toContain("שיעור חדש"); expect(r).toContain("התקיימו?");
        await tap(INS, "כולם התקיימו"); expect(await say(INS, "היום")).not.toContain("מה שלא הצלחתי"); // once
      } else if (!q && !silent && got.length && btns(got.at(-1)).some((x) => x.id === "seen")) expect(await tap(INS, "ראיתי 👍")).toBe("");
      if (q) {
        const before = await counted(A);
        if (days % 9 === 0 && btns(q).length) { await tap(INS, "היה שינוי"); await tap(INS, "כל השאר התקיימו"); } else await tap(INS, "כולם התקיימו");
        expect(await counted(A)).toBeGreaterThanOrEqual(before);
      }
      await sameInGoogle(`day ${days}, evening`);
      if (days % 7 === 0 && !silent) await say(INS, "קיבלתי 720 מנועה לוי ביט");
      await until(d.plus({ days: 1 }).set({ hour: 9, minute: 0 }));
      await news(A); await news(B); await news(INS);
    }
    expect(fails).toEqual([]);
    const conf = (await lessons(A)).filter((l) => l.confirmedAt).reduce((a, l) => a + l.units / 100, 0);
    expect(await counted(A)).toBe(conf); expect(conf).toBeGreaterThanOrEqual(28);

    // the younger one never had a lesson before the day
    const first = (await lessons(B)).filter((l) => l.status !== "cancelled")[0];
    expect(DateTime.fromJSDate(first.startAt, { zone: TZ }).toISODate()! >= DateTime.fromISO((await row(B)).birthDate!, { zone: TZ }).plus({ months: 198 }).toISODate()!).toBe(true);

    for (const t of ["נועה לוי עברה תאוריה 3.11", "רשמתי את נועה לוי בברוש", "נועה לוי עברה פנימי", "נועה לוי שילמה אגרה", "נועה לוי למדה חניה"]) expect(await say(INS, t), t).toContain("נרשם ✅");
    expect(await say(INS, "מה חסר לנועה לוי")).toContain("לא חסר כלום");
    const test = now().plus({ days: now().weekday >= 4 ? 5 : 2 });
    expect(await say(INS, `טסט לנועה לוי ${test.toFormat("d/M")} ב-7:40`)).toContain("07:40");
    await until(test.minus({ days: 1 }).set({ hour: 9 }));
    await news(INS); expect(await say(INS, "מחר")).toContain("לא הצלחתי לשלוח לנועה לוי תזכורת לטסט"); // she hasn't written for days: he knows in time
    const caught = await say(A, "מה קורה?"); expect(caught).toContain("07:40"); expect(caught).toContain("תזכורת לטסט");
    await until(now().set({ hour: 20, minute: 30 })); expect((await news(INS)).map((m) => m.text).join()).toContain("07:40 נועה לוי (טסט)"); await tap(INS, "ראיתי 👍");
    await sameInGoogle("after the test was booked");
    await until(test.set({ hour: 21, minute: 45 }));
    await say(A, "סיימתי את הטסט, מחכה לתוצאה"); await news(INS); await tap(INS, "עבר"); await tap(INS, "כן");
    expect((await news(A)).map((m) => m.text).join()).toContain("אסור לנהוג לפני"); expect((await row(A)).status).toBe("passed");
    // and a slip at the very end is taken back
    await say(INS, "בטל פעולה אחרונה"); await tap(INS, "כן, לבטל"); expect((await row(A)).status).toBe("active"); expect((await news(A)).map((m) => m.text).join()).toContain("תיקון");
    await sameInGoogle("the end");
    const bad = (await (await getDb()).select().from(schema.events).where(and(eq(schema.events.businessId, b.id), eq(schema.events.level, "error")))).map((e) => e.message);
    expect(bad).toEqual([]);
  }, 600_000);
});
