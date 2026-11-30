import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { Inter } from 'next/font/google';
import { AppProviders } from '@/components/providers/app-providers';
import { RoleSwitcher } from '@/components/shared/role-switcher';
import { ViewportScale } from '@/components/shared/viewport-scale';
import { isDevelopmentDemoRoleLoginEnabled, isLocalPreviewMode } from '@/lib/runtime/runtime-mode';
import { VIEWPORT_ZOOM_SCRIPT } from '@/lib/layout/viewport-scale';
import { NONCE_HEADER } from '@/lib/security/content-security-policy';
import './globals.css';

const inter = Inter({ subsets: ['latin'], variable: '--font-inter' });

export const metadata: Metadata = {
  title: { default: 'Go Digital Marketing CRM', template: '%s · Go Digital Marketing CRM' },
  description: 'Multi-tenant automobile dealership CRM',
};

// Reading the request's nonce renders every page per request, which the enforced
// Content-Security-Policy needs: a prerendered page has no nonce on its scripts.
export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const nonce = (await headers()).get(NONCE_HEADER) ?? undefined;
  const previewMode = isLocalPreviewMode();
  const demoRoleLoginEnabled = isDevelopmentDemoRoleLoginEnabled();
  return (
    // The pre-paint script below writes `style="zoom"` onto this element
    // before React hydrates, so the root's attributes will not match the
    // server HTML. That is the point of running it early, not a defect.
    <html lang="en" suppressHydrationWarning>
      <head>
        {/* Sizes the 1920 design canvas before first paint, so a wide monitor
            never shows one unscaled frame. */}
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: VIEWPORT_ZOOM_SCRIPT }} />
      </head>
      <body className={`${inter.variable} min-h-screen antialiased`}>
        <ViewportScale />
        <AppProviders>
          {children}
          {previewMode ? <RoleSwitcher /> : null}
          {!previewMode && demoRoleLoginEnabled ? <RoleSwitcher mode="demo-login" /> : null}
        </AppProviders>
      </body>
    </html>
  );
}
