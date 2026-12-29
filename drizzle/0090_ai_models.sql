CREATE TABLE "ai_model_choices" (
	"name" text PRIMARY KEY NOT NULL,
	"position" smallint NOT NULL,
	"enabled" boolean NOT NULL,
	"switched_by" uuid,
	"switched_at" timestamp with time zone,
	CONSTRAINT "ai_model_choices_position_check" CHECK ("ai_model_choices"."position" >= 0),
	CONSTRAINT "ai_model_choices_switched_check" CHECK (("ai_model_choices"."switched_by" is null) = ("ai_model_choices"."switched_at" is null))
);
--> statement-breakpoint
CREATE TABLE "ai_model_health" (
	"name" text PRIMARY KEY NOT NULL,
	"last_answer_at" timestamp with time zone,
	"last_failure_at" timestamp with time zone,
	"last_failure" text,
	"answers_on" date,
	"answers" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "ai_model_health_failure_check" CHECK ("ai_model_health"."last_failure" in ('no_credit', 'limit', 'bad_key', 'slow', 'down', 'other')),
	CONSTRAINT "ai_model_health_failure_date_check" CHECK (("ai_model_health"."last_failure" is null) = ("ai_model_health"."last_failure_at" is null)),
	CONSTRAINT "ai_model_health_answers_check" CHECK ("ai_model_health"."answers" >= 0)
);
--> statement-breakpoint
ALTER TABLE "platform_activity" DROP CONSTRAINT "platform_activity_action_check";--> statement-breakpoint
ALTER TABLE "ai_model_choices" ADD CONSTRAINT "ai_model_choices_switched_by_users_id_fk" FOREIGN KEY ("switched_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_activity" ADD CONSTRAINT "platform_activity_action_check" CHECK ("platform_activity"."action" in ('tenant.created', 'tenant.updated', 'tenant.draft_discarded', 'tenant.activated', 'tenant.suspended', 'tenant.cancelled', 'channel.connected', 'channel.replaced', 'channel.refreshed', 'channel.removed', 'tenant.admin_invited', 'tenant.owner_invited', 'tenant.invitation_renewed', 'tenant.invitation_revoked', 'business_type.created', 'business_type.reclassified', 'tenant.password_reset', 'tenant.owner_changed', 'tenant.member_email_changed', 'catalog.connected', 'catalog.enabled', 'catalog.disabled', 'catalog.removed', 'subscription.plan_assigned', 'subscription.payment_approved', 'subscription.payment_rejected', 'subscription.exempted', 'subscription.exemption_changed', 'subscription.exemption_removed', 'ai_models.changed'));--> statement-breakpoint
-- Vortomi's own data, as its settings (0075): RLS on with no policy and nothing granted, so companies'
-- tenant_scoped code and Supabase's public API never read or write which models answer.
ALTER TABLE public.ai_model_choices ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.ai_model_health ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
DO $$
DECLARE
  api_role text;
BEGIN
  FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'tenant_scoped'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role) THEN
      EXECUTE format('REVOKE ALL ON public.ai_model_choices, public.ai_model_health FROM %I', api_role);
    END IF;
  END LOOP;
END $$;
