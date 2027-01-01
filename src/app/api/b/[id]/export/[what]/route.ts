import { DateTime } from "luxon";
import { asc, desc, eq } from "drizzle-orm";
import { getDb, schema } from "@/db";
import { balanceOf, fullName, lessonsTowardTest, settingsOf } from "@/driving/core";
import { STATUS_HE } from "@/driving/view";
import { apiBusiness } from "@/lib/auth";

const cell = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
const csv = (rows: unknown[][]) => "﻿" + rows.map((r) => r.map(cell).join(",")).join("\r\n"); // BOM so Excel reads Hebrew

/** CSV exports for the instructor. ID numbers are deliberately left out. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string; what: string }> }) {
  const { id, what } = await params;
  const access = await apiBusiness(id);
  if (!access) return new Response("unauthorized", { status: 401 });
  const db = await getDb();
  const tz = access.business.timezone;
  let rows: unknown[][];
  if (what === "students") {
    const list = await db.select().from(schema.students).where(eq(schema.students.businessId, id)).orderBy(asc(schema.students.firstName));
    rows = [["שם פרטי", "שם משפחה", "טלפון", "רחוב", "מספר", "עיר", "רכב", "סטטוס", "שיעורים", "יתרה", "שולם", "נרשם"]];
    for (const s of list) {
      const b = await balanceOf(s.id);
      rows.push([s.firstName, s.lastName, s.phone, s.street, s.houseNumber, s.city, s.gear === "auto" ? "אוטומט" : s.gear === "manual" ? "ידני" : "", STATUS_HE[s.status][0], lessonsTowardTest(s, b, settingsOf(access.business)), b.balance, b.paid, DateTime.fromJSDate(s.createdAt, { zone: tz }).toFormat("dd/MM/yyyy")]);
    }
  } else if (what === "payments") {
    const list = await db.select({ p: schema.payments, s: schema.students }).from(schema.payments).innerJoin(schema.students, eq(schema.students.id, schema.payments.studentId)).where(eq(schema.payments.businessId, id)).orderBy(desc(schema.payments.paidAt));
    rows = [["תאריך", "תלמיד", "טלפון", "סכום", "אמצעי", "הערה"], ...list.map(({ p, s }) => [DateTime.fromJSDate(p.paidAt, { zone: tz }).toFormat("dd/MM/yyyy"), fullName(s), s.phone, p.amount, p.method, p.notes])];
  } else return new Response("not found", { status: 404 });
  return new Response(csv(rows), { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${what}-${DateTime.now().toFormat("yyyy-MM-dd")}.csv"` } });
}
