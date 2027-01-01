import Link from "next/link";
import { and, asc, eq, gt, ne } from "drizzle-orm";
import { getDb, schema } from "@/db";
import { addStudentAction } from "@/app/driving-actions";
import { Flash, PageHead } from "@/components/flash";
import { Submit } from "@/components/ui";
import { balanceOf, fullName, lessonsTowardTest, settingsOf } from "@/driving/core";
import { STATUS_HE, gearHe, nis, phoneHe } from "@/driving/view";
import { requireBusiness } from "@/lib/auth";
import { DateTime } from "luxon";

export default async function Students({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ ok?: string; error?: string; q?: string; all?: string }> }) {
  const { id } = await params;
  const sp = await searchParams;
  const { business } = await requireBusiness(id);
  const db = await getDb();
  const cfg = settingsOf(business);
  const all = await db.select().from(schema.students).where(and(eq(schema.students.businessId, id), sp.all ? undefined : ne(schema.students.status, "inactive"))).orderBy(asc(schema.students.firstName));
  const q = (sp.q ?? "").trim();
  const list = q ? all.filter((s) => `${fullName(s)} ${s.phone}`.includes(q)) : all;
  const next = await db.select({ sid: schema.lessons.studentId, at: schema.lessons.startAt }).from(schema.lessons)
    .where(and(eq(schema.lessons.businessId, id), eq(schema.lessons.status, "booked"), gt(schema.lessons.startAt, new Date()))).orderBy(asc(schema.lessons.startAt));
  const rows = await Promise.all(list.map(async (s) => ({ s, bal: await balanceOf(s.id), next: next.find((x) => x.sid === s.id)?.at })));
  const pending = rows.filter((r) => r.s.status === "pending_approval");
  const rest = rows.filter((r) => r.s.status !== "pending_approval");
  const tz = business.timezone;

  return (
    <div className="max-w-5xl">
      <PageHead title="תלמידים" sub={`${all.filter((s) => s.status === "active").length} פעילים`}>
        <div className="flex gap-2">
          <a href={`/api/b/${id}/export/students`} className="btn btn-quiet btn-sm">ייצוא לאקסל</a>
          <a href={`/api/b/${id}/export/lessons`} className="btn btn-quiet btn-sm">ייצוא שיעורים</a>
          <Link href={`/b/${id}/students${sp.all ? "" : "?all=1"}`} className="btn btn-quiet btn-sm">{sp.all ? "בלי לא פעילים" : "כולל לא פעילים"}</Link>
        </div>
      </PageHead>
      <Flash sp={sp} />

      {pending.length > 0 && (
        <section className="mb-6 rounded-xl border border-[#ecd9ad] bg-amber-soft p-4">
          <h2 className="mb-2">ממתינים לאישור שלך</h2>
          <ul className="space-y-1">
            {pending.map(({ s }) => (
              <li key={s.id} className="flex flex-wrap items-center gap-3">
                <Link href={`/b/${id}/students/${s.id}`} className="font-medium text-bottle hover:underline">{fullName(s) || phoneHe(s.phone)}</Link>
                <span className="text-sm text-muted">{s.city} · {gearHe(s.gear)} · נרשם {DateTime.fromJSDate(s.createdAt, { zone: tz }).toFormat("d/M")}</span>
                <Link href={`/b/${id}/students/${s.id}`} className="btn btn-quiet btn-sm">לבדיקה ואישור</Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      <form className="mb-3 flex gap-2" action={`/b/${id}/students`}>
        <input name="q" defaultValue={q} placeholder="חיפוש לפי שם או טלפון" className="input max-w-xs" aria-label="חיפוש" />
        {sp.all && <input type="hidden" name="all" value="1" />}
        <button className="btn btn-quiet">חיפוש</button>
      </form>

      <div className="panel overflow-x-auto">
        {rest.length === 0 ? <p className="p-8 text-center text-muted">אין תלמידים עדיין. תלמיד שכותב לבוט נרשם לבד, ואפשר גם להוסיף ידנית למטה.</p> : (
          <table className="w-full min-w-[720px]">
            <thead className="border-b border-line text-[0.8rem] text-muted">
              <tr><th className="px-4 py-2.5 text-start font-medium">שם</th><th className="px-3 text-start font-medium">סטטוס</th><th className="px-3 text-start font-medium">שיעורים (מתוך {cfg.minLessonsForTest})</th>
                <th className="px-3 text-start font-medium">יתרה</th><th className="px-3 text-start font-medium">שיעור הבא</th><th className="px-3 text-start font-medium">טלפון</th></tr>
            </thead>
            <tbody>
              {rest.map(({ s, bal, next: nx }) => {
                const done = lessonsTowardTest(s, bal, cfg);
                return (
                  <tr key={s.id} className="border-b border-line last:border-0 hover:bg-paper">
                    <td className="px-4 py-2.5"><Link href={`/b/${id}/students/${s.id}`} className="font-medium text-bottle hover:underline">{fullName(s) || "ללא שם"}</Link></td>
                    <td className="px-3"><span className={`tag ${STATUS_HE[s.status][1]}`}>{STATUS_HE[s.status][0]}</span></td>
                    <td className="px-3">
                      <span className="flex items-center gap-2 tabular-nums">{done}
                        <span className="h-1.5 w-16 overflow-hidden rounded-full bg-line" aria-hidden><span className="block h-full bg-bottle" style={{ width: `${Math.min(100, (done / Math.max(1, cfg.minLessonsForTest)) * 100)}%` }} /></span>
                      </span>
                    </td>
                    <td className={`px-3 tabular-nums ${bal.balance > 0 ? "font-medium text-danger" : ""}`}>{nis(bal.balance)}</td>
                    <td className="px-3 text-sm">{nx ? DateTime.fromJSDate(nx, { zone: tz }).toFormat("d/M HH:mm") : "—"}</td>
                    <td className="px-3 text-sm text-muted" dir="ltr">{phoneHe(s.phone)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      <details className="panel mt-6">
        <summary className="cursor-pointer px-5 py-3 font-medium">הוספת תלמיד ידנית</summary>
        <form action={addStudentAction.bind(null, id)} className="grid gap-3 border-t border-line p-5 sm:grid-cols-3">
          <p className="hint sm:col-span-3">לתלמיד קיים שמגיע ממערכת קודמת. הוא נכנס כמאושר, והבוט יזהה אותו לפי הטלפון.</p>
          <div><label className="label" htmlFor="n-f">שם פרטי</label><input id="n-f" name="firstName" required className="input" /></div>
          <div><label className="label" htmlFor="n-l">שם משפחה</label><input id="n-l" name="lastName" className="input" /></div>
          <div><label className="label" htmlFor="n-p">טלפון</label><input id="n-p" name="phone" required dir="ltr" placeholder="050-1234567" className="input" /></div>
          <div><label className="label" htmlFor="n-s">רחוב</label><input id="n-s" name="street" className="input" /></div>
          <div><label className="label" htmlFor="n-h">מספר בית</label><input id="n-h" name="houseNumber" className="input" /></div>
          <div><label className="label" htmlFor="n-c">עיר</label><input id="n-c" name="city" className="input" /></div>
          <div><label className="label" htmlFor="n-g">רכב</label><select id="n-g" name="gear" className="input"><option value="auto">אוטומט</option><option value="manual">ידני</option></select></div>
          <div><label className="label" htmlFor="n-pr">שיעורים שכבר עשה</label><input id="n-pr" name="priorLessons" type="number" min={0} defaultValue={0} className="input" /></div>
          <div><label className="label" htmlFor="n-bd">תאריך לידה</label><input id="n-bd" name="birthDate" type="date" className="input" /></div>
          <label className="flex items-start gap-2 self-end text-sm sm:col-span-2"><input type="checkbox" name="medicalSeen" className="mt-1" /><span>ראיתי את ה-SMS השני ממשרד התחבורה, והוא של התלמיד הזה</span></label>
          <p className="hint sm:col-span-3">בלי תאריך לידה ובלי הסימון הזה אי אפשר לקבוע לו שיעור.</p>
          <div className="self-end"><Submit>הוספת התלמיד</Submit></div>
        </form>
      </details>
    </div>
  );
}
