/** The little of Google we need: sign-in for one calendar permission, and the Calendar REST API. No SDK. */

/** Lets us create our own calendar and manage only that one. The instructor's other calendars stay invisible to us. */
export const CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.app.created";
const API = "https://www.googleapis.com/calendar/v3";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

export const googleConfigured = () => !!process.env.GOOGLE_CLIENT_ID?.trim() && !!process.env.GOOGLE_CLIENT_SECRET?.trim();
const client = () => ({ client_id: process.env.GOOGLE_CLIENT_ID!.trim(), client_secret: process.env.GOOGLE_CLIENT_SECRET!.trim() });

export class GoogleError extends Error {
  constructor(public status: number, public reason: string, detail: string) { super(`Google ${status} ${reason}: ${detail.slice(0, 200)}`); }
  /** The permission was removed or expired: only the instructor can fix it, by connecting again. */
  get revoked() { return this.reason === "invalid_grant"; }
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
const form = (o: Record<string, string>): RequestInit => ({ method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o).toString() });

export function authUrl(redirectUri: string, state: string) {
  return `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
    client_id: client().client_id, redirect_uri: redirectUri, response_type: "code", scope: CALENDAR_SCOPE,
    access_type: "offline", prompt: "consent select_account", state, hl: "he",
  })}`;
}
type Tokens = { access_token: string; expires_in: number; refresh_token?: string; scope?: string };
export const exchangeCode = (code: string, redirectUri: string) =>
  request<Tokens>(TOKEN_URL, form({ ...client(), code, redirect_uri: redirectUri, grant_type: "authorization_code" }));
export const refreshAccess = (refreshToken: string) =>
  request<Tokens>(TOKEN_URL, form({ ...client(), refresh_token: refreshToken, grant_type: "refresh_token" }));
export const revoke = (token: string) => request("https://oauth2.googleapis.com/revoke", form({ token }));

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
export const getCalendar = (access: string, id: string) => call<{ id: string }>(access, "GET", cal(id));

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
