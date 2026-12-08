ALTER TABLE "contacts" ADD COLUMN "opt_in_confirmed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "contacts" ADD COLUMN "opt_in_confirmed_by" uuid;--> statement-breakpoint
ALTER TABLE "message_templates" ADD COLUMN "display_name" text;--> statement-breakpoint
ALTER TABLE "message_templates" ADD COLUMN "meta_category" text;--> statement-breakpoint
ALTER TABLE "message_templates" ADD COLUMN "pending_category" text;--> statement-breakpoint
ALTER TABLE "message_templates" ADD COLUMN "pending_category_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "message_templates" ADD COLUMN "approved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "message_templates" ADD CONSTRAINT "message_templates_meta_category_check" CHECK ("message_templates"."meta_category" is null or "message_templates"."meta_category" in ('utility', 'marketing', 'authentication'));--> statement-breakpoint
ALTER TABLE "message_templates" ADD CONSTRAINT "message_templates_pending_category_check" CHECK ("message_templates"."pending_category" is null or "message_templates"."pending_category" in ('utility', 'marketing', 'authentication'));--> statement-breakpoint
ALTER TABLE "message_templates" ADD CONSTRAINT "message_templates_display_name_check" CHECK ("message_templates"."display_name" is null or length("message_templates"."display_name") between 1 and 60);--> statement-breakpoint
-- Best guess for templates approved before Vortomi stored Meta's type: the proposed one. Webhooks correct it.
UPDATE "message_templates" SET "meta_category" = "category", "approved_at" = "updated_at" WHERE "status" = 'approved';
