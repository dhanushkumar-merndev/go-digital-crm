-- Tenant purge could never run.
--
-- purge_tenant_data_batch refuses to start while any table with organization_id is missing
-- from app_private.retention_table_allowlist (PURGE_SCHEMA_ALLOWLIST_STALE), and 38 tables
-- added since the allowlist was written were missing (booking_payments, lead_requirements,
-- pdi_inspections, auto_call_*, ...). Even with them listed, links between tables made
-- every delete order fail: leads.auto_contact_call_id -> calls while calls.lead_id ->
-- leads, followups -> calls, branches.logo -> object_files, auto_ivr_flows <->
-- auto_ivr_flow_versions, leads.duplicate_of_lead_id -> leads, and profiles (kept,
-- anonymised) -> object_files.
--
-- Fix, in two parts:
-- 1. Before the first batch of a table, every link to it that may be empty is cleared in
--    the tenant's rows (never organization_id). That removes all cycles.
-- 2. The tables are deleted children-first along the links that may not be empty; the
--    order below was computed from the foreign keys (155 tables).
-- backend/crates/functions/tests/tenant_purge.rs purges the demo dealership in a rolled-back
-- transaction and checks the order against the live foreign keys, so a table added later
-- without an allowlist row, or in the wrong place, fails the test.

-- delete_order is unique: move the current numbers out of the way first.
update app_private.retention_table_allowlist
set delete_order = -delete_order
where disposition = 'DELETE';

insert into app_private.retention_table_allowlist (table_name, disposition, delete_order)
values
  ('ai_call_processing_jobs', 'DELETE', 10),
  ('ai_credit_reservations', 'DELETE', 20),
  ('ai_image_generation_outputs', 'DELETE', 30),
  ('ai_image_generations', 'DELETE', 40),
  ('ai_voice_agents', 'DELETE', 50),
  ('ai_voice_escalation_jobs', 'DELETE', 60),
  ('ai_voice_webhook_events', 'DELETE', 70),
  ('approval_rules', 'DELETE', 80),
  ('auto_call_campaign_leads', 'DELETE', 90),
  ('auto_call_campaigns', 'DELETE', 100),
  ('auto_call_dialers', 'DELETE', 110),
  ('auto_call_jobs', 'DELETE', 120),
  ('auto_call_settings', 'DELETE', 130),
  ('auto_ivr_call_answers', 'DELETE', 140),
  ('auto_ivr_call_results', 'DELETE', 150),
  ('auto_ivr_flow_versions', 'DELETE', 160),
  ('auto_ivr_flows', 'DELETE', 170),
  ('booking_accessories', 'DELETE', 180),
  ('accessories', 'DELETE', 190),
  ('booking_payments', 'DELETE', 200),
  ('call_leads', 'DELETE', 210),
  ('competitor_vehicle_profiles', 'DELETE', 220),
  ('customer_marketing_opt_outs', 'DELETE', 230),
  ('lead_api_keys', 'DELETE', 240),
  ('lead_company_profiles', 'DELETE', 250),
  ('lead_duplicate_deletion_requests', 'DELETE', 260),
  ('lead_requirements', 'DELETE', 270),
  ('marketing_drip_step_channels', 'DELETE', 280),
  ('organization_role_seat_limits', 'DELETE', 290),
  ('pdi_checklist_items', 'DELETE', 300),
  ('pdi_inspections', 'DELETE', 310),
  ('portal_inbox_messages', 'DELETE', 320),
  ('portal_inbox_sync_state', 'DELETE', 330),
  ('record_edit_history', 'DELETE', 340),
  ('telecmi_agent_removal_requests', 'DELETE', 350),
  ('user_call_ai_preferences', 'DELETE', 360),
  ('user_lead_preferences', 'DELETE', 370),
  ('whatsapp_review_templates', 'DELETE', 380),
  ('whatsapp_business_templates', 'DELETE', 390),
  ('organization_onboarding_documents', 'DELETE', 400),
  ('finance_case_documents', 'DELETE', 410),
  ('insurance_case_documents', 'DELETE', 420),
  ('rto_case_documents', 'DELETE', 430),
  ('case_documents', 'DELETE', 440),
  ('object_upload_intents', 'DELETE', 450),
  ('call_recordings', 'DELETE', 460),
  ('call_transcripts', 'DELETE', 470),
  ('ai_call_summaries', 'DELETE', 480),
  ('ai_field_reviews', 'DELETE', 490),
  ('personal_whatsapp_messages', 'DELETE', 500),
  ('personal_whatsapp_conversations', 'DELETE', 510),
  ('personal_whatsapp_keys', 'DELETE', 520),
  ('personal_whatsapp_qr_attempts', 'DELETE', 530),
  ('personal_whatsapp_sessions', 'DELETE', 540),
  ('conversation_messages', 'DELETE', 550),
  ('test_drive_route_summaries', 'DELETE', 560),
  ('test_drive_route_points', 'DELETE', 570),
  ('test_drive_feedback', 'DELETE', 580),
  ('live_tracking_sessions', 'DELETE', 590),
  ('delivery_checklist_items', 'DELETE', 600),
  ('exchange_evaluations', 'DELETE', 610),
  ('approval_history', 'DELETE', 620),
  ('booking_status_history', 'DELETE', 630),
  ('quotation_items', 'DELETE', 640),
  ('quotation_versions', 'DELETE', 650),
  ('stock_movements', 'DELETE', 660),
  ('lead_assignments', 'DELETE', 670),
  ('lead_assignment_history', 'DELETE', 680),
  ('lead_stage_history', 'DELETE', 690),
  ('lead_temperature_history', 'DELETE', 700),
  ('custom_field_values', 'DELETE', 710),
  ('automation_runs', 'DELETE', 720),
  ('integration_oauth_states', 'DELETE', 730),
  ('provider_events', 'DELETE', 740),
  ('sync_runs', 'DELETE', 750),
  ('integration_field_mappings', 'DELETE', 760),
  ('integration_branch_mappings', 'DELETE', 770),
  ('integration_credentials', 'DELETE', 780),
  ('organization_onboarding_submissions', 'DELETE', 790),
  ('mobile_link_challenges', 'DELETE', 800),
  ('email_messages', 'DELETE', 810),
  ('notifications', 'DELETE', 820),
  ('domain_outbox', 'DELETE', 830),
  ('error_logs', 'DELETE', 840),
  ('tenant_installations', 'DELETE', 850),
  ('support_sessions', 'DELETE', 860),
  ('support_access_requests', 'DELETE', 870),
  ('module_usage', 'DELETE', 880),
  ('organization_module_entitlements', 'DELETE', 890),
  ('reminders', 'DELETE', 900),
  ('notes', 'DELETE', 910),
  ('activities', 'DELETE', 920),
  ('escalations', 'DELETE', 930),
  ('feedback_requests', 'DELETE', 940),
  ('complaints', 'DELETE', 950),
  ('customer_review_requests', 'DELETE', 960),
  ('customer_drip_messages', 'DELETE', 970),
  ('customer_drip_enrollments', 'DELETE', 980),
  ('customer_care_cases', 'DELETE', 990),
  ('delivery_cases', 'DELETE', 1000),
  ('finance_cases', 'DELETE', 1010),
  ('insurance_cases', 'DELETE', 1020),
  ('rto_cases', 'DELETE', 1030),
  ('exchange_cases', 'DELETE', 1040),
  ('stock_allocations', 'DELETE', 1050),
  ('bookings', 'DELETE', 1060),
  ('approvals', 'DELETE', 1070),
  ('quotations', 'DELETE', 1080),
  ('test_drives', 'DELETE', 1090),
  ('test_drive_appointments', 'DELETE', 1100),
  ('appointments', 'DELETE', 1110),
  ('ai_extraction_runs', 'DELETE', 1120),
  ('lead_bulk_imports', 'DELETE', 1130),
  ('conversations', 'DELETE', 1140),
  ('calls', 'DELETE', 1150),
  ('followups', 'DELETE', 1160),
  ('tasks', 'DELETE', 1170),
  ('targets', 'DELETE', 1180),
  ('branch_model_targets', 'DELETE', 1190),
  ('vehicle_comparison_ai_requests', 'DELETE', 1200),
  ('vehicle_catalog_sharing', 'DELETE', 1210),
  ('stock_units', 'DELETE', 1220),
  ('vehicle_colours', 'DELETE', 1230),
  ('vehicle_variants', 'DELETE', 1240),
  ('vehicle_models', 'DELETE', 1250),
  ('vehicle_brands', 'DELETE', 1260),
  ('customer_vehicles', 'DELETE', 1270),
  ('customer_contacts', 'DELETE', 1280),
  ('customer_addresses', 'DELETE', 1290),
  ('leads', 'DELETE', 1300),
  ('marketing_campaign_daily_metrics', 'DELETE', 1310),
  ('marketing_drip_steps', 'DELETE', 1320),
  ('marketing_drip_campaigns', 'DELETE', 1330),
  ('ai_image_prompt_settings', 'DELETE', 1340),
  ('marketing_assets', 'DELETE', 1350),
  ('social_posts', 'DELETE', 1360),
  ('marketing_campaigns', 'DELETE', 1370),
  ('credit_balances', 'DELETE', 1380),
  ('bulk_campaign_recipients', 'DELETE', 1390),
  ('customers', 'DELETE', 1400),
  ('bulk_campaigns', 'DELETE', 1410),
  ('connected_accounts', 'DELETE', 1420),
  ('custom_field_definitions', 'DELETE', 1430),
  ('lead_sources', 'DELETE', 1440),
  ('automation_rules', 'DELETE', 1450),
  ('templates', 'DELETE', 1460),
  ('report_exports', 'DELETE', 1470),
  ('alert_rules', 'DELETE', 1480),
  ('object_files', 'DELETE', 1490),
  ('team_members', 'DELETE', 1500),
  ('user_branch_access', 'DELETE', 1510),
  ('user_role_assignments', 'DELETE', 1520),
  ('teams', 'DELETE', 1530),
  ('roles', 'DELETE', 1540),
  ('branches', 'DELETE', 1550)
on conflict (table_name) do update
  set delete_order = excluded.delete_order
  where app_private.retention_table_allowlist.disposition = 'DELETE';

do $$
begin
  if exists (
    select 1 from app_private.retention_table_allowlist
    where disposition = 'DELETE' and delete_order < 0
  ) then
    raise exception 'retention allowlist: a DELETE table has no place in the new order';
  end if;
end $$;

-- Part 1, patched into the deployed function by anchors.
do $patch$
declare
  body text := pg_get_functiondef(
    'public.purge_tenant_data_batch(uuid,text,uuid,integer)'::regprocedure);
  declare_anchor text := E'declare unknown_table text;\n';
  delete_anchor text := E'  execute format(\n    \'with victims as (';
begin
  if (length(body) - length(replace(body, declare_anchor, ''))) / length(declare_anchor) <> 1
    or (length(body) - length(replace(body, delete_anchor, ''))) / length(delete_anchor) <> 1
  then
    raise exception 'purge_tenant_data_batch: patch anchors not found exactly once';
  end if;
  body := replace(body, declare_anchor, declare_anchor || E'declare fk_row record;\n');
  body := replace(body, delete_anchor, $insert$  -- First batch of this table: clear the tenant's links to it that may be empty, so
  -- no delete order is blocked by a cycle. organization_id is never cleared.
  if manifest_row.data_current_table is null then
    for fk_row in
      select con.conrelid::regclass as child_table,
             array_agg(att.attname::text order by att.attnum) as columns
      from pg_constraint con
      join pg_attribute att
        on att.attrelid = con.conrelid and att.attnum = any(con.conkey)
      where con.contype = 'f'
        and con.confrelid = format('public.%I', allowlist_row.table_name)::regclass
        and con.confdeltype in ('a', 'r')
        and not att.attnotnull
        and att.attname <> 'organization_id'
        and exists (
          select 1 from pg_attribute org_att
          where org_att.attrelid = con.conrelid
            and org_att.attname = 'organization_id'
            and not org_att.attisdropped
        )
      group by con.oid, con.conrelid
    loop
      execute format(
        'update %s set %s where organization_id = $1 and (%s)',
        fk_row.child_table,
        (select string_agg(format('%I = null', column_name), ', ')
           from unnest(fk_row.columns) column_name),
        (select string_agg(format('%I is not null', column_name), ' or ')
           from unnest(fk_row.columns) column_name)
      ) using request_row.organization_id;
    end loop;
  end if;

$insert$ || delete_anchor);
  execute body;
end
$patch$;
