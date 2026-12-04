// The enforced Content-Security-Policy for every page, built per request in src/proxy.ts.
//
// Scripts: only those carrying this request's nonce run. Next.js reads the nonce from the
// request's policy header and puts it on its own scripts; the root layout puts it on the
// pre-paint zoom script. 'strict-dynamic' lets those trusted scripts load further chunks
// and the Turnstile loader, so no host needs listing. 'wasm-unsafe-eval' lets WebAssembly
// compile (the login page's Lottie player) without allowing JavaScript eval. Development adds
// 'unsafe-eval', which React uses there for error stacks and production never needs.
//
// Styles keep 'unsafe-inline': ECharts and the UI primitives set inline style attributes,
// and a nonce in style-src would switch 'unsafe-inline' off.

export const NONCE_HEADER = 'x-nonce';

export function createNonce() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = '';
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  return btoa(binary);
}

type PolicyInput = {
  nonce: string;
  // Who may frame the page: "'none'" for the CRM, the dealer sites for the chat iframe.
  frameAncestors: string;
  development?: boolean;
  // The crm-api origin when it is not this site's own (e.g. http://127.0.0.1:56081 locally).
  apiUrl?: string;
};

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

function apiOrigins(apiUrl: string | undefined) {
  if (!apiUrl) return [];
  try {
    const url = new URL(apiUrl);
    const socketScheme = url.protocol === 'https:' ? 'wss:' : 'ws:';
    // A local stack serves crm-api and the voice server (behind Caddy) on different
    // loopback ports over plain http, so allow every port on that loopback host. Never true
    // on a server: there the API is https on the site's own domain.
    if (LOOPBACK_HOSTS.has(url.hostname)) {
      return [`${url.protocol}//${url.hostname}:*`, `${socketScheme}//${url.hostname}:*`];
    }
    return [url.origin, `${socketScheme}//${url.host}`];
  } catch {
    return [];
  }
}

export function buildContentSecurityPolicy({
  nonce,
  frameAncestors,
  development = false,
  apiUrl,
}: PolicyInput) {
  const connect = ["'self'", ...apiOrigins(apiUrl), 'https:', 'wss:'];
  if (development) connect.push('http:', 'ws:');
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic' 'wasm-unsafe-eval'${development ? " 'unsafe-eval'" : ''}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data:",
    `connect-src ${connect.join(' ')}`,
    "media-src 'self' blob: https:",
    "frame-src 'self' https:",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    `frame-ancestors ${frameAncestors}`,
  ].join('; ');
}
