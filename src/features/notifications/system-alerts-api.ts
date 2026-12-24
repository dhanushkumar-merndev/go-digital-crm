import { z } from 'zod';
import { createClient } from '@/lib/supabase/client';

const incidentSchema = z.object({
  id: z.uuid(),
  kind: z.enum(['CONNECTION', 'EVENTS', 'CREDITS', 'BACKUP', 'USER_LOCKED', 'AUTOMATION']),
  severity: z.enum(['SERIOUS', 'WARNING']),
  title: z.string(),
  detail: z.string(),
  resource_id: z.string().nullable(),
  opened_at: z.string(),
  closed_at: z.string().nullable(),
  branches: z.array(z.string()),
});
export type SystemAlert = z.infer<typeof incidentSchema>;

const workspaceSchema = z.object({
  open: z.array(incidentSchema),
  fixed: z.array(incidentSchema),
  email_enabled: z.boolean(),
  can_change_email: z.boolean(),
});

export const systemAlertsKey = ['system-alerts'] as const;

export async function fetchSystemAlerts(signal?: AbortSignal) {
  const request = createClient().rpc('get_admin_incidents');
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw error;
  return workspaceSchema.parse(data);
}

export async function setSystemAlertEmail(enabled: boolean) {
  const { error } = await createClient().rpc('set_admin_alert_email', { target_enabled: enabled });
  if (error) throw error;
}

/** Where the problem is fixed. Null when the role has no page for it. */
export function systemAlertFix(role: string, alert: SystemAlert) {
  switch (alert.kind) {
    case 'CONNECTION':
      return { href: `/${role}/integrations`, label: 'Open Integrations' };
    case 'EVENTS':
      return { href: `/${role}/system-health`, label: 'Open System Health' };
    case 'CREDITS':
      return { href: `/${role}/ai-usage`, label: 'Open Credits & Usage' };
    case 'USER_LOCKED':
      return { href: `/${role}/users`, label: 'Open Users' };
    case 'BACKUP':
      return { href: `/${role}/backup-data`, label: 'Open Backups' };
    case 'AUTOMATION':
      return alert.resource_id
        ? { href: `/${role}/automation-rules/${alert.resource_id}`, label: 'Open the rule' }
        : null;
  }
}
