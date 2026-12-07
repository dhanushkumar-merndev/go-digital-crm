// The demo seeds write with the service-role key, so each one refuses any target but an
// isolated hosted dev project (<ref>.supabase.co) or, since the move to the Rust backend,
// the local stack on this machine. A local target needs DEMO_ALLOW_LOCAL_SEED=true in .env
// and a loopback SUPABASE_URL (crm-api through local Caddy, e.g. http://localhost:56080).
export function isLocalSeedTarget(projectUrl, allowFlag) {
  if (allowFlag !== 'true' || !projectUrl) return false;
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(projectUrl).hostname);
  } catch {
    return false;
  }
}
