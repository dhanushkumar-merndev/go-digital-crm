# Insurance desk: Insurance Manager and Insurance Executive

Built 2026-12-15 (owner plan). The desk insures every car the dealership sells, from the booking to
the policy and its yearly renewal: quotes from several insurers, the customer's choice of covers,
KYC, the proposal with the premium, the policy (and the loan bank on it), endorsements, the dealer's
**payout** from the insurer, and own-damage **renewals**. A customer may bring their own policy; the
desk checks it instead.

## Owner decisions (2026-12-15)

- A case opens for **every booking** (trigger on bookings; bookings without a case were back-filled).
- Pages: Dashboard, Insurance Cases, **Insurers**, **Renewals**, Reports, My Performance. No Claims
  and no Activity Log in this pass.
- People rules are the same as Finance: the **Executive** works the queue of their branches, opens on
  **My cases**, **Takes** unassigned cases and works only their own; only the **Manager** assigns,
  edits insurers, the KYC checklist, covers and terms, and sees **payout** (the executive never
  receives payout figures from the database).
- The booking's **Sales Consultant** sees the insurance status and can **upload** KYC documents.
- **Insured** = policy issued or the customer's own policy checked. Sales, RTO and Delivery see the
  flag. **RTO cannot submit or register, and Delivery cannot mark ready, schedule or deliver, until
  the car is insured** (`RTO_NEEDS_INSURANCE`, `DELIVERY_NEEDS_INSURANCE`, migration `202612150008`).

## What the law and the insurers ask (research, Dec 2026)

- From 15 Dec 2026 a motor policy has four sections (IRDAI four-layer structure): **I third-party
  liability (mandatory)**, II legal liability to occupants, III personal accident (owner-driver),
  IV own damage; add-ons on top. The customer signs a **Customer Option Form** (covers chosen) and
  gets a **Customer Information Sheet**. Covers and add-ons are a configurable list.
- A new car gets long-term third-party (3 years by most sources; one report says 4) and own damage
  for 1 year, renewed yearly. Both terms are settings (Insurers → Covers & terms).
- **KYC** is mandatory (CKYC number or documents; Form 60 without PAN; company papers for a company).
- The policy needs the **chassis and engine numbers**, the name and address of the sale papers, and
  the **financing bank** (hypothecation). An NCB can move from the old car with the old insurer's
  certificate.

## The flow

| #   | Who               | What                                                                                                                                      | Case status        |
| --- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| 1   | Sales             | Booking saved. A case opens with the premium quoted on the quotation; the branch Insurance desk is told.                                  | Quotes to get      |
| 2   | Executive/Manager | Executive **Takes** it from _Not taken_, or the Manager **Assigns** it (one or many).                                                     | —                  |
| 3   | Insurance         | **Overview → Buyer and car**: individual or company, CKYC number, NCB (from the exchange car or a sold car), chassis and engine.          | —                  |
| 4   | Insurance         | **Quotes**: one per insurer: IDV, OD, TP, PA, add-ons, NCB %, discount, GST, valid till. Total = OD + TP + PA + add-ons + GST − discount. | —                  |
| 5   | Insurance         | **Share quotes** (copy the message, send by WhatsApp or other, _Mark as sent_).                                                           | Quotes shared      |
| 6   | Insurance         | **Customer chose this**: covers and premium are copied from the quote.                                                                    | Customer accepted  |
| 7   | Insurance         | **Covers**: sections and add-ons (Section I locked on), the signed **Customer Option Form** date/file and the **CIS** date.               | —                  |
| 8   | Insurance / Sales | **KYC & documents**: the checklist for the buyer (plus NCB papers). Upload, seen in person, verify or reject with a reason.               | —                  |
| 9   | Insurance         | **Policy → Send proposal**: proposal and cover-note numbers, premium paid and how. Needs the Option Form, KYC and the car numbers.        | Proposal sent      |
| 10  | Insurance         | **Record the policy**: number, start, OD end and TP end (from the terms), premium split, policy PDF, loan bank on the policy.             | Policy issued      |
| 11  | Insurance         | **Endorsements**: add the loan bank (hypothecation) or correct name/address/chassis, with number and file.                                | —                  |
| 12  | Manager           | **Payout**: expected (insurer % on the OD premium, written when the policy is issued), received, date, reference.                         | —                  |
| —   | Insurance         | **Customer has own insurance**: their checklist, policy details and file, then **Verify** (chassis must match, not expired).              | Own policy checked |
| —   | Insurance         | **Cancel** with a reason. An issued policy only by the Manager (cancel it with the insurer too).                                          | Cancelled          |

A cancelled booking cancels an open case; an issued policy stays and the Manager is told to cancel it
with the insurer. Reactivating a booking reopens the same case.

## Pages

- **Dashboard**: open cases, not taken, quotes to get, waiting on the customer, due before delivery
  (not insured, delivery within 7 days), issued (count and premium), renewals due, dealer-insured %;
  _Needs action now_; funnel, opened vs issued by day, add-on take-up, policies by insurer; Manager:
  team load and payout.
- **Insurance Cases**: tabs My cases, Not taken, Needs action, Quotes to get, Waiting on customer,
  Proposal, Issued, Own policy, Closed, All; search by case, booking, customer, phone, chassis,
  policy number; branch, insurer, person, date; bulk assign; export the register. The case opens on
  the right (Overview, Quotes, Covers, KYC & documents, Policy, Endorsements, Payout, Timeline) with
  the next step on top.
- **Insurers**: the list with add-ons offered, contacts, quotes, policies, win rate, days to issue
  and (Manager) payout %; **KYC checklist** per buyer type; **Covers & terms**.
- **Renewals**: own-damage covers ending within the window (60 days), late ones, renewed and lost.
  Contacted, quote sent, renewed (rolls the OD end a year on) or lost with a reason; follow-ups.
- **Reports**: register, insurer performance, policies issued, not insured before delivery, renewals,
  team work, and (Manager only) payout.
- **My Performance**: taken, quotes shared, policies issued and premium, own policies checked,
  dealer-insured %, add-on take-up, booking to policy days, renewals won; Manager sees each person.

## Backend

Migrations `202612150002`–`0007` (`backend/db/migrations`): masters and tables, the repair of wrong
vehicle links on insurance and RTO cases, the booking trigger, reads, work, and reports/renewals/
performance/booking card plus patches (old operations desk blocked for Insurance with
`USE_INSURANCE_DESK`; own policy counted as done in the shared readers; RTO/Delivery list rows carry
`insured`). New tables are reached only through the RPCs. Conflicts are `PT409`.

## Demo data

`scripts/sql/seed-demo-insurance.sql` (undo: `scripts/sql/unseed-demo-insurance.sql`, run it before
the Finance unseed). The Insurance Manager covers Bengaluru Demo and Whitefield; insurers get
payout %, contacts and add-ons; issued policies get premium splits, covers and payouts; open cases
spread over every stage (quotes from two or three insurers, proposals, own policies, rejected KYC);
17 renewals are due, late, renewed or lost.

## Tests

- `npm run test:insurance:sql`: the whole flow and the refusals as the demo users, rolled back.
- `tests/api/insurance-contract.test.ts` (in `npm run test:api`): owner decisions and wiring.
- `npm run test:e2e:insurance`: the story on screen (booking → quotes → choice → KYC → RTO refused →
  policy → insured on the Sales card and the RTO list → payout → renewal → own policy).
- The end-to-end flows that walk a booking to delivery (`scripts/test-demo-business-flow.mjs`,
  `tests/e2e/lead-flow.spec.mjs`) insure the car through the desk first (`scripts/desk-flows.mjs`).
