import { apiBusiness } from "@/lib/auth";

/** Shows a document a student sent (ID, SMS screenshot) to a signed-in user of that business only. Nothing is stored. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!(await apiBusiness(id))) return new Response("unauthorized", { status: 401 });
  const u = new URL(req.url).searchParams.get("u") ?? "";
  if (!/^https:\/\/api\.kapso\.ai\/media\//.test(u)) return new Response("bad url", { status: 400 });
  const r = await fetch(u, { headers: process.env.KAPSO_API_KEY ? { "X-API-Key": process.env.KAPSO_API_KEY } : {}, signal: AbortSignal.timeout(15_000) });
  if (!r.ok) return new Response("not available", { status: 502 });
  return new Response(r.body, { headers: { "Content-Type": r.headers.get("content-type") ?? "application/octet-stream", "Cache-Control": "private, no-store" } });
}
