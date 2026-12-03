import { and, eq, like, lt } from "drizzle-orm";
import { getDb, schema } from "@/db";
import { processInbound } from "@/engine/engine";
import { apiBusiness } from "@/lib/auth";
import { contactFor } from "@/driving/notify";

const MAX_IMAGE = 1_500_000; // base64 chars (~1.1MB picture)

/**
 * The simulator talks to the real engine as a fake customer ("sim-…"), so nothing leaves the server.
 *  - reset: "new customer". Driving schools keep the previous simulated student in the data
 *    (moved to an archived sim number) so a full run stays visible in the dashboard.
 *  - purge: deletes every simulated student, contact and picture of this business.
 *  - image: a data URL; stored in sim_media and sent to the engine as a picture message.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const access = await apiBusiness(id);
  if (!access) return new Response("unauthorized", { status: 401 });
  const body = (await req.json()) as { text?: string; replyId?: string; reset?: boolean; purge?: boolean; image?: string; as?: "instructor" | "student" };
  const waId = simWaId(access.user.id, body.as);
  const db = await getDb();

  if (body.purge) {
    await db.delete(schema.students).where(and(eq(schema.students.businessId, id), like(schema.students.phone, "sim-%")));
    await db.delete(schema.contacts).where(and(eq(schema.contacts.businessId, id), like(schema.contacts.waId, "sim-%")));
    await db.delete(schema.simMedia).where(eq(schema.simMedia.businessId, id));
    return Response.json({ conversationId: null });
  }
  if (body.reset) {
    if (access.business.kind === "driving" && body.as !== "instructor") {
      const archived = `sim-${access.user.id.slice(0, 8)}-${Date.now().toString(36)}`;
      await db.update(schema.students).set({ phone: archived }).where(and(eq(schema.students.businessId, id), eq(schema.students.phone, waId)));
      await db.update(schema.contacts).set({ waId: archived }).where(and(eq(schema.contacts.businessId, id), eq(schema.contacts.waId, waId)));
    } else {
      await db.delete(schema.contacts).where(and(eq(schema.contacts.businessId, id), eq(schema.contacts.waId, waId)));
      await db.delete(schema.students).where(and(eq(schema.students.businessId, id), eq(schema.students.phone, waId)));
    }
    return Response.json({ conversationId: null });
  }

  if (body.image) {
    const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(body.image);
    if (!m) return new Response("bad image", { status: 400 });
    if (m[2].length > MAX_IMAGE) return new Response("image too large", { status: 413 });
    // Test pictures are short-lived: anything older than a week goes.
    await db.delete(schema.simMedia).where(and(eq(schema.simMedia.businessId, id), lt(schema.simMedia.createdAt, new Date(Date.now() - 7 * 864e5))));
    const [row] = await db.insert(schema.simMedia).values({ businessId: id, mime: m[1], data: m[2] }).returning({ id: schema.simMedia.id });
    const caption = (body.text ?? "").slice(0, 500);
    await processInbound(id, waId, "", { kind: "media", text: caption || "[תמונה]", mediaUrl: `sim:${row.id}`, mediaType: m[1] });
  } else {
    const text = (body.text ?? "").slice(0, 1000);
    if (!text && !body.replyId) return new Response("empty", { status: 400 });
    await processInbound(id, waId, "", body.replyId ? { kind: "reply", text, replyId: body.replyId } : { kind: "text", text });
  }
  return Response.json({ conversationId: await conversationOf(id, waId) });
}

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const access = await apiBusiness(id);
  if (!access) return new Response("unauthorized", { status: 401 });
  const as = new URL(req.url).searchParams.get("as") === "instructor" ? "instructor" : "student";
  // The simulated instructor phone must exist before the first alert (a student may register first).
  if (as === "instructor" && access.business.kind === "driving") await contactFor(access.business, simWaId(access.user.id, as), "מורה (בדיקה)");
  return Response.json({ conversationId: await conversationOf(id, simWaId(access.user.id, as)) });
}

function simWaId(userId: string, as?: string) {
  return as === "instructor" ? `sim-i-${userId.slice(0, 8)}` : `sim-${userId.slice(0, 8)}`;
}

async function conversationOf(businessId: string, waId: string) {
  const db = await getDb();
  const [c] = await db.select({ id: schema.conversations.id }).from(schema.conversations)
    .innerJoin(schema.contacts, eq(schema.contacts.id, schema.conversations.contactId))
    .where(and(eq(schema.contacts.businessId, businessId), eq(schema.contacts.waId, waId))).limit(1);
  return c?.id ?? null;
}
