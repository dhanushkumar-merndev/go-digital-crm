import { createServerClient } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';
import {
  encodeWorkspaceBootstrapHeader,
  WORKSPACE_BOOTSTRAP_HEADER,
} from '@/lib/auth/workspace-bootstrap-header';
import { getRuntimeMode, isDevelopmentDemoRoleLoginEnabled } from '@/lib/runtime/runtime-mode';
import { DEVELOPMENT_DEMO_ROLE_LOGIN_PATH } from '@/lib/auth/development-demo-role-login';
import { isTransientSupabaseError } from '@/lib/supabase/transient-error';
import {
  accessCheckKey,
  forgetAccessCheck,
  readAccessCheck,
  rememberAccessCheck,
} from '@/lib/auth/access-check-cache';
import { embedChatFrameAncestors } from '@/features/website-chat/embed-frame-policy';
import {
  buildContentSecurityPolicy,
  createNonce,
  NONCE_HEADER,
} from '@/lib/security/content-security-policy';
import { pushOpenHref } from '@/lib/navigation/record-links';

type AccessContext = {
  destination:
    'CRM' | 'LOGIN' | 'ACCOUNT_LOCKED' | 'ONBOARDING' | 'MFA' | 'MAINTENANCE' | 'NO_ROLE';
  role_key?: string;
  reason?: string;
  support_controller?: boolean;
  tenant_status?: string;
};
const accessDestinations = new Set<AccessContext['destination']>([
  'CRM',
  'LOGIN',
  'ACCOUNT_LOCKED',
  'ONBOARDING',
  'MFA',
  'MAINTENANCE',
  'NO_ROLE',
]);
const SUPPORT_CONTROL_PATH = '/access/support-control';

const accessPaths: Record<Exclude<AccessContext['destination'], 'CRM' | 'LOGIN'>, string> = {
  ACCOUNT_LOCKED: '/access/locked',
  ONBOARDING: '/access/onboarding',
  MFA: '/access/mfa',
  MAINTENANCE: '/access/maintenance',
  NO_ROLE: '/access/no-role',
};

function isAccessContext(value: unknown): value is AccessContext {
  if (!value || typeof value !== 'object') return false;
  const destination = (value as Record<string, unknown>).destination;
  if (
    typeof destination !== 'string' ||
    !accessDestinations.has(destination as AccessContext['destination'])
  )
    return false;
  return destination !== 'CRM' || typeof (value as Record<string, unknown>).role_key === 'string';
}

const legalPaths = new Set(['/privacy', '/terms', '/data-deletion']);

const publicAuthPaths = new Set([
  '/login',
  '/forgot-password',
  '/reset-password',
  '/auth/callback',
  '/auth/invite',
]);

function privateNoStore(response: NextResponse) {
  response.headers.set('Cache-Control', 'private, no-cache, no-store, must-revalidate, max-age=0');
  response.headers.set('Expires', '0');
  response.headers.set('Pragma', 'no-cache');
  return response;
}

function redirectWithSessionCookies(
  path: string,
  request: NextRequest,
  sessionResponse?: NextResponse,
) {
  const redirect = NextResponse.redirect(new URL(path, request.url));
  sessionResponse?.cookies.getAll().forEach((cookie) => redirect.cookies.set(cookie));
  return privateNoStore(redirect);
}

// Every page gets a fresh nonce and the enforced Content-Security-Policy built from it.
// The policy also travels on the forwarded request, which is where Next.js reads the nonce
// to put on its own scripts (src/lib/security/content-security-policy.ts).
export async function proxy(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  const nonce = createNonce();
  // The website chat iframe runs on dealer websites: only the connection's own domains
  // may frame it. Every other page refuses to be framed.
  const isEmbedChat = /^\/embed\/chat\/[^/]+$/.test(pathname);
  const policy = buildContentSecurityPolicy({
    nonce,
    frameAncestors: isEmbedChat ? await embedChatFrameAncestors(pathname) : "'none'",
    development: process.env.NODE_ENV === 'development',
    apiUrl: process.env.NEXT_PUBLIC_SUPABASE_URL,
  });
  const forwarded = new Headers(request.headers);
  forwarded.set(NONCE_HEADER, nonce);
  forwarded.set('Content-Security-Policy', policy);
  const response = await gate(request, pathname, isEmbedChat, forwarded);
  response.headers.set('Content-Security-Policy', policy);
  return response;
}

async function gate(
  request: NextRequest,
  pathname: string,
  isEmbedChat: boolean,
  forwarded: Headers,
) {
  const runtimeMode = getRuntimeMode();
  const passThrough = () => NextResponse.next({ request: { headers: forwarded } });
  // Uptime checks call this without a session.
  if (pathname === '/api/health') return passThrough();
  // Privacy, terms and data deletion are public for everyone, signed in or not
  // (Meta App Review links to them). They read no session and no CRM data.
  if (legalPaths.has(pathname)) return passThrough();
  // The chat iframe is for anonymous visitors. It reads no session and renders no CRM
  // data, so it skips the workspace gates.
  if (isEmbedChat) {
    const response = passThrough();
    response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
    response.headers.set('X-Robots-Tag', 'noindex, nofollow');
    return response;
  }
  if (runtimeMode === 'LOCAL_PREVIEW') return passThrough();
  if (isDevelopmentDemoRoleLoginEnabled() && pathname === DEVELOPMENT_DEMO_ROLE_LOGIN_PATH)
    return passThrough();

  if (runtimeMode === 'MISCONFIGURED') {
    return pathname === '/access/configuration'
      ? privateNoStore(passThrough())
      : redirectWithSessionCookies('/access/configuration', request);
  }

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) return redirectWithSessionCookies('/access/configuration', request);

  const upstreamHeaders = new Headers(forwarded);
  // Never trust a value supplied by the browser. Only the verified value set
  // below may be consumed by Server Components.
  upstreamHeaders.delete(WORKSPACE_BOOTSTRAP_HEADER);

  const nextResponse = () =>
    NextResponse.next({
      request: { headers: upstreamHeaders },
    });
  let response = nextResponse();
  const supabase = createServerClient(url, key, {
    cookies: {
      getAll: () => request.cookies.getAll(),
      setAll: (items, headers) => {
        items.forEach(({ name, value }) => request.cookies.set(name, value));
        response = nextResponse();
        items.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
        Object.entries(headers).forEach(([name, value]) => response.headers.set(name, value));
      },
    },
  });
  const { data: claimsData, error: claimsError } = await supabase.auth.getClaims();
  // The customer feedback form is the one page a customer opens without an
  // account. It carries a signed single-use token in the path, so it cannot be
  // an exact-match entry in publicAuthPaths.
  const isPublicFeedbackForm = /^\/feedback\/[0-9a-f]{64}$/.test(pathname);
  const isPublicAuthPath = publicAuthPaths.has(pathname) || isPublicFeedbackForm;
  if (claimsError || !claimsData?.claims?.sub) {
    return isPublicAuthPath
      ? privateNoStore(response)
      : redirectWithSessionCookies('/login', request, response);
  }

  if (
    pathname === '/auth/callback' ||
    pathname === '/auth/invite' ||
    pathname === '/reset-password'
  ) {
    return privateNoStore(response);
  }

  // A page view and the prefetches for the links on it share one answer for a few seconds
  // (src/lib/auth/access-check-cache.ts) instead of one database call each.
  const accessKey = accessCheckKey(claimsData.claims);
  // Opened right after accepting support, when the kept answer is the old one.
  const cached = pathname === SUPPORT_CONTROL_PATH ? null : readAccessCheck(accessKey);
  let data: AccessContext;
  if (isAccessContext(cached)) {
    data = cached;
  } else {
    let bootstrap = await supabase.rpc('get_workspace_bootstrap');
    if (isTransientSupabaseError(bootstrap.error))
      bootstrap = await supabase.rpc('get_workspace_bootstrap');
    if (bootstrap.error || !isAccessContext(bootstrap.data)) {
      console.error('WORKSPACE_BOOTSTRAP_UNAVAILABLE', {
        code: bootstrap.error?.code ?? (bootstrap.data ? 'INVALID_PAYLOAD' : 'NO_DATA'),
      });
      return pathname === '/access/unavailable'
        ? privateNoStore(response)
        : redirectWithSessionCookies('/access/unavailable', request, response);
    }
    data = bootstrap.data;
    rememberAccessCheck(accessKey, data);
  }
  const context = data;
  if (context.destination === 'LOGIN' && context.reason === 'SESSION_EXPIRED') {
    forgetAccessCheck(accessKey);
    await supabase.auth.signOut({ scope: 'local' });
    return redirectWithSessionCookies('/login?reason=session-expired', request, response);
  }
  if (context.destination !== 'CRM') {
    const target = accessPaths[context.destination as keyof typeof accessPaths] ?? '/login';
    return pathname === target
      ? privateNoStore(response)
      : redirectWithSessionCookies(target, request, response);
  }

  if (!context.role_key) return redirectWithSessionCookies('/access/no-role', request, response);

  // While a support window is open, the Business Owner / Client Admin who can end it sees
  // only the support control screen; the CRM itself is closed to the whole dealership.
  if (context.support_controller === true && context.tenant_status === 'SUPPORT_MAINTENANCE') {
    return pathname === SUPPORT_CONTROL_PATH
      ? privateNoStore(response)
      : redirectWithSessionCookies(SUPPORT_CONTROL_PATH, request, response);
  }

  const roleDashboard = `/${context.role_key}/dashboard`;
  if (isPublicAuthPath || pathname.startsWith('/access/')) {
    return redirectWithSessionCookies(roleDashboard, request, response);
  }

  if (pathname === '/') {
    const pushTarget = pushOpenHref(context.role_key, request.nextUrl.searchParams.get('open'));
    if (pushTarget) return redirectWithSessionCookies(pushTarget, request, response);
  }

  const requestedRole = pathname.split('/')[1];
  if (requestedRole !== context.role_key) {
    return redirectWithSessionCookies(roleDashboard, request, response);
  }

  const encodedBootstrap = encodeWorkspaceBootstrapHeader(data);
  if (encodedBootstrap) {
    const refreshedCookies = response.cookies.getAll();
    upstreamHeaders.set(WORKSPACE_BOOTSTRAP_HEADER, encodedBootstrap);
    response = nextResponse();
    refreshedCookies.forEach((cookie) => response.cookies.set(cookie));
  }

  return privateNoStore(response);
}

export const config = {
  // Public files (images, the login animation, the website chat loader script)
  // are served without a session.
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|lottie|js|map|txt|xml|webmanifest)$).*)',
  ],
};
