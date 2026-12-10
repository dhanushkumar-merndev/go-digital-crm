-- A personal WhatsApp send the gateway refuses before dispatch (lease lost after a restart,
-- session revoked, send denied) never reached WhatsApp, yet it counted as a failure: three in
-- ten minutes paused the number for 30 minutes, and the Inbox's own retries could trip that
-- with one click. Such a refusal is now reported as REJECTED: the message is stored as FAILED
-- with code PERSONAL_WHATSAPP_SEND_REJECTED and does not count toward the pause. Failures
-- WhatsApp itself reports (FAILED / UNKNOWN after dispatch) still pause, as anti-ban protection.
-- Patched from the live definition.
do $patch$
declare
  body text := pg_get_functiondef('public.personal_whatsapp_send_result(uuid,uuid,text)'::regprocedure);
  patched text;
begin
  if position('PERSONAL_WHATSAPP_SEND_REJECTED' in body) > 0 then
    return;
  end if;
  patched := body;
  patched := replace(patched,
    $a$if target_status not in ('SENT','DELIVERED','READ','FAILED','UNKNOWN') then raise exception 'INVALID_SEND_STATUS'; end if;$a$,
    $b$if target_status not in ('SENT','DELIVERED','READ','FAILED','UNKNOWN','REJECTED') then raise exception 'INVALID_SEND_STATUS'; end if;$b$);
  patched := replace(patched,
    $a$or (m.delivery_status='SENT' and target_status in ('FAILED','UNKNOWN')) then return; end if;$a$,
    $b$or (m.delivery_status='SENT' and target_status in ('FAILED','UNKNOWN','REJECTED')) then return; end if;$b$);
  patched := replace(patched,
    $a$update public.personal_whatsapp_messages set delivery_status=target_status,
    failed_at=case when target_status in ('FAILED','UNKNOWN') then coalesce(failed_at,now()) else null end,
    safe_error_code=case when target_status in ('FAILED','UNKNOWN') then 'PERSONAL_WHATSAPP_SEND_'||target_status end where id=m.id;$a$,
    $b$update public.personal_whatsapp_messages set delivery_status=case when target_status='REJECTED' then 'FAILED' else target_status end,
    failed_at=case when target_status in ('FAILED','UNKNOWN','REJECTED') then coalesce(failed_at,now()) else null end,
    safe_error_code=case when target_status in ('FAILED','UNKNOWN','REJECTED') then 'PERSONAL_WHATSAPP_SEND_'||target_status end where id=m.id;$b$);
  patched := replace(patched,
    $a$where connection_id=target_connection_id and failed_at>now()-interval '10 minutes')>=3 then$a$,
    $b$where connection_id=target_connection_id and failed_at>now()-interval '10 minutes'
      and safe_error_code is distinct from 'PERSONAL_WHATSAPP_SEND_REJECTED')>=3 then$b$);
  if (length(patched) - length(replace(patched, 'REJECTED', ''))) / length('REJECTED') < 6 then
    raise exception 'personal_whatsapp_send_result: not every anchor matched';
  end if;
  execute patched;
end
$patch$;
