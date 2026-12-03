import { and, eq } from "drizzle-orm";
import { getDb, schema } from "@/db";
import { apiBusiness } from "@/lib/auth";

/**
 * Shows a document a student sent (ID, SMS screenshot) to a signed-in user of that business only.
 * Real pictures are streamed from Kapso and not stored; simulator pictures ("sim:<id>") come from sim_media.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!(await apiBusiness(id))) return new Response("unauthorized", { status: 401 });
  const u = new URL(req.url).searchParams.get("u") ?? "";
  const sim = /^sim:([0-9a-f-]{36})$/i.exec(u);
  if (sim) {
    const db = await getDb();
    const [m] = await db.select().from(schema.simMedia).where(and(eq(schema.simMedia.id, sim[1]), eq(schema.simMedia.businessId, id))).limit(1);
    if (!m) return new Response("not available", { status: 404 });
    return new Response(Buffer.from(m.data, "base64"), { headers: { "Content-Type": m.mime, "Cache-Control": "private, max-age=3600" } });
  }
  if (!/^https:\/\/api\.kapso\.ai\/media\//.test(u)) return new Response("bad url", { status: 400 });
  const r = await fetch(u, { headers: process.env.KAPSO_API_KEY ? { "X-API-Key": process.env.KAPSO_API_KEY } : {}, signal: AbortSignal.timeout(15_000) });
  if (!r.ok) return new Response("not available", { status: 502 });
  return new Response(r.body, { headers: { "Content-Type": r.headers.get("content-type") ?? "application/octet-stream", "Cache-Control": "private, no-store" } });
}
