import { pgTable, uuid, text, boolean, integer, jsonb, timestamp, index, uniqueIndex } from "drizzle-orm/pg-core";
import type { ConvState, Definition, Trigger } from "../engine/types";

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const id = () => uuid("id").primaryKey().defaultRandom();
const created = () => ts("created_at").notNull().defaultNow();

export type Hours = Record<string, [string, string][]>; // "0" = Sunday ... "6" = Saturday
export type BizSettings = {
  driving?: import("../driving/settings").DrivingSettings;
  slotMinutes: number;
  leadMinutes: number;
  maxDaysAhead: number;
  reminderHours: number;
  reminderTemplate?: string;
  reminderTemplateLang?: string;
  aiEnabled: boolean;
};

export const businesses = pgTable("businesses", {
  id: id(),
  name: text("name").notNull(),
  kind: text("kind").$type<"general" | "driving">().notNull().default("general"),
  timezone: text("timezone").notNull().default("Asia/Jerusalem"),
  address: text("address").notNull().default(""),
  about: text("about").notNull().default(""),
  ownerPhone: text("owner_phone").notNull().default(""),
  botEnabled: boolean("bot_enabled").notNull().default(true),
  kapsoCustomerId: text("kapso_customer_id"),
  phoneNumberId: text("phone_number_id").unique(),
  displayPhone: text("display_phone"),
  setupLinkUrl: text("setup_link_url"),
  hours: jsonb("hours").$type<Hours>().notNull(),
  settings: jsonb("settings").$type<BizSettings>().notNull(),
  createdAt: created(),
});

export const users = pgTable("users", {
  id: id(),
  email: text("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  name: text("name").notNull().default(""),
  role: text("role").$type<"admin" | "owner">().notNull(),
  businessId: uuid("business_id").references(() => businesses.id, { onDelete: "cascade" }),
  createdAt: created(),
});

export const services = pgTable("services", {
  id: id(),
  businessId: uuid("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  durationMin: integer("duration_min").notNull().default(30),
  price: integer("price"),
  active: boolean("active").notNull().default(true),
  sort: integer("sort").notNull().default(0),
});

export const automations = pgTable("automations", {
  id: id(),
  businessId: uuid("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  templateKey: text("template_key").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  trigger: jsonb("trigger").$type<Trigger>().notNull(),
  definition: jsonb("definition").$type<Definition>().notNull(),
  createdAt: created(),
});

export const contacts = pgTable("contacts", {
  id: id(),
  businessId: uuid("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
  waId: text("wa_id").notNull(),
  name: text("name").notNull().default(""),
  createdAt: created(),
}, (t) => [uniqueIndex("contacts_biz_wa").on(t.businessId, t.waId)]);

export const conversations = pgTable("conversations", {
  id: id(),
  businessId: uuid("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
  contactId: uuid("contact_id").notNull().unique().references(() => contacts.id, { onDelete: "cascade" }),
  state: jsonb("state").$type<ConvState>(),
  botPaused: boolean("bot_paused").notNull().default(false),
  needsHuman: boolean("needs_human").notNull().default(false),
  unread: integer("unread").notNull().default(0),
  lockedUntil: ts("locked_until"),
  botPausedAt: ts("bot_paused_at"),
  lastInboundAt: ts("last_inbound_at"),
  lastMessageAt: ts("last_message_at"),
  lastMessageText: text("last_message_text").notNull().default(""),
  createdAt: created(),
}, (t) => [index("conv_biz_last").on(t.businessId, t.lastMessageAt)]);

export const messages = pgTable("messages", {
  id: id(),
  businessId: uuid("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
  conversationId: uuid("conversation_id").notNull().references(() => conversations.id, { onDelete: "cascade" }),
  direction: text("direction").$type<"in" | "out">().notNull(),
  kind: text("kind").notNull().default("text"),
  body: text("body").notNull().default(""),
  payload: jsonb("payload").$type<Record<string, unknown>>(),
  waMessageId: text("wa_message_id"),
  status: text("status").notNull().default("sent"),
  sentBy: text("sent_by").$type<"bot" | "human" | "customer" | "system">().notNull().default("bot"),
  error: text("error"),
  createdAt: created(),
}, (t) => [index("msg_conv_created").on(t.conversationId, t.createdAt), index("msg_wa_id").on(t.waMessageId)]);

export const appointments = pgTable("appointments", {
  id: id(),
  businessId: uuid("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
  contactId: uuid("contact_id").references(() => contacts.id, { onDelete: "set null" }),
  customerName: text("customer_name").notNull().default(""),
  customerPhone: text("customer_phone").notNull().default(""),
  serviceId: uuid("service_id").references(() => services.id, { onDelete: "set null" }),
  serviceName: text("service_name").notNull().default(""),
  startAt: ts("start_at").notNull(),
  endAt: ts("end_at").notNull(),
  status: text("status").$type<"booked" | "confirmed" | "cancelled" | "completed">().notNull().default("booked"),
  source: text("source").$type<"bot" | "manual">().notNull().default("bot"),
  notes: text("notes").notNull().default(""),
  createdAt: created(),
}, (t) => [index("appt_biz_start").on(t.businessId, t.startAt)]);

export const jobs = pgTable("jobs", {
  id: id(),
  businessId: uuid("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
  type: text("type").notNull(),
  runAt: ts("run_at").notNull(),
  payload: jsonb("payload").$type<Record<string, string>>().notNull(),
  status: text("status").$type<"pending" | "done" | "failed" | "cancelled">().notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  lastError: text("last_error"),
  createdAt: created(),
}, (t) => [index("jobs_due").on(t.status, t.runAt)]);

export const events = pgTable("events", {
  id: id(),
  businessId: uuid("business_id").references(() => businesses.id, { onDelete: "cascade" }),
  level: text("level").$type<"info" | "warn" | "error">().notNull().default("info"),
  type: text("type").notNull(),
  message: text("message").notNull(),
  data: jsonb("data").$type<Record<string, unknown>>(),
  createdAt: created(),
}, (t) => [index("events_biz_created").on(t.businessId, t.createdAt)]);

export const webhookEvents = pgTable("webhook_events", {
  key: text("key").primaryKey(),
  createdAt: created(),
});

// ---------- driving school ----------
export type FlowState = { flow: "idle" | "registering" | "booking" | "cancelling" | "moving" | "confirm" | "weekly"; data: Record<string, unknown>; at: number };

export const students = pgTable("students", {
  id: id(),
  businessId: uuid("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
  contactId: uuid("contact_id").references(() => contacts.id, { onDelete: "set null" }),
  phone: text("phone").notNull(),
  firstName: text("first_name").notNull().default(""),
  lastName: text("last_name").notNull().default(""),
  street: text("street").notNull().default(""),
  houseNumber: text("house_number").notNull().default(""),
  city: text("city").notNull().default(""),
  gear: text("gear").$type<"manual" | "auto" | "">().notNull().default(""),
  idNumberEnc: text("id_number_enc"),
  idLast4: text("id_last4").notNull().default(""),
  idMediaUrl: text("id_media_url"),
  idStatus: text("id_status").$type<DocStatus>().notNull().default("missing"),
  sms1Status: text("sms1_status").$type<DocStatus>().notNull().default("missing"),
  sms1MediaUrl: text("sms1_media_url"),
  sms2Status: text("sms2_status").$type<DocStatus>().notNull().default("missing"),
  sms2MediaUrl: text("sms2_media_url"),
  status: text("status").$type<StudentStatus>().notNull().default("registering"),
  rejectReason: text("reject_reason").notNull().default(""),
  priorLessons: integer("prior_lessons").notNull().default(0),
  pickup: text("pickup").notNull().default(""),
  notes: text("notes").notNull().default(""),
  flow: jsonb("flow").$type<FlowState>(),
  welcomedAt: ts("welcomed_at"),
  lastPaymentReminderAt: ts("last_payment_reminder_at"),
  testDate: text("test_date"),
  // The path to the licence. Each mark is the instructor's own (a picture or the student's word never sets one), except
  // birthDate, which the student gives, and the terms, which the student accepts. Dates are local "YYYY-MM-DD".
  birthDate: text("birth_date"),
  medicalSeenAt: ts("medical_seen_at"),       // he saw the ministry's second SMS ("may begin practical lessons") and it is this student's
  medicalDate: text("medical_date"),          // when the eye test / declaration were done, if known: valid 5 years
  termsVersion: text("terms_version").notNull().default(""),
  termsAcceptedAt: ts("terms_accepted_at"),
  theoryDate: text("theory_date"),
  schoolRegisteredAt: ts("school_registered_at"), // registered in the ministry's "ברוש" system
  internalTestPassedAt: ts("internal_test_passed_at"),
  feePaidAt: ts("fee_paid_at"),               // for the next practical test; cleared after a failed one
  topics: jsonb("topics").$type<string[]>().notNull().default([]),
  createdAt: created(),
}, (t) => [uniqueIndex("students_biz_phone").on(t.businessId, t.phone)]);

export const lessons = pgTable("lessons", {
  id: id(),
  businessId: uuid("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
  studentId: uuid("student_id").notNull().references(() => students.id, { onDelete: "cascade" }),
  kind: text("kind").$type<"lesson" | "internal_test" | "external_test">().notNull().default("lesson"),
  startAt: ts("start_at").notNull(),
  endAt: ts("end_at").notNull(),
  units: integer("units_x100").notNull(), // 1 unit = 100, a lesson and a half = 150
  pricePerUnit: integer("price_per_unit").notNull(), // price at booking time, never changes later
  fixedPrice: integer("fixed_price"), // tests and special lessons: overrides units × price
  status: text("status").$type<"booked" | "completed" | "cancelled" | "no_show">().notNull().default("booked"),
  charge: integer("charge"), // for cancelled / no_show: what the student owes (null = undecided = 0)
  pickup: text("pickup").notNull().default(""),
  source: text("source").$type<"bot" | "instructor" | "dashboard">().notNull().default("bot"),
  notes: text("notes").notNull().default(""),
  cancelledAt: ts("cancelled_at"),
  cancelledBy: text("cancelled_by"),
  reminderSentAt: ts("reminder_sent_at"),
  confirmedAt: ts("confirmed_at"), // the instructor said it took place. Only confirmed lessons count toward the minimum
  createdAt: created(),
}, (t) => [index("lessons_biz_start").on(t.businessId, t.startAt), index("lessons_student").on(t.studentId)]);

export const payments = pgTable("payments", {
  id: id(),
  businessId: uuid("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
  studentId: uuid("student_id").notNull().references(() => students.id, { onDelete: "cascade" }),
  amount: integer("amount").notNull(),
  method: text("method").notNull().default(""),
  paidAt: ts("paid_at").notNull().defaultNow(),
  receivedBy: text("received_by").$type<"whatsapp" | "dashboard">().notNull().default("dashboard"),
  notes: text("notes").notNull().default(""),
  receiptId: text("receipt_id"),
  createdAt: created(),
}, (t) => [index("payments_student").on(t.studentId)]);

export const blocks = pgTable("blocks", {
  id: id(),
  businessId: uuid("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
  startAt: ts("start_at").notNull(),
  endAt: ts("end_at").notNull(),
  reason: text("reason").notNull().default(""),
  createdAt: created(),
}, (t) => [index("blocks_biz_start").on(t.businessId, t.startAt)]);

/**
 * The instructor's lessons calendar in Google. Our own Google service account owns it and shares it, read only, with one address.
 * Lessons are pushed there (one way); this system stays the source of truth, so a calendar can always be rebuilt from here.
 * syncedSig: fingerprint of the lessons last written, so an unchanged schedule costs no call to Google.
 */
export const calendarLinks = pgTable("calendar_links", {
  businessId: uuid("business_id").primaryKey().references(() => businesses.id, { onDelete: "cascade" }),
  calendarId: text("calendar_id").notNull(),
  sharedWith: text("shared_with").notNull().default(""), // the instructor's Google address, "" = shared with nobody
  syncedSig: text("synced_sig"),
  lastSyncAt: ts("last_sync_at"),
  lastError: text("last_error"),
  createdAt: created(),
});
export type CalendarLink = typeof calendarLinks.$inferSelect;

// ---------- weekly timetable (an optional way to work, next to instant booking) ----------
/** When a student can come in one week (weekStart = that Sunday), or every week (weekStart = ""). One row per student and week. */
export const weeklyWishes = pgTable("weekly_wishes", {
  id: id(),
  businessId: uuid("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
  studentId: uuid("student_id").notNull().references(() => students.id, { onDelete: "cascade" }),
  weekStart: text("week_start").notNull(),
  wish: jsonb("wish").$type<import("../driving/weekly/wish").Wish>(), // null = the bot didn't understand the message (raw)
  raw: text("raw").notNull().default(""),
  status: text("status").$type<"pending" | "confirmed" | "unclear">().notNull().default("pending"), // pending = the student hasn't said "yes, that's right"
  late: boolean("late").notNull().default(false), // first asked after the cutoff
  createdAt: created(), // when they first asked for this week: breaks ties
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [uniqueIndex("wishes_student_week").on(t.studentId, t.weekStart), index("wishes_biz_week").on(t.businessId, t.weekStart)]);

export const weekPlans = pgTable("week_plans", {
  id: id(),
  businessId: uuid("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
  weekStart: text("week_start").notNull(),
  // draft: only the instructor sees it. publishing: he approved, lessons and messages are going out. published: done. expired: the week passed without his approval
  status: text("status").$type<"draft" | "publishing" | "published" | "expired">().notNull().default("draft"),
  version: integer("version").notNull().default(1), // an approval counts only for the version he was shown
  data: jsonb("data").$type<import("../driving/weekly/draft").Draft>().notNull(),
  told: jsonb("told").$type<string[]>().notNull().default([]), // students already handled while publishing
  failed: jsonb("failed").$type<string[]>().notNull().default([]), // students whose message could not be delivered
  reminders: integer("reminders").notNull().default(0),
  sentAt: ts("sent_at"), // when the draft last went to the instructor
  publishedAt: ts("published_at"),
  createdAt: created(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [uniqueIndex("plans_biz_week").on(t.businessId, t.weekStart)]);
export type WeeklyWish = typeof weeklyWishes.$inferSelect;
export type WeekPlan = typeof weekPlans.$inferSelect;

export type DocStatus = "missing" | "pending" | "approved" | "rejected";
export type StudentStatus = "registering" | "pending_approval" | "active" | "rejected" | "passed" | "inactive";
export type Student = typeof students.$inferSelect;
export type Lesson = typeof lessons.$inferSelect;
export type Payment = typeof payments.$inferSelect;
export type Block = typeof blocks.$inferSelect;

export type Business = typeof businesses.$inferSelect;
export type User = typeof users.$inferSelect;
export type Service = typeof services.$inferSelect;
export type Automation = typeof automations.$inferSelect;
export type Contact = typeof contacts.$inferSelect;
export type Conversation = typeof conversations.$inferSelect;
export type Message = typeof messages.$inferSelect;
export type Appointment = typeof appointments.$inferSelect;
export type Job = typeof jobs.$inferSelect;

/** Pictures sent from the simulator ("sim:<id>" media URLs). Test data only; real pictures stay at Kapso. */
export const simMedia = pgTable("sim_media", {
  id: id(),
  businessId: uuid("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
  mime: text("mime").notNull(),
  data: text("data").notNull(), // base64
  createdAt: created(),
});
