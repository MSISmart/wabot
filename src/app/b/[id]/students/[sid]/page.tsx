import Link from "next/link";
import { DateTime } from "luxon";
import { and, desc, eq } from "drizzle-orm";
import { redirect } from "next/navigation";
import { getDb, schema } from "@/db";
import { addLessonAction, addPaymentAction, decideStudentAction, deletePaymentAction, lessonStatusAction, saveStudentAction } from "@/app/driving-actions";
import { Flash, PageHead } from "@/components/flash";
import { Submit } from "@/components/ui";
import { balanceOf, clearedOn, decryptId, hadLesson, fullName, lessonCost, lessonsTowardTest, settingsOf, testGaps } from "@/driving/core";
import { DOC_HE, KIND_HE, LESSON_HE, STATUS_HE, nis, unitsHe, phoneHe } from "@/driving/view";
import { requireBusiness } from "@/lib/auth";

export default async function StudentPage({ params, searchParams }: { params: Promise<{ id: string; sid: string }>; searchParams: Promise<{ ok?: string; error?: string; showId?: string }> }) {
  const { id, sid } = await params;
  const sp = await searchParams;
  const { business } = await requireBusiness(id);
  const db = await getDb();
  const [s] = /^[0-9a-f-]{36}$/i.test(sid) ? await db.select().from(schema.students).where(and(eq(schema.students.id, sid), eq(schema.students.businessId, id))).limit(1) : [];
  if (!s) redirect(`/b/${id}/students`);
  const cfg = settingsOf(business);
  const tz = business.timezone;
  const bal = await balanceOf(s.id);
  const lessons = await db.select().from(schema.lessons).where(eq(schema.lessons.studentId, s.id)).orderBy(desc(schema.lessons.startAt));
  const payments = await db.select().from(schema.payments).where(eq(schema.payments.studentId, s.id)).orderBy(desc(schema.payments.paidAt));
  const done = lessonsTowardTest(s, bal, cfg);
  const here = `/b/${id}/students/${sid}`;
  const now = Date.now();
  const media = [[s.idMediaUrl, "תעודת זהות"], [s.sms1MediaUrl, "SMS ראשון"], [s.sms2MediaUrl, "SMS שני"]].filter(([u]) => u) as [string, string][];
  const today = DateTime.now().setZone(tz).toISODate()!;

  const may = clearedOn(business, s, today, await hadLesson(s.id));
  const gaps = s.status === "passed" ? [] : await testGaps(business, s, s.testDate && s.testDate > today ? s.testDate : today, today);
  const iso = (d: Date | null) => (d ? DateTime.fromJSDate(d, { zone: tz }).toFormat("d/M/yy") : "");

  return (
    <div className="max-w-4xl">
      <Link href={`/b/${id}/students`} className="mb-3 inline-block text-sm text-bottle hover:underline">→ כל התלמידים</Link>
      <PageHead title={fullName(s) || phoneHe(s.phone)} sub={`${phoneHe(s.phone)} · ${STATUS_HE[s.status][0]}`}>
        <a href={`/b/${id}/inbox`} className="btn btn-quiet btn-sm">לשיחות</a>
      </PageHead>
      <Flash sp={sp} />

      <div className="mb-6 grid gap-3 sm:grid-cols-3">
        <div className="panel px-5 py-3"><p className="text-sm text-muted">שיעורים שאישרת{bal.waitingLessons > 0 && ` · ${bal.waitingLessons} מחכים`}</p><p className="text-2xl font-semibold tabular-nums">{done} <span className="text-base font-normal text-muted">/ {cfg.minLessonsForTest}</span></p></div>
        <div className="panel px-5 py-3"><p className="text-sm text-muted">יתרה לתשלום</p><p className={`text-2xl font-semibold tabular-nums ${bal.balance > 0 ? "text-danger" : ""}`}>{nis(bal.balance)}</p></div>
        <div className="panel px-5 py-3"><p className="text-sm text-muted">שולם עד היום</p><p className="text-2xl font-semibold tabular-nums">{nis(bal.paid)}</p></div>
      </div>

      {s.status !== "passed" && (
        <section className="panel mb-6 p-5">
          <h2 className="mb-2">הדרך לטסט</h2>
          {may.ok ? <p className="text-sm">מותר לקבוע לו שיעורים.</p> : <div className="text-sm"><p className="font-medium text-danger">עוד אסור לקבוע לו שיעור:</p><ul className="list-disc pe-5 ps-5">{may.blockers.map((x) => <li key={x.code}>{x.instructor}</li>)}</ul></div>}
          {gaps.length > 0 ? <div className="mt-3 text-sm"><p className="font-medium">לפני טסט חסר:</p><ul className="list-disc pe-5 ps-5">{gaps.map((x) => <li key={x.instructor}>{x.instructor}</li>)}</ul></div>
            : <p className="mt-3 text-sm">לפי מה שסימנת לא חסר כלום לטסט. ההחלטה אם הוא מוכן היא שלך.</p>}
        </section>
      )}

      {(s.status === "pending_approval" || s.status === "rejected") && (
        <section className="mb-6 rounded-xl border border-[#ecd9ad] bg-amber-soft p-5">
          <h2 className="mb-2">אישור תלמיד</h2>
          <p className="mb-3 text-sm">ת״ז: <span className={`tag ${DOC_HE[s.idStatus][1]}`}>{DOC_HE[s.idStatus][0]}</span> · SMS שני: <span className={`tag ${DOC_HE[s.sms2Status][1]}`}>{DOC_HE[s.sms2Status][0]}</span></p>
          {media.length > 0 && (
            <div className="mb-4 flex flex-wrap gap-3">
              {media.map(([u, label]) => (
                <a key={label} href={`/api/b/${id}/media?u=${encodeURIComponent(u)}`} target="_blank" rel="noreferrer" className="block w-40 overflow-hidden rounded-lg border border-line bg-surface">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={`/api/b/${id}/media?u=${encodeURIComponent(u)}`} alt={label} className="h-28 w-full object-cover" />
                  <span className="block px-2 py-1 text-sm">{label}</span>
                </a>
              ))}
            </div>
          )}
          <p className="hint mb-3">התמונות נמחקות מהמערכת אחרי האישור או הדחייה.</p>
          <div className="flex flex-wrap items-end gap-2">
            <form action={decideStudentAction.bind(null, id, sid, true)} className="space-y-2">
              {!s.medicalSeenAt && <label className="flex items-start gap-2 text-sm"><input type="checkbox" name="medicalSeen" required className="mt-1" /><span>ראיתי את ה-SMS השני (&quot;באפשרותך להתחיל בלימודי הנהיגה המעשיים&quot;), והוא של התלמיד הזה</span></label>}
              <Submit>אישור התלמיד</Submit></form>
            <form action={decideStudentAction.bind(null, id, sid, false)} className="flex flex-wrap items-end gap-2">
              <div><label className="label" htmlFor="reason">סיבת דחייה (התלמיד יראה אותה)</label><input id="reason" name="reason" className="input" placeholder="למשל: ה-SMS השני לא ברור" /></div>
              <Submit className="btn btn-danger">דחייה</Submit>
            </form>
          </div>
        </section>
      )}

      <div className="grid gap-6 lg:grid-cols-[1fr_19rem]">
        <div className="space-y-6">
          <section className="panel">
            <h2 className="border-b border-line px-5 py-3">שיעורים ({lessons.length})</h2>
            {lessons.length === 0 ? <p className="p-5 text-sm text-muted">עוד אין שיעורים.</p> : (
              <ul className="divide-y divide-line">
                {lessons.map((l) => {
                  const st = DateTime.fromJSDate(l.startAt, { zone: tz });
                  const past = l.endAt.getTime() <= now;
                  const shown = l.status === "booked" && past ? "completed" : l.status;
                  const open = shown === "completed" && past && !l.confirmedAt && l.kind !== "external_test";
                  return (
                    <li key={l.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-5 py-2.5 text-sm">
                      <span className="w-24 tabular-nums">{st.toFormat("d/M/yy HH:mm")}</span>
                      <span className="min-w-0 flex-1">{KIND_HE[l.kind]} · {unitsHe(l.units)}{l.pickup && ` · 📍${l.pickup}`}</span>
                      <span className={`tag ${open ? "tag-warn" : LESSON_HE[shown][1]}`}>{open ? "מחכה לאישור שלך" : LESSON_HE[shown][0]}</span>
                      <span className="w-16 text-end tabular-nums">{lessonCost(l, now) ? nis(lessonCost(l, now)) : l.status === "booked" ? nis(l.fixedPrice ?? Math.round((l.units * l.pricePerUnit) / 100)) : "—"}</span>
                      <details className="relative">
                        <summary className="btn btn-quiet btn-sm cursor-pointer list-none">פעולות</summary>
                        <div className="absolute left-0 z-10 mt-1 w-60 space-y-2 rounded-lg border border-line bg-surface p-3 shadow-lg">
                          {l.status === "booked" && !past && (
                            <form action={lessonStatusAction.bind(null, id, l.id)} className="space-y-2">
                              <input type="hidden" name="action" value="cancel" /><input type="hidden" name="back" value={here} />
                              <label className="flex items-center gap-2"><input type="checkbox" name="notify" defaultChecked /> להודיע לתלמיד</label>
                              <Submit className="btn btn-danger btn-sm w-full" confirm="לבטל את השיעור?">ביטול השיעור</Submit>
                            </form>
                          )}
                          {open && (
                            <form action={lessonStatusAction.bind(null, id, l.id)}><input type="hidden" name="action" value="completed" /><input type="hidden" name="back" value={here} />
                              <Submit className="btn btn-sm w-full">השיעור התקיים</Submit></form>
                          )}
                          {past && l.status !== "cancelled" && (
                            <form action={lessonStatusAction.bind(null, id, l.id)} className="space-y-2">
                              <input type="hidden" name="action" value={l.status === "no_show" ? "completed" : "no_show"} /><input type="hidden" name="back" value={here} />
                              {l.status !== "no_show" && <div><label className="label" htmlFor={`c-${l.id}`}>חיוב (₪)</label><input id={`c-${l.id}`} name="charge" type="number" min={0} defaultValue={0} className="input" /></div>}
                              <Submit className="btn btn-quiet btn-sm w-full">{l.status === "no_show" ? "בעצם הגיע" : "סימון: לא הגיע"}</Submit>
                            </form>
                          )}
                          {(l.status === "no_show" || l.status === "cancelled") && (
                            <form action={lessonStatusAction.bind(null, id, l.id)} className="flex items-end gap-2">
                              <input type="hidden" name="action" value="charge" /><input type="hidden" name="back" value={here} />
                              <div className="flex-1"><label className="label" htmlFor={`ch-${l.id}`}>חיוב (₪)</label><input id={`ch-${l.id}`} name="charge" type="number" min={0} defaultValue={l.charge ?? 0} className="input" /></div>
                              <Submit className="btn btn-quiet btn-sm">שמירה</Submit>
                            </form>
                          )}
                          <form action={lessonStatusAction.bind(null, id, l.id)}>
                            <input type="hidden" name="action" value="delete" /><input type="hidden" name="back" value={here} />
                            <Submit className="btn btn-danger btn-sm w-full" confirm="למחוק את השיעור לגמרי? (לטעויות הקלדה בלבד)">מחיקה</Submit>
                          </form>
                        </div>
                      </details>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section className="panel">
            <h2 className="border-b border-line px-5 py-3">תשלומים ({payments.length})</h2>
            {payments.length === 0 ? <p className="p-5 text-sm text-muted">עוד אין תשלומים.</p> : (
              <ul className="divide-y divide-line">
                {payments.map((p) => (
                  <li key={p.id} className="flex flex-wrap items-center gap-3 px-5 py-2.5 text-sm">
                    <span className="w-24 tabular-nums">{DateTime.fromJSDate(p.paidAt, { zone: tz }).toFormat("d/M/yy")}</span>
                    <span className="flex-1">{p.method || "—"}{p.notes && ` · ${p.notes}`}{p.receivedBy === "whatsapp" && " · נרשם בוואטסאפ"}</span>
                    <span className="tabular-nums font-medium">{nis(p.amount)}</span>
                    <form action={deletePaymentAction.bind(null, id, p.id)}><input type="hidden" name="back" value={here} /><Submit className="btn btn-danger btn-sm" confirm="למחוק את התשלום?">מחיקה</Submit></form>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>

        <div className="space-y-6">
          <section className="panel p-5">
            <h2 className="mb-3">קביעת שיעור</h2>
            <form action={addLessonAction.bind(null, id)} className="space-y-3">
              <input type="hidden" name="studentId" value={s.id} /><input type="hidden" name="back" value={here} />
              <div className="grid grid-cols-2 gap-2">
                <div><label className="label" htmlFor="l-d">תאריך</label><input id="l-d" name="date" type="date" required defaultValue={today} className="input" /></div>
                <div><label className="label" htmlFor="l-t">שעה</label><input id="l-t" name="time" type="time" required step={300} className="input" /></div>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div><label className="label" htmlFor="l-u">יחידות</label><select id="l-u" name="units" className="input"><option value="1">1 (רגיל)</option><option value="1.5">1.5</option><option value="2">2 (כפול)</option><option value="3">3</option></select></div>
                <div><label className="label" htmlFor="l-k">סוג</label><select id="l-k" name="kind" className="input"><option value="lesson">שיעור</option><option value="internal_test">טסט פנימי</option><option value="external_test">טסט</option></select></div>
              </div>
              <div><label className="label" htmlFor="l-p">מחיר מיוחד (לא חובה)</label><input id="l-p" name="fixedPrice" type="number" min={0} className="input" placeholder={`${cfg.unitPrice} ₪ ליחידה`} /></div>
              <div><label className="label" htmlFor="l-pk">נקודת איסוף (לא חובה)</label><input id="l-pk" name="pickup" className="input" placeholder="ברירת מחדל: הבית" /></div>
              <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="notify" defaultChecked /> לשלוח לתלמיד הודעה</label>
              {gaps.length > 0 && <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="allowGaps" /> טסט: לקבוע גם אם חסר משהו ברשימה</label>}
              <Submit>קביעה</Submit>
            </form>
          </section>

          <section className="panel p-5">
            <h2 className="mb-3">רישום תשלום</h2>
            <form action={addPaymentAction.bind(null, id)} className="space-y-3">
              <input type="hidden" name="studentId" value={s.id} /><input type="hidden" name="back" value={here} />
              <div className="grid grid-cols-2 gap-2">
                <div><label className="label" htmlFor="p-a">סכום (₪)</label><input id="p-a" name="amount" type="number" min={1} required defaultValue={bal.balance > 0 ? bal.balance : undefined} className="input" /></div>
                <div><label className="label" htmlFor="p-m">אמצעי</label><select id="p-m" name="method" className="input">{["ביט", "מזומן", "העברה בנקאית", "פייבוקס", "אשראי", "צ׳ק"].map((m) => <option key={m}>{m}</option>)}</select></div>
              </div>
              <div><label className="label" htmlFor="p-d">תאריך</label><input id="p-d" name="date" type="date" defaultValue={today} className="input" /></div>
              <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="notify" defaultChecked /> לשלוח לתלמיד אישור</label>
              <Submit>רישום</Submit>
            </form>
          </section>

          <section className="panel p-5">
            <h2 className="mb-3">פרטים</h2>
            <form action={saveStudentAction.bind(null, id, sid)} className="space-y-3">
              <div className="grid grid-cols-2 gap-2">
                <div><label className="label" htmlFor="s-f">שם פרטי</label><input id="s-f" name="firstName" defaultValue={s.firstName} className="input" /></div>
                <div><label className="label" htmlFor="s-l">שם משפחה</label><input id="s-l" name="lastName" defaultValue={s.lastName} className="input" /></div>
              </div>
              <div className="grid grid-cols-[1fr_4.5rem] gap-2">
                <div><label className="label" htmlFor="s-s">רחוב</label><input id="s-s" name="street" defaultValue={s.street} className="input" /></div>
                <div><label className="label" htmlFor="s-h">מס׳</label><input id="s-h" name="houseNumber" defaultValue={s.houseNumber} className="input" /></div>
              </div>
              <div><label className="label" htmlFor="s-c">עיר</label><input id="s-c" name="city" defaultValue={s.city} className="input" /></div>
              <div><label className="label" htmlFor="s-pk">נקודת איסוף קבועה (ריק = הבית)</label><input id="s-pk" name="pickup" defaultValue={s.pickup} className="input" /></div>
              <div className="grid grid-cols-2 gap-2">
                <div><label className="label" htmlFor="s-g">רכב</label><select id="s-g" name="gear" defaultValue={s.gear} className="input"><option value="auto">אוטומט</option><option value="manual">ידני</option><option value="">לא ידוע</option></select></div>
                <div><label className="label" htmlFor="s-pr">שיעורים ממורה קודם</label><input id="s-pr" name="priorLessons" type="number" min={0} defaultValue={s.priorLessons} className="input" /></div>
              </div>
              <div>
                <span className="label">תעודת זהות</span>
                {s.idNumberEnc ? (
                  sp.showId ? <p className="font-mono" dir="ltr">{decryptId(s.idNumberEnc)}</p>
                    : <p className="text-sm">מסתיימת ב-<span dir="ltr">{s.idLast4}</span> · <Link href={`${here}?showId=1`} className="text-bottle hover:underline">הצגה</Link></p>
                ) : <p className="text-sm text-muted">לא נמסרה</p>}
                <input name="idNumber" dir="ltr" inputMode="numeric" placeholder="עדכון מספר" className="input mt-1" aria-label="עדכון מספר תעודת זהות" />
              </div>
              <div><label className="label" htmlFor="s-bd">תאריך לידה</label><input id="s-bd" name="birthDate" type="date" defaultValue={s.birthDate ?? ""} className="input" /></div>
              <div className="space-y-1.5 text-sm">
                {([["medicalSeen", "ראיתי את ה-SMS השני, והוא שלו", s.medicalSeenAt], ["registered", "רשום בברוש", s.schoolRegisteredAt], ["internalPassed", "עבר טסט פנימי", s.internalTestPassedAt], ["feePaid", "שילם אגרת טסט", s.feePaidAt]] as const).map(([k, l, v]) => (
                  <label key={k} className="flex items-center gap-2"><input type="checkbox" name={k} defaultChecked={!!v} /> {l}{v && <span className="text-muted"> ({iso(v)})</span>}</label>
                ))}
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div><label className="label" htmlFor="s-md">תאריך בדיקת ראייה</label><input id="s-md" name="medicalDate" type="date" defaultValue={s.medicalDate ?? ""} className="input" /></div>
                <div><label className="label" htmlFor="s-th">עבר תאוריה ב-</label><input id="s-th" name="theoryDate" type="date" defaultValue={s.theoryDate ?? ""} className="input" /></div>
              </div>
              {cfg.topics.length > 0 && <fieldset className="text-sm"><legend className="label">נושאים שלמד</legend><div className="grid grid-cols-2 gap-1">{cfg.topics.map((x) => <label key={x} className="flex items-center gap-2"><input type="checkbox" name="topic" value={x} defaultChecked={s.topics.includes(x)} /> {x}</label>)}</div></fieldset>}
              <div><label className="label" htmlFor="s-td">תאריך טסט</label><input id="s-td" name="testDate" type="date" defaultValue={s.testDate ?? ""} className="input" /></div>
              <div><label className="label" htmlFor="s-st">סטטוס</label>
                <select id="s-st" name="status" defaultValue={s.status} className="input">{Object.entries(STATUS_HE).map(([k, [v]]) => <option key={k} value={k}>{v}</option>)}</select></div>
              <div><label className="label" htmlFor="s-n">הערות פנימיות</label><textarea id="s-n" name="notes" defaultValue={s.notes} className="input" /></div>
              <Submit className="btn btn-quiet">שמירת הפרטים</Submit>
            </form>
          </section>
        </div>
      </div>
    </div>
  );
}
