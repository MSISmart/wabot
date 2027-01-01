import { eq } from "drizzle-orm";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { after } from "next/server";
import { getDb, schema } from "@/db";
import { connectCalendar, redirectUri, syncCalendar } from "@/driving/calendar";
import { alertInstructor } from "@/driving/notify";
import { verifyToken } from "@/lib/auth";
import { CALENDAR_SCOPE, exchangeCode } from "@/lib/google";
import { logEvent } from "@/lib/log";

export const maxDuration = 60;

/** Google sends the instructor back here after the approval screen. */
export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const state = await verifyToken(q.get("state") ?? "");
  const jar = await cookies();
  const nonce = jar.get("wabot_gcal")?.value;
  const bid = state?.calendarState;
  if (!bid || !nonce || state.nonce !== nonce) redirect("/connected?what=calendar&ok=0");
  jar.delete({ name: "wabot_gcal", path: "/api/google" });
  const code = q.get("code");
  if (!code) redirect("/connected?what=calendar&ok=0&why=denied"); // tapped "cancel" on Google's screen

  let why = "";
  try {
    const db = await getDb();
    const [b] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, bid)).limit(1);
    if (!b) throw new Error("business not found");
    const t = await exchangeCode(code, redirectUri());
    if (!t.refresh_token || !(t.scope ?? "").split(" ").includes(CALENDAR_SCOPE)) why = "denied";
    else {
      await connectCalendar(b, { access_token: t.access_token, refresh_token: t.refresh_token });
      await logEvent(bid, "info", "calendar_connected", "יומן גוגל חובר");
      after(async () => {
        await syncCalendar(bid);
        await alertInstructor(b, "יומן גוגל חובר ✅ מעכשיו כל שיעור שנקבע, זז או מתבטל מתעדכן ביומן \"שיעורי נהיגה\". לא חיברת אותו? כתוב: נתק יומן");
      });
    }
  } catch (e) {
    why = "error";
    await logEvent(bid, "error", "calendar_connect_failed", "חיבור יומן גוגל נכשל", { error: e instanceof Error ? e.message : String(e) });
  }
  redirect(why ? `/connected?what=calendar&ok=0&why=${why}` : "/connected?what=calendar&ok=1");
}
