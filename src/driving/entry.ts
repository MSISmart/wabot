import { DateTime } from "luxon";
import { and, asc, desc, eq, gt } from "drizzle-orm";
import { getDb, schema } from "@/db";
import type { Business, Contact, Conversation } from "@/db/schema";
import { deliver } from "@/engine/deliver";
import { lockConversation } from "@/engine/engine";
import type { Inbound } from "@/engine/types";
import { logEvent } from "@/lib/log";
import { Ctx, handleDrivingMessage } from "./bot";
import { calendarChanged } from "./calendar";
import { isInstructor } from "./instructor";
import { alertInstructor, catchUp } from "./notify";

/** How long to wait for more messages before answering. Several quick messages get one answer. */
export const debounceMs = () => (process.env.DEBOUNCE_MS !== undefined ? +process.env.DEBOUNCE_MS : 3000);

export async function handleDriving(b: Business, contact: Contact, conversation: Conversation, inb: Inbound, now?: DateTime) {
  const db = await getDb();
  const wait = debounceMs();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));

  // Only the newest message of a burst answers, and it answers all of them together.
  const [latest] = await db.select({ id: schema.messages.id, wa: schema.messages.waMessageId, at: schema.messages.createdAt }).from(schema.messages)
    .where(and(eq(schema.messages.conversationId, conversation.id), eq(schema.messages.direction, "in")))
    .orderBy(desc(schema.messages.createdAt)).limit(1);
  if (wait > 0 && inb.waMessageId && latest?.wa && latest.wa !== inb.waMessageId) return;

  const instructor = isInstructor(b, contact);
  if (!b.botEnabled && !instructor) return;

  if (!(await lockConversation(conversation.id))) {
    await logEvent(b.id, "warn", "conversation_busy", "הודעה לא טופלה כי הודעה קודמת באותה שיחה עדיין בטיפול");
    return;
  }
  try {
    const [fresh] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, conversation.id)).limit(1);
    if (fresh.botPaused && !instructor) return;
    // Everything the customer sent since our last answer.
    const [lastOut] = await db.select({ at: schema.messages.createdAt }).from(schema.messages)
      .where(and(eq(schema.messages.conversationId, conversation.id), eq(schema.messages.direction, "out")))
      .orderBy(desc(schema.messages.createdAt)).limit(1);
    const rows = wait > 0
      ? await db.select().from(schema.messages).where(and(eq(schema.messages.conversationId, conversation.id), eq(schema.messages.direction, "in"), gt(schema.messages.createdAt, lastOut?.at ?? new Date(0)))).orderBy(asc(schema.messages.createdAt)).limit(10)
      : [];
    const inbs: Inbound[] = rows.length
      ? rows.map((m) => ({ kind: m.kind as Inbound["kind"], text: m.body, replyId: (m.payload as { replyId?: string } | null)?.replyId, mediaUrl: (m.payload as { mediaUrl?: string } | null)?.mediaUrl, waMessageId: m.waMessageId ?? undefined }))
      : [inb];
    const ctx = new Ctx(b, contact, fresh, now ?? DateTime.now().setZone(b.timezone));
    try {
      await catchUp(b, contact, fresh);
      await handleDrivingMessage(ctx, inbs);
    } catch (e) {
      // Nobody is left without an answer: the student hears back, the instructor is told, the error is logged.
      await logEvent(b.id, "error", "engine_error", "שגיאה בטיפול בהודעה", { error: e instanceof Error ? e.stack : String(e) });
      await deliver(b, fresh, contact, { type: "text", text: "משהו השתבש אצלנו 😕 המורה יחזור אליך בהקדם." }, "system");
      if (!instructor) await alertInstructor(b, `תקלה בטיפול בהודעה מ-${contact.name || contact.waId}. כדאי לבדוק את השיחה בדשבורד.`).catch(() => {});
    }
  } finally {
    await db.update(schema.conversations).set({ lockedUntil: null }).where(eq(schema.conversations.id, conversation.id));
  }
  await calendarChanged(b.id);
}
