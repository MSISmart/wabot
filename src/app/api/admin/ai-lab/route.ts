import { runLab } from "@/lib/ai-lab";
import { getUser } from "@/lib/auth";
import { listModels, llmConfigured, modelChain } from "@/lib/llm";

export const maxDuration = 300;
export const dynamic = "force-dynamic";

/** Admin only. GET: which models this key can use. POST {model, suites?, ids?}: run the Hebrew test set on one model. */
export async function GET() {
  const u = await getUser();
  if (u?.role !== "admin") return new Response("forbidden", { status: 403 });
  if (!llmConfigured()) return Response.json({ configured: false });
  try {
    return Response.json({ configured: true, chain: modelChain(), models: await listModels() });
  } catch (e) {
    return Response.json({ configured: true, chain: modelChain(), error: String(e) });
  }
}

export async function POST(req: Request) {
  const u = await getUser();
  if (u?.role !== "admin") return new Response("forbidden", { status: 403 });
  if (!llmConfigured()) return Response.json({ configured: false });
  const body = (await req.json()) as { model?: string; suites?: string[]; ids?: string[]; concurrency?: number };
  const model = body.model || modelChain()[0];
  return Response.json(await runLab(model, { suites: body.suites, ids: body.ids, concurrency: Math.min(12, body.concurrency ?? 8) }));
}
