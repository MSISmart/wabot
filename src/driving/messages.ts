import type { Business, Lesson, Student } from "@/db/schema";
import type { OutMsg } from "@/engine/types";
import { clearedOn, fullName, nowIn, settingsOf } from "./core";
import { addMonths, LESSON_AGE_MONTHS, showDate } from "./readiness";

/** The instructor is asked about the message itself, because it carries a first name only and a picture can be anyone's. */
export const sawQuestion = (s: Student, approve = false): OutMsg => ({
  type: "buttons",
  text: `ראית את ה-SMS השני של ${fullName(s) || s.phone}? הנוסח שלו: "בדיקות הראיה שביצעת תקינות. באפשרותך להתחיל בלימודי הנהיגה המעשיים".\nיש בו רק שם פרטי, אז חשוב לוודא שזאת ההודעה של התלמיד הזה. בלי זה אסור להתחיל שיעורים.`,
  buttons: [{ id: `saw:${s.id}${approve ? ":approve" : ""}`, title: "ראיתי, הכול תקין" }, { id: `unsaw:${s.id}`, title: "עוד לא" }],
});

/** After approval: the student hears what really comes next, not "you can book" when something is still open. */
export function approvedMessage(b: Business, s: Student): { out: OutMsg; short: string } {
  const may = clearedOn(b, s, nowIn(b).plus({ days: settingsOf(b).maxDaysAhead }).toISODate()!, false);
  const from = s.birthDate ? addMonths(s.birthDate, LESSON_AGE_MONTHS) : "";
  const wait = from > nowIn(b).toISODate()! ? ` מגיל 16 וחצי, אז אצלך מ-${showDate(from)}` : "";
  if (may.ok) return { short: "ההרשמה אושרה, אפשר לקבוע שיעור ראשון", out: { type: "buttons", text: `מעולה ${s.firstName}, אושרת ✅\nאפשר לקבוע שיעור ראשון${wait}. מתי נוח לך?`, buttons: [{ id: "act:book", title: "לקבוע שיעור" }, { id: "act:later", title: "אחר כך" }] } };
  const terms = may.blockers.every((x) => x.code === "terms_missing");
  return { short: `המורה קיבל אותך. ${may.forStudent}`, out: { type: "buttons", text: `היי ${s.firstName}, המורה קיבל אותך ✅\n${may.forStudent}`, buttons: [{ id: "act:book", title: terms ? "לקרוא את התנאים" : "להמשיך" }, { id: "act:later", title: "אחר כך" }] } };
}

/** Passing the test is not yet a licence to drive, and a mistake here can cost the student a licence. */
export function passedText(s: Student, todayISO: string) {
  const young = !s.birthDate || addMonths(s.birthDate, 24 * 12) > todayISO;
  return `מזל טוב ${s.firstName}!!! 🎉🚗 המורה עדכן שעברת את הטסט.\nחשוב: אסור לנהוג לפני ששילמת על הרישיון באתר משרד התחבורה ויש לך רישיון זמני בתוקף.${young ? "\nנהג חדש עד גיל 24 נוהג 6 חודשים עם מלווה: 3 חודשים ביום ובלילה, ועוד 3 בלילה." : ""}\nנסיעה בטוחה!`;
}

export const testDayText = (when: string) =>
  `נקבע לך טסט 📅 ${when}.\nהמועד הקובע הוא זה שב-SMS ממשרד התחבורה. אם הוא שונה, כתוב לי.\nלהגיע לפחות 10 דקות לפני, עם תעודת זהות, אישור על תשלום האגרה, ומשקפיים או עדשות אם צריך.`;

export const kindLabel = (l: Pick<Lesson, "kind">) => (l.kind === "external_test" ? "טסט" : l.kind === "internal_test" ? "טסט פנימי" : null);
