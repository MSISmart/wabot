import Link from "next/link";
import { DateTime } from "luxon";
import { and, asc, desc, eq, gte, ne } from "drizzle-orm";
import { getDb, schema } from "@/db";
import { addPaymentAction } from "@/app/driving-actions";
import { Flash, PageHead } from "@/components/flash";
import { Submit } from "@/components/ui";
import { balanceOf, fullName } from "@/driving/core";
import { nis } from "@/driving/view";
import { requireBusiness } from "@/lib/auth";

export default async function Payments({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ ok?: string; error?: string }> }) {
  const { id } = await params;
  const { business } = await requireBusiness(id);
  const db = await getDb();
  const tz = business.timezone;
  const now = DateTime.now().setZone(tz);
  const students = await db.select().from(schema.students).where(and(eq(schema.students.businessId, id), ne(schema.students.status, "inactive"))).orderBy(asc(schema.students.firstName));
  const debts = (await Promise.all(students.map(async (s) => ({ s, bal: await balanceOf(s.id) })))).filter((x) => x.bal.balance > 0).sort((a, b) => b.bal.balance - a.bal.balance);
  const recent = await db.select({ p: schema.payments, s: schema.students }).from(schema.payments).innerJoin(schema.students, eq(schema.students.id, schema.payments.studentId))
    .where(eq(schema.payments.businessId, id)).orderBy(desc(schema.payments.paidAt)).limit(60);
  const month = await db.select().from(schema.payments).where(and(eq(schema.payments.businessId, id), gte(schema.payments.paidAt, now.startOf("month").toJSDate())));
  const monthSum = month.reduce((a, p) => a + p.amount, 0);
  const debtSum = debts.reduce((a, x) => a + x.bal.balance, 0);

  return (
    <div className="max-w-5xl">
      <PageHead title="תשלומים" sub={`החודש: ${nis(monthSum)} · פתוח לגבייה: ${nis(debtSum)}`}>
        <a href={`/api/b/${id}/export/payments`} className="btn btn-quiet btn-sm">ייצוא לאקסל</a>
      </PageHead>
      <Flash sp={await searchParams} />
      <p className="hint mb-5">זה רישום פנימי למעקב. קבלות וחשבוניות רשמיות מפיקים בתוכנה שרשומה ברשות המסים.</p>

      <div className="grid gap-6 lg:grid-cols-[1fr_19rem]">
        <div className="space-y-6">
          <section className="panel">
            <h2 className="border-b border-line px-5 py-3">מי חייב ({debts.length})</h2>
            {debts.length === 0 ? <p className="p-5 text-sm text-muted">אף אחד לא חייב 🎉</p> : (
              <ul className="divide-y divide-line text-sm">
                {debts.map(({ s, bal }) => (
                  <li key={s.id} className="flex items-center gap-3 px-5 py-2.5">
                    <Link href={`/b/${id}/students/${s.id}`} className="flex-1 font-medium text-bottle hover:underline">{fullName(s)}</Link>
                    <span className="text-muted">{bal.oldestUnpaidAt ? `מ-${DateTime.fromJSDate(bal.oldestUnpaidAt, { zone: tz }).toFormat("d/M")}` : ""}</span>
                    <span className="w-20 text-end font-medium tabular-nums text-danger">{nis(bal.balance)}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section className="panel">
            <h2 className="border-b border-line px-5 py-3">תשלומים אחרונים</h2>
            {recent.length === 0 ? <p className="p-5 text-sm text-muted">עוד אין תשלומים.</p> : (
              <ul className="divide-y divide-line text-sm">
                {recent.map(({ p, s }) => (
                  <li key={p.id} className="flex items-center gap-3 px-5 py-2.5">
                    <span className="w-20 tabular-nums">{DateTime.fromJSDate(p.paidAt, { zone: tz }).toFormat("d/M/yy")}</span>
                    <Link href={`/b/${id}/students/${s.id}`} className="flex-1 text-bottle hover:underline">{fullName(s)}</Link>
                    <span className="text-muted">{p.method}</span>
                    <span className="w-20 text-end font-medium tabular-nums">{nis(p.amount)}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
        <section className="panel h-fit p-5">
          <h2 className="mb-3">רישום תשלום</h2>
          {students.length === 0 ? <p className="text-sm text-muted">אין עדיין תלמידים.</p> : (
            <form action={addPaymentAction.bind(null, id)} className="space-y-3">
              <div><label className="label" htmlFor="p-s">תלמיד</label><select id="p-s" name="studentId" className="input">{students.map((s) => <option key={s.id} value={s.id}>{fullName(s) || s.phone}</option>)}</select></div>
              <div className="grid grid-cols-2 gap-2">
                <div><label className="label" htmlFor="p-a">סכום (₪)</label><input id="p-a" name="amount" type="number" min={1} required className="input" /></div>
                <div><label className="label" htmlFor="p-m">אמצעי</label><select id="p-m" name="method" className="input">{["ביט", "מזומן", "העברה בנקאית", "פייבוקס", "אשראי", "צ׳ק"].map((m) => <option key={m}>{m}</option>)}</select></div>
              </div>
              <div><label className="label" htmlFor="p-d">תאריך</label><input id="p-d" name="date" type="date" defaultValue={now.toISODate()!} className="input" /></div>
              <div><label className="label" htmlFor="p-n">הערה</label><input id="p-n" name="notes" className="input" /></div>
              <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="notify" defaultChecked /> לשלוח לתלמיד אישור</label>
              <Submit>רישום</Submit>
            </form>
          )}
        </section>
      </div>
    </div>
  );
}
