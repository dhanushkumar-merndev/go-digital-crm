import { AlertCircle, ArrowLeft } from 'lucide-react';
import { AuthPageShell } from '@/components/shared/auth-page-shell';
import { AuthLink } from '@/features/auth/auth-link';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { PasswordUpdateForm } from '@/features/auth/password-update-form';
import { RecoveryFragmentSession } from '@/features/auth/recovery-fragment-session';
import { getSafeAuthErrorMessage } from '@/lib/auth/safe-errors';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

export default async function ResetPasswordPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; invite?: string }>;
}) {
  const { error: recoveryError, invite } = await searchParams;
  let authenticated = false;

  if (
    recoveryError !== 'invalid_link' &&
    process.env.NEXT_PUBLIC_SUPABASE_URL &&
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  ) {
    try {
      const supabase = await createClient();
      const { data } = await supabase.auth.getUser();
      authenticated = Boolean(data.user);
    } catch {
      authenticated = false;
    }
  }

  return (
    <AuthPageShell>
      <Card className="w-full max-w-md shadow-sm">
        <CardHeader className="pb-3">
          <CardTitle className="text-2xl">Choose a new password</CardTitle>
          <CardDescription>
            Use at least 10 characters with a letter and a number. Avoid common passwords and your
            email address.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {authenticated ? (
            <PasswordUpdateForm continueHref={invite === '1' ? '/access/mfa' : '/'} />
          ) : (
            <RecoveryFragmentSession
              invite={invite === '1'}
              fallback={
                <div className="space-y-5">
                  <Alert variant="destructive" role="alert">
                    <AlertCircle className="size-4" />
                    <AlertDescription>
                      {getSafeAuthErrorMessage('RECOVERY_SESSION')}
                    </AlertDescription>
                  </Alert>
                  <Button variant="outline" className="w-full" asChild>
                    <AuthLink href="/forgot-password" direction="back">
                      <ArrowLeft className="size-4" />
                      Request a new link
                    </AuthLink>
                  </Button>
                </div>
              }
            />
          )}
        </CardContent>
      </Card>
    </AuthPageShell>
  );
}
