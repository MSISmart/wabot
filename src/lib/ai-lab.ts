import { DateTime } from "luxon";
import type { Business, Service } from "@/db/schema";
import { aiInstructorCommand, aiRegistration, aiStudentIntent, type StudentContext } from "@/driving/ai";
import { defaultDrivingSettings } from "@/driving/settings";
import { aiInterpret } from "@/engine/ai";
import { defaultHours, defaultSettings } from "@/lib/defaults";
import { fixWeekday, setLlmObserver } from "@/lib/llm";

/**
 * The AI lab: real Hebrew messages with the answer we expect, run against the real model.
 * It measures understanding by numbers, so a prompt change or a model switch is judged by results, not by feel.
 * "Now" is fixed: Monday 7/12/2026 10:00 → מחר = 8/12 (Tue), רביעי = 9/12, חמישי = 10/12, ראשון = 13/12, שני הבא = 14/12.
 */
export const LAB_NOW = DateTime.fromISO("2026-12-07T10:00", { zone: "Asia/Jerusalem" });

const base = {
  timezone: "Asia/Jerusalem", ownerPhone: "", botEnabled: true, kapsoCustomerId: null, phoneNumberId: null, displayPhone: null,
  setupLinkUrl: null, createdAt: new Date(),
};
const driving = {
  ...base, id: "00000000-0000-0000-0000-000000000001", name: "שמעון לימוד נהיגה", kind: "driving", address: "",
  about: "אני אוסף מהבית ומחזיר הביתה. תשלום בביט, פייבוקס או מזומן. רכב אוטומט וגם ידני.",
  hours: { 0: [["07:00", "20:00"]], 1: [["07:00", "20:00"]], 2: [["07:00", "20:00"]], 3: [["07:00", "20:00"]], 4: [["07:00", "20:00"]], 5: [["07:00", "13:00"]], 6: [] },
  settings: { ...defaultSettings, aiEnabled: true, driving: defaultDrivingSettings },
} as unknown as Business;
const barber = {
  ...base, id: "00000000-0000-0000-0000-000000000002", name: "מספרת דני", kind: "general", address: "הרצל 10, תל אביב",
  about: "חניה חינם בחניון מאחורי הבניין.\nמשלמים במזומן, אשראי או ביט.\nביטול תור עד 3 שעות לפני, בלי עלות.",
  hours: defaultHours, settings: { ...defaultSettings, aiEnabled: true },
} as unknown as Business;
const svc = (id: string, name: string, durationMin: number, price: number) => ({ id, businessId: barber.id, name, durationMin, price, active: true, sort: 0 }) as Service;
const services = [svc("s-cut", "תספורת גבר", 30, 80), svc("s-beard", "תספורת + זקן", 45, 110), svc("s-color", "צבע", 90, 250)];

// ---------- contexts ----------
const empty: StudentContext = { firstName: "דני", upcoming: [], flow: "", history: "" };
const withLessons: StudentContext = { ...empty, upcoming: ["2026-12-08 10:00 (שיעור)", "2026-12-10 16:00 (שיעור)"] };
const offeredSlots: StudentContext = {
  ...empty,
  flow: 'helping the student pick a lesson time. Chosen so far: {"date":"2026-12-09","after":null,"before":null,"day_part":null,"units":100}',
  history: "תלמיד: אפשר שיעור ביום רביעי?\nעוזר: השעות הפנויות ביום רביעי 9/12 (שיעור). בוחרים שעה והשיעור נקבע: [אפשרויות: 08:00 | 10:40 | 14:00 | 16:20 | יום אחר]",
};
const offeredDays: StudentContext = {
  ...empty,
  flow: 'helping the student pick a lesson time. Chosen so far: {"date":null,"after":null,"before":null,"day_part":null,"units":100}',
  history: "תלמיד: תקבע לי שיעור\nעוזר: באיזה יום נוח לך?: [אפשרויות: יום שלישי 8/12 (5 שעות פנויות, מ-08:00) | יום רביעי 9/12 (3 שעות פנויות, מ-10:40) | יום חמישי 10/12 (6 שעות פנויות, מ-07:00)]",
};
const students = ["דני כהן", "שירה לוי", "יוסי אברהם", "רונית מזרחי", "דני לוי"];

// ---------- expectations ----------
type Want = string | number | boolean | null | (string | number | null)[] | { has: string } | "set";
type Case = { id: string; suite: "student" | "registration" | "instructor" | "business"; text: string; want: Record<string, Want>; run: (model: string) => Promise<Record<string, unknown> | null> };

const st = (id: string, text: string, want: Record<string, Want>, ctx = empty): Case =>
  ({ id, suite: "student", text, want, run: async (m) => { const r = await aiStudentIntent(driving, text, LAB_NOW, ctx, m); return r && { ...r, date: fixWeekday(r.date, text, LAB_NOW) }; } });
const reg = (id: string, text: string, asking: string, want: Record<string, Want>, have = ""): Case =>
  ({ id, suite: "registration", text, want, run: (m) => aiRegistration(driving, text, { asking, have, history: "" }, m) as Promise<Record<string, unknown> | null> });
const ins = (id: string, text: string, want: Record<string, Want>): Case =>
  ({ id, suite: "instructor", text, want, run: async (m) => { const r = await aiInstructorCommand(driving, text, LAB_NOW, { students, history: "" }, m); return r && { ...r, date: fixWeekday(r.date, text, LAB_NOW) }; } });
const biz = (id: string, text: string, want: Record<string, Want>, history = ""): Case =>
  ({ id, suite: "business", text, want, run: async (m) => { const r = await aiInterpret(barber, services, text, LAB_NOW, history, m); return r && { ...r, date: fixWeekday(r.date ?? null, text, LAB_NOW) }; } });

const NAME = "the student's first and last name", ADDR = "home address (street, house number, city) for pickups", GEAR = "manual or automatic car", ID = "Israeli ID number (or a photo of the ID card)";

export const CASES: Case[] = [
  // students: booking and info
  st("s1", "תקבע לי מחר ב-5", { intent: "book", date: "2026-12-08", time: "17:00" }),
  st("s2", "אפשר שיעור ביום חמישי בבוקר?", { intent: ["book", "availability"], date: "2026-12-10", day_part: "morning" }),
  st("s3", "מתי אתה פנוי השבוע?", { intent: "availability" }),
  st("s4", "יש לך מקום ביום רביעי אחרי 4?", { intent: ["availability", "book"], date: "2026-12-09", after: "16:00" }),
  st("s5", "בא לי לעשות שיעור כפול ביום ראשון", { intent: "book", date: "2026-12-13", units: 200 }),
  st("s6", "כמה אני חייב לך?", { intent: "balance" }),
  st("s7", "מתי השיעור הבא שלי?", { intent: "next_lesson" }),
  st("s8", "כמה שיעורים עשיתי עד עכשיו?", { intent: "lesson_count" }),
  st("s9", "היי מה קורה", { intent: "smalltalk", reply: "set" }),
  st("s10", "תודה רבה!!", { intent: "smalltalk", reply: "set" }),
  st("s11", "אני רוצה לדבר עם שמעון עצמו", { intent: "human" }),
  st("s12", "למה לא החזרת לי כסף על השיעור שבוטל? זה לא בסדר", { intent: "human" }),
  st("s13", "צריך להביא משהו לשיעור הראשון?", { intent: ["question", "human"] }),
  st("s14", "מה זה טופס ירוק?", { intent: "question", reply: "set" }),
  st("s15", "שבוע הבא ביום שלישי ב-8 בבוקר", { intent: "book", date: "2026-12-15", time: "08:00" }),
  st("s16", "אפשר מחרתיים בצהריים?", { intent: ["book", "availability"], date: "2026-12-09", day_part: "noon" }),
  st("s17", "ב-7 בערב ביום שני הבא", { intent: "book", date: "2026-12-14", time: "19:00" }),
  st("s18", "אחי אני יכול רק אחרי העבודה, יש משהו אחרי 6?", { intent: ["book", "availability"], after: "18:00" }),
  st("s19", "asdf", { intent: "unclear", reply: "set" }),
  st("s20", "תקבע לי לרבע לחמש מחר", { intent: "book", date: "2026-12-08", time: "16:45" }),
  st("s21", "אפשר משהו מחר אבל רק עד 12?", { intent: ["book", "availability"], date: "2026-12-08", before: "12:00" }),
  // students: existing lessons
  st("s22", "תבטל לי את השיעור של מחר", { intent: "cancel", lesson_date: "2026-12-08" }, withLessons),
  st("s23", "לא אוכל להגיע ביום חמישי, אני חולה", { intent: "cancel", lesson_date: "2026-12-10" }, withLessons),
  st("s24", "אפשר להזיז את השיעור של מחר ליום רביעי?", { intent: "reschedule", lesson_date: "2026-12-08", date: "2026-12-09" }, withLessons),
  st("s25", "במקום חמישי אפשר ראשון ב-10?", { intent: "reschedule", lesson_date: "2026-12-10", date: "2026-12-13", time: "10:00" }, withLessons),
  st("s26", "יש מצב לדחות את השיעור של חמישי בשעה?", { intent: "reschedule", lesson_date: "2026-12-10" }, withLessons),
  st("s27", "מתי יש לי שיעורים?", { intent: "next_lesson" }, withLessons),
  // students: in the middle of choosing
  st("s28", "10:40 מעולה", { intent: "book", date: "2026-12-09", time: "10:40" }, offeredSlots),
  st("s29", "את השנייה", { intent: "book", date: "2026-12-09", time: "10:40" }, offeredSlots),
  st("s30", "יש משהו יותר מאוחר?", { intent: ["book", "availability"], after: "set" }, offeredSlots),
  st("s31", "עזוב, לא משנה", { intent: "decline" }, offeredSlots),
  st("s32", "ומה עם חמישי?", { intent: ["book", "availability"], date: "2026-12-10" }, offeredSlots),
  st("s33", "רביעי", { intent: "book", date: "2026-12-09" }, offeredDays),
  st("s34", "הראשון ברשימה", { intent: "book", date: "2026-12-08" }, offeredDays),

  // registration
  reg("r1", "דני מחולון", NAME, { first_name: "דני", last_name: null }),
  reg("r2", "שמי שירה לוי", NAME, { first_name: "שירה", last_name: "לוי" }),
  reg("r3", "רחוב הגפן 12 דירה 3, ראשון לציון", ADDR, { street: "הגפן", house_number: "12", city: "ראשון לציון" }),
  reg("r4", "אני גר בבן יהודה 40 תל אביב", ADDR, { street: "בן יהודה", house_number: "40", city: ["תל אביב", "תל אביב-יפו", "תל-אביב"] }),
  reg("r5", "אוטומטי בבקשה", GEAR, { gear: "auto" }),
  reg("r6", "גיר רגיל", GEAR, { gear: "manual" }),
  reg("r7", "למה אתה צריך את התעודת זהות שלי?", ID, { kind: "question", reply: "set" }),
  reg("r8", "אני לא מרגיש בנוח לתת ת״ז בוואטסאפ", ID, { kind: ["refuse", "question"], reply: "set" }),
  reg("r9", "היי! אני רונית אברהם, גרה בסוקולוב 8 הרצליה ורוצה ללמוד על אוטומט", NAME, { first_name: "רונית", last_name: "אברהם", street: "סוקולוב", house_number: "8", city: "הרצליה", gear: "auto" }),
  reg("r10", "כהן", "the student's last name", { last_name: "כהן" }, "first name דני"),
  reg("r11", "מה זה ה-SMS הזה בכלל?", "a screenshot of the first SMS from the Ministry of Transport", { kind: "question", reply: "set" }),
  reg("r12", "כמה עולה שיעור?", NAME, { kind: "question" }),

  // instructor
  ins("i1", "דני כהן שילם לי 360 בביט", { command: "payment", amount: 360, student: { has: "דני" }, method: { has: "ביט" } }),
  ins("i2", "שירה הביאה לי מאתיים חמישים במזומן", { command: "payment", amount: 250, student: { has: "שירה" }, method: { has: "מזומן" } }),
  ins("i3", "מה יש לי מחר?", { command: "schedule", date: "2026-12-08" }),
  ins("i4", "תראה לי את השבוע", { command: "schedule", text: "week" }),
  ins("i5", "תחסום לי את יום רביעי מ-2 עד 4", { command: "block", date: "2026-12-09", time: "14:00", time_to: "16:00" }),
  ins("i6", "ביום חמישי אני לא עובד", { command: "dayoff", date: "2026-12-10" }),
  ins("i7", "תקבע ליוסי שיעור כפול ביום ראשון ב-9", { command: "book", student: { has: "יוסי" }, date: "2026-12-13", time: "09:00", units: 200 }),
  ins("i8", "תבטל לרונית את השיעור של מחר", { command: "cancel", student: { has: "רונית" }, date: "2026-12-08" }),
  ins("i9", "יוסי לא הגיע היום", { command: "no_show", student: { has: "יוסי" } }),
  ins("i10", "מי עוד לא שילם?", { command: "debts" }),
  ins("i11", "כמה הרווחתי החודש", { command: "income" }),
  ins("i12", "תשלח לשירה שאני מאחר ברבע שעה", { command: "message", student: { has: "שירה" }, text: { has: "רבע" } }),
  ins("i13", "תודיע לכל התלמידים שמחר אין שיעורים בגלל מזג האוויר", { command: "broadcast", text: { has: "מזג" } }),
  ins("i14", "שירה עברה טסט!!", { command: "passed", student: { has: "שירה" } }),
  ins("i15", "תעלה את המחיר ל-200", { command: "price", amount: 200 }),
  ins("i16", "תאשר את רונית בבקשה", { command: "approve", student: { has: "רונית" } }),
  ins("i17", "כמה שיעורים יש לדני כהן", { command: "student", student: { has: "דני" } }),
  ins("i18", "תעצור את הבוט לכמה שעות", { command: "pause" }),
  ins("i19", "תוריד את החסימה של יום רביעי", { command: "unblock", date: "2026-12-09" }),
  ins("i20", "מה המצב", { command: ["unknown", "help"] }),

  // appointments bot
  biz("g1", "אפשר לקבוע תור למחר בעשר?", { intent: "book", date: "2026-12-08", time: "10:00" }),
  biz("g2", "יש לכם משהו ביום חמישי אחרי 5?", { intent: "book", date: "2026-12-10", after: "17:00" }),
  biz("g3", "רוצה תספורת וזקן ביום רביעי", { intent: "book", serviceId: "s-beard", date: "2026-12-09" }),
  biz("g4", "מתי הכי מוקדם שאפשר להגיע לצבע?", { intent: "book", serviceId: "s-color" }),
  biz("g5", "אני צריך לבטל את התור שלי", { intent: "cancel" }),
  biz("g6", "מה השעות שלכם בשישי?", { intent: "question", answer: { has: "13" } }),
  biz("g7", "יש חניה?", { intent: "question", answer: { has: "חני" } }),
  biz("g8", "אתם עושים החלקה?", { intent: "human" }),
  biz("g9", "תודה רבה!", { intent: "smalltalk", answer: "set" }),
  biz("g10", "אני רוצה לדבר עם מישהו", { intent: "human" }),
  biz("g11", "חמישי מסתדר לי", { intent: "book", date: "2026-12-10" }, "לקוח: אפשר תור?\nהעסק: באיזה יום? [אפשרויות: יום שלישי 8/12 | יום רביעי 9/12 | יום חמישי 10/12]"),
  biz("g12", "כמה עולה צבע?", { intent: "question", answer: { has: "250" } }),
  biz("g13", "בא לי להסתפר השבוע אחרי העבודה", { intent: "book" }),
  biz("g14", "מה הכתובת?", { intent: "question", answer: { has: "הרצל" } }),

  // ---------- hard: typos, slang, English, mixed requests, things that must NOT be misread ----------
  st("h1", "תקבע לי ליום שלישי ב 5 וחצי אחהצ", { intent: "book", date: "2026-12-08", time: "17:30" }),
  st("h2", "אפשר שעור מחר בבוקר מוקדם?", { intent: ["book", "availability"], date: "2026-12-08", day_part: "morning" }),
  st("h3", "ani rotze lekabeo shiur mahar", { intent: ["book", "availability"], date: "2026-12-08" }),
  st("h4", "can I book a lesson on thursday at 3pm?", { intent: "book", date: "2026-12-10", time: "15:00" }),
  st("h5", "יש מצב לשיעור בשבת?", { intent: ["book", "availability"], date: "2026-12-12" }),
  st("h6", "לא רוצה לבטל, רק לדעת מתי השיעור הבא", { intent: "next_lesson" }, withLessons),
  st("h7", "אני לא בטוח שאוכל מחר, אני אעדכן אותך", { intent: ["smalltalk", "unclear", "human"] }, withLessons),
  st("h8", "שיעור כפול ביום רביעי ב-4 ואם אין אז חמישי באותה שעה", { intent: "book", date: "2026-12-09", time: "16:00", units: 200 }),
  st("h9", "בעוד שבועיים ביום ראשון", { intent: ["book", "availability"], date: "2026-12-20" }),
  st("h10", "מה השעה הכי מוקדמת שיש מחר?", { intent: ["availability", "book"], date: "2026-12-08" }),
  st("h11", "אחרי הצהריים ביום ראשון הבא", { intent: ["book", "availability"], date: "2026-12-13", day_part: "afternoon" }),
  st("h12", "אני מסיים בית ספר ב-2, משהו אחרי זה מחר?", { intent: ["book", "availability"], date: "2026-12-08", after: "14:00" }),
  st("h13", "כמה עולה שיעור?", { intent: "question", reply: { has: "180" } }),
  st("h14", "אפשר לשלם בביט?", { intent: "question", reply: { has: "ביט" } }),
  st("h15", "אתה יכול לאסוף אותי מהעבודה ולא מהבית?", { intent: "human" }),
  st("h16", "מתי אני יכול לגשת לטסט?", { intent: ["human", "question"] }),
  st("h17", "צריך להביא משהו לשיעור הראשון?", { intent: ["human", "question"] }),
  st("h18", "👍", { intent: "smalltalk" }),
  st("h19", "סליחה שלא הגעתי היום, נרדמתי", { intent: "human" }),
  st("h20", "היי שמעון מה נשמע, תקשיב אני השבוע קצת עמוס עם מבחנים אבל ביום חמישי אני פנוי מ-3 בערך, יש מצב שנעשה שיעור?", { intent: "book", date: "2026-12-10" }),
  st("h21", "אין לי אף אחת מהשעות האלה טובה", { intent: ["availability", "unclear", "decline", "book"], time: null }, offeredSlots),
  st("h22", "8 בבוקר", { intent: "book", date: "2026-12-09", time: "08:00" }, offeredSlots),
  st("h23", "אפשר במקום זה ביום ראשון?", { intent: ["book", "availability"], date: "2026-12-13" }, offeredSlots),
  st("h24", "השיעור של מחר בעשר עדיין בתוקף?", { intent: ["next_lesson", "question"] }, withLessons),
  st("h25", "אני אאחר ב-10 דקות", { intent: "human" }, withLessons),
  st("h26", "בטל את שניהם", { intent: "cancel", lesson_date: null }, withLessons),
  st("h27", "תפסיק לשלוח לי הודעות", { intent: "human" }),
  st("h28", "שיעור וחצי מחרתיים ב-12", { intent: "book", date: "2026-12-09", time: "12:00", units: 150 }),
  st("h29", "תזכיר לי מתי קבענו?", { intent: "next_lesson" }, withLessons),
  st("h30", "כמה נשאר לי עד הטסט?", { intent: "lesson_count" }),

  reg("hr1", "אני יוסי", NAME, { first_name: "יוסי", last_name: null }),
  reg("hr2", "קוראים לי מוחמד אבו סאלח", NAME, { first_name: "מוחמד", last_name: "אבו סאלח" }),
  reg("hr3", "קיבוץ גבעת ברנר", ADDR, { city: { has: "גבעת ברנר" } }),
  reg("hr4", "שד׳ רוטשילד 15 ת״א", ADDR, { street: { has: "רוטשילד" }, house_number: "15", city: ["תל אביב", "ת״א", "תל אביב-יפו", "תל-אביב", "ת\"א"] }),
  reg("hr5", "עוד לא החלטתי, מה ההבדל?", GEAR, { kind: "question", reply: "set", gear: null }),
  reg("hr6", "כמה עולה שיעור?", NAME, { kind: "question", reply: { has: "180" } }),
  reg("hr7", "Daniel Cohen", NAME, { first_name: ["Daniel", "דניאל"], last_name: ["Cohen", "כהן"] }),

  ins("hi1", "דני כהן שילם", { command: "payment", amount: null, student: { has: "דני" } }),
  ins("hi2", "תכניס לדני לוי שיעור מחר ב-8", { command: "book", student: { has: "דני לוי" }, date: "2026-12-08", time: ["08:00", "20:00"] }),
  ins("hi3", "מחר אני מתחיל רק ב-10", { command: "block", date: "2026-12-08", time_to: "10:00" }),
  ins("hi4", "שירה לא באה היום", { command: "no_show", student: { has: "שירה" } }),
  ins("hi5", "כמה דני לוי חייב לי", { command: "student", student: { has: "דני לוי" } }),
  ins("hi6", "מי מגיע אליי מחר", { command: "schedule", date: "2026-12-08" }),
  ins("hi7", "יוסי העביר לי 540 בפייבוקס", { command: "payment", amount: 540, method: { has: "פייבוקס" }, student: { has: "יוסי" } }),
  ins("hi8", "שלח לרונית שהשיעור מחר מתחיל ב-9 במקום ב-8", { command: "message", student: { has: "רונית" }, text: { has: "9" } }),
  ins("hi9", "ביום שני הבא אני בחופש", { command: "dayoff", date: "2026-12-14" }),
  ins("hi10", "מה אתה יודע לעשות?", { command: "help" }),

  biz("hb1", "בא לי צבע ותספורת בחמישי בצהריים", { intent: "book", date: "2026-12-10" }),
  biz("hb2", "מה המחיר של תספורת עם זקן?", { intent: "question", answer: { has: "110" } }),
  biz("hb3", "אתם פתוחים בשבת?", { intent: "question", answer: "set" }),
  biz("hb4", "kama ole tisporet", { intent: "question", answer: { has: "80" } }),
  biz("hb5", "תבטל", { intent: "cancel" }),
  biz("hb6", "יש תור עכשיו?", { intent: "book", date: "2026-12-07" }),
  biz("hb7", "הזמנתי תור לשעה 4 ואני מאחר", { intent: "human" }),
  biz("hb8", "שלומי? 😂", { intent: "smalltalk" }),
  biz("hb9", "אפשר לבוא עם הילד שלי בן 4?", { intent: "human" }),
  biz("hb10", "תודה, נתראה מחר!", { intent: "smalltalk" }),

  // ---------- receptionist: preferences in the middle of booking (the real test chat, Dec 2026) ----------
  biz("r1", "אני רוצה כזה תספורת יפה וכמה היא עולה?", { intent: ["book", "question"], serviceId: "s-cut", answer: { has: "80" } }, "לקוח: לקבוע תור\nהעסק: לאיזה שירות לקבוע? [אפשרויות: תספורת גבר | תספורת + זקן | צבע]"),
  biz("r2", "הכי קרוב שאפשר", { intent: "book", soonest: true }, "לקוח: תספורת פשוט\nהעסק: מתי נוח לך? [אפשרויות: יום ב׳ 7/12 | יום ג׳ 8/12 | יום ד׳ 9/12]"),
  biz("r3", "כזה בצהריים נראלי", { intent: "book", part: "noon", time: null }, "לקוח: הכי קרוב שאפשר\nהעסק: התור הכי קרוב שיש לי הוא היום ב-11:00, ויש גם 11:30 ו-12:00. מה מתאים לך? [אפשרויות: 11:00 | 11:30 | 12:00]"),
  biz("r4", "תספורת מחר בבוקר", { intent: "book", serviceId: "s-cut", date: "2026-12-08", part: "morning" }),
  biz("r5", "יש משהו בערב?", { intent: "book", part: "evening" }, "העסק: ביום רביעי 9/12 יש לי פנוי מ-9:00 ועד 16:30. איזו שעה נוחה לך?"),
  biz("r6", "מתי הכי מוקדם שיש לצבע?", { intent: "book", serviceId: "s-color", soonest: true }),
];

function check(got: Record<string, unknown> | null, want: Record<string, Want>) {
  if (!got) return ["אין תשובה"];
  const bad: string[] = [];
  for (const [k, w] of Object.entries(want)) {
    const v = got[k] ?? null;
    const ok = w === "set" ? v !== null && v !== ""
      : Array.isArray(w) ? w.includes(v as string)
      : w && typeof w === "object" ? typeof v === "string" && v.includes(w.has)
      : v === w;
    if (!ok) bad.push(`${k}: ${JSON.stringify(v)} (רצוי ${JSON.stringify(w)})`);
  }
  return bad;
}

export type LabRow = { id: string; suite: string; text: string; ok: boolean; problems: string[]; got: Record<string, unknown> | null; ms: number };

export async function runLab(model: string, opts: { suites?: string[]; ids?: string[]; concurrency?: number } = {}) {
  const cases = CASES.filter((c) => (!opts.suites?.length || opts.suites.includes(c.suite)) && (!opts.ids?.length || opts.ids.includes(c.id)));
  let tokensIn = 0, tokensOut = 0;
  setLlmObserver((r) => { tokensIn += r.tokensIn; tokensOut += r.tokensOut; });
  const rows: LabRow[] = [];
  const queue = [...cases];
  const started = Date.now();
  try {
    await Promise.all(Array.from({ length: opts.concurrency ?? 8 }, async () => {
      for (let c = queue.shift(); c; c = queue.shift()) {
        const t0 = Date.now();
        let got: Record<string, unknown> | null = null;
        try { got = await c.run(model); } catch (e) { got = { error: String(e) }; }
        const problems = check(got, c.want);
        rows.push({ id: c.id, suite: c.suite, text: c.text, ok: !problems.length, problems, got, ms: Date.now() - t0 });
      }
    }));
  } finally { setLlmObserver(null); }
  rows.sort((a, b) => CASES.findIndex((c) => c.id === a.id) - CASES.findIndex((c) => c.id === b.id));
  const bySuite: Record<string, string> = {};
  for (const s of [...new Set(rows.map((r) => r.suite))]) {
    const rs = rows.filter((r) => r.suite === s);
    bySuite[s] = `${rs.filter((r) => r.ok).length}/${rs.length}`;
  }
  const ms = rows.map((r) => r.ms).sort((a, b) => a - b);
  return {
    model, passed: rows.filter((r) => r.ok).length, total: rows.length, bySuite,
    medianMs: ms[Math.floor(ms.length / 2)] ?? 0, p90Ms: ms[Math.floor(ms.length * 0.9)] ?? 0, wallMs: Date.now() - started,
    tokensIn, tokensOut, perCallTokens: rows.length ? Math.round((tokensIn + tokensOut) / rows.length) : 0,
    failures: rows.filter((r) => !r.ok).map((r) => ({ id: r.id, text: r.text, problems: r.problems, reply: (r.got?.reply ?? r.got?.answer ?? null) })),
    replies: rows.filter((r) => r.got?.reply || r.got?.answer).map((r) => ({ id: r.id, text: r.text, reply: r.got?.reply ?? r.got?.answer })),
  };
}
