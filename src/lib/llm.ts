import { desc, eq } from "drizzle-orm";
import { DateTime } from "luxon";
import { getDb, schema } from "@/db";
import { logEvent } from "@/lib/log";
import { DAY_NAMES, dayIndex, parseDay } from "@/lib/time";

/**
 * One OpenAI client for every bot. The AI only turns free text into structured JSON (strict schema);
 * code validates every value and decides what actually happens.
 *
 * Models get retired (gpt-4.1-nano was, and every call failed silently). So the client walks a chain:
 * OPENAI_MODEL first, then current models. A model that answers "not found" is skipped from then on.
 */
// Chosen by the AI lab (Dec 2026, 137 Hebrew cases): gpt-5.6-luna 136/137 at $0.20/$1.20 per M tokens.
export const MODEL_CHAIN = ["gpt-5.6-luna", "gpt-6-luna", "gpt-5.4-mini", "gpt-5.4-nano", "gpt-5-mini", "gpt-4o-mini"];

const dead = new Set<string>();
// Reasoning models accept different lowest effort values ("none" on newer, "minimal" on gpt-5); some accept none.
const EFFORTS = ["none", "minimal", "low", ""] as const;
const effortOf = new Map<string, string>();

export const llmConfigured = () => !!process.env.OPENAI_API_KEY;
export function modelChain() {
  const env = process.env.OPENAI_MODEL?.trim();
  return [...new Set([env, ...MODEL_CHAIN].filter((m): m is string => !!m))].filter((m) => !dead.has(m));
}
/** The model calls are using right now (for the settings screen). */
export const currentModel = () => modelChain()[0] ?? "—";

export type LlmCall = {
  kind: string;            // schema name, for logs
  system: string;
  user: string;
  schema: Record<string, unknown>;
  businessId?: string | null;
  model?: string;          // the AI lab forces one model
  timeoutMs?: number;
};
export type LlmResult = { data: Record<string, unknown>; model: string; ms: number; tokensIn: number; tokensOut: number };

class FatalLlmError extends Error {}

/** The AI lab listens to every call to count tokens and time. */
let observer: ((r: LlmResult & { kind: string }) => void) | null = null;
export const setLlmObserver = (fn: typeof observer) => { observer = fn; };

async function once(model: string, effort: string, c: LlmCall) {
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      ...(effort ? { reasoning_effort: effort } : {}),
      response_format: { type: "json_schema", json_schema: { name: c.kind, strict: true, schema: c.schema } },
      messages: [{ role: "system", content: c.system }, { role: "user", content: c.user }],
    }),
    signal: AbortSignal.timeout(c.timeoutMs ?? 15_000),
  });
  const body = await res.text();
  return { status: res.status, body };
}

/** Returns parsed JSON, or null when the AI is off or failed (the caller then falls back to static logic). */
export async function llmJson(c: LlmCall): Promise<LlmResult | null> {
  if (!llmConfigured()) return null;
  const chain = c.model ? [c.model] : modelChain();
  const started = Date.now();
  let lastError = "";
  for (const model of chain) {
    const efforts = effortOf.has(model) ? [effortOf.get(model)!] : [...EFFORTS];
    for (const effort of efforts) {
      try {
        const r = await once(model, effort, c);
        if (r.status === 200) {
          effortOf.set(model, effort);
          const j = JSON.parse(r.body);
          const content = j.choices?.[0]?.message?.content;
          if (typeof content !== "string") throw new Error(`no content: ${r.body.slice(0, 200)}`);
          const out = { data: JSON.parse(content), model, ms: Date.now() - started, tokensIn: j.usage?.prompt_tokens ?? 0, tokensOut: j.usage?.completion_tokens ?? 0 };
          observer?.({ ...out, kind: c.kind });
          return out;
        }
        lastError = `${model} ${r.status}: ${r.body.slice(0, 300)}`;
        if (r.status === 400 && /reasoning|effort/i.test(r.body)) continue; // try the next effort value
        if (r.status === 404 || /model_not_found|does not exist|deprecated|not supported/i.test(r.body)) { if (!c.model) dead.add(model); break; }
        if (r.status === 401 || r.status === 403) throw new FatalLlmError(`מפתח OpenAI לא תקין או בלי הרשאה (${r.status})`);
        if (r.status === 429) throw new FatalLlmError(`OpenAI: חריגה ממכסה או מקרדיט (429). ${r.body.slice(0, 200)}`);
        throw new FatalLlmError(lastError);
      } catch (e) {
        if (e instanceof FatalLlmError) { lastError = e.message; return fail(c, lastError); }
        lastError = `${model}: ${e instanceof Error ? e.message : String(e)}`;
        return fail(c, lastError); // timeout or bad JSON: don't make the customer wait for more models
      }
    }
  }
  return fail(c, lastError || "אין מודל זמין");
}

async function fail(c: LlmCall, error: string) {
  if (c.model) return null; // the lab reports its own errors
  await logEvent(c.businessId ?? null, "warn", "ai_failed", "הפנייה ל-AI נכשלה, הבוט ממשיך בלוגיקה רגילה", { kind: c.kind, error });
  return null;
}

/** Lists the chat models this key can use (for the AI lab). */
export async function listModels(): Promise<string[]> {
  const r = await fetch("https://api.openai.com/v1/models", { headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` }, signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`OpenAI ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const j = (await r.json()) as { data: { id: string }[] };
  return j.data.map((m) => m.id).filter((id) => /^(gpt|o\d)/.test(id) && !/audio|realtime|transcribe|tts|image|search|codex|embedding/.test(id)).sort();
}

// ---------- conversation history ----------
type Payload = { buttons?: { title: string }[]; rows?: { title: string; description?: string }[] } | null;

/**
 * The last messages of a conversation as plain text, so the AI understands "the second one", "later than that",
 * "and Wednesday?". Trailing incoming messages are left out: they are the message being understood right now.
 */
export async function transcript(conversationId: string, labels: { in: string; out: string }, limit = 10) {
  const db = await getDb();
  const rows = await db.select({ direction: schema.messages.direction, body: schema.messages.body, payload: schema.messages.payload, sentBy: schema.messages.sentBy })
    .from(schema.messages).where(eq(schema.messages.conversationId, conversationId))
    .orderBy(desc(schema.messages.createdAt)).limit(limit + 6);
  rows.reverse();
  while (rows.length && rows[rows.length - 1].direction === "in") rows.pop();
  return rows.slice(-limit).map((m) => {
    const p = m.payload as Payload;
    const options = p?.buttons?.map((b) => b.title) ?? p?.rows?.map((r) => (r.description ? `${r.title} (${r.description})` : r.title));
    const who = m.direction === "in" ? labels.in : m.sentBy === "human" ? `${labels.out} (אדם)` : labels.out;
    return `${who}: ${m.body.replace(/\s+/g, " ").slice(0, 260)}${options?.length ? ` [אפשרויות: ${options.join(" | ").slice(0, 400)}]` : ""}`;
  }).join("\n");
}

// ---------- schema helpers ----------
export type Schema = Record<string, unknown>;
export const nullable = (type: string, extra: Schema = {}) => ({ type: [type, "null"], ...extra });
export const nullableEnum = (values: string[]) => ({ type: ["string", "null"], enum: [...values, null] });
export const obj = (props: Record<string, Schema>) => ({ type: "object", additionalProperties: false, required: Object.keys(props), properties: props });
export const isISODate = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
export const isHHMM = (v: unknown): v is string => typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);

// ---------- dates ----------

/**
 * The days ahead, each labelled with the words that point to it, so the model looks dates up instead of
 * computing them: "ביום שלישי" = the next Tuesday, "שלישי הבא" = Tuesday of next week (the week starts on Sunday).
 */
export function hebrewCalendar(now: DateTime, days = 21) {
  const nextWeekStart = now.startOf("day").plus({ days: 7 - dayIndex(now) }); // next Sunday
  return Array.from({ length: days }, (_, i) => {
    const d = now.plus({ days: i });
    const name = DAY_NAMES[dayIndex(d)];
    const tags: string[] = [];
    if (i === 0) tags.push("היום");
    if (i === 1) tags.push("מחר");
    if (i === 2) tags.push("מחרתיים");
    if (i >= 1 && i <= 7) tags.push(`"${name}" / "ביום ${name}"`);
    const inNextWeek = d >= nextWeekStart && d < nextWeekStart.plus({ days: 7 });
    if (inNextWeek) tags.push(`"${name} הבא" / "שבוע הבא ביום ${name}"`);
    return `${d.toISODate()} = יום ${name}${tags.length ? ` ← ${tags.join(", ")}` : ""}`;
  }).join("\n");
}

const BARE_WEEKDAY = new RegExp(`(^|\\s|ב|ל)(יום\\s+)?(${DAY_NAMES.join("|")})($|\\s|[,.!?])`);
/**
 * Safety net: when the text names a plain weekday ("ביום שלישי", no "הבא"/"בעוד"/a date) and the model picked
 * a different occurrence of that same weekday, the next occurrence wins. A different weekday is left alone.
 */
export function fixWeekday(aiDate: string | null, text: string, now: DateTime): string | null {
  if (!aiDate || !BARE_WEEKDAY.test(text) || /הבא|הבאה|בעוד|עוד שבוע|שבועיים|\d{1,2}[./-]\d{1,2}|מחר|היום/.test(text)) return aiDate;
  const plain = parseDay(text, now);
  if (!plain || plain === aiDate) return aiDate;
  const a = DateTime.fromISO(aiDate, { zone: now.zone }), p = DateTime.fromISO(plain, { zone: now.zone });
  return a.isValid && dayIndex(a) === dayIndex(p) ? plain : aiDate;
}
