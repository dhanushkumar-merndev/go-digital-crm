-- Tenant purge stopped working again.
--
-- purge_tenant_data_batch refuses to start while any table with organization_id is missing
-- from app_private.retention_table_allowlist (PURGE_SCHEMA_ALLOWLIST_STALE). Two tables
-- added on 2026-11-28 had no row:
--   organization_calling_prices (202611280002_calling_price.sql)
--   customer_ai_summaries       (202611280007_customer_ai_summary.sql)
-- backend/crates/functions/tests/tenant_purge.rs (purge_order_matches_the_schema) caught it.
--
-- customer_ai_summaries points at customers, so it goes before customers (1400).
-- organization_calling_prices points only at organizations and profiles, neither of which
-- is deleted by the batch, so any free slot works.

insert into app_private.retention_table_allowlist (table_name, disposition, delete_order)
values
  ('organization_calling_prices', 'DELETE', 16),
  ('customer_ai_summaries', 'DELETE', 1395);
