ALTER TABLE "tenants" DROP CONSTRAINT "tenants_status_check";--> statement-breakpoint
-- A company no longer waits for its first number: those waiting enter their panel from now on.
UPDATE "tenants" SET "status" = 'active' WHERE "status" = 'awaiting_owner';--> statement-breakpoint
ALTER TABLE "tenants" ADD CONSTRAINT "tenants_status_check" CHECK ("tenants"."status" in ('draft', 'awaiting_channel', 'active', 'suspended', 'cancelled'));