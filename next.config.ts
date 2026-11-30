import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // The VPS image (infra/docker/web.Dockerfile) sets NEXT_OUTPUT=standalone; hosted builds
  // leave it unset and are unchanged.
  ...(process.env.NEXT_OUTPUT === 'standalone' ? { output: 'standalone' as const } : {}),
  reactStrictMode: true,
  poweredByHeader: false,
  // Every CRM page refuses to be framed (clickjacking). The website chat iframe under
  // /embed/ is left out. The Content-Security-Policy, including frame-ancestors, is set per
  // request by src/proxy.ts because it carries a fresh script nonce. Geolocation stays on
  // for test drives and maps, for this origin only.
  async headers() {
    return [
      {
        source: '/((?!embed/).*)',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Cross-Origin-Opener-Policy', value: 'same-origin-allow-popups' },
          {
            key: 'Permissions-Policy',
            value:
              'camera=(self), microphone=(self), geolocation=(self), payment=(), usb=(), serial=(), bluetooth=(), browsing-topics=()',
          },
        ],
      },
    ];
  },
  // Permit the CRM to be opened from this LAN host while running `next dev`.
  // Next.js expects host names here, not a protocol or port.
  allowedDevOrigins: [
    // The local Rust stack and the e2e suites use 127.0.0.1; without it `next dev` answers
    // its own JavaScript with 403 and no page becomes interactive.
    '127.0.0.1',
    '192.168.1.20',
    '192.168.1.11',
    '192.168.1.18',
    '192.168.1.9',
    '192.168.1.16',
  ],
};

export default nextConfig;
