// End-to-end check of the Rust crm-api with the real supabase-js client:
// sign in, join a private tenant channel, receive a broadcast sent by
// realtime.send() in Postgres, and confirm another organisation's channel is refused.
// Usage: node scripts/check-rust-realtime.mjs <api-url> <anon-key> <email> <password>
import { createClient } from '@supabase/supabase-js';
import { execFileSync } from 'node:child_process';

const [url, anonKey, email, password] = process.argv.slice(2);
const supabase = createClient(url, anonKey, { auth: { persistSession: false } });
const { data: signIn, error } = await supabase.auth.signInWithPassword({ email, password });
if (error) throw error;
const { data: context, error: contextError } = await supabase.rpc('get_access_context');
if (contextError) throw contextError;
const organizationId = context.organization_id;
console.log('signed in', signIn.user.email, 'org', organizationId);
const claims = await supabase.auth.getClaims();
console.log(
  'getClaims (local JWKS verify):',
  claims.data?.claims?.sub === signIn.user.id ? 'ok' : claims.error,
);

await supabase.realtime.setAuth();
const status = (channel) =>
  new Promise((resolve) =>
    channel.subscribe((value, err) => {
      if (value !== 'JOINING') resolve(err ? `${value}: ${err.message}` : value);
    }),
  );

const topic = `organization:${organizationId}:leads`;
const received = new Promise((resolve) => {
  const channel = supabase.channel(topic, { config: { private: true } });
  channel.on('broadcast', { event: 'update' }, (event) => resolve(event));
  status(channel).then((value) => {
    console.log('own channel:', value);
    execFileSync('docker', [
      'exec',
      'gdm-local-db-1',
      'psql',
      '-U',
      'postgres',
      '-Atc',
      `select realtime.send('{"table":"leads","id":"check"}'::jsonb, 'update', '${topic}', true)`,
    ]);
  });
});
const other = supabase.channel('organization:00000000-0000-4000-8000-000000000000:leads', {
  config: { private: true },
});
console.log('other org channel:', await status(other));
const event = await Promise.race([
  received,
  new Promise((r) => setTimeout(() => r('TIMEOUT'), 5000)),
]);
console.log('broadcast received:', JSON.stringify(event));
await supabase.removeAllChannels();
await supabase.auth.signOut();
process.exit(event === 'TIMEOUT' ? 1 : 0);
