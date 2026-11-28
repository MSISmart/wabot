import Link from "next/link";
import { DateTime } from "luxon";
import { and, count, desc, eq } from "drizzle-orm";
import { getDb, schema } from "@/db";
import type { Business } from "@/db/schema";
import { PageHead } from "@/components/flash";
import { balanceOf, fullName, lessonsBetween, settingsOf } from "@/driving/core";
import { instructorWaId } from "@/driving/notify";
import { nis, unitsHe } from "@/driving/view";
import { DAY_NAMES } from "@/lib/time";

export async function DrivingToday({ business }: { business: Business }) {
  const db = await getDb();
  const id = business.id;
  const tz = business.timezone;
  const cfg = settingsOf(business);
  const now = DateTime.now().setZone(tz);
  const today = await lessonsBetween(business, now.startOf("day").toJSDate(), now.endOf("day").toJSDate());
  const tomorrow = await lessonsBetween(business, now.plus({ days: 1 }).startOf("day").toJSDate(), now.plus({ days: 1 }).endOf("day").toJSDate());
  const [{ n: pending }] = await db.select({ n: count() }).from(schema.students).where(and(eq(schema.students.businessId, id), eq(schema.students.status, "pending_approval")));
  const actives = await db.select().from(schema.students).where(and(eq(schema.students.businessId, id), eq(schema.students.status, "active")));
  const debt = (await Promise.all(actives.map((s) => balanceOf(s.id)))).reduce((a, x) => a + Math.max(0, x.balance), 0);
  const recent = await db.select().from(schema.events).where(eq(schema.events.businessId, id)).orderBy(desc(schema.events.createdAt)).limit(8);
  const nowMs = now.toMillis();
  const next = today.find(({ l }) => l.endAt.getTime() > nowMs && l.status === "booked");

  const todo = [
    !business.phoneNumberId && { text: "מספר הוואטסאפ עדיין לא מחובר. בינתיים אפשר לנסות את הבוט ב\"בדיקת הבוט\".", href: `/b/${id}/settings#whatsapp`, cta: "חיבור מספר" },
    !instructorWaId(business) && { text: "לא הוגדר הטלפון שלך. בלעדיו הבוט לא יזהה אותך ולא ישלח לך התראות.", href: `/b/${id}/settings`, cta: "להגדרות" },
    !cfg.templates.instructorAlert && business.phoneNumberId && { text: "אין תבנית מאושרת להתראות אליך. התראות מגיעות לוואטסאפ רק אם כתבת לבוט ב-24 השעות האחרונות.", href: `/b/${id}/settings#templates`, cta: "תבניות" },
    pending > 0 && { text: `${pending} תלמידים חדשים מחכים לאישור שלך.`, href: `/b/${id}/students`, cta: "לאישור" },
    !business.botEnabled && { text: "הבוט מושהה. תלמידים לא מקבלים תשובות.", href: `/b/${id}`, cta: "" },
  ].filter(Boolean) as { text: string; href: string; cta: string }[];

  const lessonRow = ({ l, s }: (typeof today)[number], dim = false) => (
    <li key={l.id} className={`flex flex-wrap items-baseline gap-x-3 py-2 ${dim ? "opacity-55" : ""}`}>
      <span className="w-24 font-semibold tabular-nums">{DateTime.fromJSDate(l.startAt, { zone: tz }).toFormat("HH:mm")}–{DateTime.fromJSDate(l.endAt, { zone: tz }).toFormat("HH:mm")}</span>
      <Link href={`/b/${id}/students/${s.id}`} className="font-medium text-bottle hover:underline">{fullName(s)}</Link>
      <span className="text-sm text-muted">{l.units !== 100 && unitsHe(l.units)} 📍{l.pickup || `${s.street} ${s.houseNumber}, ${s.city}`}</span>
      {l.status === "no_show" && <span className="tag tag-bad">לא הגיע</span>}
      {l.id === next?.l.id && <span className="tag tag-warn">הבא</span>}
    </li>
  );

  return (
    <div className="max-w-4xl">
      <PageHead title={`יום ${DAY_NAMES[now.weekday % 7]}, ${now.toFormat("d/M")}`} sub={today.length ? `${today.length} שיעורים היום${next ? `. הבא ב-${DateTime.fromJSDate(next.l.startAt, { zone: tz }).toFormat("HH:mm")}` : ""}` : "אין שיעורים היום"} />
      {todo.length > 0 && (
        <ul className="mb-6 space-y-2">
          {todo.map((t) => (
            <li key={t.text} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#ecd9ad] bg-amber-soft px-4 py-2.5 text-sm">
              <span>{t.text}</span>{t.cta && <Link href={t.href} className="btn btn-quiet btn-sm">{t.cta}</Link>}
            </li>
          ))}
        </ul>
      )}
      <div className="grid gap-6 lg:grid-cols-[1fr_17rem]">
        <div className="space-y-6">
          <section className="panel p-5">
            <h2 className="mb-2">היום</h2>
            {today.length ? <ul className="divide-y divide-line">{today.map((r) => lessonRow(r, r.l.endAt.getTime() <= nowMs))}</ul> : <p className="text-muted">יום פנוי.</p>}
          </section>
          <section className="panel p-5">
            <h2 className="mb-2">מחר</h2>
            {tomorrow.length ? <ul className="divide-y divide-line">{tomorrow.map((r) => lessonRow(r))}</ul> : <p className="text-muted">אין שיעורים מחר.</p>}
          </section>
        </div>
        <div className="space-y-6">
          <section className="panel divide-y divide-line">
            <Link href={`/b/${id}/students`} className="flex items-baseline justify-between px-5 py-3 hover:bg-paper"><span className="text-muted">תלמידים פעילים</span><span className="text-xl font-semibold tabular-nums">{actives.length}</span></Link>
            <Link href={`/b/${id}/students`} className="flex items-baseline justify-between px-5 py-3 hover:bg-paper"><span className="text-muted">ממתינים לאישור</span><span className={`text-xl font-semibold tabular-nums ${pending ? "text-amber" : ""}`}>{pending}</span></Link>
            <Link href={`/b/${id}/payments`} className="flex items-baseline justify-between px-5 py-3 hover:bg-paper"><span className="text-muted">פתוח לגבייה</span><span className="text-xl font-semibold tabular-nums">{nis(debt)}</span></Link>
          </section>
          <section className="panel p-5">
            <h2 className="mb-3">מה קרה לאחרונה</h2>
            {recent.length === 0 ? <p className="text-sm text-muted">עוד לא קרה כלום.</p> : (
              <ul className="space-y-3 text-sm">
                {recent.map((e) => (
                  <li key={e.id}><p className={`line-clamp-3 whitespace-pre-line ${e.level === "error" ? "text-danger" : ""}`}>{e.message}</p>
                    <p className="text-[0.74rem] text-muted">{DateTime.fromJSDate(e.createdAt, { zone: tz }).toFormat("d/M HH:mm")}</p></li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
