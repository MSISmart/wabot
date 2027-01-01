CREATE TABLE "calendar_links" (
	"business_id" uuid PRIMARY KEY NOT NULL,
	"calendar_id" text NOT NULL,
	"shared_with" text DEFAULT '' NOT NULL,
	"synced_sig" text,
	"last_sync_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "calendar_links" ADD CONSTRAINT "calendar_links_business_id_businesses_id_fk" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE cascade ON UPDATE no action;