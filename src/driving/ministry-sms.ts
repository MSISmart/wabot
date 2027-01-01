/**
 * The two messages the Ministry of Transport sends a new driver (sender: MOT), as a real student received them in 2025.
 * First: joined the process, now go to the photo and eye test. NOT a permission to learn.
 * Second: the eye test is fine, practical lessons may begin. Only this one opens lessons, and only after the instructor
 * looked at it: the message carries a first name and nothing else that says whose it is.
 * Reading text here only helps the student know where they stand. It never opens anything.
 */
export type MinistrySms = "first" | "second" | "other_licence" | null;

export function readMinistrySms(text: string): MinistrySms {
  const t = text.replace(/[֑-ׇ]/g, "").replace(/["'״׳.,!:;()]/g, " ").replace(/ראייה/g, "ראיה").replace(/\s+/g, " ");
  const licence = t.match(/לדרגה ([A-Za-z][A-Za-z0-9]?)/)?.[1]?.toUpperCase();
  const mayStart = /להתחיל ב(לימודי|שיעורי) ה?נהיגה ה?מעשי/.test(t) && !/(אין|לא|טרם|עדיין)( \S+)? ב?אפשרותך/.test(t) && !/(אינן|לא|אינה) תקינ/.test(t);
  const joined = /(הצטרפותך|הצטרפת) לתהליך הוצאת רישיון/.test(t) || /להמשך התהליך עליך לגשת להצטלם/.test(t);
  if (!mayStart && !joined) return null;
  if (licence && licence !== "B") return "other_licence";
  return mayStart ? "second" : "first";
}
