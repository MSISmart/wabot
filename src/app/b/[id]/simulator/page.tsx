import Link from "next/link";
import { Chat } from "@/components/chat";
import { SimPurge } from "@/components/sim-purge";
import { PageHead } from "@/components/flash";
import { requireBusiness } from "@/lib/auth";

export default async function Simulator({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { business } = await requireBusiness(id);
  if (business.kind === "driving") {
    const phone = (title: string, sub: string, as: "student" | "instructor", ph: string, student: boolean) => (
      <div className="mx-auto w-full max-w-[23rem] overflow-hidden rounded-[2rem] border-[7px] border-ink bg-surface shadow-[0_18px_40px_-18px_rgba(16,35,28,0.45)]">
        <div className="flex items-center gap-2.5 bg-bottle-deep px-4 py-3 text-white">
          <span className="grid h-8 w-8 place-items-center rounded-full bg-white/20 text-sm font-semibold">{title.slice(0, 1)}</span>
          <span><span className="block text-[0.92rem] font-medium leading-tight">{title}</span><span className="block text-[0.7rem] text-white/65">{sub}</span></span>
        </div>
        <div className="h-[32rem]"><Chat businessId={id} conversationId={null} mode="sim" as={as} placeholder={ph} images={student} resetLabel={student ? "תלמיד חדש" : "ניקוי"} /></div>
      </div>
    );
    return (
      <div className="max-w-5xl">
        <PageHead title="בדיקת הבוט" sub="שני טלפונים: מימין אתה תלמיד, משמאל אתה המורה. שום הודעה לא יוצאת באמת" />
        <div className="grid gap-8 lg:grid-cols-2">
          {phone(business.name, "הטלפון של תלמיד", "student", "הודעה בתור תלמיד, למשל \"היי\"", true)}
          {phone("הטלפון של המורה", "פקודות והתראות", "instructor", "פקודה, למשל \"עזרה\" או \"מחר\"", false)}
        </div>
        <section className="panel mt-6 p-5 text-sm">
          <h2 className="mb-2">בדיקה מלאה, מההודעה הראשונה ועד שיעור ששולם</h2>
          <ol className="list-decimal space-y-1.5 pr-5 text-muted marker:text-ink">
            <li>בטלפון של התלמיד: "היי", ועונים על השאלות (שם, כתובת, סוג רכב).</li>
            <li>תעודת זהות: מספר אמיתי, או מספר בדיקה שעובר את ספרת הביקורת: <b dir="ltr" className="text-ink">123456782</b>. אפשר גם לשלוח תמונה עם 📎.</li>
            <li>שני אישורי ה-SMS: לוחצים 📎 ובוחרים צילום מסך, או מעתיקים צילום מסך ומדביקים (Ctrl+V) בשדה ההודעה. כל תמונה עובדת בבדיקה.</li>
            <li>בטלפון של המורה מגיעה התראה עם התמונות. כותבים "אשר" ושם התלמיד (או מאשרים במסך תלמידים).</li>
            <li>בתור התלמיד: "תקבע לי מחר ב-10", "מתי פנוי?", "כמה אני חייב?", "לבטל".</li>
            <li>בתור המורה: "מחר", "השבוע", "קיבלתי 180 מ{"<שם>"} ביט", "חובות", "תחסום שלישי 14-16", "עזרה".</li>
          </ol>
          <p className="mt-3 text-muted">
            הכל נשמר באמת: התלמיד, השיעורים והתשלומים מופיעים ב<Link href={`/b/${id}/students`} className="text-bottle underline">תלמידים</Link>, ב<Link href={`/b/${id}/schedule`} className="text-bottle underline">לוח</Link> וב<Link href={`/b/${id}/payments`} className="text-bottle underline">תשלומים</Link>.
            "תלמיד חדש" שומר את התלמיד הקודם בנתונים ומתחיל תלמיד נוסף מאפס. שום הודעה לא יוצאת לוואטסאפ.
          </p>
          <div className="mt-4"><SimPurge businessId={id} /></div>
        </section>
      </div>
    );
  }
  return (
    <div className="max-w-4xl">
      <PageHead title="בדיקת הבוט" sub="שיחה עם הבוט בדיוק כמו שלקוח רואה אותה, בלי לשלוח הודעות אמיתיות" />
      <div className="grid items-start gap-8 lg:grid-cols-[23rem_1fr]">
        <div className="mx-auto w-full max-w-[23rem] overflow-hidden rounded-[2rem] border-[7px] border-ink bg-surface shadow-[0_18px_40px_-18px_rgba(16,35,28,0.45)]">
          <div className="flex items-center gap-2.5 bg-bottle-deep px-4 py-3 text-white">
            <span className="grid h-8 w-8 place-items-center rounded-full bg-white/20 text-sm font-semibold">{business.name.slice(0, 1)}</span>
            <span><span className="block text-[0.92rem] font-medium leading-tight">{business.name}</span><span className="block text-[0.7rem] text-white/65">חשבון עסקי</span></span>
          </div>
          <div className="h-[32rem]"><Chat businessId={id} conversationId={null} mode="sim" /></div>
        </div>
        <div className="space-y-4 text-sm">
          <section className="panel p-5">
            <h2 className="mb-2">איך בודקים</h2>
            <ul className="list-disc space-y-1.5 pr-5 text-muted marker:text-line">
              <li>כותבים הודעה ראשונה, למשל "היי", ולוחצים על הכפתורים שהבוט שולח.</li>
              <li>אפשר גם להקליד תשובה במקום ללחוץ: "מחר", "10:30", "כן".</li>
              <li>"תפריט" מתחיל מחדש. "נציג" מעביר לטיפול אנושי ומשהה את הבוט.</li>
              <li>תור שנקבע כאן הוא תור אמיתי במערכת, ומופיע במסך התורים. אפשר לבטל אותו משם.</li>
            </ul>
          </section>
          <p className="hint">הסימולטור מריץ את אותו מנוע שעונה בוואטסאפ. מה שעובד כאן יעבוד גם אצל הלקוחות.{!business.botEnabled && " שימו לב: הבוט כבוי כרגע ולכן לא יענה גם כאן."}</p>
        </div>
      </div>
    </div>
  );
}
