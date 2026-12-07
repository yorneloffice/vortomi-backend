ALTER TABLE "platform_activity" DROP CONSTRAINT "platform_activity_action_check";--> statement-breakpoint
ALTER TABLE "channel_accounts" DROP CONSTRAINT "channel_accounts_status_reason_check";--> statement-breakpoint
ALTER TABLE "orders" ALTER COLUMN "conversation_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "channel_accounts" ADD COLUMN "removed_by" uuid;--> statement-breakpoint
ALTER TABLE "platform_activity" ADD CONSTRAINT "platform_activity_action_check" CHECK ("platform_activity"."action" in ('tenant.created', 'tenant.updated', 'tenant.draft_discarded', 'tenant.activated', 'tenant.suspended', 'tenant.cancelled', 'channel.connected', 'channel.replaced', 'channel.refreshed', 'channel.removed', 'tenant.admin_invited', 'tenant.owner_invited', 'tenant.invitation_renewed', 'tenant.invitation_revoked', 'business_type.created', 'business_type.reclassified', 'tenant.password_reset', 'tenant.owner_changed', 'subscription.plan_assigned', 'subscription.payment_approved', 'subscription.payment_rejected', 'subscription.exempted', 'subscription.exemption_changed', 'subscription.exemption_removed'));--> statement-breakpoint
ALTER TABLE "channel_accounts" ADD CONSTRAINT "channel_accounts_removed_by_check" CHECK ("channel_accounts"."removed_by" is null or "channel_accounts"."status_reason" = 'removed');--> statement-breakpoint
ALTER TABLE "channel_accounts" ADD CONSTRAINT "channel_accounts_status_reason_check" CHECK ("channel_accounts"."status_reason" in ('owner_disconnected', 'number_changed', 'inactive', 'access_removed', 'banned', 'ban_scheduled', 'restricted', 'account_deleted', 'removed'));--> statement-breakpoint
-- The pipeline's history stays append-only with one exception: a number taken out of Vortomi with
-- its conversations deleted (mockup web-54) takes its contacts' moves with them. Only the server does
-- that, inside the transaction that deletes them, and says so with app.channel_purge (set local).
-- Companies cannot delete here at all: they only have SELECT on this table (0025).
CREATE FUNCTION public.contact_stage_events_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('app.channel_purge', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END $$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.contact_stage_events_append_only() FROM PUBLIC;
--> statement-breakpoint
DROP TRIGGER contact_stage_events_append_only ON public.contact_stage_events;
--> statement-breakpoint
CREATE TRIGGER contact_stage_events_append_only
  BEFORE UPDATE OR DELETE ON public.contact_stage_events
  FOR EACH ROW EXECUTE FUNCTION public.contact_stage_events_append_only();
