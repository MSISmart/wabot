import type { Business } from "@/db/schema";
import { dayOverrideAction, saveDrivingSettingsAction } from "@/app/driving-actions";
import { Submit } from "@/components/ui";
import { aiConfigured } from "@/engine/ai";
import { settingsOf } from "@/driving/core";
import { termsDraft } from "@/driving/terms";

const Num = ({ name, label, value, min = 0, max, step = 1, hint }: { name: string; label: string; value: number; min?: number; max?: number; step?: number; hint?: string }) => (
  <div><label className="label" htmlFor={name}>{label}</label><input id={name} name={name} type="number" min={min} max={max} step={step} defaultValue={value} className="input" />{hint && <p className="hint mt-0.5">{hint}</p>}</div>
);
const Check = ({ name, label, on, hint }: { name: string; label: string; on: boolean; hint?: string }) => (
  <label className="flex items-start gap-2"><input type="checkbox" name={name} defaultChecked={on} className="mt-1" /><span>{label}{hint && <span className="hint block">{hint}</span>}</span></label>
);
const ChargeSel = ({ name, label, value }: { name: string; label: string; value: string }) => (
  <div><label className="label" htmlFor={name}>{label}</label>
    <select id={name} name={name} defaultValue={value} className="input"><option value="ask">לשאול אותי כל פעם</option><option value="none">לא לחייב</option><option value="half">חצי מחיר</option><option value="full">מחיר מלא</option></select></div>
);

export function DrivingSettings({ business: b }: { business: Business }) {
  const c = settingsOf(b);
  const overrides = Object.entries(c.dayOverrides).sort(([a], [z]) => a.localeCompare(z));
  return (
    <>
      <section className="panel p-5">
        <h2 className="mb-1">שיעורים, ביטולים ותזכורות</h2>
        <p className="hint mb-4">כל ערך כאן משנה מיד את מה שהבוט עונה. שינוי מחיר חל רק על שיעורים חדשים.</p>
        <form action={saveDrivingSettingsAction.bind(null, b.id)} className="space-y-6">
          <fieldset className="grid gap-4 sm:grid-cols-3">
            <legend className="mb-2 font-medium">שיעור ומחיר</legend>
            <Num name="unitMinutes" label="אורך יחידת שיעור (דקות)" value={c.unitMinutes} min={15} max={120} />
            <Num name="unitPrice" label="מחיר ליחידה (₪, כולל מע״מ)" value={c.unitPrice} min={30} />
            <Num name="minLessonsForTest" label="מינימום שיעורים לטסט" value={c.minLessonsForTest} />
            <Num name="internalTestPrice" label="מחיר טסט פנימי (₪)" value={c.internalTestPrice} />
            <Num name="externalTestPrice" label="מחיר העמדת רכב לטסט (₪)" value={c.externalTestPrice} hint="התקרה בחוק ב-2026: 229 ₪" />
            <div className="sm:col-span-3">
              <span className="label">אורכים שתלמיד יכול לקבוע לבד בוואטסאפ</span>
              <div className="flex flex-wrap gap-4 text-sm">
                {[[100, "רגיל"], [150, "שיעור וחצי"], [200, "כפול"], [300, "משולש"]].map(([u, l]) => (
                  <label key={u} className="flex items-center gap-1.5"><input type="checkbox" name={`su:${u}`} defaultChecked={c.studentUnits.includes(u as number)} /> {l}</label>
                ))}
              </div>
              <p className="hint mt-1">כל אורך אחר אפשר לקבוע מהדשבורד או בפקודה.</p>
            </div>
          </fieldset>
          <fieldset className="grid gap-4 sm:grid-cols-3">
            <legend className="mb-2 font-medium">קביעת שיעורים</legend>
            <Num name="bufferMinutes" label="מרווח בין שיעורים (דקות)" value={c.bufferMinutes} max={60} />
            <Num name="minLeadHours" label="כמה שעות מראש לפחות" value={c.minLeadHours} max={72} />
            <Num name="maxDaysAhead" label="עד כמה ימים קדימה" value={c.maxDaysAhead} min={1} max={60} />
            <Num name="maxFutureLessons" label="מקסימום שיעורים פתוחים לתלמיד" value={c.maxFutureLessons} max={20} hint="0 = בלי הגבלה" />
            <Num name="maxLessonsPerDay" label="מקסימום שיעורים לתלמיד ביום" value={c.maxLessonsPerDay} max={5} hint="0 = בלי הגבלה" />
          </fieldset>
          <fieldset className="grid gap-4 sm:grid-cols-3">
            <legend className="mb-2 font-medium">לו״ז שבועי חכם</legend>
            <div className="sm:col-span-3"><Check name="w_on" label="תלמידים כותבים מתי נוח להם, והבוט בונה לו״ז שבועי שאני מאשר" on={c.weekly.on} hint="כשזה כבוי, כל תלמיד קובע לבד שעה פנויה. אף תלמיד לא מקבל שעה לפני שאישרת את הלו״ז." /></div>
            <div><label className="label" htmlFor="w_cutoffAt">סגירת בקשות ביום שישי</label><input id="w_cutoffAt" name="w_cutoffAt" type="time" defaultValue={c.weekly.cutoffAt} className="input" /><p className="hint mt-0.5">מי שכותב אחרי השעה הזאת משובץ אחרון</p></div>
            <div><label className="label" htmlFor="w_draftAt">טיוטה אליי ביום שישי</label><input id="w_draftAt" name="w_draftAt" type="time" defaultValue={c.weekly.draftAt} className="input" /><p className="hint mt-0.5">ריק = 18:00, או 13:00 אם סימנת בלי הודעות בשבת</p></div>
            <div><label className="label" htmlFor="w_askAt">תזכורת ביום חמישי למי שלא כתב</label><input id="w_askAt" name="w_askAt" type="time" defaultValue={c.weekly.askAt} className="input" /><p className="hint mt-0.5">ריק = בלי תזכורת</p></div>
            <Num name="w_travel" label="נסיעה בין יישובים שונים (דקות)" value={c.weekly.travelMinutes} max={120} />
            <Num name="w_breakAfter" label="הפסקה אחרי רצף של (דקות)" value={c.weekly.breakAfterMinutes} max={600} hint="0 = בלי כלל" />
            <Num name="w_break" label="אורך ההפסקה (דקות)" value={c.weekly.breakMinutes} min={5} max={180} />
            <div className="sm:col-span-3"><label className="label" htmlFor="w_pairs">זמני נסיעה מיוחדים, שורה לכל זוג יישובים</label><textarea id="w_pairs" name="w_pairs" rows={3} className="input" placeholder="חיפה, עפולה, 30" defaultValue={Object.entries(c.weekly.travel).map(([k, v]) => `${k.split("|").join(", ")}, ${v}`).join("\n")} /></div>
            <div><label className="label" htmlFor="w_debt">תלמיד עם חוב</label><select id="w_debt" name="w_debt" defaultValue={c.weekly.debt} className="input"><option value="flag">לשבץ ולסמן לי</option><option value="last">לשבץ אחרון</option><option value="block">לא לשבץ</option></select></div>
            <Num name="w_debtOver" label="חוב מעל (₪)" value={c.weekly.debtOver} hint="0 = להתעלם מחובות" />
            <div><label className="label" htmlFor="w_silent">מי שלא שלח בקשה</label><select id="w_silent" name="w_silent" defaultValue={c.weekly.silent} className="input"><option value="skip">לא לשבץ, ולהראות לי</option><option value="repeat">לפי הבקשה מהשבוע הקודם</option></select></div>
          </fieldset>
          <fieldset className="grid gap-4 sm:grid-cols-3">
            <legend className="mb-2 font-medium">ביטולים</legend>
            <Num name="cancelMinHours" label="תלמיד מבטל לבד עד (שעות לפני)" value={c.cancelMinHours} max={72} />
            <ChargeSel name="lateCancelCharge" label="חיוב על ביטול מאוחר" value={c.lateCancelCharge} />
            <ChargeSel name="noShowCharge" label="חיוב על אי-הגעה" value={c.noShowCharge} />
          </fieldset>
          <fieldset className="space-y-2">
            <legend className="mb-2 font-medium">תלמיד חדש</legend>
            <Check name="requireApproval" label="שיעור ראשון רק אחרי שאישרתי את התלמיד" on={c.requireApproval} />
            <Check name="requireSms" label="הבוט מבקש מהתלמיד צילום של ה-SMS השני ממשרד התחבורה" on={c.requireSms} hint="גם בלי זה, אי אפשר לקבוע שיעור עד שסימנת שראית את ה-SMS. זה לא ניתן לכיבוי." />
            <Check name="theoryFirst" label="שיעור ראשון רק אחרי תאוריה" on={c.theoryFirst} hint="ה-SMS השני מאשר להתחיל גם בלי תאוריה, אבל יש דף של משרד התחבורה שדורש אותה. ההחלטה שלך." />
            <div><label className="label" htmlFor="termsText">התנאים שלי (התלמיד מאשר אותם לפני השיעור הראשון)</label>
              <textarea id="termsText" name="termsText" defaultValue={c.termsText} rows={8} maxLength={3500} className="input" placeholder={termsDraft(c)} />
              <p className="hint mt-0.5">ריק = בלי תנאים. הטקסט האפור הוא הצעה לפי ההגדרות שלך, והוא לא נשלח עד שכותבים אותו כאן. שינוי של הנוסח דורש אישור חדש ממי שעוד לא התחיל.</p></div>
          </fieldset>
          <fieldset className="grid gap-4 sm:grid-cols-3">
            <legend className="mb-2 font-medium">הדרך לטסט</legend>
            <div><label className="label" htmlFor="longLessonCounts">שיעור כפול נספר למינימום</label>
              <select id="longLessonCounts" name="longLessonCounts" defaultValue={c.longLessonCounts} className="input"><option value="time">לפי הזמן (כפול = 2)</option><option value="one">כשיעור אחד</option></select>
              <p className="hint mt-0.5">לא נמצא כלל רשמי. כדאי לברר מול בית הספר.</p></div>
            <div className="self-center sm:col-span-2"><Check name="requireInternalTest" label="טסט פנימי לפני טסט" on={c.requireInternalTest} hint="חובה היום. לכבות רק אם משרד התחבורה יבטל אותו." /></div>
            {([["expLicence", "רישיון הנהיגה שלי בתוקף עד", c.expiries.licence], ["expCar", "רישיון הרכב בתוקף עד", c.expiries.car], ["expInsurance", "ביטוח הרכב בתוקף עד", c.expiries.insurance]] as const).map(([k, l, v]) => (
              <div key={k}><label className="label" htmlFor={k}>{l}</label><input id={k} name={k} type="date" defaultValue={v} className="input" /></div>
            ))}
            <div className="sm:col-span-3"><label className="label" htmlFor="topics">נושאי הלימוד שלי (שורה לכל נושא)</label>
              <textarea id="topics" name="topics" defaultValue={c.topics.join("\n")} rows={4} className="input" /><p className="hint mt-0.5">ריק = בלי רשימת נושאים. מסמנים בוואטסאפ: דני למד חניה</p></div>
          </fieldset>
          <fieldset className="grid gap-4 sm:grid-cols-3">
            <legend className="mb-2 font-medium">תזכורות והודעות</legend>
            <Num name="reminderHours" label="תזכורת לשיעור (שעות לפני)" value={c.reminderHours} min={1} max={72} />
            <Num name="paymentReminderDays" label="תזכורת תשלום אחרי (ימי חוב)" value={c.paymentReminderDays} max={60} hint="0 = בלי תזכורות תשלום" />
            <Num name="paymentReminderEveryDays" label="ולא יותר מפעם ב- (ימים)" value={c.paymentReminderEveryDays} min={1} max={60} />
            <Num name="paymentReminderMin" label="רק מעל סכום (₪)" value={c.paymentReminderMin} />
            <div><label className="label" htmlFor="quietFrom">שקט מ-</label><input id="quietFrom" name="quietFrom" type="time" defaultValue={c.quietFrom} className="input" /></div>
            <div><label className="label" htmlFor="quietTo">עד</label><input id="quietTo" name="quietTo" type="time" defaultValue={c.quietTo} className="input" /></div>
            <div><label className="label" htmlFor="dailySummaryAt">סיכום יומי אליי בשעה</label><input id="dailySummaryAt" name="dailySummaryAt" type="time" defaultValue={c.dailySummaryAt} className="input" /><p className="hint mt-0.5">ריק = בלי סיכום</p></div>
            <div className="space-y-2 sm:col-span-3">
              <Check name="quietShabbat" label="בלי הודעות יזומות בשבת" on={c.quietShabbat} />
              <Check name="notifyOnBooking" label="להודיע לי על כל שיעור שנקבע" on={c.notifyOnBooking} />
              <Check name="notifyOnCancel" label="להודיע לי על כל ביטול" on={c.notifyOnCancel} />
            </div>
          </fieldset>
          <fieldset className="space-y-2">
            <legend className="mb-2 font-medium">ימים מיוחדים</legend>
            <Check name="blockHolidays" label="לחסום חגים אוטומטית" on={c.blockHolidays} />
            <Check name="erevAsFriday" label="ערב חג = שעות של יום שישי" on={c.erevAsFriday} />
          </fieldset>
          <fieldset className="space-y-2">
            <legend className="mb-2 font-medium">AI</legend>
            <Check name="aiEnabled" label="להבין הודעות חופשיות ולענות על שאלות בעזרת AI" on={b.settings.aiEnabled !== false}
              hint={aiConfigured() ? "ה-AI רק מבין את ההודעה. התאריכים, השעות הפנויות והקביעה נעשים תמיד בקוד." : "כרגע לא פעיל: חסר OPENAI_API_KEY. הבוט עובד גם בלי, עם הבנה בסיסית של עברית."} />
          </fieldset>
          <fieldset id="templates" className="grid gap-4 sm:grid-cols-2">
            <legend className="mb-1 font-medium">תבניות מאושרות של וואטסאפ</legend>
            <p className="hint sm:col-span-2">מחוץ ל-24 השעות מההודעה האחרונה של אדם, וואטסאפ מאפשר רק הודעה מתבנית מאושרת. רושמים כאן את שם התבנית כפי שאושרה. בלי תבנית, הודעה כזאת לא נשלחת ונרשמת ביומן האירועים.</p>
            <div><label className="label" htmlFor="t_lessonReminder">תזכורת לשיעור ({"{{1}}"} שם, {"{{2}}"} יום, {"{{3}}"} שעה)</label><input id="t_lessonReminder" name="t_lessonReminder" defaultValue={c.templates.lessonReminder} dir="ltr" className="input" /></div>
            <div><label className="label" htmlFor="t_paymentReminder">תזכורת תשלום ({"{{1}}"} שם, {"{{2}}"} סכום)</label><input id="t_paymentReminder" name="t_paymentReminder" defaultValue={c.templates.paymentReminder} dir="ltr" className="input" /></div>
            <div><label className="label" htmlFor="t_studentNotice">הודעה לתלמיד ({"{{1}}"} שם, {"{{2}}"} תוכן)</label><input id="t_studentNotice" name="t_studentNotice" defaultValue={c.templates.studentNotice} dir="ltr" className="input" /></div>
            <div><label className="label" htmlFor="t_instructorAlert">התראה למורה ({"{{1}}"} תוכן)</label><input id="t_instructorAlert" name="t_instructorAlert" defaultValue={c.templates.instructorAlert} dir="ltr" className="input" /></div>
            <div><label className="label" htmlFor="t_language">שפת התבניות</label><input id="t_language" name="t_language" defaultValue={c.templates.language} dir="ltr" className="input" /></div>
          </fieldset>
          <Submit>שמירת ההגדרות</Submit>
        </form>
      </section>

      <section className="panel p-5">
        <h2 className="mb-1">ימים חריגים</h2>
        <p className="hint mb-4">שעות אחרות ביום מסוים, או יום סגור. גובר על השעות הקבועות ועל חגים.</p>
        {overrides.length > 0 && (
          <ul className="mb-4 divide-y divide-line border-y border-line text-sm">
            {overrides.map(([d, r]) => (
              <li key={d} className="flex items-center justify-between gap-3 py-2">
                <span className="tabular-nums">{d.split("-").reverse().join("/")}: {r.length ? r.map(([a, z]) => `${a}–${z}`).join(", ") : "סגור"}</span>
                <form action={dayOverrideAction.bind(null, b.id)}><input type="hidden" name="date" value={d} /><input type="hidden" name="remove" value="1" /><Submit className="btn btn-quiet btn-sm">הסרה</Submit></form>
              </li>
            ))}
          </ul>
        )}
        <form action={dayOverrideAction.bind(null, b.id)} className="grid items-end gap-2 sm:grid-cols-[1fr_7rem_7rem_auto]">
          <div><label className="label" htmlFor="o-d">תאריך</label><input id="o-d" name="date" type="date" required className="input" /></div>
          <div><label className="label" htmlFor="o-f">משעה</label><input id="o-f" name="from" type="time" className="input" /></div>
          <div><label className="label" htmlFor="o-t">עד</label><input id="o-t" name="to" type="time" className="input" /></div>
          <Submit className="btn btn-quiet">שמירה</Submit>
          <p className="hint sm:col-span-4">בלי שעות = היום סגור.</p>
        </form>
      </section>
    </>
  );
}
