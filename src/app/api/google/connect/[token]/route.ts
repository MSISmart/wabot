import { randomBytes } from "node:crypto";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { redirectUri } from "@/driving/calendar";
import { signToken, verifyToken } from "@/lib/auth";
import { authUrl, googleConfigured } from "@/lib/google";

/** The personal link an instructor opens to connect Google Calendar. Sends them to Google's approval screen. */
export async function GET(_req: Request, { params }: { params: Promise<{ token: string }> }) {
  const bid = (await verifyToken((await params).token))?.calendarBusiness;
  if (!bid || !googleConfigured()) redirect("/connected?what=calendar&ok=0");
  // The nonce ties Google's answer to this browser, so nobody can slip in an answer of their own.
  const nonce = randomBytes(16).toString("hex");
  (await cookies()).set("wabot_gcal", nonce, { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/api/google", maxAge: 900 });
  redirect(authUrl(redirectUri(), await signToken({ calendarState: bid, nonce }, "15m")));
}
