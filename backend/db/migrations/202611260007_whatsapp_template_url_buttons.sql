-- Official WhatsApp templates: show their buttons in the send dialog, and allow a link button
-- whose address ends in a variable (https://site/{{1}}).
--
-- Before: the dialog preview showed header, body and footer only, so a template's "Verify
-- account" button was invisible and there was nowhere to say where it leads. Templates with
-- a variable link button were locked as "Buttons that need a value" (manual QA 2026-11-26).
--
-- Now template sync (integration function) stores each button's type, text and link, and a
-- variable link button becomes a field `button:<index>` the sender fills. This migration only
-- adds the buttons to what get_whatsapp_business_reply_templates returns for the preview.

do $patch$
declare
  definition text := pg_get_functiondef(
    'public.get_whatsapp_business_reply_templates(uuid)'::regprocedure);
  old_sections constant text := $old$            'footer', meta_row.footer_text
          ))$old$;
  new_sections constant text := $new$            'footer', meta_row.footer_text,
            'buttons', nullif(meta_row.buttons, '[]'::jsonb)
          ))$new$;
begin
  if (length(definition) - length(replace(definition, old_sections, ''))) / length(old_sections) <> 1 then
    raise exception 'get_whatsapp_business_reply_templates: sections anchor not found exactly once';
  end if;
  execute replace(definition, old_sections, new_sections);
end;
$patch$;
