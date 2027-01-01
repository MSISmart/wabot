import { DateTime } from "luxon";
import type { Business } from "@/db/schema";
import { disconnectCalendarAction, shareCalendarAction } from "@/app/driving-actions";
import { Submit } from "@/components/ui";
import { calendarLink } from "@/driving/calendar";
import { googleConfigured } from "@/lib/google";

export async function CalendarSettings({ business: b }: { business: Business }) {
  const ready = googleConfigured();
  const link = await calendarLink(b.id);
  return (
    <section className="panel p-5" id="calendar">
      <h2 className="mb-1">יומן גוגל</h2>
      <p className="hint mb-4">המערכת יוצרת יומן בשם &quot;שיעורי נהיגה&quot; ומשתפת אותו עם המורה לקריאה בלבד. כל שיעור שנקבע, זז או מתבטל מתעדכן בו. שינויים עושים בבוט או כאן, לא ביומן.</p>
      {!ready && <p className="rounded-lg bg-amber-soft px-4 py-2.5 text-sm">עוד לא הופעל: GOOGLE_SERVICE_ACCOUNT חסר או לא תקין במשתני הסביבה.</p>}
      {link && (
        <p className="mb-4">
          {link.sharedWith ? <><span className="tag tag-on">משותף</span> <span dir="ltr">{link.sharedWith}</span></> : <span className="tag tag-warn">לא משותף עם אף אחד</span>}{" "}
          {link.lastSyncAt && <span className="text-sm text-muted">עודכן לאחרונה {DateTime.fromJSDate(link.lastSyncAt, { zone: b.timezone }).toFormat("d/M HH:mm")}</span>}
          {link.lastError && <span className="mt-1 block text-sm text-danger" dir="ltr">{link.lastError}</span>}
        </p>
      )}
      {ready && (
        <form action={shareCalendarAction.bind(null, b.id)} className="grid items-end gap-2 sm:grid-cols-[1fr_1fr_auto]">
          <div><label className="label" htmlFor="cal-email">{link?.sharedWith ? "כתובת גוגל אחרת של המורה" : "כתובת הגוגל של המורה"}</label><input id="cal-email" name="email" type="email" required dir="ltr" autoComplete="off" placeholder="name@gmail.com" className="input" /></div>
          <div><label className="label" htmlFor="cal-email2">אותה כתובת שוב</label><input id="cal-email2" name="email2" type="email" required dir="ltr" autoComplete="off" className="input" /></div>
          <Submit className="btn btn-quiet">שיתוף היומן</Submit>
          <p className="hint sm:col-span-3">מי שהכתובת שלו רואה שמות, טלפונים וכתובות של תלמידים. {link?.sharedWith && "הכתובת הקודמת תאבד גישה. "}המורה מקבל מייל מגוגל ולוחץ פעם אחת על הקישור להוספה, עדיף במחשב. הוא יכול גם לכתוב לבוט &quot;חבר יומן גוגל&quot;.</p>
        </form>
      )}
      {link && <form action={disconnectCalendarAction.bind(null, b.id)} className="mt-4"><Submit className="btn btn-danger btn-sm" confirm="לנתק? היומן יימחק מגוגל. השיעורים עצמם יישארו כאן.">ניתוק ומחיקת היומן</Submit></form>}
    </section>
  );
}
