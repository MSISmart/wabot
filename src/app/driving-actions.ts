"use server";

import { DateTime } from "luxon";
import { and, eq } from "drizzle-orm";
import { redirect } from "next/navigation";
import { getDb, schema } from "@/db";
import type { Student } from "@/db/schema";
import { bookLesson, encryptId, fullName, normPhone, settingsOf, validIsraeliId } from "@/driving/core";
import { travelKey } from "@/driving/weekly/plan";
import { slotFreed } from "@/driving/weekly/week";
import { calendarChanged, disconnectCalendar, parseEmail, shareCalendar } from "@/driving/calendar";
import { approvedMessage } from "@/driving/messages";
import { alertInstructor, messageStudent } from "@/driving/notify";
import { validDate } from "@/driving/readiness";
import { drivingSettings, type Charge, type DrivingSettings } from "@/driving/settings";
import { requireBusiness } from "@/lib/auth";
import { logEvent } from "@/lib/log";

const s = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const n = (f: FormData, k: string, min: number, max: number, def: number) => {
  const v = Number(s(f, k));
  return Number.isFinite(v) && s(f, k) !== "" ? Math.min(max, Math.max(min, Math.round(v))) : def;
};
function back(path: string, kind: "ok" | "error", msg: string): never {
  redirect(`${path}${path.includes("?") ? "&" : "?"}${kind}=${encodeURIComponent(msg)}`);
}
/** A date field: a real date or nothing. */
const day = (f: FormData, k: string) => (validDate(s(f, k)) ? s(f, k) : null);
/** A checkbox that means "I marked it": keeps the first time it was marked. */
const marked = (f: FormData, k: string, old: Date | null) => (f.get(k) ? old ?? new Date() : null);
const isUuid = (v: string) => /^[0-9a-f-]{36}$/i.test(v);
const nis = (x: number) => `${x.toLocaleString("he-IL")} ₪`;

async function studentOf(bid: string, sid: string) {
  const db = await getDb();
  if (!isUuid(sid)) return null;
  const [st] = await db.select().from(schema.students).where(and(eq(schema.students.id, sid), eq(schema.students.businessId, bid))).limit(1);
  return st ?? null;
}

// ---------- students ----------
export async function addStudentAction(bid: string, f: FormData) {
  await requireBusiness(bid);
  const phone = normPhone(s(f, "phone"));
  if (phone.length < 11) back(`/b/${bid}/students`, "error", "מספר טלפון לא תקין");
  const db = await getDb();
  const [created] = await db.insert(schema.students).values({
    businessId: bid, phone, firstName: s(f, "firstName"), lastName: s(f, "lastName"), street: s(f, "street"), houseNumber: s(f, "houseNumber"),
    city: s(f, "city"), gear: (s(f, "gear") as Student["gear"]) || "", priorLessons: n(f, "priorLessons", 0, 200, 0),
    // Added by hand = accepted by him. What he didn't mark stays open, and blocks a lesson until he does.
    birthDate: day(f, "birthDate"), medicalSeenAt: f.get("medicalSeen") ? new Date() : null, sms2Status: f.get("medicalSeen") ? "approved" : "missing",
    status: "active", welcomedAt: new Date(),
  }).onConflictDoNothing().returning();
  if (!created) back(`/b/${bid}/students`, "error", "כבר קיים תלמיד עם המספר הזה");
  redirect(`/b/${bid}/students/${created.id}?ok=${encodeURIComponent("התלמיד נוסף")}`);
}

export async function saveStudentAction(bid: string, sid: string, f: FormData) {
  await requireBusiness(bid);
  const st = await studentOf(bid, sid);
  const path = `/b/${bid}/students/${sid}`;
  if (!st) back(`/b/${bid}/students`, "error", "התלמיד לא נמצא");
  const patch: Partial<Student> = {
    firstName: s(f, "firstName"), lastName: s(f, "lastName"), street: s(f, "street"), houseNumber: s(f, "houseNumber"), city: s(f, "city"),
    gear: (s(f, "gear") as Student["gear"]) || "", priorLessons: n(f, "priorLessons", 0, 200, 0), pickup: s(f, "pickup"), notes: s(f, "notes").slice(0, 2000),
    testDate: day(f, "testDate"), birthDate: day(f, "birthDate"), medicalDate: day(f, "medicalDate"), theoryDate: day(f, "theoryDate"),
    medicalSeenAt: marked(f, "medicalSeen", st.medicalSeenAt), schoolRegisteredAt: marked(f, "registered", st.schoolRegisteredAt),
    internalTestPassedAt: marked(f, "internalPassed", st.internalTestPassedAt), feePaidAt: marked(f, "feePaid", st.feePaidAt),
    topics: settingsOf((await requireBusiness(bid)).business).topics.filter((x) => f.getAll("topic").includes(x)),
  };
  const idn = s(f, "idNumber").replace(/\D/g, "");
  if (idn) {
    if (!validIsraeliId(idn)) back(path, "error", "מספר תעודת הזהות לא תקין");
    Object.assign(patch, { idNumberEnc: encryptId(idn.padStart(9, "0")), idLast4: idn.slice(-4) });
  }
  const status = s(f, "status") as Student["status"];
  if (["active", "passed", "inactive", "pending_approval", "registering", "rejected"].includes(status)) patch.status = status;
  const db = await getDb();
  await db.update(schema.students).set(patch).where(eq(schema.students.id, sid));
  await calendarChanged(bid); // the name, phone or pickup shown in the calendar may have changed
  back(path, "ok", "הפרטים נשמרו");
}

export async function decideStudentAction(bid: string, sid: string, approve: boolean, f: FormData) {
  await requireBusiness(bid);
  const st = await studentOf(bid, sid);
  if (!st) back(`/b/${bid}/students`, "error", "התלמיד לא נמצא");
  const db = await getDb();
  const [b] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, bid));
  const cfg = settingsOf(b);
  const reason = s(f, "reason");
  let told = false;
  if (approve) {
    // Approving without having seen the ministry message is not possible from here either.
    if (!st.medicalSeenAt && !f.get("medicalSeen")) back(`/b/${bid}/students/${sid}`, "error", "לפני אישור צריך לסמן שראית את ה-SMS השני, ושהוא של התלמיד הזה");
    const seen = st.medicalSeenAt ?? new Date();
    Object.assign(st, { status: "active", medicalSeenAt: seen });
    await db.update(schema.students).set({
      status: "active", medicalSeenAt: seen, idStatus: st.idNumberEnc ? "approved" : "missing", sms2Status: "approved", idMediaUrl: null, sms1MediaUrl: null, sms2MediaUrl: null, rejectReason: "",
    }).where(eq(schema.students.id, sid));
    const m = approvedMessage(b, st);
    told = await messageStudent(b, st, m.out, { name: cfg.templates.studentNotice, params: [st.firstName, m.short] });
  } else {
    await db.update(schema.students).set({
      status: "rejected", rejectReason: reason, idStatus: st.idStatus === "pending" ? "missing" : st.idStatus, sms1Status: st.sms1Status === "pending" ? "missing" : st.sms1Status,
      sms2Status: st.sms2Status === "pending" ? "missing" : st.sms2Status, idMediaUrl: null, sms1MediaUrl: null, sms2MediaUrl: null,
    }).where(eq(schema.students.id, sid));
    told = await messageStudent(b, st, `היי ${st.firstName}, המורה עבר על הפרטים ועוד אי אפשר להתחיל.${reason ? `\nהסיבה: ${reason}` : ""}\nאפשר לשלוח שוב את המסמכים כאן, ואעביר אותם לאישור.`,
      { name: cfg.templates.studentNotice, params: [st.firstName, `ההרשמה לא אושרה${reason ? `: ${reason}` : ""}`] });
  }
  back(`/b/${bid}/students/${sid}`, "ok", `${approve ? "התלמיד אושר" : "התלמיד נדחה"}${told ? " וקיבל הודעה" : ". ההודעה לא יצאה כי עברו 24 שעות מאז שכתב לבוט, כדאי לעדכן בטלפון"}`);
}

// ---------- lessons ----------
export async function addLessonAction(bid: string, f: FormData) {
  const { business } = await requireBusiness(bid);
  const back2 = s(f, "back") || `/b/${bid}/schedule`;
  const st = await studentOf(bid, s(f, "studentId"));
  if (!st) back(back2, "error", "צריך לבחור תלמיד");
  const date = s(f, "date"), time = s(f, "time");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) back(back2, "error", "חסרים תאריך ושעה");
  const kind = (s(f, "kind") || "lesson") as "lesson" | "internal_test" | "external_test";
  const cfg = settingsOf(business);
  const units = Math.round(Number(s(f, "units") || "1") * 100);
  const fixed = s(f, "fixedPrice") ? n(f, "fixedPrice", 0, 10000, 0) : kind === "internal_test" ? cfg.internalTestPrice : kind === "external_test" ? cfg.externalTestPrice : null;
  const r = await bookLesson(business, { student: st, dateISO: date, time, units: Math.max(25, units), source: "dashboard", kind, fixedPrice: fixed, pickup: s(f, "pickup"), ignoreHours: true, allowGaps: !!f.get("allowGaps") });
  if (!r.ok && r.reason === "blocked") back(back2, "error", `לא נקבע, עוד אסור: ${r.blockers.map((x) => x.instructor).join(" · ")}`);
  if (!r.ok && r.reason === "gaps") back(back2, "error", `לא נקבע. לפני טסט חסר: ${r.blockers.map((x) => x.instructor).join(" · ")}. כדי לקבוע בכל זאת צריך לסמן את התיבה בטופס`);
  if (!r.ok) back(back2, "error", "השעה הזאת מתנגשת עם שיעור או חסימה");
  if (kind === "external_test") await (await getDb()).update(schema.students).set({ testDate: date }).where(eq(schema.students.id, st.id));
  if (f.get("notify")) {
    const d = DateTime.fromISO(`${date}T${time}`, { zone: business.timezone });
    const label = kind === "lesson" ? "שיעור" : kind === "internal_test" ? "טסט פנימי" : "טסט";
    await messageStudent(business, st, `היי ${st.firstName}, נקבע לך ${label} 📅 ${d.toFormat("d/M")} בשעה ${time}.`, { name: cfg.templates.studentNotice, params: [st.firstName, `נקבע לך ${label} ב-${d.toFormat("d/M")} בשעה ${time}`] });
  }
  await calendarChanged(bid);
  back(back2, "ok", "נקבע");
}

export async function lessonStatusAction(bid: string, lessonId: string, f: FormData) {
  const { business } = await requireBusiness(bid);
  const db = await getDb();
  const back2 = s(f, "back") || `/b/${bid}/schedule`;
  const [l] = isUuid(lessonId) ? await db.select().from(schema.lessons).where(and(eq(schema.lessons.id, lessonId), eq(schema.lessons.businessId, bid))).limit(1) : [];
  if (!l) back(back2, "error", "השיעור לא נמצא");
  const action = s(f, "action");
  const full = l.fixedPrice ?? Math.round((l.units * l.pricePerUnit) / 100);
  if (action === "cancel") {
    await db.update(schema.lessons).set({ status: "cancelled", cancelledAt: new Date(), cancelledBy: "dashboard", charge: 0 }).where(eq(schema.lessons.id, l.id));
    if (l.kind === "external_test") await db.update(schema.students).set({ testDate: null }).where(eq(schema.students.id, l.studentId));
    if (f.get("notify")) {
      const [st] = await db.select().from(schema.students).where(eq(schema.students.id, l.studentId));
      const d = DateTime.fromJSDate(l.startAt, { zone: business.timezone });
      await messageStudent(business, st, { type: "buttons", text: `היי ${st.firstName}, השיעור ב-${d.toFormat("d/M")} בשעה ${d.toFormat("HH:mm")} בוטל 🙏\nלקבוע מועד אחר?`, buttons: [{ id: "act:book", title: "לקבוע מועד אחר" }, { id: "act:later", title: "לא עכשיו" }] },
        { name: settingsOf(business).templates.studentNotice, params: [st.firstName, `השיעור ב-${d.toFormat("d/M")} בשעה ${d.toFormat("HH:mm")} בוטל`] });
    }
    await slotFreed(business, l, DateTime.now().setZone(business.timezone));
  } else if (action === "no_show") {
    await db.update(schema.lessons).set({ status: "no_show", confirmedAt: null, charge: n(f, "charge", 0, 10000, full) }).where(eq(schema.lessons.id, l.id));
  } else if (action === "completed") {
    await db.update(schema.lessons).set({ status: "completed", charge: null, confirmedAt: l.endAt <= new Date() ? new Date() : null }).where(eq(schema.lessons.id, l.id));
  } else if (action === "charge") {
    await db.update(schema.lessons).set({ charge: n(f, "charge", 0, 10000, 0) }).where(eq(schema.lessons.id, l.id));
  } else if (action === "delete") {
    await db.delete(schema.lessons).where(eq(schema.lessons.id, l.id));
  }
  await calendarChanged(bid);
  back(back2, "ok", "עודכן");
}

// ---------- blocks ----------
export async function addBlockAction(bid: string, f: FormData) {
  const { business } = await requireBusiness(bid);
  const date = s(f, "date"), from = s(f, "from"), to = s(f, "to");
  const path = `/b/${bid}/schedule`;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) back(path, "error", "חסר תאריך");
  const day = DateTime.fromISO(date, { zone: business.timezone });
  const start = from ? DateTime.fromISO(`${date}T${from}`, { zone: business.timezone }) : day.startOf("day");
  const end = to ? DateTime.fromISO(`${date}T${to}`, { zone: business.timezone }) : day.endOf("day");
  if (end <= start) back(path, "error", "שעת הסיום צריכה להיות אחרי שעת ההתחלה");
  const db = await getDb();
  await db.insert(schema.blocks).values({ businessId: bid, startAt: start.toJSDate(), endAt: end.toJSDate(), reason: s(f, "reason") });
  back(path, "ok", "הזמן נחסם. שיעורים שכבר נקבעו בזמן הזה לא בוטלו");
}
export async function deleteBlockAction(bid: string, blockId: string) {
  await requireBusiness(bid);
  const db = await getDb();
  if (isUuid(blockId)) await db.delete(schema.blocks).where(and(eq(schema.blocks.id, blockId), eq(schema.blocks.businessId, bid)));
  back(`/b/${bid}/schedule`, "ok", "החסימה הוסרה");
}

// ---------- payments ----------
export async function addPaymentAction(bid: string, f: FormData) {
  const { business } = await requireBusiness(bid);
  const back2 = s(f, "back") || `/b/${bid}/payments`;
  const st = await studentOf(bid, s(f, "studentId"));
  if (!st) back(back2, "error", "צריך לבחור תלמיד");
  const amount = n(f, "amount", 1, 100000, 0);
  if (!amount) back(back2, "error", "חסר סכום");
  const date = s(f, "date");
  const db = await getDb();
  await db.insert(schema.payments).values({
    businessId: bid, studentId: st.id, amount, method: s(f, "method"), notes: s(f, "notes"), receivedBy: "dashboard",
    paidAt: /^\d{4}-\d{2}-\d{2}$/.test(date) ? DateTime.fromISO(`${date}T12:00`, { zone: business.timezone }).toJSDate() : new Date(),
  });
  if (f.get("notify")) await messageStudent(business, st, `היי ${st.firstName}, קיבלנו תשלום של ${nis(amount)}${s(f, "method") ? ` ב${s(f, "method")}` : ""} 🙏`, { name: settingsOf(business).templates.studentNotice, params: [st.firstName, `התקבל תשלום של ${nis(amount)}`] });
  await logEvent(bid, "info", "payment", `תשלום ${nis(amount)} מ${fullName(st)} נרשם בדשבורד`);
  back(back2, "ok", "התשלום נרשם");
}
export async function deletePaymentAction(bid: string, paymentId: string, f: FormData) {
  await requireBusiness(bid);
  const db = await getDb();
  if (isUuid(paymentId)) await db.delete(schema.payments).where(and(eq(schema.payments.id, paymentId), eq(schema.payments.businessId, bid)));
  back(s(f, "back") || `/b/${bid}/payments`, "ok", "התשלום נמחק");
}

// ---------- Google Calendar ----------
export async function shareCalendarAction(bid: string, f: FormData) {
  const { business } = await requireBusiness(bid);
  const path = `/b/${bid}/settings`;
  const email = parseEmail(s(f, "email"));
  if (!email || email !== s(f, "email").toLowerCase()) back(path, "error", "כתובת המייל לא תקינה");
  if (email !== s(f, "email2").toLowerCase()) back(path, "error", "שתי הכתובות לא זהות, אז היומן לא שותף. כדאי לבדוק כל אות");
  const r = await shareCalendar(business, email);
  if (!r.ok) back(path, "error", `השיתוף לא הצליח: ${r.error.slice(0, 160)}`);
  await alertInstructor(business, `יומן השיעורים שותף עכשיו עם ${email}. הכתובת לא שלך? כתוב לי: נתק יומן`);
  back(path, "ok", `היומן שותף עם ${email}. גוגל שולח לשם מייל עם קישור להוספה`);
}
export async function disconnectCalendarAction(bid: string) {
  await requireBusiness(bid);
  const r = await disconnectCalendar(bid);
  if (!r.ok) back(`/b/${bid}/settings`, "error", `הניתוק לא הצליח, והיומן עדיין משותף: ${r.error.slice(0, 160)}`);
  back(`/b/${bid}/settings`, "ok", "היומן נמחק מגוגל ואף אחד לא רואה אותו יותר. השיעורים עצמם נשארו כאן");
}

// ---------- settings ----------
export async function saveDrivingSettingsAction(bid: string, f: FormData) {
  const { business } = await requireBusiness(bid);
  const cur = drivingSettings(business.settings);
  const charge = (k: string): Charge => (["none", "half", "full", "ask"].includes(s(f, k)) ? (s(f, k) as Charge) : "ask");
  const hm = (k: string, def: string) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(s(f, k)) ? s(f, k) : def);
  const units = ["100", "150", "200", "300"].filter((u) => f.get(`su:${u}`)).map(Number);
  const time = (k: string, was: string) => (s(f, k) === "" ? "" : hm(k, was));
  const pick = <T extends string>(k: string, of: readonly T[], was: T): T => (of.includes(s(f, k) as T) ? (s(f, k) as T) : was);
  const pairs = s(f, "w_pairs").split("\n").map((l) => l.split(",").map((x) => x.trim())).filter((p) => p.length === 3 && p[0] && p[1] && p[0] !== p[1] && /^\d{1,3}$/.test(p[2]));
  const next: DrivingSettings = {
    ...cur,
    weekly: {
      on: !!f.get("w_on"), cutoffAt: hm("w_cutoffAt", cur.weekly.cutoffAt), draftAt: time("w_draftAt", cur.weekly.draftAt), askAt: time("w_askAt", cur.weekly.askAt),
      travelMinutes: n(f, "w_travel", 0, 120, cur.weekly.travelMinutes), travel: Object.fromEntries(pairs.map(([a, z, m]) => [travelKey(a, z), +m])),
      breakAfterMinutes: n(f, "w_breakAfter", 0, 600, cur.weekly.breakAfterMinutes), breakMinutes: n(f, "w_break", 5, 180, cur.weekly.breakMinutes),
      debt: pick("w_debt", ["flag", "last", "block"] as const, cur.weekly.debt), debtOver: n(f, "w_debtOver", 0, 100000, cur.weekly.debtOver), silent: pick("w_silent", ["skip", "repeat"] as const, cur.weekly.silent),
    },
    unitMinutes: n(f, "unitMinutes", 15, 120, cur.unitMinutes), unitPrice: n(f, "unitPrice", 30, 2000, cur.unitPrice),
    studentUnits: units.length ? units : [100], bufferMinutes: n(f, "bufferMinutes", 0, 60, cur.bufferMinutes),
    minLeadHours: n(f, "minLeadHours", 0, 72, cur.minLeadHours), maxDaysAhead: n(f, "maxDaysAhead", 1, 60, cur.maxDaysAhead),
    maxFutureLessons: n(f, "maxFutureLessons", 0, 20, cur.maxFutureLessons), maxLessonsPerDay: n(f, "maxLessonsPerDay", 0, 5, cur.maxLessonsPerDay),
    cancelMinHours: n(f, "cancelMinHours", 0, 72, cur.cancelMinHours), lateCancelCharge: charge("lateCancelCharge"), noShowCharge: charge("noShowCharge"),
    requireApproval: !!f.get("requireApproval"), requireSms: !!f.get("requireSms"), blockHolidays: !!f.get("blockHolidays"), erevAsFriday: !!f.get("erevAsFriday"),
    reminderHours: n(f, "reminderHours", 1, 72, cur.reminderHours), paymentReminderDays: n(f, "paymentReminderDays", 0, 60, cur.paymentReminderDays),
    paymentReminderEveryDays: n(f, "paymentReminderEveryDays", 1, 60, cur.paymentReminderEveryDays), paymentReminderMin: n(f, "paymentReminderMin", 0, 100000, cur.paymentReminderMin),
    quietFrom: hm("quietFrom", cur.quietFrom), quietTo: hm("quietTo", cur.quietTo), quietShabbat: !!f.get("quietShabbat"),
    dailySummaryAt: s(f, "dailySummaryAt") ? hm("dailySummaryAt", cur.dailySummaryAt) : "",
    notifyOnBooking: !!f.get("notifyOnBooking"), notifyOnCancel: !!f.get("notifyOnCancel"),
    minLessonsForTest: n(f, "minLessonsForTest", 0, 100, cur.minLessonsForTest), longLessonCounts: s(f, "longLessonCounts") === "one" ? "one" : "time",
    theoryFirst: !!f.get("theoryFirst"), requireInternalTest: !!f.get("requireInternalTest"), termsText: s(f, "termsText").replace(/\r\n/g, "\n").slice(0, 3500),
    topics: [...new Set(s(f, "topics").split(/[\n,]/).map((x) => x.trim()).filter(Boolean))].slice(0, 80),
    expiries: { licence: day(f, "expLicence") ?? "", car: day(f, "expCar") ?? "", insurance: day(f, "expInsurance") ?? "" },
    internalTestPrice: n(f, "internalTestPrice", 0, 5000, cur.internalTestPrice), externalTestPrice: n(f, "externalTestPrice", 0, 5000, cur.externalTestPrice),
    templates: {
      lessonReminder: s(f, "t_lessonReminder"), paymentReminder: s(f, "t_paymentReminder"), instructorAlert: s(f, "t_instructorAlert"),
      studentNotice: s(f, "t_studentNotice"), language: s(f, "t_language") || "he",
    },
  };
  const db = await getDb();
  await db.update(schema.businesses).set({ settings: { ...business.settings, aiEnabled: !!f.get("aiEnabled"), driving: next } }).where(eq(schema.businesses.id, bid));
  back(`/b/${bid}/settings`, "ok", "ההגדרות נשמרו");
}

export async function dayOverrideAction(bid: string, f: FormData) {
  const { business } = await requireBusiness(bid);
  const cur = drivingSettings(business.settings);
  const date = s(f, "date");
  const path = `/b/${bid}/settings`;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) back(path, "error", "חסר תאריך");
  const overrides = { ...cur.dayOverrides };
  if (f.get("remove")) delete overrides[date];
  else {
    const from = s(f, "from"), to = s(f, "to");
    overrides[date] = from && to && from < to ? [[from, to]] : [];
  }
  const db = await getDb();
  await db.update(schema.businesses).set({ settings: { ...business.settings, driving: { ...cur, dayOverrides: overrides } } }).where(eq(schema.businesses.id, bid));
  back(path, "ok", f.get("remove") ? "החריגה הוסרה" : "שעות היום החריג נשמרו");
}
