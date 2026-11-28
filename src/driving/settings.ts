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
  requireSms: boolean;          // ask for the two Ministry of Transport SMS confirmations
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
  minLessonsForTest: 28, internalTestPrice: 180, externalTestPrice: 229,
  templates: { lessonReminder: "", paymentReminder: "", instructorAlert: "", studentNotice: "", language: "he" },
};

export function drivingSettings(s: { driving?: Partial<DrivingSettings> } | null | undefined): DrivingSettings {
  const d = s?.driving ?? {};
  return { ...defaultDrivingSettings, ...d, templates: { ...defaultDrivingSettings.templates, ...(d.templates ?? {}) }, dayOverrides: d.dayOverrides ?? {} };
}
