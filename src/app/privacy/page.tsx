import type { Metadata } from 'next';
import Link from 'next/link';
import { connection } from 'next/server';
import { LegalContact, LegalPage, legalContactEmail } from '@/components/shared/legal-page';

export const metadata: Metadata = {
  title: 'Privacy policy',
  description: 'How Go Digital Marketing CRM collects, uses and protects personal data.',
};

export default async function PrivacyPage() {
  await connection();
  const email = legalContactEmail();
  return (
    <LegalPage
      title="Privacy policy"
      intro={
        <p>
          Go Digital Marketing provides Go Digital Marketing CRM (&quot;the CRM&quot;), a customer
          relationship management service that automobile dealerships use to handle enquiries, sales
          and after-sales work, at dealercrm.in. This policy explains what personal data the CRM
          handles, why, and the choices you have.
        </p>
      }
    >
      <section>
        <h2>Who is responsible</h2>
        <p>
          Each dealership that uses the CRM decides what data about its customers is collected and
          how it is used; for that data the dealership is responsible, and we process it on the
          dealership&apos;s behalf and only on its instructions. For the accounts of dealership
          staff and for running the service itself, Go Digital Marketing is responsible.
        </p>
      </section>

      <section>
        <h2>Data we handle</h2>
        <ul>
          <li>
            <strong>Staff accounts:</strong> name, work email, phone, role, branch and team, sign-in
            and security events, and an authenticator (MFA) setup for privileged roles.
          </li>
          <li>
            <strong>Customers and enquiries:</strong> name, phone, email, location, the vehicle and
            budget an enquiry is about, follow-ups, appointments, test drives, quotations, bookings,
            vehicles owned, and documents a dealership uploads for finance, insurance, registration
            or delivery.
          </li>
          <li>
            <strong>Communications:</strong> calls and call recordings, and messages exchanged with
            the dealership on WhatsApp, Facebook Messenger and Instagram when the dealership has
            connected those channels through Meta&apos;s official business APIs, including the name
            and identifier Meta provides for the person messaging.
          </li>
          <li>
            <strong>Lead forms:</strong> the details a person submits in a dealership&apos;s
            Facebook or Instagram lead form, website form or listing portal.
          </li>
          <li>
            <strong>Test-drive location:</strong> the route of a test drive, recorded by the sales
            consultant&apos;s app only while that test drive is in progress.
          </li>
          <li>
            <strong>Technical data:</strong> logs, device and browser information and audit records
            needed to run, secure and troubleshoot the service.
          </li>
        </ul>
      </section>

      <section>
        <h2>How we use it</h2>
        <ul>
          <li>
            To provide the CRM to the dealership: recording enquiries, routing them to staff, and
            letting staff call, message and follow up with customers.
          </li>
          <li>
            To deliver messages and calls a dealership&apos;s staff send, and to show replies in the
            CRM.
          </li>
          <li>
            To produce reports and, where the dealership switches them on, AI summaries and
            suggestions that staff review before anything is changed.
          </li>
          <li>To secure the service, prevent misuse, and meet legal obligations.</li>
        </ul>
        <p>
          We do not sell personal data, and we do not use a dealership&apos;s customer data for our
          own advertising or share it with other dealerships.
        </p>
      </section>

      <section>
        <h2>Data from Meta (Facebook, Instagram and WhatsApp)</h2>
        <p>
          When a dealership connects its Facebook Page, Instagram account or WhatsApp Business
          account, the CRM receives the messages and lead form submissions sent to that dealership,
          and sends the replies its staff write. This data is used only to provide those features to
          that dealership, is shown only to its authorised staff, is not sold or used for
          advertising, and is deleted on request as described in our{' '}
          <Link className="font-medium text-primary underline" href="/data-deletion">
            data deletion instructions
          </Link>
          .
        </p>
      </section>

      <section>
        <h2>Service providers</h2>
        <p>
          We use these kinds of providers to run the CRM, each only for its part of the service:
        </p>
        <ul>
          <li>servers we operate, for the application and its database;</li>
          <li>Tigris Data, for private file storage such as documents and call recordings;</li>
          <li>Brevo, for transactional email;</li>
          <li>Meta Platforms, for WhatsApp, Messenger, Instagram and lead forms;</li>
          <li>Plivo and Sarvam, for phone calls and speech;</li>
          <li>AI model providers, only for AI features a dealership chooses to use.</li>
        </ul>
      </section>

      <section>
        <h2>Retention and deletion</h2>
        <p>
          Data is kept while the dealership uses the CRM. Deleted records are first hidden and then
          permanently removed by a scheduled process once the retention period ends, including files
          in storage. Audit records may be kept longer where needed for security or the law. To ask
          for your data to be deleted, see the{' '}
          <Link className="font-medium text-primary underline" href="/data-deletion">
            data deletion page
          </Link>
          .
        </p>
      </section>

      <section>
        <h2>Security</h2>
        <p>
          Connections are encrypted, provider credentials are stored encrypted and never shown in
          the app, access is limited by role, branch and team, privileged roles must use an
          authenticator app, and important actions are recorded in an audit log.
        </p>
      </section>

      <section>
        <h2>Your choices</h2>
        <p>
          You can ask to see, correct or delete personal data about you, or ask a dealership to stop
          contacting you. For data held for a dealership, the dealership handles your request and we
          help it do so. For anything in this policy, <LegalContact email={email} />.
        </p>
      </section>

      <section>
        <h2>Children</h2>
        <p>The CRM is a business tool and is not intended for anyone under 18.</p>
      </section>

      <section>
        <h2>Changes</h2>
        <p>
          We will update this page when our practices change and show the date of the latest version
          at the top.
        </p>
      </section>
    </LegalPage>
  );
}
