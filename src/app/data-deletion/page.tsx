import type { Metadata } from 'next';
import Link from 'next/link';
import { connection } from 'next/server';
import { LegalContact, LegalPage, legalContactEmail } from '@/components/shared/legal-page';

export const metadata: Metadata = {
  title: 'Data deletion',
  description: 'How to ask Go Digital Marketing CRM to delete your data.',
};

export default async function DataDeletionPage() {
  await connection();
  const email = legalContactEmail();
  return (
    <LegalPage
      title="Data deletion instructions"
      intro={
        <p>
          You can ask for the personal data that Go Digital Marketing CRM holds about you to be
          deleted, including messages and lead form details received from Facebook, Instagram or
          WhatsApp. This page explains how.
        </p>
      }
    >
      <section>
        <h2>If you are a customer of a dealership</h2>
        <p>
          This includes anyone who messaged a dealership on WhatsApp, Facebook Messenger or
          Instagram, filled in its lead form, or made an enquiry. To ask for deletion,{' '}
          <LegalContact email={email} /> and include:
        </p>
        <ul>
          <li>your name and the phone number or email you used;</li>
          <li>your Facebook or Instagram name, if you contacted the dealership there;</li>
          <li>the name of the dealership you contacted.</li>
        </ul>
        <p>
          We confirm the request comes from you, delete the data or have the dealership do so, and
          reply to confirm within 30 days. Records the law requires a dealership to keep, such as
          invoices, are kept only as long as required.
        </p>
      </section>

      <section>
        <h2>If you are dealership staff</h2>
        <p>
          Ask your dealership&apos;s administrator to remove your account. Your sign-in is disabled
          straight away and the account is removed by our scheduled clean-up.
        </p>
      </section>

      <section>
        <h2>If a dealership stops using the CRM</h2>
        <p>
          Its Business Owner can ask us to close the account. Access stops at once, the data is kept
          for the agreed retention period in case the dealership changes its mind, and is then
          permanently deleted, including stored files.
        </p>
      </section>

      <section>
        <h2>More information</h2>
        <p>
          See our{' '}
          <Link className="font-medium text-primary underline" href="/privacy">
            privacy policy
          </Link>{' '}
          for what data the CRM handles and why.
        </p>
      </section>
    </LegalPage>
  );
}
