import type { DocStatus, Lesson, Student } from "@/db/schema";

export const STATUS_HE: Record<Student["status"], [string, string]> = {
  registering: ["באמצע הרשמה", "tag-off"], pending_approval: ["ממתין לאישור", "tag-warn"], active: ["פעיל", "tag-on"],
  rejected: ["נדחה", "tag-bad"], passed: ["עבר טסט", "tag-on"], inactive: ["לא פעיל", "tag-off"],
};
export const DOC_HE: Record<DocStatus, [string, string]> = {
  missing: ["חסר", "tag-off"], pending: ["ממתין", "tag-warn"], approved: ["אושר", "tag-on"], rejected: ["נדחה", "tag-bad"],
};
export const LESSON_HE: Record<Lesson["status"], [string, string]> = {
  booked: ["נקבע", "tag-off"], completed: ["התקיים", "tag-on"], cancelled: ["בוטל", "tag-off"], no_show: ["לא הגיע", "tag-bad"],
};
export const KIND_HE: Record<Lesson["kind"], string> = { lesson: "שיעור", internal_test: "טסט פנימי", external_test: "טסט" };
export const unitsHe = (u: number) => (u === 100 ? "יחידה" : u === 200 ? "כפול" : u === 150 ? "שיעור וחצי" : u === 300 ? "משולש" : `${u / 100} יחידות`);
export const nis = (n: number) => `${n.toLocaleString("he-IL")} ₪`;
export const gearHe = (g: Student["gear"]) => (g === "auto" ? "אוטומט" : g === "manual" ? "ידני" : "—");
export const phoneHe = (p: string) => (p.startsWith("sim-") ? "תלמיד בדיקה" : p);
