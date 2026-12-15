# Finance desk: Finance Manager and Finance Executive

Built 2026-12-14 (owner plan). The desk follows a car loan from the booking to the money: Sales
books a car with **Finance required**, the Finance desk collects documents, applies to one or more
lenders, takes the approved offer, receives the bank's **DO (Delivery Order)**, records the
disbursement, and the Finance Manager records the dealer's **payout** from the lender.

## Owner decisions (2026-12-14)

- The **Finance Executive** sees the queue of the branches the Client Admin gave them (one, some or
  all), opens on **My cases**, can **Take** an unassigned case and works only their own cases.
- Only the **Finance Manager** assigns, reassigns, edits lenders and the document checklist, and
  sees the Activity Log.
- Finance is **cleared for Delivery when the DO is received** (or when no loan is needed, or once
  disbursed). Delivery reads this flag; the hard delivery gate comes with the Delivery desk pass.
- **Payout** (the commission the lender pays the dealer) is **Finance Manager only**: the executive
  never receives payout figures from the database.
- The booking's **Sales Consultant can upload** loan documents and see the finance status; only
  Finance changes the case.

## The flow

| #   | Who                 | What                                                                                                                                                                                                                                                                            | Case status                 |
| --- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| 1   | Sales Consultant    | Books a car with Finance required. A case opens on its own and the branch Finance desk is notified.                                                                                                                                                                             | Documents pending           |
| 2   | Executive / Manager | Executive **Takes** the case from _Not taken_, or the Manager **Assigns** it (one or many at once).                                                                                                                                                                             | Documents pending           |
| 3   | Finance             | **Loan** tab: loan amount, down payment, tenure, rate (EMI is worked out), processing fee; eligibility (CIBIL, income, existing EMIs, FOIR warning above 50 %); applicant type; co-applicant.                                                                                   | —                           |
| 4   | Finance / Sales     | **Documents** tab: the checklist for the applicant type. Each item: upload, _seen in person_, verify, or reject with a reason. Sales can upload from the booking or Customer 360. **Ask the customer** sends the missing list (connected WhatsApp, or copy and _Mark as sent_). | —                           |
| 5   | Finance             | **Lenders** tab: apply to one or more lenders (pick a scheme), with application number. Allowed only when the required documents are verified.                                                                                                                                  | Application submitted       |
| 6   | Finance             | A lender asks for something: **Query raised** with what they asked; answer it when done.                                                                                                                                                                                        | Under review ⇄ Query raised |
| 7   | Finance             | Lender decides: **Approve** (sanctioned amount, rate, tenure, EMI) or **Reject** (reason). Approved offers can be compared and shared with the customer.                                                                                                                        | —                           |
| 8   | Finance             | **Choose** the approved offer.                                                                                                                                                                                                                                                  | Approved                    |
| 9   | Finance             | **DO received**: number, amount, date, file. The bank is recorded as hypothecation (for RTO). **Finance is cleared for delivery.**                                                                                                                                              | DO received                 |
| 10  | Finance             | **Disbursed**: amount, date, UTR. A _Finance disbursement_ payment is posted to the booking (up to what is still due), so its balance updates.                                                                                                                                  | Disbursed                   |
| 11  | Manager             | **Payout**: % from the lender, expected, received, date, reference.                                                                                                                                                                                                             | —                           |
| —   | Finance             | Close as **Rejected** (every lender said no, customer went cash) or **Cancelled**, always with a reason.                                                                                                                                                                        | Rejected / Cancelled        |

The booking also drives the case: cancelling the booking cancels an open case; switching finance off
cancels a case not yet approved (an approved one notifies the Manager); switching it back on reopens
the same case.

**Who is told:** the Finance desk on a new case and on a Sales upload; the assignee on assignment;
the Sales Consultant on a lender query, approval, DO, disbursement, closure and a rejected
document. Notifications open the case (finance roles) or the lead (Sales).

## Pages

| Page           | Manager | Executive | What it shows                                                                                                                                                                                                                                                                                                                 |
| -------------- | ------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dashboard      | ✓       | ✓         | KPIs (open, documents pending, with lenders, queries, awaiting disbursal, disbursed this month), **Needs action now** (queries, rejected documents, delivery within 7 days and not cleared, follow-ups due), finance funnel, daily trend, status donut, lender bar. Manager also: team load, finance penetration, payout due. |
| Finance Cases  | ✓       | ✓         | Tabs: My cases, Not taken, Needs action, Documents, With lender, Approved / DO, Disbursed, Closed, All. Search (booking, customer, phone, application, DO), branch, lender, assignee, dates. Row opens the case sheet: Overview · Loan · Documents · Lenders · DO & payout · Timeline. Manager: bulk assign, export.          |
| Lenders        | edit    | view      | Lenders (bank / NBFC / captive, branches, contact, payout % for the Manager, schemes) and the **Document checklist** per applicant type.                                                                                                                                                                                      |
| Reports        | ✓       | ✓         | Case register, lender performance, disbursements, pending documents, team work, and **Payout** (Manager). CSV / XLSX / PDF through the report worker, limited to the user's branches.                                                                                                                                         |
| My Performance | ✓       | ✓         | Own cases handled, submitted, approved, disbursed (count and ₹), approval rate, days to disbursal. Manager also sees **Each person**.                                                                                                                                                                                         |
| Activity Log   | ✓       | —         | Every Finance action from the audit trail, by area, person and date.                                                                                                                                                                                                                                                          |

Sales side: the booking's payment sheet and Customer 360 → Operations show a **Finance card**
(stage, cleared or not, lender, loan, EMI, DO, open query, documents with **Upload**).

Old slugs `pending-documents`, `applications`, `disbursement` redirect to their tab.

## Database

Migrations `backend/db/migrations/202612140001…0009`:

- `0001` lenders, payouts (manager only), schemes, document types (default checklists), checklist
  documents, applications, case columns and statuses, helpers (`is_finance_lead`,
  `booking_finance_cleared`, `notify_finance`).
- `0002` booking trigger (open / cancel / reopen) and back-fill.
- `0003` reads: case page, detail (payout only for the Manager), dashboard, lenders, assignees.
- `0004` work: take / assign / release, loan, documents, applications, choose, DO, disbursement →
  booking payment, payout, close, customer messages, lenders, schemes, checklist.
- `0005` performance, activity log, report rows, booking card, Sales upload rule; the old operations
  desk refuses Finance cases (`USE_FINANCE_DESK`).
- `0006`–`0009` fixes: open counts in branch scope, application edit, branch on the booking card,
  the _chosen_ flag never null.

Every write checks permission and branch, refuses a stale version with `PT409`, is idempotent where
money moves (`request_id`), is audited and written to the case timeline; customer-facing steps also
reach the Customer 360 timeline. Finance tables have no direct grants: everything goes through RPCs.

Web: `src/features/finance/` (api + zod schemas, cases workspace, case sheet and tabs, dashboard,
lenders, performance, activity log, status card). Routing in `src/app/[role]/[[...slug]]/page.tsx`
(`FinanceDesk`), menus in `src/config/navigation/index.ts`.

## Demo data and tests

- `scripts/sql/seed-demo-finance.sql` fills "Go Digital Demo Motors (Test Only)": loan figures,
  checklists, five lender queries, four DOs, payouts on disbursed cases, schemes and payout %,
  delivery dates spread over the coming weeks, cases split between the Manager and Executive with
  four left unassigned, and the Finance Manager on two showrooms (Bengaluru Demo + Whitefield).
  `scripts/sql/seed-demo-finance-history.sql` (run after it) brings the work up to date: open and
  rejected cases went to lenders in the last weeks, the latest 70 disbursals fall in the last six
  weeks, and each case gets the timeline the desk writes (taken, sent, query and answer,
  approved/rejected, offer chosen, DO, disbursed), so the Dashboard, My Performance and Each person
  show this month. The Activity Log reads the audit trail, which cannot be backdated, so it lists
  only real actions. `scripts/sql/unseed-demo-finance.sql` undoes both scripts from their snapshots.
- `npm run test:finance:sql`: every flow as the real demo users, rolled back (74 checks).
- `npm run test:e2e:finance`: the same journey on screen (see [TEST-PLAN.md](TEST-PLAN.md)).
- `tests/api/finance-contract.test.ts` (part of `npm run test:api`).

## Not in this pass

- Delivery **refusing** to hand over before finance is cleared (the flag exists; the gate comes with
  the Delivery desk).
- Sending applications to banks' own systems: there are no bank APIs, so applications are recorded
  by hand.
- Browser uploads locally still need the `gdm-dev` bucket CORS to allow `localhost:3200`.
