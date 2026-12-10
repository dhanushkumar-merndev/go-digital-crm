import type { Metadata } from 'next';
import Link from 'next/link';
import { connection } from 'next/server';
import { LegalContact, LegalPage, legalContactEmail } from '@/components/shared/legal-page';

export const metadata: Metadata = {
  title: 'Terms of service',
  description: 'The terms for using Go Digital Marketing CRM.',
};

export default async function TermsPage() {
  await connection();
  const email = legalContactEmail();
  return (
    <LegalPage
      title="Terms of service"
      intro={
        <p>
          These terms apply to the use of Go Digital Marketing CRM (&quot;the CRM&quot;) at
          dealercrm.in, provided by Go Digital Marketing. A dealership&apos;s written agreement with
          us, where there is one, takes precedence over these terms.
        </p>
      }
    >
      <section>
        <h2>Who may use the CRM</h2>
        <p>
          The CRM is for dealerships that have an account with us and for the staff each dealership
          invites. A dealership&apos;s administrators decide who has access and what each person can
          see and do.
        </p>
      </section>

      <section>
        <h2>Accounts and security</h2>
        <ul>
          <li>Keep your password and authenticator app private and do not share accounts.</li>
          <li>
            Tell your dealership administrator straight away if you think your account has been used
            by someone else.
          </li>
          <li>We may require an authenticator app for roles with wider access.</li>
        </ul>
      </section>

      <section>
        <h2>Acceptable use</h2>
        <ul>
          <li>
            Contact customers only where the law and the customer&apos;s choices allow it, and
            respect requests not to be contacted.
          </li>
          <li>
            Follow the rules of the channels you use, including WhatsApp&apos;s Business and
            Commerce policies and Meta&apos;s Platform Terms.
          </li>
          <li>
            Do not send spam, misleading messages or unlawful content, and do not try to get around
            the CRM&apos;s limits or security.
          </li>
        </ul>
      </section>

      <section>
        <h2>Your data</h2>
        <p>
          The customer data a dealership puts into the CRM belongs to that dealership. We process it
          to provide the service as described in our{' '}
          <Link className="font-medium text-primary underline" href="/privacy">
            privacy policy
          </Link>
          , and delete it as described on the{' '}
          <Link className="font-medium text-primary underline" href="/data-deletion">
            data deletion page
          </Link>
          .
        </p>
      </section>

      <section>
        <h2>Connected services and credits</h2>
        <p>
          Some features rely on services such as Meta, telephony and AI providers, whose own terms
          also apply. Paid features such as calls, AI and platform email use the dealership&apos;s
          credits as agreed with us.
        </p>
      </section>

      <section>
        <h2>Availability</h2>
        <p>
          We work to keep the CRM available and secure, but it may sometimes be unavailable for
          maintenance or reasons outside our control, and features may change over time.
        </p>
      </section>

      <section>
        <h2>Suspension and ending</h2>
        <p>
          We may suspend access that breaks these terms or puts the service or others at risk. A
          dealership may stop using the CRM at any time; its data is then deleted as described on
          the data deletion page.
        </p>
      </section>

      <section>
        <h2>Liability</h2>
        <p>
          To the extent the law allows, we are not liable for indirect or consequential losses, or
          for problems caused by third-party services, and our total liability is limited to the
          amount the dealership paid us for the CRM in the twelve months before the claim.
        </p>
      </section>

      <section>
        <h2>Changes and contact</h2>
        <p>
          We may update these terms and will show the date of the latest version at the top. For
          questions about these terms, <LegalContact email={email} />.
        </p>
      </section>
    </LegalPage>
  );
}
