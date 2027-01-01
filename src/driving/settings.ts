/** Everything an instructor can change. Defaults follow the most common way Israeli instructors work. */
export type Charge = "none" | "half" | "full" | "ask";
export type DrivingSettings = {
  unitMinutes: number;          // one lesson unit
  unitPrice: number;            // ₪ per unit, VAT included
  studentUnits: number[];       // lengths a student may book alone, in units ×100 (100 = single, 200 = double)
  bufferMinutes: number;        // gap kept between lessons
  minLeadHours: number;         // earliest booking from now
  maxDaysAhead: number;         // latest booking day
  maxFutureLessons: number;     // open lessons a student may hold
  maxLessonsPerDay: number;     // per student
  cancelMinHours: number;       // a student cancels alone only before this
  lateCancelCharge: Charge;
  noShowCharge: Charge;
  requireApproval: boolean;     // first lesson only after the instructor approved ID + SMS
  requireSms: boolean;          // the bot asks for a screenshot of the second ministry SMS. Off: it does not ask, but the instructor still has to mark that he saw it
  blockHolidays: boolean;
  erevAsFriday: boolean;        // eve of a holiday gets Friday hours
  dayOverrides: Record<string, [string, string][]>; // "2026-12-24": [] closed, or other hours
  reminderHours: number;
  paymentReminderDays: number;  // first reminder after an open balance this old (0 = off)
  paymentReminderEveryDays: number;
  paymentReminderMin: number;   // ₪, below this no reminder
  quietFrom: string;            // no proactive messages between these hours, nor on Shabbat
  quietTo: string;
  quietShabbat: boolean;
  dailySummaryAt: string;       // "20:00", "" = off
  notifyOnBooking: boolean;
  notifyOnCancel: boolean;
  minLessonsForTest: number;
  longLessonCounts: "time" | "one"; // toward the minimum: a double lesson counts as 2 (by time) or as 1. No official rule was found
  theoryFirst: boolean;         // no lesson before the theory test. The ministry's own pages disagree, so it is his choice
  requireInternalTest: boolean; // off only if the ministry cancels the internal test
  termsText: string;            // his own terms, accepted by each student before the first lesson. "" = no terms
  topics: string[];             // his own checklist of what a student learns. [] = not used
  expiries: { licence: string; car: string; insurance: string }; // "YYYY-MM-DD" or "": with 14 days or less left, no test can be booked
  internalTestPrice: number;
  externalTestPrice: number;
  templates: { lessonReminder: string; paymentReminder: string; instructorAlert: string; studentNotice: string; language: string };
};

export const defaultDrivingSettings: DrivingSettings = {
  unitMinutes: 40, unitPrice: 180, studentUnits: [100, 200], bufferMinutes: 0, minLeadHours: 3, maxDaysAhead: 14,
  maxFutureLessons: 3, maxLessonsPerDay: 1, cancelMinHours: 4, lateCancelCharge: "ask", noShowCharge: "ask",
  requireApproval: true, requireSms: true, blockHolidays: true, erevAsFriday: true, dayOverrides: {},
  reminderHours: 24, paymentReminderDays: 7, paymentReminderEveryDays: 7, paymentReminderMin: 180,
  quietFrom: "21:00", quietTo: "08:00", quietShabbat: true, dailySummaryAt: "20:00", notifyOnBooking: true, notifyOnCancel: true,
  minLessonsForTest: 28, longLessonCounts: "time", theoryFirst: false, requireInternalTest: true, termsText: "", topics: [],
  expiries: { licence: "", car: "", insurance: "" }, internalTestPrice: 180, externalTestPrice: 229,
  templates: { lessonReminder: "", paymentReminder: "", instructorAlert: "", studentNotice: "", language: "he" },
};

export function drivingSettings(s: { driving?: Partial<DrivingSettings> } | null | undefined): DrivingSettings {
  const d = s?.driving ?? {};
  return { ...defaultDrivingSettings, ...d, templates: { ...defaultDrivingSettings.templates, ...(d.templates ?? {}) }, expiries: { ...defaultDrivingSettings.expiries, ...(d.expiries ?? {}) }, dayOverrides: d.dayOverrides ?? {} };
}
