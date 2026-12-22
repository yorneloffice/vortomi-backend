ALTER TABLE "company_trials" ALTER COLUMN "ends_on" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "platform_settings" ADD COLUMN "free_plan_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "platform_settings" ADD COLUMN "free_plan_name" text DEFAULT 'Gratis' NOT NULL;--> statement-breakpoint
ALTER TABLE "platform_settings" ADD COLUMN "free_plan_days" smallint DEFAULT 7;--> statement-breakpoint
ALTER TABLE "platform_settings" ADD COLUMN "free_plan_benefits" jsonb DEFAULT '["Todo el panel de Vortomi","Agente que responde a tus clientes"]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "company_trials" ADD COLUMN "plan_name" text DEFAULT 'Gratis' NOT NULL;--> statement-breakpoint
ALTER TABLE "company_trials" ADD COLUMN "days" smallint DEFAULT 7;--> statement-breakpoint
ALTER TABLE "company_trials" ADD COLUMN "benefits" jsonb DEFAULT '["Todo el panel de Vortomi","Agente que responde a tus clientes"]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "platform_settings" ADD CONSTRAINT "platform_settings_free_plan_check" CHECK (length(btrim("platform_settings"."free_plan_name")) between 2 and 60 and "platform_settings"."free_plan_days" between 1 and 365);--> statement-breakpoint
-- Live companies that never connected a number (0085 opened their panel) get the free plan too; its
-- days start with their first number.
INSERT INTO public.company_trials (company_id)
SELECT t.id FROM public.tenants t
WHERE t.status = 'active'
  AND NOT EXISTS (SELECT 1 FROM public.channel_accounts c WHERE c.tenant_id = t.id)
  AND NOT EXISTS (SELECT 1 FROM public.company_subscriptions s WHERE s.company_id = t.id)
ON CONFLICT (company_id) DO NOTHING;
