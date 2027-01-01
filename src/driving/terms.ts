import { createHash } from "node:crypto";
import type { DrivingSettings } from "./settings";

/** The version of a terms text: any change of wording is a new version, spaces aside. null = this instructor has no terms. */
export function termsVersionOf(text: string): string | null {
  const t = text.replace(/\s+/g, " ").trim();
  return t ? createHash("sha256").update(t).digest("hex").slice(0, 10) : null;
}

const minutes = (st: DrivingSettings, u: number) => Math.round((st.unitMinutes * u) / 100);
const CHARGE = { none: "בלי חיוב", half: "חיוב של חצי מחיר השיעור", full: "חיוב מלא על השיעור", ask: "ייתכן חיוב, לפי החלטת המורה" } as const;
/** A starting text built from his own settings. He edits and saves it himself; the bot never sends a draft. */
export function termsDraft(st: DrivingSettings): string {
  const long = st.studentUnits.filter((u) => u > 100);
  return [
    `• שיעור הוא ${st.unitMinutes} דקות ועולה ${st.unitPrice} ₪.`,
    ...long.map((u) => `• שיעור של ${minutes(st, u)} דקות עולה ${Math.round((st.unitPrice * u) / 100)} ₪${st.longLessonCounts === "time" ? ` ונספר כ-${u / 100} שיעורים` : ""}.`),
    `• צריך לפחות ${st.minLessonsForTest} שיעורים לפני טסט. רוב התלמידים צריכים יותר, והמורה מחליט מתי ניגשים.`,
    `• ביטול פחות מ-${st.cancelMinHours} שעות לפני השיעור: ${CHARGE[st.lateCancelCharge]}.`,
    `• אי הגעה לשיעור: ${CHARGE[st.noShowCharge]}.`,
    `• טסט פנימי: ${st.internalTestPrice} ₪. רכב לטסט: ${st.externalTestPrice} ₪. אגרת הטסט משולמת למשרד התחבורה.`,
  ].join("\n");
}

/** Only a clear yes is a yes. "מאשר אבל…", a question or a condition goes to the instructor. */
export function acceptsTerms(text: string): boolean {
  const t = text.trim().replace(/[!.,🙂👍✅]/gu, " ").replace(/\s+/g, " ").trim();
  return /^(כן )?(אני )?(קראתי ו ?(אני )?)?(מאשר|מאשרת|מסכים|מסכימה)( את)?( ה)?(תנאים|הכל|לתנאים|להכל)?( תודה)?$/.test(t);
}
