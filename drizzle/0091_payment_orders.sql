ALTER TABLE "conversations" DROP CONSTRAINT "conversations_handoff_reason_check";--> statement-breakpoint
ALTER TABLE "orders" DROP CONSTRAINT "orders_delivery_address_check";--> statement-breakpoint
ALTER TABLE "orders" ALTER COLUMN "fulfillment" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "origin" text DEFAULT 'agent' NOT NULL;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_handoff_reason_check" CHECK ("conversations"."handoff_reason" in ('customer_asked', 'purchase', 'order_placed', 'agent_unsure', 'agent_error', 'limit_reached', 'catalog_unavailable', 'media_received', 'topic_for_team', 'payment_received'));--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_origin_check" CHECK ("orders"."origin" in ('agent', 'payment'));--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_delivery_address_check" CHECK ("orders"."fulfillment" is null or "orders"."fulfillment" = 'pickup' or length(coalesce("orders"."address", '')) > 0);--> statement-breakpoint
-- An order opened by a payment is completed afterwards: what was bought (its lines are replaced as a
-- whole, never edited one by one), what it adds up to and how it was paid.
GRANT UPDATE (subtotal_cents, bs_per_usd, payment_method_id) ON public.orders TO tenant_scoped;
--> statement-breakpoint
GRANT DELETE ON public.order_lines TO tenant_scoped;
