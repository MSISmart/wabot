import { DateTime } from "luxon";
import { and, eq } from "drizzle-orm";
import { getDb, schema } from "@/db";
import type { Student } from "@/db/schema";
import { DAY_NAMES } from "@/lib/time";
import type { Ctx } from "../bot";
import { bookLesson, fullName } from "../core";
import { messageStudent, sentNote } from "../notify";
import { DAY_WORD, matchByName, norm } from "../parse";
import { DAY, edit, explain, rearrange, type Draft, type Edit } from "./draft";
import { approvalText, approve, comingWeek, draftOut, makeDraft, markSent, moments, planOf, readWeek, refresh, saveDraft, thisWeek, withPinned, type Week } from "./week";
import { hm, parseWish } from "./wish";
import type { WeekPlan } from "@/db/schema";

/** The instructor's side of the weekly timetable, in chat: see the draft, ask why, change it, approve it. */
const END = "(?![\\u0590-\\u05FF])";
const SHOW = new RegExp(`^(?:(?:תראה|הראה|תשלח|שלח) לי (?:את )?)?(?:ה?טיוטה|ה?לוז ה?שבועי|לוז לשבוע הבא|הלוז לשבוע הבא|(?:תכין|הכן|תבנה|בנה)(?: לי)? (?:את )?(?:ה)?לוז.*|מה יש (?:לי )?(?:ב)?שבוע הבא|שבוע הבא)$`);
const APPROVE = /^(?:(?:אני )?(?:מאשר|מאשרת|אשר|תאשר|תאשרי|לאשר)(?: את)? ה?(?:לוז|טיוטה)(?: השבועי)?|(?:שלח|תשלח|לשלוח)(?: את)? ה?לוז(?: לתלמידים| לכולם)?|פרסם(?: את)? ה?לוז)$/;
const AGAIN = /^(?:תסדר|סדר|תארגן|לסדר)(?: (?:את )?ה?לוז)?(?: שוב)?(?: מחדש)?$/;
const ON = /^(?:הפעל|תפעיל|להפעיל|הדלק) (?:את )?(?:ה)?(?:לוז שבועי|לוז השבועי|לוז חכם|לוז החכם)$/;
const OFF = /^(?:כבה|תכבה|לכבות|בטל|הפסק) (?:את )?(?:ה)?(?:לוז שבועי|לוז השבועי|לוז חכם|לוז החכם)$/;

/** Returns false when the message isn't about the weekly timetable. */
export async function weeklyInstructor(c: Ctx, text: string, reply: string | undefined, people: Student[]): Promise<unknown | false> {
  const t = norm(text);
  if (ON.test(t) || OFF.test(t)) return toggle(c, ON.test(t));
  if (reply?.startsWith("wkgive:")) return give(c, reply, people);
  if (reply?.startsWith("wkset:")) return setHour(c, reply, people);
  if (reply?.startsWith("wkok:")) { const [, id, v] = reply.split(":"); return sendOut(c, id, +v); }
  if (reply?.startsWith("wkre:")) return again(c, await current(c));
  if (!c.st.weekly.on || reply) return false;

  if (SHOW.test(t)) return show(c);
  if (APPROVE.test(t)) {
    const p = await current(c);
    if (!p) return show(c);
    return sendOut(c, p.id, p.version);
  }
  if (AGAIN.test(t)) return again(c, await current(c));

  let m: RegExpMatchArray | null;
  if ((m = t.match(/^(?:למה|מדוע) (?:את |ה?תלמיד |ה?תלמידה |שיבצת את |לא שיבצת את |ש)?(.+)/))) {
    const who = splitWho(m[1], people)?.who;
    const p = (await current(c)) ?? (await planOf(c.b, comingWeek(c.now))) ?? (await planOf(c.b, thisWeek(c.now)));
    if (!who || !p) return false;
    if (who.length > 1) return which(c, who);
    const w = withPinned(await readWeek(c.b, p.weekStart, c.now), p.data);
    return c.text(explain(w, p.data, who[0].id));
  }
  if ((m = t.match(/^(?:תחליף|החלף|להחליף)(?: בין)?(?: את)? (.+?) (?:עם|לבין|ל(?=\S)|ו(?=\S))\s?(.+)$/))) {
    const a = pick(m[1], people), z = pick(m[2].replace(/^(?:בין |את )/, ""), people);
    if (!a || !z) return c.text(`לא מצאתי תלמיד בשם "${!a ? m[1] : m[2]}".`);
    if (a.length > 1 || z.length > 1) return which(c, a.length > 1 ? a : z);
    return change(c, { do: "swap", id: a[0].id, other: z[0].id });
  }
  if ((m = t.match(/^(?:תוריד|הורד|תוציא|הוצא|להוציא|להוריד)(?: את)? (.+?)(?: מה?(?:לוז|טיוטה|רשימה|שבוע))?$/))) {
    const a = pick(m[1], people);
    if (!a) return c.text(`לא מצאתי תלמיד בשם "${m[1]}".`);
    if (a.length > 1) return which(c, a);
    return change(c, { do: "remove", id: a[0].id });
  }
  const raw = text.trim().replace(/[״"׳'`]/g, "").replace(/\s+/g, " ");
  if ((m = raw.match(/^(?:תעביר|העבר|להעביר|תזיז|הזז|להזיז|תשנה|שנה)(?: את)? (?:השיעור של )?(.+)$/)) || (m = raw.match(/^(?:תוסיף|הוסף|תשבץ|שבץ|לשבץ|תכניס|הכנס|תשים|שים)(?: את)? (.+)$/))) {
    const add = /^(?:תוסיף|הוסף|תשבץ|שבץ|לשבץ|תכניס|הכנס|תשים|שים)/.test(raw);
    const s = splitWho(m[1], people);
    if (!s) return c.text("את מי ולאן? למשל: תעביר את נועם לשלישי ב-10");
    if (s.who.length > 1) return which(c, s.who);
    const at = when(s.rest, c);
    if (typeof at === "string") return c.text(at);
    return change(c, { do: add ? "add" : "move", id: s.who[0].id, day: at.day, start: at.start }, add);
  }
  return false;
}

/** The draft that waits for him: the coming week's, or this week's if he never approved it. */
async function current(c: Ctx): Promise<WeekPlan | undefined> {
  const a = await planOf(c.b, comingWeek(c.now));
  if (a) return a.status === "draft" ? a : undefined;
  const z = await planOf(c.b, thisWeek(c.now));
  return z?.status === "draft" ? z : undefined;
}
const pick = (name: string, people: Student[]) => { const m = matchByName(name.replace(/^(?:ל|את )(?=\S{2,})/, ""), people); const z = m.length ? m : matchByName(name, people); return z.length ? z : null; };
const which = (c: Ctx, who: Student[]) => c.text(`יש כמה תלמידים כאלה: ${who.map(fullName).join(", ")}. כתוב שם מלא.`);
function splitWho(rest: string, people: Student[]) {
  const words = rest.split(" ");
  for (let n = Math.min(3, words.length); n >= 1; n--) { const who = pick(words.slice(0, n).join(" "), people); if (who) return { who, rest: words.slice(n).join(" ") }; }
  return null;
}
/** "לשלישי ב-10" → a day and an hour. An hour alone isn't enough, and a range isn't an hour. */
function when(rest: string, c: Ctx): { day: number; start: number | null } | string {
  const p = parseWish(rest.replace(/^ל(?=\S)/, "ב").replace(/ ל(?=שעה)/, " "), comingWeek(c.now));
  const days = p.wish ? Object.keys(p.wish.allow).map(Number) : [];
  if (!p.wish || days.length !== 1) return "לאיזה יום ושעה? למשל: תעביר את נועם לשלישי ב-10";
  const w = p.wish.allow[days[0]];
  const exact = w.length === 1 && w[0].lastStart === w[0].from ? w[0].from : null;
  if (exact === null && !(w.length === 1 && w[0].from === 0 && w[0].to === 1440)) return "כתוב לי שעה אחת, למשל: לשלישי ב-10:20";
  return { day: days[0], start: exact };
}

async function show(c: Ctx) {
  const ws = comingWeek(c.now);
  const p = (await current(c)) ?? (await planOf(c.b, ws));
  if (p && p.status !== "draft") {
    const rows = (await readWeek(c.b, ws, c.now)).input.fixed;
    return c.text(`הלו״ז לשבוע הבא כבר נשלח לתלמידים ✅ (${rows.filter((f) => f.place !== null).length} שיעורים). לראות יום: "יום שלישי".`);
  }
  if (p) {
    const r = await refresh(c.b, p, c.now);
    return out(c, r.week, r.plan, r.gone.length ? `משהו השתנה מאז הפעם הקודמת, וסידרתי מחדש את מי שלא התאים: ${r.gone.map((id) => r.week.people.get(id)?.name ?? "תלמיד").join(", ")}.` : "");
  }
  const m = moments(c.b, ws);
  const r = await makeDraft(c.b, ws, c.now);
  if (!r.week.people.size) return c.text("אין עדיין תלמידים פעילים, אז אין מה לשבץ.");
  return out(c, r.week, r.plan, c.now < m.cutoff ? `שים לב: הבקשות נסגרות רק ב${DAY_WORD(m.cutoff.toISODate()!, c.tz)} בשעה ${m.cutoff.toFormat("HH:mm")}. בקשות שיגיעו עד אז ייכנסו לטיוטה.` : "");
}
async function out(c: Ctx, w: Week, p: WeekPlan, note = "") {
  if (note) await c.text(note);
  for (const x of draftOut(withPinned(w, p.data), p)) await c.send(x);
  await markSent(p, c.now);
}
async function again(c: Ctx, p: WeekPlan | undefined) {
  if (!p) return show(c);
  const w = withPinned(await readWeek(c.b, p.weekStart, c.now), p.data);
  const pins = p.data.placements.filter((x) => x.how === "pinned").length;
  const d = rearrange(w, { ...p.data, silent: w.silent, skipping: w.skipping, unclear: w.unclear });
  return out(c, w, await saveDraft(c.b, p, d, c.now), pins ? `סידרתי מחדש, והשארתי ${pins === 1 ? "שינוי אחד" : `${pins} שינויים`} שלך במקום.` : "סידרתי מחדש.");
}

async function sendOut(c: Ctx, planId: string, version: number) {
  const r = await approve(c.b, planId, version, c.now);
  if (r.ok) return c.text(approvalText(r));
  if (r.why === "done") return c.text(r.plan?.status === "published" || r.plan?.status === "publishing" ? "הלו״ז הזה כבר נשלח ✅" : `אין טיוטה שמחכה לאישור. כתוב "טיוטה" ואכין אחת.`);
  if (r.why === "empty") return c.text("אין בטיוטה שיעורים לשלוח.");
  const names = (r.gone ?? []).map((id) => r.week!.people.get(id)?.name ?? "תלמיד");
  return out(c, r.week!, r.plan!, r.why === "version" ? "הטיוטה השתנתה מאז ההודעה שאישרת, אז עוד לא שלחתי כלום. זו הגרסה העדכנית:" : `עוד לא שלחתי כלום, כי משהו השתנה ביומן או בבקשות${names.length ? ` (${names.join(", ")})` : ""}. זו הטיוטה המעודכנת:`);
}

async function change(c: Ctx, e: Edit, add = false): Promise<unknown> {
  let p = await current(c);
  if (!p) return e.do === "move" || (add && e.do === "add") ? moveBooked(c, e as Extract<Edit, { do: "move" | "add" }>) : c.text(`אין כרגע טיוטה פתוחה. כתוב "טיוטה" ואכין אחת.`);
  const r0 = await refresh(c.b, p, c.now);
  p = r0.plan;
  const w = r0.week;
  // "תעביר" about someone who isn't in the draft means: put them in.
  const ee: Edit = e.do === "move" && !p.data.placements.some((x) => x.studentId === e.id) ? { ...e, do: "add" } : e;
  const r = edit(w, p.data, ee);
  if (!r.ok) return c.text(`${r.message}${r.options?.length ? `\nפנוי באותו יום: ${r.options.map((o) => hm(o.start)).sort().join(", ")}.` : ""}`);
  const row = await saveDraft(c.b, p, r.draft, c.now);
  const before = p.data;
  const lines = diff(w, before, r.draft);
  const room = r.draft.leftOut.filter((l) => l.code === "room" && !before.leftOut.some((x) => x.studentId === l.studentId && x.code === "room")).map((l) => w.people.get(l.studentId)?.name).filter(Boolean);
  await markSent(row, c.now);
  return c.buttons(`עודכן ✏️\n${lines.join("\n")}${r.notes.length ? `\n\nשים לב: ${r.notes.join(". ")}.` : ""}${room.length ? `\n\nעכשיו יש מקום גם ל${room.join(", ")}. "לסדר מחדש" יכניס.` : ""}\n\nהתלמידים עוד לא קיבלו כלום.`, [
    { id: `wkok:${row.id}:${row.version}`, title: "מאשר, לשלוח" }, { id: `wkre:${row.id}`, title: "לסדר מחדש" },
  ]);
}
function diff(w: Week, a: Draft, z: Draft): string[] {
  const k = (x: Draft["placements"][number]) => `${x.studentId}|${x.day}|${x.start}`;
  const was = new Set(a.placements.map(k)), is = new Set(z.placements.map(k));
  const ids = [...new Set([...a.placements.filter((x) => !is.has(k(x))), ...z.placements.filter((x) => !was.has(k(x)))].map((x) => x.studentId))];
  const at = (d: Draft, id: string, other: Set<string>) => d.placements.filter((x) => x.studentId === id && !other.has(k(x))).map((x) => `${DAY[x.day]} ${hm(x.start)}`).join(", ");
  return ids.map((id) => { const f = at(a, id, is), t = at(z, id, was); return `• ${w.people.get(id)?.name ?? "תלמיד"}: ${f && t ? `${t} (במקום ${f})` : t ? t : `יצא/ה מהלו״ז (היה ${f})`}`; });
}

/** After the week is out: moving or adding is a real lesson, and the student hears at once. */
async function moveBooked(c: Ctx, e: Extract<Edit, { do: "move" | "add" }>) {
  const db = await getDb();
  const [s] = await db.select().from(schema.students).where(and(eq(schema.students.id, e.id), eq(schema.students.businessId, c.b.id))).limit(1);
  // The named day is its next occurrence.
  let d = c.now.startOf("day");
  while (d.weekday % 7 !== e.day || (e.start !== null && d.plus({ minutes: e.start }) <= c.now)) d = d.plus({ days: 1 });
  if (e.start === null) return c.text(`באיזו שעה? למשל: תעביר את ${s.firstName} ל${DAY_NAMES[e.day]} ב-10`);
  const all = (await db.select().from(schema.lessons).where(and(eq(schema.lessons.studentId, s.id), eq(schema.lessons.status, "booked"))).orderBy(schema.lessons.startAt)).filter((l) => l.startAt > c.now.toJSDate() && l.kind === "lesson");
  const old = e.do === "move" ? all[0] : undefined;
  if (e.do === "move" && !old) return c.text(`ל${fullName(s)} אין שיעור קבוע להזיז. לקבוע חדש: תקבע ל${s.firstName} ${DAY_NAMES[e.day]} ב-${hm(e.start)}`);
  if (e.do === "move" && all.length > 1) return c.text(`ל${fullName(s)} יש כמה שיעורים: ${all.map((l) => c.fmtLesson(l)).join("; ")}. בטל את אחד מהם וקבע מחדש, כדי שלא אזיז את הלא נכון.`);
  const date = d.toISODate()!;
  const r = await bookLesson(c.b, { student: s, dateISO: date, time: hm(e.start), units: old?.units ?? c.st.studentUnits[0] ?? 100, source: "instructor", ignoreHours: true, replaces: old?.id, pickup: old?.pickup || undefined, now: c.now });
  if (!r.ok) return c.text(r.reason === "taken" ? `${hm(e.start)} ב${DAY_WORD(date, c.tz)} תפוס.` : `אי אפשר: ${r.message}`);
  if (old) await db.update(schema.lessons).set({ cancelledBy: "instructor" }).where(eq(schema.lessons.id, old.id));
  const ok = await messageStudent(c.b, s, `היי ${s.firstName}, המורה ${old ? "הזיז את השיעור שלך" : "קבע לך שיעור"} 📅 ${c.fmtLesson(r.lesson)}${old ? `, במקום ${c.fmtLesson(old)}` : ""}.`, { name: c.st.templates.studentNotice, params: [s.firstName, `${old ? "השיעור שלך הוזז ל" : "נקבע לך שיעור ב"}${c.fmtLesson(r.lesson)}`] });
  return c.text(`${old ? "הוזז" : "נקבע"} ✅ ${fullName(s)}, ${c.fmtLesson(r.lesson)}. ${sentNote(ok)}`);
}

/** His yes to one of the hours found for a student who asked after the week was out. */
async function setHour(c: Ctx, reply: string, people: Student[]) {
  const [, a, date, hh, mm, u, old] = reply.split(":");
  if (a === "no") {
    const s = people.find((x) => x.id === date);
    const ok = !!s && await messageStudent(c.b, s, `היי ${s.firstName}, בדקתי עם המורה, והפעם זה לא הסתדר. אפשר לכתוב לי זמנים אחרים 🙂`, { name: c.st.templates.studentNotice, params: [s.firstName, "הזמנים שביקשת לא הסתדרו הפעם. אפשר לכתוב לי זמנים אחרים"] });
    return c.text(s ? `בסדר, לא נקבע ל${fullName(s)}. ${sentNote(ok)}` : "בסדר.");
  }
  const s = people.find((x) => x.id === a);
  if (!s) return c.text("התלמיד הזה כבר לא פעיל.");
  const db = await getDb();
  const [was] = /^[0-9a-f-]{36}$/.test(old ?? "") ? await db.select().from(schema.lessons).where(and(eq(schema.lessons.id, old), eq(schema.lessons.studentId, s.id))).limit(1) : [];
  const at = DateTime.fromISO(`${date}T${hh}:${mm}`, { zone: c.tz });
  if (at <= c.now) return c.text("השעה הזאת כבר עברה.");
  const [dup] = await db.select({ id: schema.lessons.id }).from(schema.lessons).where(and(eq(schema.lessons.studentId, s.id), eq(schema.lessons.status, "booked"), eq(schema.lessons.startAt, at.toJSDate()))).limit(1);
  if (dup) return c.text("זה כבר נקבע ✅");
  if (old && was?.status !== "booked") return c.text(`השיעור ש${fullName(s)} ביקש להזיז כבר לא קבוע, אז לא שיניתי כלום.`);
  const r = await bookLesson(c.b, { student: s, dateISO: date, time: `${hh}:${mm}`, units: +u || 100, source: "instructor", ignoreHours: true, replaces: was?.id, pickup: was?.pickup || undefined, now: c.now });
  if (!r.ok) return c.text(r.reason === "taken" ? "השעה הזאת נתפסה בינתיים." : `אי אפשר: ${r.message}`);
  const ok = await messageStudent(c.b, s, `היי ${s.firstName}, המורה אישר ✅ ${was ? "השיעור עבר ל" : "נקבע לך שיעור ב"}${c.fmtLesson(r.lesson)}${was ? `, במקום ${c.fmtLesson(was)}` : ""}.`, { name: c.st.templates.studentNotice, params: [s.firstName, `המורה אישר: ${c.fmtLesson(r.lesson)}`] });
  return c.text(`נקבע ✅ ${fullName(s)}, ${c.fmtLesson(r.lesson)}. ${sentNote(ok)}`);
}

/** His yes to offer a freed hour to one student, who can still say no. */
async function give(c: Ctx, reply: string, people: Student[]) {
  const [, id, date, hh, mm, u] = reply.split(":");
  if (id === "no") return c.text("בסדר, השעה נשארת פנויה.");
  const s = people.find((x) => x.id === id);
  if (!s) return c.text("התלמיד הזה כבר לא פעיל.");
  if (DateTime.fromISO(`${date}T${hh}:${mm}`, { zone: c.tz }) <= c.now) return c.text("השעה הזאת כבר עברה.");
  const ok = await messageStudent(c.b, s, { type: "buttons", text: `היי ${s.firstName}, התפנה שיעור: ${DAY_WORD(date, c.tz)} בשעה ${hh}:${mm}. מתאים לך?`, buttons: [{ id: `wktake:${date}:${hh}:${mm}:${u}`, title: "כן, לקבוע" }, { id: "wkpass", title: "לא הפעם" }] },
    { name: c.st.templates.studentNotice, params: [s.firstName, `התפנה שיעור ב${DAY_WORD(date, c.tz)} בשעה ${hh}:${mm}. מתאים לך? אפשר לכתוב לי כאן`] }, false); // an old offer is worth nothing tomorrow
  return c.text(ok ? `הצעתי ל${fullName(s)}. אעדכן כשתגיע תשובה.` : `ההודעה לא הגיעה ל${fullName(s)}: עברו 24 שעות מההודעה האחרונה, ואין תבנית מאושרת.`);
}

async function toggle(c: Ctx, on: boolean) {
  const db = await getDb();
  if (c.st.weekly.on === on) return c.text(on ? "הלו״ז השבועי כבר פעיל." : "הלו״ז השבועי כבר כבוי, וכל תלמיד קובע לבד.");
  await db.update(schema.businesses).set({ settings: { ...c.b.settings, driving: { ...c.st, weekly: { ...c.st.weekly, on } } } }).where(eq(schema.businesses.id, c.b.id));
  if (!on) return c.text("כיביתי את הלו״ז השבועי. מעכשיו תלמידים קובעים לבד שעה פנויה, כמו קודם. שיעורים שכבר נקבעו נשארים.");
  const b = { ...c.b, settings: { ...c.b.settings, driving: { ...c.st, weekly: { ...c.st.weekly, on } } } };
  const m = moments(b, comingWeek(c.now));
  return c.text(`הלו״ז השבועי פעיל ✅\n• תלמידים כותבים מתי נוח להם, ולא קובעים לבד.\n• הבקשות נסגרות בשישי ב-${m.cutoff.toFormat("HH:mm")}, והטיוטה מגיעה אליך ב-${m.draft.toFormat("HH:mm")}.\n• אף תלמיד לא מקבל שעה לפני שאישרת.\nאת השעות ואת שאר ההגדרות משנים בדשבורד. לחזור לקביעה רגילה: כבה לוז שבועי`);
}
