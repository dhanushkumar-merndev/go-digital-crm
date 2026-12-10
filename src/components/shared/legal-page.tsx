import Link from 'next/link';
import type { ReactNode } from 'react';

export const LEGAL_UPDATED = '10 December 2026';

/**
 * The address people write to about privacy and deletion. A server setting
 * (LEGAL_CONTACT_EMAIL on the web container), read per request, so it can be
 * set or changed with a restart rather than a rebuild.
 */
export function legalContactEmail() {
  const value = process.env.LEGAL_CONTACT_EMAIL?.trim();
  return value && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) ? value : null;
}

export function LegalContact({ email }: { email: string | null }) {
  return email ? (
    <>
      write to us at{' '}
      <a className="font-medium text-primary underline" href={`mailto:${email}`}>
        {email}
      </a>
    </>
  ) : (
    <>contact the administrator of the dealership you dealt with, who will pass it to us</>
  );
}

const links = [
  { href: '/privacy', label: 'Privacy policy' },
  { href: '/terms', label: 'Terms of service' },
  { href: '/data-deletion', label: 'Data deletion' },
];

/** Public, signed-out page chrome for the privacy, terms and data deletion pages. */
export function LegalPage({
  title,
  intro,
  children,
}: {
  title: string;
  intro: ReactNode;
  children: ReactNode;
}) {
  return (
    <main className="min-h-screen bg-[#f5f7fb] px-4 py-10 sm:px-6">
      <div className="mx-auto w-full max-w-3xl">
        <Link href="/login" className="mb-8 inline-flex items-center gap-2.5">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/icon.png" alt="" className="size-9 rounded-lg" />
          <span className="leading-tight">
            <span className="block text-sm font-bold text-heading">Go Digital Marketing CRM</span>
            <span className="block text-[11px] text-heading/70">
              Automobile dealership workspace
            </span>
          </span>
        </Link>
        <article className="rounded-xl border bg-white p-6 shadow-sm sm:p-10">
          <h1 className="text-2xl font-bold tracking-tight text-heading sm:text-3xl">{title}</h1>
          <p className="mt-1 text-xs text-muted-foreground">Last updated {LEGAL_UPDATED}</p>
          <div className="mt-5 text-sm leading-relaxed text-heading-soft">{intro}</div>
          <div className="mt-8 space-y-8 text-sm leading-relaxed text-heading-soft [&_h2]:mb-2 [&_h2]:text-base [&_h2]:font-semibold [&_h2]:text-heading [&_li]:mt-1 [&_p]:mt-2 [&_ul]:mt-2 [&_ul]:list-disc [&_ul]:pl-5">
            {children}
          </div>
        </article>
        <nav className="mt-6 flex flex-wrap items-center justify-center gap-x-5 gap-y-2 text-xs text-muted-foreground">
          {links.map((link) => (
            <Link key={link.href} href={link.href} className="hover:text-heading hover:underline">
              {link.label}
            </Link>
          ))}
          <Link href="/login" className="hover:text-heading hover:underline">
            Sign in
          </Link>
        </nav>
      </div>
    </main>
  );
}
