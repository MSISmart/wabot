import { DateTime } from "luxon";
import type { Business } from "@/db/schema";
import { disconnectCalendarAction } from "@/app/driving-actions";
import { CopyField, Submit } from "@/components/ui";
import { calendarLink, connectUrl } from "@/driving/calendar";
import { googleConfigured } from "@/lib/google";

export async function CalendarSettings({ business: b }: { business: Business }) {
  const ready = googleConfigured();
  const link = await calendarLink(b.id);
  const url = ready ? await connectUrl(b.id) : "";
  const ok = link?.status === "ok";
  return (
    <section className="panel p-5" id="calendar">
      <h2 className="mb-1">יומן גוגל</h2>
      <p className="hint mb-4">כל שיעור שנקבע, זז או מתבטל מתעדכן ביומן נפרד בשם &quot;שיעורי נהיגה&quot; אצל המורה. הכיוון הוא מהבוט ליומן: שינוי ביומן עצמו לא משנה את השיעור.</p>
      {!ready && !link && <p className="rounded-lg bg-amber-soft px-4 py-2.5 text-sm">עוד לא הופעל: חסרים GOOGLE_CLIENT_ID ו-GOOGLE_CLIENT_SECRET במשתני הסביבה.</p>}
      {link && (
        <p className="mb-4">
          <span className={`tag ${ok ? "tag-on" : "tag-warn"}`}>{ok ? "מחובר" : "צריך לחבר מחדש"}</span>{" "}
          {link.lastSyncAt && <span className="text-sm text-muted">עודכן לאחרונה {DateTime.fromJSDate(link.lastSyncAt, { zone: b.timezone }).toFormat("d/M HH:mm")}</span>}
          {link.lastError && <span className="mt-1 block text-sm text-danger" dir="ltr">{link.lastError}</span>}
        </p>
      )}
      {ready && (
        <div className="space-y-4">
          <CopyField label={`קישור חיבור למורה (אישי, תקף 24 שעות)${ok ? ", לחיבור מחדש או לחשבון אחר" : ""}`} value={url} />
          <p className="hint">המורה יכול גם לכתוב לבוט &quot;חבר יומן גוגל&quot; ולקבל את הקישור בוואטסאפ. פותחים אותו מהמכשיר שבו המורה מחובר לגוגל.</p>
        </div>
      )}
      {link && <form action={disconnectCalendarAction.bind(null, b.id)} className="mt-4"><Submit className="btn btn-danger btn-sm" confirm="לנתק את יומן גוגל?">ניתוק היומן</Submit></form>}
    </section>
  );
}
