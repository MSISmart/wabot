ALTER TABLE "lessons" ADD COLUMN "confirmed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "students" ADD COLUMN "birth_date" text;--> statement-breakpoint
ALTER TABLE "students" ADD COLUMN "medical_seen_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "students" ADD COLUMN "medical_date" text;--> statement-breakpoint
ALTER TABLE "students" ADD COLUMN "terms_version" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "students" ADD COLUMN "terms_accepted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "students" ADD COLUMN "theory_date" text;--> statement-breakpoint
ALTER TABLE "students" ADD COLUMN "school_registered_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "students" ADD COLUMN "internal_test_passed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "students" ADD COLUMN "fee_paid_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "students" ADD COLUMN "topics" jsonb DEFAULT '[]'::jsonb NOT NULL;