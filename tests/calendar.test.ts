import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { DateTime } from "luxon";
import { and, asc, eq } from "drizzle-orm";
import { getDb, schema } from "@/db";
import type { Business, Student } from "@/db/schema";
import { bookLesson, encryptId } from "@/driving/core";
import { calendarCommand, calendarLink, connectCalendar, disconnectCalendar, syncCalendar } from "@/driving/calendar";
import { runDrivingJobs } from "@/driving/jobs";
import { contactFor } from "@/driving/notify";
import { processInbound } from "@/engine/engine";
import { createBusiness } from "@/lib/setup";

process.env.DEBOUNCE_MS = "0";
process.env.WABOT_FAKE_SEND = "1";
const TZ = "Asia/Jerusalem";
const INSTRUCTOR = "972501111111";
// Next week's Monday and the days after it: always in the real future.
const MON = DateTime.now().setZone(TZ).plus({ weeks: 1 }).set({ weekday: 1, hour: 10, minute: 0, second: 0, millisecond: 0 });
const D = (n: number) => MON.plus({ days: n }).toISODate()!;

// ---------- a small Google Calendar that behaves like the real one where it matters ----------
type Ev = { id: string; status: string; summary: string; location: string; description: string; start: { dateTime: string }; end: { dateTime: string }; extendedProperties?: { private: Record<string, string> } };
const g = { cals: new Map<string, Map<string, Ev>>(), calls: [] as string[], revoked: false, down: false, n: 0, onPut: null as null | (() => Promise<void>) };
const res = (status: number, body: unknown = {}) => new Response(status === 204 ? null : JSON.stringify(body), { status });
const gone = (status: number, reason: string) => res(status, { error: { code: status, message: reason, errors: [{ reason }] } });
async function fakeGoogle(input: string | URL | Request, init: RequestInit = {}) {
  const url = new URL(String(input)), method = init.method ?? "GET";
  g.calls.push(`${method} ${url.pathname}`);
  if (g.down) return gone(503, "backendError");
  if (url.host === "oauth2.googleapis.com") {
    if (url.pathname === "/revoke") return res(200);
    return g.revoked ? res(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." }) : res(200, { access_token: "at", expires_in: 3600 });
  }
  const parts = url.pathname.replace("/calendar/v3", "").split("/").filter(Boolean).map(decodeURIComponent);
  if (parts.length === 1 && method === "POST") { const id = `cal${++g.n}@group.calendar.google.com`; g.cals.set(id, new Map()); return res(200, { id }); }
  const cal = g.cals.get(parts[1]);
  if (!cal) return gone(404, "notFound");
  if (parts.length === 2) return res(200, { id: parts[1] });
  const body = init.body ? (JSON.parse(String(init.body)) as Ev) : null;
  if (parts.length === 3 && method === "GET") {
    const min = Date.parse(url.searchParams.get("timeMin")!);
    const all = [...cal.values()].filter((e) => e.status !== "cancelled" && Date.parse(e.end.dateTime) > min && e.extendedProperties?.private.wabot === "1");
    const at = +(url.searchParams.get("pageToken") ?? 0); // pages of 2, to check paging
    return res(200, { items: all.slice(at, at + 2), ...(all.length > at + 2 ? { nextPageToken: String(at + 2) } : {}) });
  }
  if (parts.length === 3) {
    await g.onPut?.();
    if (!/^[a-v0-9]{5,1024}$/.test(body!.id)) return gone(400, "invalid");
    if (cal.has(body!.id)) return gone(409, "duplicate"); // a deleted event keeps its id
    cal.set(body!.id, { ...body!, status: "confirmed" });
    return res(200, body);
  }
  const cur = cal.get(parts[3]);
  if (!cur) return gone(404, "notFound");
  if (method === "DELETE") { if (cur.status === "cancelled") return gone(410, "deleted"); cur.status = "cancelled"; return res(204); }
  await g.onPut?.();
  cal.set(parts[3], body!);
  return res(200, body);
}

let b: Business, s: Student, wa = "", n = 0;
const db = () => getDb();
const live = async () => [...(g.cals.get((await calendarLink(b.id))!.calendarId)?.values() ?? [])].filter((e) => e.status !== "cancelled").sort((x, y) => x.start.dateTime.localeCompare(y.start.dateTime));
const titles = async () => (await live()).map((e) => `${DateTime.fromISO(e.start.dateTime, { zone: TZ }).toFormat("ccc HH:mm", { locale: "en" })} ${e.summary}`);
const say = (who: string, text: string) => processInbound(b.id, who, "", { kind: "text", text });
const tap = (who: string, id: string) => processInbound(b.id, who, "", { kind: "reply", text: id, replyId: id });
async function texts(who: string) {
  const { conversation } = await contactFor(b, who);
  return (await (await db()).select().from(schema.messages).where(and(eq(schema.messages.conversationId, conversation.id), eq(schema.messages.direction, "out"))).orderBy(asc(schema.messages.createdAt))).map((m) => m.body);
}
const errors = async () => (await db()).select().from(schema.events).where(and(eq(schema.events.businessId, b.id), eq(schema.events.type, "calendar_failed")));
const book = (date: string, time: string, units = 100, extra = {}) => bookLesson(b, { student: s, dateISO: date, time, units, source: "instructor", ignoreHours: true, ...extra });

beforeAll(() => {
  process.env.GOOGLE_CLIENT_ID = "id"; process.env.GOOGLE_CLIENT_SECRET = "secret";
  vi.stubGlobal("fetch", fakeGoogle);
});
afterAll(() => { vi.unstubAllGlobals(); delete process.env.GOOGLE_CLIENT_ID; delete process.env.GOOGLE_CLIENT_SECRET; });
beforeEach(async () => {
  Object.assign(g, { cals: new Map(), calls: [], revoked: false, down: false, onPut: null });
  b = await createBusiness({ name: `מורה ${++n}`, kind: "driving", address: "", ownerPhone: INSTRUCTOR });
  wa = `97252${String(2000000 + n)}`;
  const { contact } = await contactFor(b, wa);
  await contactFor(b, INSTRUCTOR);
  await (await db()).update(schema.conversations).set({ lastInboundAt: new Date() }).where(eq(schema.conversations.businessId, b.id));
  [s] = await (await db()).insert(schema.students).values({ businessId: b.id, contactId: contact.id, phone: wa, firstName: "דני", lastName: "כהן", street: "הרצל", houseNumber: "5", city: "חולון", gear: "auto", status: "active", welcomedAt: new Date() }).returning();
});
const connect = () => connectCalendar(b, { access_token: "at", refresh_token: `rt${n}` });

describe("lessons in the instructor's Google Calendar", () => {
  it("a whole WhatsApp conversation: book, move, cancel", async () => {
    await connect();
    await say(wa, `תקבע לי ב-${DateTime.fromISO(D(1)).toFormat("d/M")} ב-10:00`);
    expect(await titles()).toEqual(["Tue 10:00 דני כהן"]);
    const [e] = await live();
    expect(e.location).toBe("הרצל 5, חולון");
    expect(e.description).toContain(`0${wa.slice(3)}`);
    expect(Date.parse(e.end.dateTime) - Date.parse(e.start.dateTime)).toBe(40 * 60_000);

    await say(wa, "אפשר להזיז את השיעור?");
    await tap(wa, `day:${D(2)}`);
    await tap(wa, `slot:${D(2)}:12:00`);
    expect(await titles()).toEqual(["Wed 12:00 דני כהן"]);

    await say(INSTRUCTOR, "בטל לדני");
    expect(await titles()).toEqual([]);
  });

  it("the instructor books and the calendar follows, with the lesson's length", async () => {
    await connect();
    await say(INSTRUCTOR, `תקבע לדני ${DateTime.fromISO(D(3)).toFormat("d/M")} ב-9 כפול`);
    expect(await titles()).toEqual(["Thu 09:00 דני כהן (כפול)"]);
  });

  it("connecting writes the lessons that were booked before; other instructors are untouched", async () => {
    await book(D(0), "10:00"); await book(D(1), "11:00", 150); await book(D(2), "12:00"); await book(D(3), "13:00"); await book(D(4), "08:00");
    await connect();
    expect(await syncCalendar(b.id)).toBe("synced");
    expect(await titles()).toEqual(["Mon 10:00 דני כהן", "Tue 11:00 דני כהן (שיעור וחצי)", "Wed 12:00 דני כהן", "Thu 13:00 דני כהן", "Fri 08:00 דני כהן"]);
    expect(g.cals.size).toBe(1);
  });

  it("an unchanged schedule makes no call to Google", async () => {
    await book(D(0), "10:00"); await connect(); await syncCalendar(b.id);
    g.calls = [];
    expect(await syncCalendar(b.id)).toBe("same");
    await say(wa, "תודה");
    expect(g.calls).toEqual([]);
  });

  it("leaves the instructor's own events alone", async () => {
    await connect();
    const cal = g.cals.get((await calendarLink(b.id))!.calendarId)!;
    cal.set("mine0", { id: "mine0", status: "confirmed", summary: "רופא", location: "", description: "", start: { dateTime: `${D(0)}T10:00:00+02:00` }, end: { dateTime: `${D(0)}T11:00:00+02:00` } });
    await book(D(1), "10:00"); await syncCalendar(b.id);
    expect((await live()).map((e) => e.summary).sort()).toEqual(["דני כהן", "רופא"].sort());
  });

  it("an event deleted or dragged in Google comes back at the next change", async () => {
    await book(D(0), "10:00"); await book(D(1), "10:00"); await connect(); await syncCalendar(b.id);
    const [x, y] = await live();
    x.status = "cancelled"; y.start.dateTime = `${D(1)}T15:00:00+02:00`; y.end.dateTime = `${D(1)}T15:40:00+02:00`;
    await book(D(2), "10:00"); await syncCalendar(b.id);
    expect(await titles()).toEqual(["Mon 10:00 דני כהן", "Tue 10:00 דני כהן", "Wed 10:00 דני כהן"]);
  });

  it("a lesson booked while the calendar is being written is not lost", async () => {
    await book(D(0), "10:00"); await connect();
    let once = true;
    g.onPut = async () => { if (once) { once = false; await book(D(1), "10:00"); } }; // no second sync: this one must notice
    await syncCalendar(b.id);
    expect(await titles()).toEqual(["Mon 10:00 דני כהן", "Tue 10:00 דני כהן"]);
  });

  it("Google is down: the student still gets an answer, one error is logged, and the cron repairs it", async () => {
    await connect(); g.down = true;
    await say(wa, `תקבע לי ב-${DateTime.fromISO(D(1)).toFormat("d/M")} ב-10:00`);
    expect((await texts(wa)).at(-1)).toContain("נקבע ✅");
    await runDrivingJobs(); await runDrivingJobs();
    expect(await errors()).toHaveLength(1);
    g.down = false;
    await runDrivingJobs();
    expect(await titles()).toEqual(["Tue 10:00 דני כהן"]);
    expect((await calendarLink(b.id))!.lastError).toBeNull();
  });

  it("the permission was removed: told once, in the daytime, and a new connection works", async () => {
    await connect(); g.revoked = true;
    // a fresh server has no access token in memory
    await (await db()).update(schema.calendarLinks).set({ refreshTokenEnc: encryptId(`rt${n}`) }).where(eq(schema.calendarLinks.businessId, b.id));
    await book(D(0), "10:00");
    expect(await syncCalendar(b.id)).toBe("failed");
    expect((await calendarLink(b.id))!.status).toBe("broken");
    const day = MON.minus({ weeks: 1 }), night = day.set({ hour: 23 }).toJSDate(), noon = day.set({ hour: 12 }).toJSDate();
    await runDrivingJobs(night);
    const told = async () => (await texts(INSTRUCTOR)).filter((t) => t.includes("יומן גוגל נותק")).length;
    expect(await told()).toBe(0);
    await runDrivingJobs(noon); await runDrivingJobs(noon);
    expect(await told()).toBe(1);
    g.revoked = false;
    await connect(); await syncCalendar(b.id);
    expect(await titles()).toEqual(["Mon 10:00 דני כהן"]);
    expect(g.cals.size).toBe(1); // the same calendar, not a second one
  });

  it("the calendar was deleted in Google: a new one is made and filled", async () => {
    await book(D(0), "10:00"); await connect(); await syncCalendar(b.id);
    g.cals.clear();
    await book(D(1), "10:00");
    expect(await syncCalendar(b.id)).toBe("synced");
    expect(await titles()).toEqual(["Mon 10:00 דני כהן", "Tue 10:00 דני כהן"]);
  });

  it("no-show and tests are named; the token is stored encrypted", async () => {
    await connect();
    const r = await book(D(0), "10:00"); await book(D(1), "10:00", 200, { kind: "external_test", fixedPrice: 229 });
    if (r.ok) await (await db()).update(schema.lessons).set({ status: "no_show" }).where(eq(schema.lessons.id, r.lesson.id));
    await syncCalendar(b.id);
    expect(await titles()).toEqual(["Mon 10:00 לא הגיע: דני כהן", "Tue 10:00 טסט: דני כהן"]);
    expect((await calendarLink(b.id))!.refreshTokenEnc).not.toContain(`rt${n}`);
  });
});

describe("the instructor's commands", () => {
  it("connect, status, disconnect", async () => {
    await say(INSTRUCTOR, "חבר יומן גוגל");
    expect((await texts(INSTRUCTOR)).at(-1)).toMatch(/\/api\/google\/connect\/\S+/);
    await connect();
    await say(INSTRUCTOR, "היומן מחובר?");
    expect((await texts(INSTRUCTOR)).at(-1)).toContain("מחובר ומעודכן ✅");
    await say(INSTRUCTOR, "תחבר את היומן מחדש");
    expect((await texts(INSTRUCTOR)).at(-1)).toContain("/api/google/connect/");
    await say(INSTRUCTOR, "נתק יומן");
    expect((await texts(INSTRUCTOR)).at(-1)).toContain("ניתקתי");
    expect(await calendarLink(b.id)).toBeUndefined();
    expect(await disconnectCalendar(b.id)).toBe(false);
  });
  it("a student never gets the link, and other sentences are not taken", async () => {
    await say(wa, "חבר יומן גוגל");
    expect((await texts(wa)).join()).not.toContain("/api/google/");
    for (const t of ["מחר", "מה יש לי ביומן מחר", "תחסום מחר 12-14", "מי חייב"]) expect(await calendarCommand(b, t)).toBeNull();
  });
  it("without Google keys it says so and nothing else changes", async () => {
    const id = process.env.GOOGLE_CLIENT_ID; delete process.env.GOOGLE_CLIENT_ID;
    expect(await calendarCommand(b, "חבר יומן גוגל")).toContain("עוד לא הופעל");
    expect(await syncCalendar(b.id)).toBe("off");
    process.env.GOOGLE_CLIENT_ID = id;
  });
});
