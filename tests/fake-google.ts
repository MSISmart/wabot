import { createVerify, generateKeyPairSync } from "node:crypto";

// ---------- a small Google Calendar that behaves like the real one where it matters ----------
export type Ev = { id: string; status: string; summary: string; location: string; description: string; start: { dateTime: string }; end: { dateTime: string }; extendedProperties?: { private: Record<string, string> } };
const keys = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
export const ACCOUNT = JSON.stringify({ type: "service_account", client_email: "bot@wabot.iam.gserviceaccount.com", private_key: keys.privateKey });
type Acl = { id: string; role: string; scope: { type: string; value: string } };
export const g = { cals: new Map<string, Map<string, Ev>>(), acl: new Map<string, Acl[]>(), mails: [] as string[], calls: [] as string[], fail: null as null | RegExp, down: false, n: 0, onPut: null as null | (() => Promise<void>) };
const res = (status: number, body: unknown = {}) => new Response(status === 204 ? null : JSON.stringify(body), { status });
const gone = (status: number, reason: string) => res(status, { error: { code: status, message: reason, errors: [{ reason }] } });
export async function fakeGoogle(input: string | URL | Request, init: RequestInit = {}) {
  const url = new URL(String(input)), method = init.method ?? "GET";
  g.calls.push(`${method} ${url.pathname}`);
  if (g.down) return gone(503, "backendError");
  if (url.host === "oauth2.googleapis.com") {
    // the real check: our key signed a request in the name of the service account
    const [h, p, sig] = new URLSearchParams(String(init.body)).get("assertion")!.split(".");
    const claims = JSON.parse(Buffer.from(p, "base64url").toString());
    const ok = createVerify("RSA-SHA256").update(`${h}.${p}`).verify(keys.publicKey, sig, "base64url") && claims.iss === "bot@wabot.iam.gserviceaccount.com" && claims.exp - claims.iat <= 3600;
    return ok ? res(200, { access_token: "at", expires_in: 3600 }) : res(400, { error: "invalid_grant" });
  }
  if (g.fail?.test(`${method} ${url.pathname}`)) return gone(500, "backendError");
  const parts = url.pathname.replace("/calendar/v3", "").split("/").filter(Boolean).map(decodeURIComponent);
  if (parts.length === 1 && method === "POST") { const id = `cal${++g.n}@group.calendar.google.com`; g.cals.set(id, new Map()); g.acl.set(id, [{ id: "user:bot", role: "owner", scope: { type: "user", value: "bot" } }]); return res(200, { id }); }
  const cal = g.cals.get(parts[1]);
  if (!cal) return gone(404, "notFound");
  if (parts.length === 2) { if (method !== "DELETE") return gone(400, "invalid"); g.cals.delete(parts[1]); g.acl.delete(parts[1]); return res(204); }
  if (parts[2] === "acl") {
    const rules = g.acl.get(parts[1])!;
    if (method === "GET") return res(200, { items: rules });
    if (method === "DELETE") { g.acl.set(parts[1], rules.filter((r) => r.id !== parts[3])); return res(204); }
    const r = JSON.parse(String(init.body)) as Acl;
    if (/not-google/.test(r.scope.value)) return gone(400, "invalidSharingRequest");
    rules.push({ ...r, id: `user:${r.scope.value}` });
    if (url.searchParams.get("sendNotifications") === "true") g.mails.push(r.scope.value);
    return res(200, r);
  }
  const body = init.body ? (JSON.parse(String(init.body)) as Ev) : null;
  if (parts.length === 3 && method === "GET") {
    const min = Date.parse(url.searchParams.get("timeMin")!);
    const all = [...cal.values()].filter((e) => e.status !== "cancelled" && Date.parse(e.end.dateTime) > min && e.extendedProperties?.private.wabot === "1");
    const at = +(url.searchParams.get("pageToken") ?? 0); // pages of 2, to check paging
    return res(200, { items: all.slice(at, at + 2), ...(all.length > at + 2 ? { nextPageToken: String(at + 2) } : {}) });
  }
  if (parts.length === 3) {
    await g.onPut?.();
    if (!/^[a-v0-9]{5,1024}$/.test(body!.id)) return gone(400, "invalid");
    if (cal.has(body!.id)) return gone(409, "duplicate"); // a deleted event keeps its id
    cal.set(body!.id, { ...body!, status: "confirmed" });
    return res(200, body);
  }
  const cur = cal.get(parts[3]);
  if (!cur) return gone(404, "notFound");
  if (method === "DELETE") { if (cur.status === "cancelled") return gone(410, "deleted"); cur.status = "cancelled"; return res(204); }
  await g.onPut?.();
  cal.set(parts[3], body!);
  return res(200, body);
}
