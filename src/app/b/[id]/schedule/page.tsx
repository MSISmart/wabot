import Link from "next/link";
import { DateTime } from "luxon";
import { and, asc, eq, gte, lt, ne } from "drizzle-orm";
import { getDb, schema } from "@/db";
import { addBlockAction, addLessonAction, deleteBlockAction } from "@/app/driving-actions";
import { Flash, PageHead } from "@/components/flash";
import { Submit } from "@/components/ui";
import { dayInfo, fullName, hoursFor, lessonsBetween } from "@/driving/core";
import { KIND_HE, unitsHe } from "@/driving/view";
import { requireBusiness } from "@/lib/auth";
import { DAY_NAMES } from "@/lib/time";

export default async function Schedule({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ ok?: string; error?: string; w?: string }> }) {
  const { id } = await params;
  const sp = await searchParams;
  const { business } = await requireBusiness(id);
  const db = await getDb();
  const tz = business.timezone;
  const offset = Math.max(-52, Math.min(52, parseInt(sp.w ?? "0", 10) || 0));
  const now = DateTime.now().setZone(tz);
  const weekStart = now.startOf("day").minus({ days: now.weekday % 7 }).plus({ weeks: offset }); // Sunday
  const weekEnd = weekStart.plus({ days: 7 });
  const rows = await lessonsBetween(business, weekStart.toJSDate(), weekEnd.toJSDate());
  const blocks = await db.select().from(schema.blocks).where(and(eq(schema.blocks.businessId, id), lt(schema.blocks.startAt, weekEnd.toJSDate()), gte(schema.blocks.endAt, weekStart.toJSDate()))).orderBy(asc(schema.blocks.startAt));
  const students = await db.select().from(schema.students).where(and(eq(schema.students.businessId, id), ne(schema.students.status, "inactive"))).orderBy(asc(schema.students.firstName));
  const units = rows.filter(({ l }) => l.status !== "no_show").reduce((a, { l }) => a + l.units, 0) / 100;

  return (
    <div className="max-w-5xl">
      <PageHead title="לוז" sub={`${weekStart.toFormat("d/M")}–${weekEnd.minus({ days: 1 }).toFormat("d/M")} · ${units} יחידות שיעור`}>
        <div className="flex gap-1">
          <Link href={`/b/${id}/schedule?w=${offset - 1}`} className="btn btn-quiet btn-sm">→ שבוע קודם</Link>
          {offset !== 0 && <Link href={`/b/${id}/schedule`} className="btn btn-quiet btn-sm">השבוע</Link>}
          <Link href={`/b/${id}/schedule?w=${offset + 1}`} className="btn btn-quiet btn-sm">שבוע הבא ←</Link>
        </div>
      </PageHead>
      <Flash sp={sp} />

      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {Array.from({ length: 7 }, (_, i) => weekStart.plus({ days: i })).map((d) => {
          const iso = d.toISODate()!;
          const dayLessons = rows.filter(({ l }) => DateTime.fromJSDate(l.startAt, { zone: tz }).toISODate() === iso);
          const dayBlocks = blocks.filter((b) => DateTime.fromJSDate(b.startAt, { zone: tz }).toISODate() === iso);
          const h = hoursFor(business, iso);
          const info = dayInfo(iso);
          const isToday = iso === now.toISODate();
          return (
            <section key={iso} className={`panel ${isToday ? "ring-2 ring-bottle/40" : ""}`}>
              <h2 className="flex flex-wrap items-baseline gap-2 border-b border-line px-4 py-2.5 text-[0.98rem]">
                יום {DAY_NAMES[d.weekday % 7]} {d.toFormat("d/M")}
                {isToday && <span className="tag tag-on">היום</span>}
                {(info.holiday || info.erev || info.chol) && <span className="tag tag-warn">{info.holiday ?? info.erev ?? info.chol}</span>}
                <span className="mr-auto text-[0.8rem] font-normal text-muted">{h.ranges.length ? h.ranges.map(([a, b]) => `${a}–${b}`).join(", ") : h.closedReason ?? "סגור"}</span>
              </h2>
              <ul className="divide-y divide-line text-sm">
                {dayLessons.length === 0 && dayBlocks.length === 0 && <li className="px-4 py-3 text-muted">פנוי</li>}
                {[...dayLessons.map(({ l, s }) => ({ at: l.startAt, el: (
                  <li key={l.id} className={`flex items-center gap-2 px-4 py-2 ${l.status === "no_show" ? "opacity-60" : ""}`}>
                    <span className="w-24 shrink-0 tabular-nums">{DateTime.fromJSDate(l.startAt, { zone: tz }).toFormat("HH:mm")}–{DateTime.fromJSDate(l.endAt, { zone: tz }).toFormat("HH:mm")}</span>
                    <Link href={`/b/${id}/students/${s.id}`} className="min-w-0 flex-1 truncate font-medium text-bottle hover:underline">{fullName(s)}</Link>
                    <span className="shrink-0 text-[0.76rem] text-muted">{l.kind !== "lesson" ? KIND_HE[l.kind] : l.units !== 100 ? unitsHe(l.units) : ""}{l.status === "no_show" ? " לא הגיע" : ""}</span>
                  </li>) })),
                ...dayBlocks.map((b) => ({ at: b.startAt, el: (
                  <li key={b.id} className="flex items-center gap-2 bg-paper px-4 py-2">
                    <span className="w-24 shrink-0 tabular-nums">{DateTime.fromJSDate(b.startAt, { zone: tz }).toFormat("HH:mm")}–{DateTime.fromJSDate(b.endAt, { zone: tz }).toFormat("HH:mm")}</span>
                    <span className="flex-1 text-muted">חסום{b.reason && `: ${b.reason}`}</span>
                    <form action={deleteBlockAction.bind(null, id, b.id)}><Submit className="btn btn-quiet btn-sm" confirm="להסיר את החסימה?">הסרה</Submit></form>
                  </li>) }))].sort((a, b) => a.at.getTime() - b.at.getTime()).map((x) => x.el)}
              </ul>
            </section>
          );
        })}
      </div>

      <div className="mt-8 grid gap-6 md:grid-cols-2">
        <section className="panel p-5">
          <h2 className="mb-1">חסימת זמן</h2>
          <p className="hint mb-3">בלי שעות = כל היום. תלמידים לא יוכלו לקבוע בזמן הזה.</p>
          <form action={addBlockAction.bind(null, id)} className="grid grid-cols-2 gap-2">
            <div className="col-span-2"><label className="label" htmlFor="b-d">תאריך</label><input id="b-d" name="date" type="date" required className="input" /></div>
            <div><label className="label" htmlFor="b-f">משעה</label><input id="b-f" name="from" type="time" className="input" /></div>
            <div><label className="label" htmlFor="b-t">עד שעה</label><input id="b-t" name="to" type="time" className="input" /></div>
            <div className="col-span-2"><label className="label" htmlFor="b-r">סיבה (לא חובה)</label><input id="b-r" name="reason" className="input" placeholder="מילואים, טסטים, אישי" /></div>
            <div><Submit>חסימה</Submit></div>
          </form>
        </section>
        <section className="panel p-5">
          <h2 className="mb-3">קביעת שיעור</h2>
          {students.length === 0 ? <p className="text-sm text-muted">אין עדיין תלמידים.</p> : (
            <form action={addLessonAction.bind(null, id)} className="grid grid-cols-2 gap-2">
              <input type="hidden" name="back" value={`/b/${id}/schedule?w=${offset}`} />
              <div className="col-span-2"><label className="label" htmlFor="a-s">תלמיד</label>
                <select id="a-s" name="studentId" className="input">{students.map((s) => <option key={s.id} value={s.id}>{fullName(s) || s.phone}</option>)}</select></div>
              <div><label className="label" htmlFor="a-d">תאריך</label><input id="a-d" name="date" type="date" required className="input" /></div>
              <div><label className="label" htmlFor="a-t">שעה</label><input id="a-t" name="time" type="time" required step={300} className="input" /></div>
              <div><label className="label" htmlFor="a-u">יחידות</label><select id="a-u" name="units" className="input"><option value="1">1</option><option value="1.5">1.5</option><option value="2">2 (כפול)</option><option value="3">3</option></select></div>
              <div><label className="label" htmlFor="a-k">סוג</label><select id="a-k" name="kind" className="input"><option value="lesson">שיעור</option><option value="internal_test">טסט פנימי</option><option value="external_test">טסט</option></select></div>
              <label className="col-span-2 flex items-center gap-2 text-sm"><input type="checkbox" name="notify" defaultChecked /> לשלוח לתלמיד הודעה</label>
              <div><Submit>קביעה</Submit></div>
            </form>
          )}
        </section>
      </div>
    </div>
  );
}
