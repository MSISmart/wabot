import { importPKCS8, SignJWT } from "jose";

/**
 * The little of Google we need, without an SDK: the Calendar API as our own "service account" (a Google identity for programs).
 * It owns the calendars it creates and sees nothing else. No consent screen, no permission that expires.
 */
const SCOPE = "https://www.googleapis.com/auth/calendar";
const API = "https://www.googleapis.com/calendar/v3";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

/** GOOGLE_SERVICE_ACCOUNT holds the whole JSON key file, as Google gives it. */
function account(): { client_email: string; private_key: string } | null {
  try {
    const j = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT ?? "");
    return typeof j.client_email === "string" && typeof j.private_key === "string" ? j : null;
  } catch { return null; }
}
export const googleConfigured = () => !!account();

export class GoogleError extends Error {
  constructor(public status: number, public reason: string, detail: string) { super(`Google ${status} ${reason}: ${detail.slice(0, 200)}`); }
}

async function request<T>(url: string, init: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
  const text = await res.text();
  let j: Record<string, unknown> = {};
  try { j = text ? JSON.parse(text) : {}; } catch { /* an HTML error page */ }
  if (!res.ok) {
    const e = j.error as string | { message?: string; errors?: { reason?: string }[] } | undefined;
    const reason = typeof e === "string" ? e : e?.errors?.[0]?.reason ?? "error";
    throw new GoogleError(res.status, reason, typeof e === "string" ? String(j.error_description ?? "") : e?.message ?? text);
  }
  return j as T;
}

let cached: { email: string; access: string; until: number } | null = null;
export async function googleAccess() {
  const a = account();
  if (!a) throw new Error("GOOGLE_SERVICE_ACCOUNT לא מוגדר או לא תקין");
  if (cached && cached.email === a.client_email && cached.until > Date.now()) return cached.access;
  const assertion = await new SignJWT({ scope: SCOPE }).setProtectedHeader({ alg: "RS256", typ: "JWT" })
    .setIssuer(a.client_email).setAudience(TOKEN_URL).setIssuedAt().setExpirationTime("1h").sign(await importPKCS8(a.private_key, "RS256"));
  const t = await request<{ access_token: string; expires_in: number }>(TOKEN_URL, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
  });
  cached = { email: a.client_email, access: t.access_token, until: Date.now() + (t.expires_in - 120) * 1000 };
  return t.access_token;
}

const call = <T>(access: string, method: string, path: string, body?: unknown) =>
  request<T>(`${API}${path}`, { method, headers: { Authorization: `Bearer ${access}`, ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });

export type GEvent = {
  id: string; summary: string; location?: string; description?: string;
  start: { dateTime: string; timeZone: string }; end: { dateTime: string; timeZone: string };
  extendedProperties: { private: Record<string, string> };
};
const cal = (id: string) => `/calendars/${encodeURIComponent(id)}`;

export const createCalendar = (access: string, summary: string, timeZone: string) =>
  call<{ id: string }>(access, "POST", "/calendars", { summary, timeZone }).then((r) => r.id);
export async function deleteCalendar(access: string, id: string) {
  try { await call(access, "DELETE", cal(id)); }
  catch (x) { if (!(x instanceof GoogleError && (x.status === 404 || x.status === 410))) throw x; }
}

type AclRule = { id: string; role: string; scope: { type: string; value?: string } };
/** Takes away everybody's access but our own. */
export async function unshareAll(access: string, calendarId: string) {
  const { items = [] } = await call<{ items?: AclRule[] }>(access, "GET", `${cal(calendarId)}/acl?maxResults=250`);
  for (const r of items) if (r.role !== "owner") await call(access, "DELETE", `${cal(calendarId)}/acl/${encodeURIComponent(r.id)}`);
}
/** Read access for one person. Google mails them a link that adds the calendar. */
export const shareWith = (access: string, calendarId: string, email: string) =>
  call(access, "POST", `${cal(calendarId)}/acl?sendNotifications=true`, { role: "reader", scope: { type: "user", value: email } });

/** Our own events (marked wabot=1) that end after `from`. Events the instructor added by hand are never returned. */
export async function listEvents(access: string, calendarId: string, from: Date) {
  const out: GEvent[] = [];
  let pageToken = "";
  do {
    const q = new URLSearchParams({ privateExtendedProperty: "wabot=1", timeMin: from.toISOString(), singleEvents: "true", maxResults: "250", ...(pageToken ? { pageToken } : {}) });
    const r = await call<{ items?: GEvent[]; nextPageToken?: string }>(access, "GET", `${cal(calendarId)}/events?${q}`);
    out.push(...(r.items ?? []));
    pageToken = r.nextPageToken ?? "";
  } while (pageToken);
  return out;
}
/** Creates the event, or brings it back / overwrites it when Google already knows this id (also after a deletion). */
export async function putEvent(access: string, calendarId: string, e: GEvent, exists: boolean) {
  if (!exists) {
    try { return await call(access, "POST", `${cal(calendarId)}/events`, e); }
    catch (x) { if (!(x instanceof GoogleError && x.status === 409)) throw x; }
  }
  return call(access, "PUT", `${cal(calendarId)}/events/${e.id}`, { ...e, status: "confirmed" });
}
export async function deleteEvent(access: string, calendarId: string, id: string) {
  try { await call(access, "DELETE", `${cal(calendarId)}/events/${id}`); }
  catch (x) { if (!(x instanceof GoogleError && (x.status === 404 || x.status === 410))) throw x; }
}
