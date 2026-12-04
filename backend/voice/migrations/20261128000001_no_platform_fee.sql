-- Product decision 2026-11-28: a dealership pays the real cost of its calls plus GST, with no
-- platform fee on top by default (a Super Admin may set one per dealership). The CRM migration
-- 202611280002_calling_price.sql sets this on a database where these tables already exist; on
-- a new database it runs first, so the seeded fee card is cleared here. Only the untouched seed
-- (20261112000003_fee_on_cost.sql) is changed.
UPDATE platform_settings
SET value = value || '{"ai_per_min": 0, "staff_per_min": 0, "ivr_per_min": 0}'::jsonb,
    updated_at = now()
WHERE key = 'rates'
  AND (value->>'ai_per_min')::float8 = 1.0
  AND (value->>'staff_per_min')::float8 = 1.0
  AND (value->>'ivr_per_min')::float8 = 0.5;
