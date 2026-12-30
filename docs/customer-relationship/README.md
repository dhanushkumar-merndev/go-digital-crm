# Customer Relationship desk: Customer Relationship Manager and Executive

Built 2026-12-19 (owner plan). The desk looks after the customer once the car is delivered. It makes
the **follow-up calls** on day 1, 7 and 30 with a 1–10 score, sends the **feedback link** and the
**Google review** request, works **complaints and queries** with the department they are about, and
makes the **life-of-car calls**: birthday, wedding anniversary, car anniversary, first free service
and insurance renewal. Roles: `customer-care` (key `customer_relationship_manager`, shown as Customer
Relationship Manager) and `customer-relationship-executive`.

## Owner decisions (2026-12-16)

- **Calls after delivery on day 1, day 7 and day 30**, made automatically when Delivery marks the car
  delivered (once per delivery and call type). Each call has its questions (Settings) and an overall
  score from 1 to 10. **A score of 6 or less, or a "not satisfied" answer, opens a complaint** linked
  to the call; the desk can also open one by hand from any call.
- **Not reachable / switched off:** call again on a chosen day; after the last try (3 by default) the
  call is marked **Could not reach**. Asked to call back keeps it open until that day.
- **Complaints go to the department they are about** (Sales, Finance, Insurance, RTO, Delivery,
  Exchange). A department chosen on the call form or on **Log a complaint** gets it as soon as the form
  is saved; with **Decide later**, or when that department has no manager in the branch, the case stays
  with the desk until **Send to department**. That department's manager is notified, opens the complaint from the notification or
  Customer 360, **replies and marks it done from their side**; they can change nothing else. The case
  comes back to the desk, which calls the customer.
- **Resolved needs the resolution and whether the customer is satisfied.** Close follows. Only the
  Manager closes without the customer's confirmation, with a reason. A closed case can be reopened.
- **Root cause on every complaint** (owner, 2026-12-16): resolving a complaint, or the Manager closing
  one without the customer, needs its root cause (process not followed, communication gap, delay by a
  department, vehicle defect, documentation error, staff behaviour, pricing or billing, customer
  expectation, other) and optionally what changes so it does not happen again. The dashboard charts
  "Why complaints happen" and the complaints report carries both. Reopening clears them.
- **NPS** (owner, 2026-12-16): from the 1–10 score on the calls after delivery, % scoring 9–10 less %
  scoring 0–6. On the dashboard (this month vs last, promoters / passives / detractors, by showroom and
  Sales Consultant), each person's performance and the CSI report.
- **Deadlines by priority** (Urgent 4 h, High 24 h, Normal 48 h, Low 72 h; Settings). Past the
  deadline the Customer Relationship Manager is told. Past **twice** the deadline an `escalations` row
  goes to the branch Sales Manager (once); their answer lands on the case timeline. Cases already
  past their deadline when the desk was switched on were marked, not escalated.
- **Customer Relationship owns the feedback link and the Google review.** The link is made from the
  call (WhatsApp, SMS, email or shared by hand; the CRM records it, the desk sends it). The public
  five-step form is unchanged: a rating of 3 or less opens a complaint, the Google link is offered for
  every rating (no review gating). **Delivery's Feedback page is view-only.**
- **Life-of-car calls** (each can be turned off in Settings): birthday and wedding anniversary from the
  customer's details, the car's delivery anniversary, the first free service N days after delivery
  (no workshop link: it is a reminder call), and insurance renewals from the Insurance desk due in 30
  days (Insurance still owns the renewal). Made by the worker, once a year each.
- People rules are the same as the other desks. The **Executive** works their branches' queue, opens
  on **My calls / My cases**, **Takes** unassigned work and works only their own. Only the **Manager**
  assigns, closes without confirmation, reopens calls and edits Settings.
- The **Sales Consultant** sees the customer's calls, scores and complaints on Customer 360 → Operations
  (read only).
- The old generic customer-care screens and RPC paths are retired (`USE_CUSTOMER_RELATIONSHIP_DESK`).
  Complaints still write their row in `complaints`, so the Business Owner and Sales readers keep working.

## The flow

| #   | Who                | What                                                                                                                          | Status          |
| --- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------- | --------------- |
| 1   | Delivery           | Car delivered: the day 1, 7 and 30 calls appear, not taken, in the delivery branch.                                           | Due             |
| 2   | Executive          | Take the call (or the Manager assigns). Call the customer; send the feedback link.                                            | Due             |
| 3   | Executive          | Spoke: answer the questions, give the score, remarks. Low score or unhappy: the complaint opens (department, category, text). | Done            |
| 4   | Executive          | Department chosen while saving: already sent. Else **Send to department** with a note.                                        | With department |
| 5   | Department manager | Reply, **done from our side**.                                                                                                | In progress     |
| 6   | Executive          | Call the customer back; **Resolve** with the resolution and the customer's confirmation.                                      | Resolved        |
| 7   | Executive          | **Close**.                                                                                                                    | Closed          |
| –   | Worker             | Past the deadline: Manager told. Past twice: Sales Manager escalation.                                                        | (flag)          |

## Pages (both roles)

| Page               | What it gives                                                                                                                                                                                                                                                                                                                |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dashboard          | Calls due today, overdue, complaints open, past deadline, with departments, resolved this week, CSI (average score this month), feedback received %, sent to Google, could not reach. Needs action now; complaints by department, score by week, call outcomes. Manager: team load and CSI by showroom and Sales Consultant. |
| Follow-up Calls    | Tabs My calls, Not taken, Today, Overdue, Day 1, Day 7, Day 30, Birthdays & anniversaries, Service due, Insurance renewal, Done, All, with counts. Call sheet: script and questions, outcome, score, feedback link, complaint; customer and car; timeline. Bulk assign (Manager).                                            |
| Customer Cases     | Tabs My cases, Not taken, Needs action, Past deadline, With department, Open, Resolved, Closed, All. Log a complaint or query. Case sheet: Overview, Department, Calls & feedback, Timeline; take, assign, send to department, resolve, close, reopen, note, follow-up, priority.                                            |
| Feedback & Reviews | Received, Awaiting reply, Low ratings, Sent to Google, All, and the email review invitations.                                                                                                                                                                                                                                |
| Reports            | Customer satisfaction (CSI), Follow-up calls, Complaints & queries, Feedback & reviews, Birthday/service/renewal calls; Team (Manager).                                                                                                                                                                                      |
| My Performance     | Calls made, reach %, average score, complaints resolved, on time %, hours to resolve; work by day. Manager: Each person and Customer Relationship settings (call days, questions, low score, tries, deadlines, first service days, renewal days, which life-of-car calls are on).                                            |

`complaints-escalations` redirects to Customer Cases `?view=PAST_DEADLINE`; `reviews` to Feedback
`?view=REVIEWS`. Department managers open a complaint through `?complaint=<id>` on any page (the
notification link), which shows the reply sheet.

## Code

- Migrations `backend/db/migrations/202612190001…0005` (foundation and settings, calls and the
  delivery trigger, reads, work, reports and patches).
- Worker: `backend/crates/crm-worker/src/tasks/minute.rs` steps `care_calls` (every 30 minutes) and
  `care_deadlines` (every 15 minutes); `push.rs` opens `customer_care_case` and `care_call`.
- Web: `src/features/customer-relationship/` (`customer-relationship-desk.tsx` maps the pages;
  `complaint-reply-host.tsx` in the shell; `care-status-card.tsx` on Customer 360).
- Tests: `npm run test:care:sql` (`tests/sql/customer-relationship-flows.sql`, every flow as demo
  users, rolled back) and `npm run test:e2e:care` (`tests/e2e/customer-relationship-flow.spec.mjs`: a
  stand-in delivery → day 30 call taken, feedback link shared by hand, low score → complaint → sent to
  Finance → Finance Manager replies from the notification link → resolved with the customer → closed;
  a birthday call; a complaint past twice its deadline on the Sales Manager's Escalations; the
  Manager's Each person, settings and reports; cleans up after itself).
  `tests/api/customer-relationship-contract.test.ts` keeps the owner decisions and wiring in place.
- Demo data: `scripts/sql/seed-demo-customer-relationship.sql`, undo with
  `scripts/sql/unseed-demo-customer-relationship.sql`.

## Not in this pass

A workshop or service system (job cards, service history); the first service is a reminder call.
Automatic WhatsApp greetings on birthdays (the desk calls; Marketing's birthday drip is unchanged).
Social-media complaint intake and a customer-facing complaint portal.
