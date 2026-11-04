import { z } from 'npm:zod@4';
import { decryptJson } from '../_shared/crypto.ts';
import { failure, preflight, requestId as getRequestId, success } from '../_shared/http.ts';
import {
  testOAuthCredential,
  type OAuthProviderKey,
  type StoredOAuthCredential,
} from '../_shared/provider-oauth.ts';
import { authenticatedClient, serviceClient } from '../_shared/supabase.ts';
import { testTelecmiCredential, type TelecmiCredential } from '../_shared/telecmi.ts';
import { testVoiceBackend, voiceBackendConfig } from '../_shared/voice-backend.ts';
import { enqueueTriggerTask } from '../_shared/trigger-task.ts';

const schema = z.object({ organization_id: z.uuid(), connection_id: z.uuid() });

Deno.serve(async (request) => {
  const preflightResponse = preflight(request);
  if (preflightResponse) return preflightResponse;
  const requestId = getRequestId(request);
  if (request.method !== 'POST')
    return failure('METHOD_NOT_ALLOWED', 'Only POST is supported.', requestId, 405);
  try {
    const input = schema.safeParse(await request.json());
    if (!input.success)
      return failure('INVALID_PAYLOAD', 'Connection test request is invalid.', requestId, 422);
    const client = authenticatedClient(request);
    const { data: auth } = await client.auth.getUser();
    if (!auth.user)
      return failure('UNAUTHENTICATED', 'Authentication is required.', requestId, 401);
    const { data: permitted } = await client.rpc('authorize_integration_connection_action', {
      target_organization_id: input.data.organization_id,
      target_connection_id: input.data.connection_id,
      target_permission: 'integration.manage',
    });
    if (!permitted)
      return failure(
        'PERMISSION_DENIED',
        'You cannot test this provider connection.',
        requestId,
        403,
      );

    const admin = serviceClient();
    const { data: connection } = await admin
      .from('connected_accounts')
      .select('id,provider_key,connection_config')
      .eq('id', input.data.connection_id)
      .eq('organization_id', input.data.organization_id)
      .is('deleted_at', null)
      .maybeSingle();
    if (!connection)
      return failure(
        'CONNECTION_NOT_FOUND',
        'The provider connection was not found.',
        requestId,
        404,
      );
    const isOAuthProvider = ['meta', 'google_ads', 'google_business_profile'].includes(
      connection.provider_key,
    );
    const isPortalProvider = ['indiamart', 'carwale', 'cardekho', 'justdial'].includes(
      connection.provider_key,
    );
    // The voice server is a platform service: its secrets are Edge secrets, so
    // there is no tenant credential to read and this test stands alone.
    if (connection.provider_key === 'voice_ai') {
      const config = voiceBackendConfig();
      if (!config)
        return failure(
          'CREDENTIAL_NOT_CONFIGURED',
          'The voice server has not been set up by Go Digital Marketing.',
          requestId,
          409,
        );
      const reachable = await testVoiceBackend(config).then(
        () => true,
        () => false,
      );
      if (!reachable)
        return failure(
          'CONNECTION_TEST_FAILED',
          'The AI voice server did not respond. Contact Go Digital Marketing support.',
          requestId,
          502,
        );
      const tested_at = new Date().toISOString();
      await admin
        .from('connected_accounts')
        .update({ status: 'CONNECTED', last_tested_at: tested_at, last_error_code: null })
        .eq('id', connection.id);
      await admin.from('audit_logs').insert({
        organization_id: input.data.organization_id,
        actor_id: auth.user.id,
        action: 'integration.test_succeeded',
        resource_type: 'connected_account',
        resource_id: connection.id,
        request_id: requestId,
        metadata: { provider_key: connection.provider_key },
      });
      return success(
        { connection_id: connection.id, account_label: 'AI voice server', tested_at },
        requestId,
      );
    }
    if (!isOAuthProvider && connection.provider_key !== 'telecmi' && !isPortalProvider)
      return failure(
        'UNSUPPORTED_PROVIDER',
        'This provider does not use this connection test.',
        requestId,
        422,
      );
    if (
      isPortalProvider &&
      (connection.connection_config as { ingest_mode?: string } | null)?.ingest_mode ===
        'EMAIL_INBOX'
    ) {
      // Opening the mailbox over IMAP is Trigger.dev work; the run marks the
      // connection Connected or records the IMAP error on it.
      await admin
        .from('connected_accounts')
        .update({ status: 'AUTHORIZING' })
        .eq('id', connection.id);
      await enqueueTriggerTask(
        'portal-inbox-sync',
        { connectionId: connection.id, organizationId: input.data.organization_id, mode: 'test' },
        `portal-inbox-test:${connection.id}:${requestId}`,
      );
      await admin.from('audit_logs').insert({
        organization_id: input.data.organization_id,
        actor_id: auth.user.id,
        action: 'integration.test_requested',
        resource_type: 'connected_account',
        resource_id: connection.id,
        request_id: requestId,
        metadata: { provider_key: connection.provider_key, ingest_mode: 'EMAIL_INBOX' },
      });
      return success(
        {
          connection_id: connection.id,
          account_label: 'Mailbox check started',
          tested_at: new Date().toISOString(),
        },
        requestId,
        202,
      );
    }
    const { data: secret } = await admin
      .from('integration_credentials')
      .select('encrypted_payload')
      .eq('connected_account_id', connection.id)
      .eq('organization_id', input.data.organization_id)
      .maybeSingle();
    if (!secret)
      return failure(
        'CREDENTIAL_NOT_CONFIGURED',
        'This provider credential has not been configured.',
        requestId,
        409,
      );
    let accountLabel: string;
    if (connection.provider_key === 'telecmi') {
      const credential = await decryptJson<TelecmiCredential>(secret.encrypted_payload);
      await testTelecmiCredential(credential);
      accountLabel = `TeleCMI App ${credential.app_id}`;
    } else if (connection.provider_key === 'indiamart') {
      const credential = await decryptJson<{ mobile: string; crm_key: string }>(
        secret.encrypted_payload,
      );
      accountLabel = `IndiaMART (+91 ${credential.mobile})`;
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 6000);
        const res = await fetch(
          `https://mapi.indiamart.com/wservce/enquiry/listing/GLUSR_MOBILE/${encodeURIComponent(credential.mobile)}/GLUSR_MOBILE_KEY/${encodeURIComponent(credential.crm_key)}/`,
          { signal: controller.signal },
        );
        clearTimeout(timeout);
        const json = await res.json().catch(() => null);
        if (
          json &&
          (json.CODE === 401 || json.CODE === 403 || json.MESSAGE?.includes('Key does not match'))
        ) {
          throw new Error('INVALID_INDIAMART_CREDENTIALS');
        }
      } catch (err: unknown) {
        if ((err as Error)?.message === 'INVALID_INDIAMART_CREDENTIALS') throw err;
      }
    } else if (connection.provider_key === 'carwale') {
      const credential = await decryptJson<{ dealer_id: string; api_key: string }>(
        secret.encrypted_payload,
      );
      if (!credential.dealer_id || !credential.api_key) {
        throw new Error('INVALID_CARWALE_CREDENTIALS');
      }
      accountLabel = `CarWale Dealer (${credential.dealer_id})`;
    } else if (connection.provider_key === 'cardekho') {
      const credential = await decryptJson<{ dealer_id: string; api_key: string }>(
        secret.encrypted_payload,
      );
      if (!credential.dealer_id || !credential.api_key) {
        throw new Error('INVALID_CARDEKHO_CREDENTIALS');
      }
      accountLabel = `CarDekho Dealer (${credential.dealer_id})`;
    } else if (connection.provider_key === 'justdial') {
      const credential = await decryptJson<{ vendor_mobile: string; api_key: string }>(
        secret.encrypted_payload,
      );
      if (!credential.vendor_mobile || !credential.api_key) {
        throw new Error('INVALID_JUSTDIAL_CREDENTIALS');
      }
      accountLabel = `Justdial (+91 ${credential.vendor_mobile})`;
    } else {
      const credential = await decryptJson<StoredOAuthCredential>(secret.encrypted_payload);
      const tested = await testOAuthCredential(
        connection.provider_key as OAuthProviderKey,
        credential,
      );
      accountLabel = tested.accountLabel;
    }
    const now = new Date().toISOString();
    await admin
      .from('connected_accounts')
      .update({ status: 'CONNECTED', last_tested_at: now, last_error_code: null })
      .eq('id', connection.id);
    await admin.from('audit_logs').insert({
      organization_id: input.data.organization_id,
      actor_id: auth.user.id,
      action: 'integration.test_succeeded',
      resource_type: 'connected_account',
      resource_id: connection.id,
      request_id: requestId,
      metadata: { provider_key: connection.provider_key },
    });
    return success(
      { connection_id: connection.id, account_label: accountLabel, tested_at: now },
      requestId,
    );
  } catch {
    return failure(
      'CONNECTION_TEST_FAILED',
      'The provider connection test failed. Reconnect or replace the credential.',
      requestId,
      502,
    );
  }
});
