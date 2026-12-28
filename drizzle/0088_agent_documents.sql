CREATE TABLE "agent_documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"area" text NOT NULL,
	"title" text NOT NULL,
	"summary" text NOT NULL,
	"body" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"template_id" text,
	"answers" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_documents_area_check" CHECK ("agent_documents"."area" in ('information', 'sales', 'payments', 'deliveries', 'claims')),
	CONSTRAINT "agent_documents_title_check" CHECK (length(trim("agent_documents"."title")) between 1 and 80),
	CONSTRAINT "agent_documents_summary_check" CHECK (length(trim("agent_documents"."summary")) between 1 and 200),
	CONSTRAINT "agent_documents_body_check" CHECK (length(trim("agent_documents"."body")) between 1 and 4000),
	CONSTRAINT "agent_documents_answers_check" CHECK ("agent_documents"."answers" is null or (jsonb_typeof("agent_documents"."answers") = 'object' and "agent_documents"."template_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "conversations" DROP CONSTRAINT "conversations_handoff_reason_check";--> statement-breakpoint
ALTER TABLE "agent_settings" ADD COLUMN "area_modes" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_settings" ADD COLUMN "rule_choices" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_settings" ADD COLUMN "facts" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_documents" ADD CONSTRAINT "agent_documents_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_documents_tenant_idx" ON "agent_documents" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_documents_tenant_template_key" ON "agent_documents" USING btree ("tenant_id","template_id");--> statement-breakpoint
ALTER TABLE "agent_settings" ADD CONSTRAINT "agent_settings_choices_check" CHECK (jsonb_typeof("agent_settings"."area_modes") = 'object' and jsonb_typeof("agent_settings"."rule_choices") = 'object' and jsonb_typeof("agent_settings"."facts") = 'object');--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_handoff_reason_check" CHECK ("conversations"."handoff_reason" in ('customer_asked', 'purchase', 'order_placed', 'agent_unsure', 'agent_error', 'limit_reached', 'catalog_unavailable', 'media_received', 'topic_for_team'));--> statement-breakpoint
-- The sheets, under the same company isolation as the rest.
ALTER TABLE public.agent_documents ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON public.agent_documents TO tenant_scoped
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON public.agent_documents TO tenant_scoped;--> statement-breakpoint
DO $$
DECLARE
  api_role text;
BEGIN
  FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role) THEN
      EXECUTE format('REVOKE ALL ON public.agent_documents FROM %I', api_role);
    END IF;
  END LOOP;
END $$;--> statement-breakpoint
-- What each company had written becomes its first sheet; the old text stays where it was.
INSERT INTO public.agent_documents (tenant_id, area, title, summary, body, template_id)
SELECT tenant_id, 'information', 'Sobre el negocio', 'Qué hace el negocio y lo que debe saber un cliente.', trim(business_info), 'about-us'
FROM public.agent_settings
WHERE length(trim(business_info)) > 0;
