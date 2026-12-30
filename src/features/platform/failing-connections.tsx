'use client';

import { Check, Copy, ExternalLink, Headset } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { formatDateTime, humanizeEnum } from '@/lib/format';
import type { DealershipRecord } from './dealership-api';

type FailingConnection = DealershipRecord['failing_connection_list'][number];

const providerNames: Record<string, string> = {
  meta: 'Meta (Facebook / Instagram)',
  whatsapp_cloud: 'Official WhatsApp',
  whatsapp_personal_baileys: 'Personal WhatsApp',
  google_ads: 'Google Ads',
  google_business_profile: 'Google Business Profile',
  website: 'Website lead form',
  brevo: 'Brevo email',
  msg91: 'MSG91 SMS',
  justdial: 'Justdial',
  cardekho: 'CarDekho',
  carwale: 'CarWale',
  indiamart: 'IndiaMART',
  voice_ai: 'Voice AI',
  openrouter: 'OpenRouter AI',
  linkedin: 'LinkedIn',
  youtube: 'YouTube',
  x: 'X',
};

export function providerName(key: string) {
  return (
    providerNames[key] ?? key.replace(/[_-]+/g, ' ').replace(/^./, (letter) => letter.toUpperCase())
  );
}

/**
 * What a stored error code means and who fixes it (§15.3: the dealership owns its own
 * credentials; Super Admin helps only inside an accepted support session).
 */
export function explainConnectionError(
  connection: Pick<FailingConnection, 'status' | 'error_code'>,
) {
  const code = connection.error_code ?? '';
  if (/OAUTH|TOKEN_EXPIR|TOKEN_INVALID|REAUTH/.test(code))
    return {
      problem: 'The login to this account expired or was revoked.',
      fix: 'The dealership reconnects it under Integrations; it takes a minute.',
    };
  if (/IMAP_AUTH/.test(code))
    return {
      problem: 'The mailbox password is wrong or was changed.',
      fix: 'The dealership enters the new mailbox password (or an app password) under Integrations.',
    };
  if (/IMAP_UNREACHABLE|UNREACHABLE|TIMEOUT|DNS/.test(code))
    return {
      problem: 'The provider could not be reached.',
      fix: 'Usually temporary. If it lasts more than a few hours, check the host and port in the connection.',
    };
  if (/PROVIDER_AUTH|INVALID_KEY|UNAUTHORIZED|FORBIDDEN|PERMISSION/.test(code))
    return {
      problem: 'The provider rejected the key or the account lost a permission.',
      fix: 'The dealership replaces the key, or re-grants the permission and reconnects.',
    };
  if (/RATE_LIMIT/.test(code))
    return {
      problem: 'The provider is limiting requests for now.',
      fix: 'Nothing to do; syncing resumes on its own.',
    };
  if (/SYNC_FAILED|WEBHOOK/.test(code))
    return {
      problem: 'Leads or messages stopped arriving from this provider.',
      fix: 'Run Test connection under Integrations; if it fails, reconnect the account.',
    };
  if (connection.status === 'DISCONNECTED')
    return {
      problem: 'The account was disconnected.',
      fix: 'The dealership connects it again under Integrations.',
    };
  return {
    problem: code
      ? `The provider reported: ${humanizeEnum(code)}.`
      : 'The connection is reporting an error.',
    fix: 'Run Test connection under Integrations, then reconnect if it still fails.',
  };
}

function clientAdminMessage(record: DealershipRecord, connections: FailingConnection[]) {
  const lines = connections.map((connection) => {
    const { problem, fix } = explainConnectionError(connection);
    return `- ${providerName(connection.provider_key)} (${connection.display_name}): ${problem} ${fix}`;
  });
  return [
    `Hello ${record.name} team,`,
    '',
    `${connections.length === 1 ? 'One connection' : `${connections.length} connections`} in your CRM need attention:`,
    ...lines,
    '',
    'Open Integrations in the CRM (Client Admin or System Administrator) to reconnect.',
    'If you would like us to help, reply and we will request a short support session.',
  ].join('\n');
}

/**
 * The failing connections of one dealership, each with the reason and the fix, plus the
 * three ways forward: the filtered Integrations list, a support request with the purpose
 * filled in, and a message for the dealership's Client Admin (copied, never sent).
 */
export function FailingConnections({ record }: { record: DealershipRecord }) {
  const [copied, setCopied] = useState(false);
  const list = record.failing_connection_list;
  if (!record.failing_connections) return <p>None failing</p>;
  const providers = [...new Set(list.map((connection) => providerName(connection.provider_key)))];
  const purpose = `Fix ${providers.join(', ')} connection${list.length > 1 ? 's' : ''} for ${record.name}`;
  return (
    <div className="space-y-3">
      <ul className="space-y-2">
        {list.map((connection) => {
          const { problem, fix } = explainConnectionError(connection);
          return (
            <li
              key={connection.id}
              className="rounded-md border border-rose-200 bg-rose-50/60 p-2.5"
            >
              <p className="text-sm font-medium">{providerName(connection.provider_key)}</p>
              <p className="text-xs text-muted-foreground">{connection.display_name}</p>
              <p className="mt-1.5 text-xs">{problem}</p>
              <p className="text-xs font-medium">{fix}</p>
              <p
                className="mt-1 text-[11px] text-muted-foreground"
                title={connection.error_code ?? undefined}
              >
                Last worked{' '}
                {connection.last_sync_at
                  ? formatDateTime(connection.last_sync_at)
                  : 'never recorded'}
              </p>
            </li>
          );
        })}
      </ul>
      {record.failing_connections > list.length ? (
        <p className="text-xs text-muted-foreground">
          And {record.failing_connections - list.length} more in Integrations.
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button asChild size="sm" variant="outline">
          <Link
            href={`/super-admin/integrations-providers?view=connections&status=ATTENTION&q=${encodeURIComponent(record.name.slice(0, 80))}`}
          >
            Open in Integrations <ExternalLink className="size-3.5" />
          </Link>
        </Button>
        <Button asChild size="sm" variant="outline">
          <Link
            href={`/super-admin/support-sessions?request=${record.id}&purpose=${encodeURIComponent(purpose)}`}
          >
            <Headset className="size-3.5" /> Request support access
          </Link>
        </Button>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            void navigator.clipboard.writeText(clientAdminMessage(record, list)).then(() => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 2000);
            });
          }}
        >
          {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
          {copied ? 'Copied' : 'Copy message for Client Admin'}
        </Button>
      </div>
    </div>
  );
}
