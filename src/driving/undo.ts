import { and, desc, eq, gt, getTableColumns } from "drizzle-orm";
import { getDb, schema } from "@/db";
import type { Business, Student } from "@/db/schema";
import { logEvent } from "@/lib/log";
import { busyBetween } from "./core";
import { messageStudent } from "./notify";
import { settingsOf } from "./core";

/**
 * Every change the instructor makes in the chat is written down with what was there before, so he can take it back.
 * Taking back refuses when something changed since: it never overwrites newer work.
 */
const TABLES = { students: schema.students, lessons: schema.lessons, payments: schema.payments } as const;
type Table = keyof typeof TABLES;
export type Change = { table: Table; id: string; before: Record<string, unknown> | null; after: Record<string, unknown> }; // before null = the row was created
export type Undoable = { label: string; sid?: string; changes: Change[]; /** what the student is told if it is taken back */ tell?: string; undone?: boolean };

const WINDOW_MS = 24 * 3600_000;
const plain = (v: unknown) => JSON.stringify(v instanceof Date ? v.toISOString() : v ?? null);

/** Updates one row and returns the change, reading the old values in the same transaction. */
export async function change<T extends Table>(table: T, id: string, patch: Record<string, unknown>): Promise<Change> {
  const db = await getDb();
  const t = TABLES[table] as typeof schema.students;
  return db.transaction(async (tx) => {
    const [old] = await tx.select().from(t).where(eq(t.id, id)).limit(1);
    await tx.update(t).set(patch as never).where(eq(t.id, id));
    const before = Object.fromEntries(Object.keys(patch).map((k) => [k, (old as Record<string, unknown>)[k] ?? null]));
    return { table, id, before, after: patch };
  });
}

export const remember = (b: Business, u: Undoable) => logEvent(b.id, "info", "undoable", u.label, u as unknown as Record<string, unknown>);

export async function lastUndoable(b: Business) {
  const db = await getDb();
  const rows = await db.select().from(schema.events).where(and(eq(schema.events.businessId, b.id), eq(schema.events.type, "undoable"), gt(schema.events.createdAt, new Date(Date.now() - WINDOW_MS)))).orderBy(desc(schema.events.createdAt)).limit(30);
  const e = rows.find((r) => !(r.data as Undoable | null)?.undone);
  return e ? { id: e.id, at: e.createdAt, ...(e.data as unknown as Undoable) } : null;
}

export type UndoResult = { ok: true; label: string; told: boolean; /** there was something to tell the student */ meant?: boolean; student?: Student } | { ok: false; why: "gone" | "changed" | "taken"; label?: string };
export async function undo(b: Business, eventId: string): Promise<UndoResult> {
  const db = await getDb();
  const r = await db.transaction(async (tx): Promise<UndoResult & { tell?: string; sid?: string }> => {
    const [e] = await tx.select().from(schema.events).where(and(eq(schema.events.id, eventId), eq(schema.events.businessId, b.id), eq(schema.events.type, "undoable"))).limit(1).for("update");
    const u = e?.data as unknown as Undoable | undefined;
    if (!e || !u || u.undone || Date.now() - e.createdAt.getTime() > WINDOW_MS) return { ok: false, why: "gone", label: u?.label };
    for (const ch of u.changes) {
      const t = TABLES[ch.table] as typeof schema.students;
      const [cur] = await tx.select().from(t).where(eq(t.id, ch.id)).limit(1);
      if (!cur) return { ok: false, why: "changed", label: u.label };
      if (Object.entries(ch.after).some(([k, v]) => plain((cur as Record<string, unknown>)[k]) !== plain(v))) return { ok: false, why: "changed", label: u.label };
      // a lesson that comes back to the calendar needs its time to be still free
      if (ch.table === "lessons" && ch.before?.status === "booked" && ch.after.status === "cancelled") {
        const l = cur as unknown as { startAt: Date; endAt: Date };
        if ((await busyBetween(b, l.startAt, l.endAt, ch.id, tx)).length) return { ok: false, why: "taken", label: u.label };
      }
    }
    for (const ch of u.changes) {
      const t = TABLES[ch.table] as typeof schema.students;
      // A lesson is never erased: it is cancelled, so the calendar hears of it too.
      if (!ch.before && ch.table === "lessons") { await tx.update(schema.lessons).set({ status: "cancelled", cancelledAt: new Date(), cancelledBy: "instructor", charge: 0 }).where(eq(schema.lessons.id, ch.id)); continue; }
      if (!ch.before) { await tx.delete(t).where(eq(t.id, ch.id)); continue; }
      const cols = getTableColumns(t) as Record<string, { dataType: string }>;
      const back = Object.fromEntries(Object.entries(ch.before).map(([k, v]) => [k, cols[k]?.dataType === "date" && typeof v === "string" ? new Date(v) : v]));
      await tx.update(t).set(back as never).where(eq(t.id, ch.id));
    }
    await tx.update(schema.events).set({ data: { ...u, undone: true } as unknown as Record<string, unknown> }).where(eq(schema.events.id, e.id));
    return { ok: true, label: u.label, told: false, tell: u.tell, sid: u.sid };
  });
  if (!r.ok) return r;
  await logEvent(b.id, "info", "undone", `בוטל: ${r.label}`);
  const [student] = r.sid ? await db.select().from(schema.students).where(eq(schema.students.id, r.sid)).limit(1) : [];
  const told = !!student && !!r.tell && await messageStudent(b, student, `תיקון: ${r.tell}`, { name: settingsOf(b).templates.studentNotice, params: [student.firstName, r.tell] });
  return { ok: true, label: r.label, told, meant: !!r.tell, student };
}
