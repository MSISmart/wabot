import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { DateTime } from "luxon";
import { and, asc, eq } from "drizzle-orm";
import { getDb, schema } from "@/db";
import type { Business, Student } from "@/db/schema";
import { generateKeyPairSync, createVerify } from "node:crypto";
import { bookLesson } from "@/driving/core";
import { calendarLink, disconnectCalendar, parseEmail, shareCalendar, syncCalendar } from "@/driving/calendar";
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
const keys = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const ACCOUNT = JSON.stringify({ type: "service_account", client_email: "bot@wabot.iam.gserviceaccount.com", private_key: keys.privateKey });
type Acl = { id: string; role: string; scope: { type: string; value: string } };
const g = { cals: new Map<string, Map<string, Ev>>(), acl: new Map<string, Acl[]>(), mails: [] as string[], calls: [] as string[], fail: null as null | RegExp, down: false, n: 0, onPut: null as null | (() => Promise<void>) };
const res = (status: number, body: unknown = {}) => new Response(status === 204 ? null : JSON.stringify(body), { status });
const gone = (status: number, reason: string) => res(status, { error: { code: status, message: reason, errors: [{ reason }] } });
async function fakeGoogle(input: string | URL | Request, init: RequestInit = {}) {
  const url = new URL(String(input)), method = init.method ?? "GET";
  g.calls.push(`${method} ${url.pathname}`);
  if (g.down) return gone(503, "backendError");
  if (url.host === "oauth2.googleapis.com") {
    // the real check: our key signed a request in the name of the service account
    const [h, p, sig] = new URLSearchParams(String(init.body)).get("assertion")!.split(".");
    const claims = JSON.parse(Buffer.from(p, "base64url").toString());
    const ok = createVerify("RSA-SHA256").update(`${h}.${p}`).verify(keys.publicKey, sig, "base64url") && claims.iss === "bot@wabot.iam.gserviceaccount.com" && claims.exp - claims.iat <= 3600;
    return ok ? res(200, { access_token: "at", expires_in: 3600 }) : res(400, { error: "invalid_grant" });
  }
  if (g.fail?.test(`${method} ${url.pathname}`)) return gone(500, "backendError");
  const parts = url.pathname.replace("/calendar/v3", "").split("/").filter(Boolean).map(decodeURIComponent);
  if (parts.length === 1 && method === "POST") { const id = `cal${++g.n}@group.calendar.google.com`; g.cals.set(id, new Map()); g.acl.set(id, [{ id: "user:bot", role: "owner", scope: { type: "user", value: "bot" } }]); return res(200, { id }); }
  const cal = g.cals.get(parts[1]);
  if (!cal) return gone(404, "notFound");
  if (parts.length === 2) { if (method !== "DELETE") return gone(400, "invalid"); g.cals.delete(parts[1]); g.acl.delete(parts[1]); return res(204); }
  if (parts[2] === "acl") {
    const rules = g.acl.get(parts[1])!;
    if (method === "GET") return res(200, { items: rules });
    if (method === "DELETE") { g.acl.set(parts[1], rules.filter((r) => r.id !== parts[3])); return res(204); }
    const r = JSON.parse(String(init.body)) as Acl;
    if (/not-google/.test(r.scope.value)) return gone(400, "invalidSharingRequest");
    rules.push({ ...r, id: `user:${r.scope.value}` });
    if (url.searchParams.get("sendNotifications") === "true") g.mails.push(r.scope.value);
    return res(200, r);
  }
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
  process.env.GOOGLE_SERVICE_ACCOUNT = ACCOUNT;
  vi.stubGlobal("fetch", fakeGoogle);
});
afterAll(() => { vi.unstubAllGlobals(); delete process.env.GOOGLE_SERVICE_ACCOUNT; });
beforeEach(async () => {
  Object.assign(g, { cals: new Map(), acl: new Map(), mails: [], calls: [], fail: null, down: false, onPut: null });
  b = await createBusiness({ name: `מורה ${++n}`, kind: "driving", address: "", ownerPhone: INSTRUCTOR });
  wa = `97252${String(2000000 + n)}`;
  const { contact } = await contactFor(b, wa);
  await contactFor(b, INSTRUCTOR);
  await (await db()).update(schema.conversations).set({ lastInboundAt: new Date() }).where(eq(schema.conversations.businessId, b.id));
  [s] = await (await db()).insert(schema.students).values({ businessId: b.id, contactId: contact.id, phone: wa, firstName: "דני", lastName: "כהן", street: "הרצל", houseNumber: "5", city: "חולון", gear: "auto", status: "active", welcomedAt: new Date() }).returning();
});
const DANI = "dani@gmail.com";
const connect = async (to = DANI) => { const r = await shareCalendar(b, to); if (!r.ok) throw new Error(r.error); };
/** Who can open the calendar right now, besides us. */
const readers = async () => { const l = await calendarLink(b.id); return l ? g.acl.get(l.calendarId)!.filter((r) => r.role !== "owner").map((r) => `${r.scope.value}:${r.role}`) : []; };
const lastMsg = async () => {
  const { conversation } = await contactFor(b, INSTRUCTOR);
  const rows = await (await db()).select().from(schema.messages).where(and(eq(schema.messages.conversationId, conversation.id), eq(schema.messages.direction, "out"))).orderBy(asc(schema.messages.createdAt));
  const m = rows.at(-1)!;
  return { text: m.body, ids: ((m.payload as { buttons?: { id: string }[] }).buttons ?? []).map((x) => x.id) };
};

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
    expect(await syncCalendar(b.id)).toBe("same"); // sharing already wrote them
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
    await connect(); await book(D(0), "10:00");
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

  it("the calendar was deleted in Google: a new one is made and filled", async () => {
    await book(D(0), "10:00"); await connect(); await syncCalendar(b.id);
    g.cals.clear();
    await book(D(1), "10:00");
    expect(await syncCalendar(b.id)).toBe("synced");
    expect(await titles()).toEqual(["Mon 10:00 דני כהן", "Tue 10:00 דני כהן"]);
    expect(await readers()).toEqual(["dani@gmail.com:reader"]);
    expect(g.cals.size).toBe(1);
  });

  it("no-show and tests are named", async () => {
    await connect();
    const r = await book(D(0), "10:00"); await book(D(1), "10:00", 200, { kind: "external_test", fixedPrice: 229 });
    if (r.ok) await (await db()).update(schema.lessons).set({ status: "no_show" }).where(eq(schema.lessons.id, r.lesson.id));
    await syncCalendar(b.id);
    expect(await titles()).toEqual(["Mon 10:00 לא הגיע: דני כהן", "Tue 10:00 טסט: דני כהן"]);
  });
});

describe("who may see the calendar", () => {
  it("read only, one person; a new address replaces the old one", async () => {
    await book(D(0), "10:00"); await connect();
    expect(await readers()).toEqual(["dani@gmail.com:reader"]);
    await connect("new@gmail.com");
    expect(await readers()).toEqual(["new@gmail.com:reader"]);
    expect(g.mails).toEqual(["dani@gmail.com", "new@gmail.com"]);
    expect(await titles()).toEqual(["Mon 10:00 דני כהן"]);
    expect(g.cals.size).toBe(1);
  });
  it("Google fails half way: what we say about who has access is still true", async () => {
    await connect();
    g.fail = /^DELETE .*\/acl\//; // the old address can't be removed
    expect((await shareCalendar(b, "new@gmail.com")).ok).toBe(false);
    expect((await calendarLink(b.id))!.sharedWith).toBe(DANI);
    expect(await readers()).toEqual(["dani@gmail.com:reader"]);
    g.fail = null;
    expect((await shareCalendar(b, "x@not-google.com")).ok).toBe(false); // removed the old, refused the new
    expect((await calendarLink(b.id))!.sharedWith).toBe("");
    expect(await readers()).toEqual([]);
    expect(await syncCalendar(b.id)).toBe("off");
    await connect();
    expect(await readers()).toEqual(["dani@gmail.com:reader"]);
  });
  it("a calendar that can't be shared again is not left behind", async () => {
    await book(D(0), "10:00"); await connect();
    g.cals.clear(); g.acl.clear(); g.fail = /^POST .*\/acl$/;
    await book(D(1), "10:00");
    expect(await syncCalendar(b.id)).toBe("failed");
    expect(g.cals.size).toBe(0);
    g.fail = null;
    expect(await syncCalendar(b.id)).toBe("synced");
    expect(await readers()).toEqual(["dani@gmail.com:reader"]);
    expect(await titles()).toHaveLength(2);
  });
  it("disconnecting deletes the calendar; if Google fails it stays listed as shared", async () => {
    await connect(); g.down = true;
    expect((await disconnectCalendar(b.id)).ok).toBe(false);
    expect((await calendarLink(b.id))!.sharedWith).toBe(DANI);
    g.down = false;
    expect((await disconnectCalendar(b.id)).ok).toBe(true);
    expect(g.cals.size).toBe(0);
    expect(await calendarLink(b.id)).toBeUndefined();
    expect(await syncCalendar(b.id)).toBe("off");
  });
  it("two instructors never see each other's lessons", async () => {
    await book(D(0), "10:00"); await connect();
    const first = b;
    const other = await createBusiness({ name: "אחר", kind: "driving", address: "", ownerPhone: "" });
    await shareCalendar(other, "other@gmail.com");
    const o = (await calendarLink(other.id))!;
    expect(g.cals.get(o.calendarId)!.size).toBe(0);
    expect(o.calendarId).not.toBe((await calendarLink(first.id))!.calendarId);
    expect(await readers()).toEqual(["dani@gmail.com:reader"]);
  });
});

describe("the instructor's chat", () => {
  const yesId = async () => (await lastMsg()).ids[0];
  it("asks for the address, repeats it, and shares only after a yes", async () => {
    await book(D(0), "10:00");
    await say(INSTRUCTOR, "חבר יומן גוגל");
    expect((await lastMsg()).text).toContain("לאיזו כתובת");
    await say(INSTRUCTOR, "dani@gmail");
    expect((await lastMsg()).text).toContain("לא נראית שלמה");
    await say(INSTRUCTOR, "Dani.Cohen+car@Gmail.com תודה");
    expect((await lastMsg()).text).toContain("\ndani.cohen+car@gmail.com\n");
    expect(g.mails).toEqual([]);
    await tap(INSTRUCTOR, await yesId());
    expect((await lastMsg()).text).toContain("שיתפתי ✅");
    expect(await readers()).toEqual(["dani.cohen+car@gmail.com:reader"]);
    expect(await titles()).toEqual(["Mon 10:00 דני כהן"]);
    await say(INSTRUCTOR, "היומן מחובר?");
    expect((await lastMsg()).text).toContain("dani.cohen+car@gmail.com ומעודכן ✅");
  });
  it("a correction, a no, and a tap on an old button never share with the wrong person", async () => {
    await say(INSTRUCTOR, "חבר יומן גוגל wrong@gmail.com");
    const old = await yesId();
    await say(INSTRUCTOR, "לא נכון, right@gmail.com");
    const right = await yesId();
    await tap(INSTRUCTOR, old);
    expect((await lastMsg()).text).toContain("לא פעילה");
    expect(g.mails).toEqual([]);
    await say(INSTRUCTOR, "חבר יומן גוגל right@gmail.com");
    await say(INSTRUCTOR, "לא");
    expect((await lastMsg()).text).toContain("לא שיתפתי");
    await tap(INSTRUCTOR, right);
    expect(g.mails).toEqual([]);
    await say(INSTRUCTOR, "חבר יומן גוגל right@gmail.com");
    await say(INSTRUCTOR, "כן");
    expect(g.mails).toEqual(["right@gmail.com"]);
  });
  it("another command in the middle is done as usual, and nothing is shared", async () => {
    await say(INSTRUCTOR, "חבר יומן גוגל dani@gmail.com");
    await say(INSTRUCTOR, "מי חייב");
    expect((await lastMsg()).text).toContain("חייב");
    await say(INSTRUCTOR, "חבר יומן גוגל");
    await tap(INSTRUCTOR, `pick:${s.id}`); // an old button of another question
    expect((await lastMsg()).text).toContain("לא פעילה");
    expect(g.mails).toEqual([]);
  });
  it("changing the address and disconnecting ask first", async () => {
    await connect();
    await say(INSTRUCTOR, "חבר יומן אחר");
    await say(INSTRUCTOR, "new@gmail.com");
    await say(INSTRUCTOR, "כן");
    expect(await readers()).toEqual(["new@gmail.com:reader"]);
    await say(INSTRUCTOR, "נתק יומן");
    expect(g.cals.size).toBe(1);
    await say(INSTRUCTOR, "לא");
    expect(g.cals.size).toBe(1);
    await say(INSTRUCTOR, "נתק יומן"); await tap(INSTRUCTOR, await yesId());
    expect((await lastMsg()).text).toContain("ניתקתי ✅");
    expect(g.cals.size).toBe(0);
  });
  it("an address Google refuses is told, in plain words", async () => {
    await say(INSTRUCTOR, "חבר יומן גוגל x@not-google.com"); await say(INSTRUCTOR, "כן");
    expect((await lastMsg()).text).toContain("גוגל לא קיבל");
  });
  it("a student can't connect a calendar, and other sentences are not taken", async () => {
    await say(wa, "חבר יומן גוגל evil@gmail.com"); await say(wa, "כן");
    await say(INSTRUCTOR, "מחר");
    expect((await lastMsg()).text).toContain("אין שיעורים");
    expect(g.calls).toEqual([]);
  });
  it("without Google's key, or with a broken one, it says so and nothing else changes", async () => {
    for (const v of ["", "{not json", '{"client_email":"x"}']) {
      process.env.GOOGLE_SERVICE_ACCOUNT = v;
      await say(INSTRUCTOR, "חבר יומן גוגל");
      expect((await lastMsg()).text).toContain("עוד לא הופעל");
      expect(await syncCalendar(b.id)).toBe("off");
    }
    process.env.GOOGLE_SERVICE_ACCOUNT = ACCOUNT;
  });
  it("finds the address in a sentence", () => {
    expect(parseEmail("המייל שלי הוא a.b-c@mail.co.il.")).toBe("a.b-c@mail.co.il");
    expect(parseEmail("אין לי")).toBeNull();
  });
});
