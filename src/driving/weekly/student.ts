import { DateTime } from "luxon";
import { eq } from "drizzle-orm";
import { getDb, schema } from "@/db";
import type { Lesson, Student } from "@/db/schema";
import { transcript } from "@/lib/llm";
import { dayIndex, DAY_NAMES } from "@/lib/time";
import { drivingAiOn } from "../ai";
import type { Ctx } from "../bot";
import { bookLesson, clearedToStart, fullName, hoursFor, unitsToMinutes } from "../core";
import { alertInstructor } from "../notify";
import { DAY_WORD, norm } from "../parse";
import { aiWeekly } from "./ai";
import { dm, isoOf, unitsWord } from "./draft";
import { intersect } from "./plan";
import { approveButtons, comingWeek, findRoom, isOut, markSent, moments, planOf, refresh, saveWish, thisWeek, wishOf } from "./week";
import { addWish, describeDays, describeWish, hm, parseWish, wishLine, type Wish } from "./wish";

/** What a student hears and does in the weekly way of working. Nothing here ever gives a student an hour the instructor didn't approve. */
type Flow = { lesson?: string; week?: string };
async function setFlow(s: Student, data: Flow | null) {
  const db = await getDb();
  const flow = data ? { flow: "weekly" as const, data, at: Date.now() } : null;
  s.flow = flow;
  await db.update(schema.students).set({ flow }).where(eq(schema.students.id, s.id));
}
const weekName = (c: Ctx, ws: string) => (ws === thisWeek(c.now) ? "השבוע" : ws === comingWeek(c.now) ? "לשבוע הבא" : `לשבוע של ${dm(ws, 0)}`);
const openDays = (c: Ctx, ws: string) => [0, 1, 2, 3, 4, 5, 6].filter((d) => hoursFor(c.b, isoOf(ws, d)).ranges.length);
const deadline = (c: Ctx, ws: string) => { const m = moments(c.b, ws).cutoff; return `${DAY_WORD(m.toISODate()!, c.tz)} בשעה ${m.toFormat("HH:mm")}`; };

export async function askWeekly(c: Ctx, s: Student, lead = "") {
  const ws = comingWeek(c.now);
  const p = await planOf(c.b, ws);
  const may = await clearedForWeek(c, s, ws);
  if (may) return c.text(may);
  await setFlow(s, { week: ws });
  const have = (await wishOf(s.id, ws)) ?? (await wishOf(s.id, ""));
  const head = lead ? `${lead}\n` : "";
  if (isOut(p)) return c.text(`${head}הלו״ז לשבוע הבא כבר נסגר. כתוב לי מתי נוח לך, ואבדוק מול המורה אם נשאר מקום.`);
  if (have?.wish?.kind === "times") return c.text(`${head}הבקשה שלך ${weekName(c, ws)}:\n${describeWish(have.wish, openDays(c, ws))}\nאפשר לכתוב זמנים אחרים והם יחליפו אותה. השעה עצמה תגיע אחרי שהמורה יסגור את הלו״ז.`);
  return c.text(`${head}מתי נוח לך לשיעור בשבוע הבא? אפשר לכתוב חופשי, למשל "רק שישי", "אחרי ארבע, לא שלישי" או "שני או רביעי בבוקר, עדיף רביעי".\n${c.now < moments(c.b, ws).cutoff ? `אוספים בקשות עד ${deadline(c, ws)}, ואז המורה קובע לכל אחד שעה.` : "הבקשות כבר נסגרו, אבל הלו״ז עוד לא. אשתדל להכניס אותך במה שנשאר."}`);
}
/** Not allowed to drive on any day of that week: say what is missing instead of taking a request that can't be met. */
async function clearedForWeek(c: Ctx, s: Student, ws: string): Promise<string | null> {
  const r = await clearedToStart(c.b, s, isoOf(ws, openDays(c, ws).at(-1) ?? 6)); // the last day he works that week
  return r.ok ? null : r.forStudent || "עוד אי אפשר לקבוע לך שיעור. המורה יודע, ואפשר לשאול אותו.";
}

/** "מחר", "היום" → the day's name, and whether the message is about the week we are in. */
function resolveWeek(c: Ctx, text: string): { text: string; ws: string } {
  const now = c.now;
  let t = text;
  let here = false;
  for (const [re, add] of [[/(?<![\u0590-\u05FF])(ב|ל)?מחרתיים(?![\u0590-\u05FF])/g, 2], [/(?<![\u0590-\u05FF])(ב|ל)?מחר(?![\u0590-\u05FF])/g, 1], [/(?<![\u0590-\u05FF])היום(?![\u0590-\u05FF])(?! (?:ראשון|שני|שלישי|רביעי|חמישי|שישי))/g, 0]] as [RegExp, number][]) {
    if (!re.test(t) || (add === 0 && /כל היום/.test(t))) continue;
    re.lastIndex = 0;
    const d = now.plus({ days: add });
    here ||= d < DateTime.fromISO(comingWeek(now), { zone: c.tz });
    t = t.replace(re, ` יום ${DAY_NAMES[dayIndex(d)]} `);
  }
  // "השבוע" on Sunday to Wednesday is this week; from Thursday on, everybody means the one that is being planned.
  if (/(?<![\u0590-\u05FF])(?<!(?:כל|סוף|אמצע|תחילת|לאורך) )(?:השבוע|בשבוע הזה)(?![\u0590-\u05FF])(?! הבא)/.test(t) && !/שבוע הבא/.test(t) && dayIndex(now) <= 3) here = true;
  return { text: t, ws: here ? thisWeek(now) : comingWeek(now) };
}
const openFor = (c: Ctx, ws: string, w: Wish) => [0, 1, 2, 3, 4, 5, 6].some((d) => intersect(w.allow[d] ?? [], hoursFor(c.b, isoOf(ws, d)).ranges.map(([a, z]) => ({ from: +a.slice(0, 2) * 60 + +a.slice(3), to: +z.slice(0, 2) * 60 + +z.slice(3) }))).length);

const NOT_A_REQUEST = new Set(["balance", "price", "policy", "hours", "lesson_count", "next_lesson", "human"]);

/** Free text in weekly mode. Returns false when the message isn't about when they can come, and the ordinary bot answers it. */
export async function weeklyText(c: Ctx, s: Student, text: string, intent: string | null, upcoming: Lesson[]): Promise<unknown | false> {
  const inFlow = s.flow?.flow === "weekly";
  const flow = (inFlow ? s.flow!.data : {}) as Flow;
  if (inFlow && !flow.lesson) {
    // a plain yes or no to "did I understand right?"
    const w = await wishOf(s.id, comingWeek(c.now));
    if (w?.wish && w.status !== "confirmed" && /^(?:כן|כן כן|נכון|בדיוק|מעולה|סבבה|אוקיי?|יופי|מושלם|כן תודה|👍)$/.test(norm(text))) return weeklyReply(c, s, `wish:ok:${w.id}`);
    if (w?.wish && w.status !== "confirmed" && /^(?:לא|לא נכון|טעות|לתקן)$/.test(norm(text))) return weeklyReply(c, s, "wish:fix");
  }
  const r = resolveWeek(c, text);
  const ws = flow.lesson && flow.week ? flow.week : r.ws;
  const p = parseWish(r.text, ws);
  const clean = !!p.wish && !p.unknown;
  if (intent && NOT_A_REQUEST.has(intent) && !clean) return false;
  if (intent === "next_lesson" || intent === "balance" || intent === "price" || intent === "lesson_count") return false;
  if (intent === "decline" && !p.wish) { if (!inFlow) return false; await setFlow(s, null); return c.text("אין בעיה 🙂 כשתרצה, פשוט כתוב לי."); }
  if (intent === "cancel" && !flow.lesson) { if (upcoming.length) return false; if (!p.wish || p.wish.kind !== "skip") return false; }
  if ((intent === "reschedule" || intent === "unsuitable") && upcoming.length && !flow.lesson) return changeLesson(c, s, upcoming, clean && p.wish!.kind === "times" ? { wish: p.wish!, ws } : null);
  if (p.otherWeek && !p.wish) return c.text(`כרגע אוספים בקשות רק ${weekName(c, comingWeek(c.now))}. לשבועות שאחריו אפשר לכתוב אחרי שהלו״ז הזה ייסגר 🙂`);
  if (p.empty) { await setFlow(s, { ...flow, week: ws }); return c.text("לפי מה שכתבת לא נשאר יום שמתאים לך. מתי כן נוח לך?"); }
  let wish = p.wish, note = p.unknown, ask: string | null = null;
  if (!clean) {
    const wants = inFlow || !!p.wish || intent === "book" || intent === "availability";
    if (!wants) return false;
    if (/[\u0590-\u05FF]{2,}|\d/.test(text) && drivingAiOn(c.b)) {
      const ai = await aiWeekly(c.b, r.text, c.now, ws, await transcript(c.conv.id, { in: "תלמיד", out: "עוזר" }, 6));
      if (ai?.about === "other") { if (!p.wish) return intent === "book" || intent === "availability" ? askWeekly(c, s) : false; }
      else if (ai) { wish = ai.wish ?? wish; ask = ai.ask; if (ai.wish && !ai.ask) note = ""; }
    }
    if (!wish) {
      if (intent === "book" || intent === "availability" || intent === "greeting" || intent === "thanks") return intent === "greeting" || intent === "thanks" ? false : askWeekly(c, s);
      if (!inFlow) return false;
      // Said something in answer to "when?", and nobody understood it: the instructor sees their words, nothing is guessed.
      if (!(await wishOf(s.id, ws))?.wish && norm(text).split(" ").length >= 3 && !flow.lesson) await saveWish(c.b, s, ws, { wish: null, raw: text, status: "unclear" }, c.now);
      return c.text(ask ?? `לא הבנתי אילו ימים ושעות מתאימים לך 🤔 אפשר לכתוב למשל "שני ורביעי אחרי 16:00" או "רק שישי בבוקר".`);
    }
  }
  return takeWish(c, s, ws, wish!, { raw: text, note, ask, adds: p.adds, standing: p.standing, lesson: flow.lesson });
}

async function takeWish(c: Ctx, s: Student, ws: string, wish0: Wish, o: { raw: string; note: string; ask: string | null; adds: boolean; standing: boolean; lesson?: string }) {
  let wish = wish0;
  const blocked = wish.kind === "times" ? await clearedForWeek(c, s, ws) : null;
  if (blocked) return c.text(blocked);
  const plan = await planOf(c.b, ws);
  const out = isOut(plan) || ws === thisWeek(c.now);
  if (wish.kind === "times" && !openFor(c, ws, wish)) {
    await setFlow(s, { lesson: o.lesson, week: ws });
    const days = openDays(c, ws);
    return c.text(days.length ? `בזמנים האלה המורה לא עובד (${wishLine(wish)}). שעות העבודה ${ws === thisWeek(c.now) ? "השבוע" : "בשבוע הבא"}:\n${describeDays(Object.fromEntries(days.map((d) => [d, hoursFor(c.b, isoOf(ws, d)).ranges.map(([a, z]) => ({ from: +a.slice(0, 2) * 60 + +a.slice(3), to: +z.slice(0, 2) * 60 + +z.slice(3) }))]))).map((x) => `• ${x}`).join("\n")}\nמה מתאים לך?` : `המורה לא עובד ${ws === thisWeek(c.now) ? "השבוע" : "בשבוע הבא"}.`);
  }
  if (out) return wish.kind === "skip" ? (await setFlow(s, null), c.text("בסדר, רשמתי 👍")) : askWithin(c, s, ws, wish, o.raw, o.lesson);

  const before = await wishOf(s.id, ws);
  if (o.adds && before?.wish) wish = addWish(before.wish, wish);
  // Words nobody understood ("אחרי האימון"): not placed by it until the student says the hours are right.
  const row = await saveWish(c.b, s, ws, { wish, raw: o.raw, status: o.note || o.ask ? "unclear" : "pending" }, c.now);
  await setFlow(s, { week: ws });
  if (wish.kind === "skip") {
    await saveWish(c.b, s, ws, { wish, raw: o.raw, status: "confirmed" }, c.now);
    await setFlow(s, null);
    await draftChanged(c, s, "בלי שיעור בשבוע הזה", ws);
    return c.text("בסדר, לא אשבץ אותך לשיעור בשבוע הבא. אם זה ישתנה, כתוב לי מתי נוח לך 🙂");
  }
  const extra = [wish.count > 1 ? `${wish.count === 2 ? "שני" : "שלושה"} שיעורים, אם יהיה מקום` : "", wish.units ? `אורך: ${unitsWord(wish.units) || "שיעור רגיל"} (${unitsToMinutes(c.b, wish.units)} דק׳)` : ""].filter(Boolean).map((x) => `• ${x}`);
  const unsure = o.ask ? `\n\n${o.ask}` : o.note ? `\n\nלא הייתי בטוח לגבי "${o.note.slice(0, 80)}". אם זה משנה, כתוב לי את זה עם יום ושעה.` : "";
  return c.buttons(`הבנתי ככה ${weekName(c, ws)}:\n${[describeWish(wish, openDays(c, ws)), ...extra].join("\n")}${unsure}\n\nנכון?`, [
    { id: `wish:ok:${row.id}`, title: "נכון, לשבוע הבא" }, { id: `wish:all:${row.id}`, title: "נכון, לכל שבוע" }, { id: "wish:fix", title: "לא, לתקן" },
  ]);
}

/** Taps, and a plain "כן" after the question. */
export async function weeklyReply(c: Ctx, s: Student, reply: string): Promise<unknown | false> {
  const db = await getDb();
  if (reply.startsWith("wish:")) {
    const [, what, id] = reply.split(":");
    if (what === "fix") { await setFlow(s, { week: comingWeek(c.now) }); return c.text("אין בעיה. כתוב לי שוב מתי נוח לך, והבקשה החדשה תחליף את הקודמת."); }
    const [w] = /^[0-9a-f-]{36}$/.test(id ?? "") ? await db.select().from(schema.weeklyWishes).where(eq(schema.weeklyWishes.id, id)).limit(1) : [];
    if (!w || w.studentId !== s.id || !w.wish) return askWeekly(c, s);
    await db.update(schema.weeklyWishes).set({ status: "confirmed" }).where(eq(schema.weeklyWishes.id, w.id));
    if (what === "all") await saveWish(c.b, s, "", { wish: w.wish, raw: w.raw, status: "confirmed" }, c.now);
    await setFlow(s, null);
    if (w.weekStart !== comingWeek(c.now)) return c.text(what === "all" ? "רשמתי לכל שבוע 👍" : "הבקשה הזאת הייתה לשבוע שכבר עבר. מתי נוח לך בשבוע הבא?");
    const m = moments(c.b, w.weekStart);
    await c.text(`רשמתי 👍${what === "all" ? " אשתמש בזה בכל שבוע, עד שתכתוב משהו אחר." : ""} ${c.now < m.cutoff ? "אחרי שהמורה יסגור את הלו״ז תקבל את השעה שלך. עד אז אפשר לשנות." : "הבקשה הגיעה אחרי הסגירה, אז אשבץ אותך במה שנשאר. השעה תגיע אחרי שהמורה יאשר."}`);
    return draftChanged(c, s, wishLine(w.wish), w.weekStart);
  }
  if (reply === "wkyes") return c.text("מעולה, נתראה! 🚗");
  if (reply === "wkno" || reply.startsWith("wkno:")) {
    const ls = await upcomingOf(c, s);
    const one = reply === "wkno" ? (ls.length === 1 ? ls[0] : undefined) : ls.find((l) => l.id === reply.slice(5));
    if (one) return changeLesson(c, s, [one], null);
    if (!ls.length) return c.text("השיעור הזה כבר לא קבוע. כתוב לי מתי נוח לך, ואבדוק מול המורה.");
    return c.list("איזה שיעור לא מתאים?", "השיעורים שלך", ls.slice(0, 9).map((l) => ({ id: `wkno:${l.id}`, title: shortLesson(c, l), description: unitsWord(l.units) || "שיעור" })));
  }
  if (reply === "wkpass") { await alertInstructor(c.b, `${fullName(s)} לא לקח/ה את השעה שהתפנתה.`); return c.text("בסדר, תודה שעדכנת 🙂"); }
  if (reply.startsWith("wktake:")) {
    const [, date, hh, mm, u] = reply.split(":");
    const r = await bookLesson(c.b, { student: s, dateISO: date, time: `${hh}:${mm}`, units: +u || 100, source: "instructor", ignoreHours: true, now: c.now });
    if (!r.ok) return c.text(r.reason === "taken" ? "השעה הזאת כבר נתפסה, סליחה 🙏 אם תתפנה עוד שעה אכתוב לך." : "השעה הזאת כבר לא אפשרית. כתוב לי מתי נוח לך, ואבדוק מול המורה.");
    await c.text(`נקבע ✅ ${c.fmtLesson(r.lesson)}.\n📍 איסוף מ${r.lesson.pickup || `${s.street} ${s.houseNumber}, ${s.city}`}`);
    return alertInstructor(c.b, `${fullName(s)} לקח/ה את השעה שהתפנתה 📅 ${c.fmtLesson(r.lesson)}`);
  }
  return false;
}
const shortLesson = (c: Ctx, l: Lesson) => { const a = DateTime.fromJSDate(l.startAt, { zone: c.tz }); return `${DAY_WORD(a.toISODate()!, c.tz)} ${a.toFormat("HH:mm")}`; };
async function upcomingOf(c: Ctx, s: Student) {
  const db = await getDb();
  return (await db.select().from(schema.lessons).where(eq(schema.lessons.studentId, s.id)).orderBy(schema.lessons.startAt)).filter((l) => l.status === "booked" && l.startAt > c.now.toJSDate());
}

/** A new or changed request while the instructor already holds a draft: the draft is updated at once and he hears what changed. */
async function draftChanged(c: Ctx, s: Student, line: string, ws: string) {
  const p = await planOf(c.b, ws);
  if (p?.status !== "draft" || !p.sentAt) return;
  const r = await refresh(c.b, p, c.now);
  const mine = r.plan.data.placements.filter((x) => x.studentId === s.id);
  const where = mine.length ? `שיבצתי ב${mine.map((x) => `${DAY_NAMES[x.day]} ${hm(x.start)}`).join(" וב")}` : line.startsWith("בלי") ? "הורדתי מהטיוטה" : "בזמנים האלה אין מקום בלי להזיז אחרים";
  const moved = r.gone.filter((id) => id !== s.id).map((id) => r.week.people.get(id)?.name).filter(Boolean);
  await alertInstructor(c.b, `עדכון לטיוטה: ${fullName(s)} כתב/ה עכשיו "${line}". ${where}.${moved.length ? ` זזו גם: ${moved.join(", ")}.` : ""}\nכתוב "טיוטה" לראות הכול.`);
  if (r.plan.data.placements.length) { await alertInstructor(c.b, approveButtons(r.plan)); await markSent(r.plan, c.now); }
}

// ---------- a week that is already out ----------
/** They can't make the hour they got, or want to move it. The lesson stays until the instructor approves another one, unless they can't come at all. */
export async function changeLesson(c: Ctx, s: Student, ls: Lesson[], to: { wish: Wish; ws: string } | null): Promise<unknown> {
  if (ls.length > 1) {
    await setFlow(s, null);
    return c.list("איזה שיעור לשנות?", "השיעורים שלך", ls.slice(0, 9).map((l) => ({ id: `wkno:${l.id}`, title: shortLesson(c, l), description: unitsWord(l.units) || "שיעור" })));
  }
  const l = ls[0];
  const a = DateTime.fromJSDate(l.startAt, { zone: c.tz });
  const ws = a.startOf("day").minus({ days: a.weekday % 7 }).toISODate()!;
  const hoursLeft = a.diff(c.now, "hours").hours;
  if (hoursLeft < c.st.cancelMinHours) {
    await setFlow(s, null);
    await alertInstructor(c.b, `${fullName(s)} ביקש/ה לשנות את השיעור ב${c.fmtLesson(l)} (פחות מ-${c.st.cancelMinHours} שעות לפני).`);
    return c.text(`אי אפשר לשנות לבד פחות מ-${c.st.cancelMinHours} שעות לפני השיעור. העברתי למורה, והוא יחזור אליך 🙏`);
  }
  if (to) return askWithin(c, s, ws, to.wish, "", l.id);
  await setFlow(s, { lesson: l.id, week: ws });
  return c.buttons(`השיעור שלך: ${c.fmtLesson(l)}.\nכתוב לי אילו זמנים אחרים מתאימים לך באותו שבוע, ואבדוק מול המורה. עד שהוא יאשר, השיעור נשאר.`, [{ id: `cancel:${l.id}`, title: "לבטל בלי להחליף" }, { id: "keep", title: "להשאיר" }]);
}

/** A wish for a week that is already out. Free times go to the instructor, never straight to the student. */
async function askWithin(c: Ctx, s: Student, ws: string, wish: Wish, raw: string, lesson?: string) {
  const db = await getDb();
  const [old] = lesson ? await db.select().from(schema.lessons).where(eq(schema.lessons.id, lesson)).limit(1) : [];
  const moving = old && old.studentId === s.id && old.status === "booked" ? old : undefined;
  const r = await findRoom(c.b, s, ws, moving && !wish.units ? { ...wish, units: moving.units } : wish, c.now, moving?.id);
  await setFlow(s, null);
  const what = moving ? `להזיז את השיעור ב${c.fmtLesson(moving)}` : `שיעור ${weekName(c, ws)}`;
  if (!r.options.length) {
    // Kept, so a cancellation later in the week can find them.
    if (!moving) await saveWish(c.b, s, ws, { wish, raw, status: "confirmed" }, c.now);
    await alertInstructor(c.b, `${fullName(s)} ביקש/ה ${what}: ${wishLine(wish)}. אין שעה פנויה שמתאימה.`);
    return c.text(`בזמנים האלה כבר אין מקום ${ws === thisWeek(c.now) ? "השבוע" : "בשבוע הבא"} 😕${moving ? " השיעור שלך נשאר כמו שהוא." : " רשמתי, ואם תתפנה שעה מתאימה אכתוב לך."}\nאפשר גם לכתוב לי זמנים אחרים.`);
  }
  if (!moving) await saveWish(c.b, s, ws, { wish, raw, status: "confirmed" }, c.now);
  await alertInstructor(c.b, {
    type: "buttons", text: `${fullName(s)} ביקש/ה ${what}: ${wishLine(wish)}.\nפנוי ומתאים:\n${r.options.map((o) => `• ${DAY_WORD(o.date, c.tz)} ${o.time}`).join("\n")}\nמה לקבוע?`,
    buttons: [...r.options.map((o) => ({ id: `wkset:${s.id}:${o.date}:${o.time}:${r.units}:${moving?.id ?? ""}`, title: `${DAY_NAMES[o.day]} ${dm(ws, o.day)} ${o.time}` })), { id: `wkset:no:${s.id}`, title: "לא" }],
  });
  return c.text(`בדקתי, ויש שעה שיכולה להתאים. שלחתי למורה לאישור, וברגע שהוא יאשר אכתוב לך 🙏${moving ? " עד אז השיעור הקיים נשאר." : ""}`);
}
