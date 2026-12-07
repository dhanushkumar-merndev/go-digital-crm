'use client';

import { LoaderCircle } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { createClient } from '@/lib/supabase/client';

// A reset link issued by an administrator (no PKCE verifier in this browser) returns the session
// in the URL fragment. The server-side /auth/callback never sees a fragment, so it lands here as
// `?error=invalid_link#access_token=…`. Takes the session from the fragment, clears it from the
// address bar, and reloads the reset form signed in. With no fragment it shows `fallback`.
const exchanges = new Map<string, Promise<boolean>>();

async function sessionFromFragment(hash: string) {
  const fragment = new URLSearchParams(hash.slice(1));
  const accessToken = fragment.get('access_token');
  const refreshToken = fragment.get('refresh_token');
  const type = fragment.get('type');
  if (!accessToken || !refreshToken || (type !== 'recovery' && type !== 'invite')) return false;
  const { error } = await createClient().auth.setSession({
    access_token: accessToken,
    refresh_token: refreshToken,
  });
  return !error;
}

export function RecoveryFragmentSession({
  invite,
  fallback,
}: {
  invite: boolean;
  fallback: React.ReactNode;
}) {
  const router = useRouter();
  const [state, setState] = useState<'checking' | 'failed'>('checking');

  useEffect(() => {
    const hash = window.location.hash;
    let exchange = exchanges.get(hash);
    if (!exchange) {
      exchange = sessionFromFragment(hash);
      exchanges.set(hash, exchange);
    }
    void exchange.then((signedIn) => {
      if (!signedIn) {
        setState('failed');
        return;
      }
      router.replace(invite ? '/reset-password?invite=1' : '/reset-password');
      router.refresh();
    });
  }, [invite, router]);

  if (state === 'failed') return fallback;
  return (
    <div className="grid min-h-32 place-items-center" role="status">
      <div className="flex items-center gap-3 text-sm text-muted-foreground">
        <LoaderCircle className="size-5 animate-spin" />
        Checking your reset link…
      </div>
    </div>
  );
}
