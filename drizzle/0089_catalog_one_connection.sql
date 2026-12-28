ALTER TABLE "catalog_sources" DROP CONSTRAINT "catalog_sources_mapping_check";--> statement-breakpoint
ALTER TABLE "catalog_sources" DROP CONSTRAINT "catalog_sources_adapter_key_check";--> statement-breakpoint
ALTER TABLE "catalog_sources" DROP CONSTRAINT "catalog_sources_kind_check";--> statement-breakpoint
-- One way of connecting a company's API. The only connection of the adapter written for one system
-- becomes a normal one: same address and key, read with the fields that adapter read.
UPDATE "catalog_sources" SET
  "kind" = 'mapped_v1',
  "base_url" = rtrim("base_url", '/') || '/productos',
  "mapping" = '{"name":"nombre","price":"precio_usd","currency":"USD","stock":"existencia","available":"disponible","detail":"tipo","otherPrice":"precio_bs","rate":"tasa_bcv.valor","rateDate":"tasa_bcv.fecha","id":"id","listPath":["productos"],"auth":"bearer"}'::jsonb
WHERE "kind" = 'lacampina_v1';--> statement-breakpoint
-- The rest gain the new optional fields, not chosen.
UPDATE "catalog_sources" SET "mapping" = '{"detail":null,"otherPrice":null,"rate":null,"rateDate":null}'::jsonb || "mapping";--> statement-breakpoint
ALTER TABLE "catalog_sources" ALTER COLUMN "kind" SET DEFAULT 'mapped_v1';--> statement-breakpoint
ALTER TABLE "catalog_sources" ALTER COLUMN "mapping" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "catalog_sources" ADD CONSTRAINT "catalog_sources_kind_check" CHECK ("catalog_sources"."kind" = 'mapped_v1');