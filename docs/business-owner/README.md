# Business Owner

The owner sees the whole dealership as pictures first; a list is one click behind every picture. They change
nothing in leads, bookings, stock or cases: `app_private.owner_default_permissions()` is view only, plus
approvals, company papers, support visits and Client Admins. A trigger keeps the role that way.

Every page keeps the same dates and showroom (`owner-view-store`), compares with the same days before, works
on a phone, and saves any chart as a picture. Only line, bar, donut and funnel charts; at most 6 number cards.

| Page                                                        | Answers                                                                                               | Server                                  |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | --------------------------------------- |
| Dashboard                                                   | What needs me today, bookings and retailed with value, every showroom against target, funnel, ranking | `owner-overview`, `get_owner_attention` |
| Sales Overview                                              | Where leads come from, where they drop, lost reasons, discounts                                       | `owner-sales`                           |
| Showroom Performance                                        | Side-by-side ranking, response speed, model targets                                                   | `owner-overview`                        |
| Add-on Sales                                                | Share of delivered cars with our loan, insurance, accessories, exchange                               | `get_owner_addons`                      |
| Marketing                                                   | Spend, cost of a lead and a booking (paid sources only), what became of the Meta leads                | `get_owner_marketing`                   |
| Money                                                       | Received, still to be paid and how old, loans not paid, payout                                        | `get_owner_money`                       |
| Stock                                                       | Age, slow and fast models, customers with no car                                                      | `get_owner_stock`                       |
| Bookings & Delivery                                         | Days to deliver, late cars, why each is stuck                                                         | `get_owner_deliveries`                  |
| Operations Overview                                         | Each department by stage, slowest step                                                                | `get_owner_operations`                  |
| Customers                                                   | Score, reviews, complaints, renewals                                                                  | `get_owner_customers`                   |
| People                                                      | Best, who needs help, overdue work, leave                                                             | `get_owner_people`                      |
| Approvals                                                   | Requests above the owner's limit, and the limits                                                      | `get/save_owner_limits`                 |
| Questions                                                   | "Ask why" on any chart; the manager answers from the bell                                             | `ask/answer_owner_question`             |
| Goals                                                       | Year goal per showroom, April to March, split by month                                                | `get/save_owner_goals`                  |
| My Alerts                                                   | What to be told about, and the daily picture email                                                    | `get/save_owner_alert_settings`         |
| AI Business Summary                                         | Written summary (2 Credits), Ask AI (1 Credit), call summaries                                        | function `owner-ai`                     |
| Client Admins, Company, Credits, Support, Security, Reports | Administration in plain words                                                                         | `get_owner_security`, `preview_report`  |

A click on a chart opens `get_owner_records(kind, from, to, branch, value, page)`.

Credits & Usage also shows what the plan allows and the owner's own CRM bills from Go Digital (2026-12-28).

## Rules

- **Limits** are off until the owner sets them. Above them a discount or a booking cancellation waits for the
  owner, also when a Client Admin or GM does it. The owner approves only through the request.
- **Alerts** default to the bell and phone; email and the daily email are off. `crm-worker` checks every 15
  minutes (`tasks/owner_desk.rs`) and never says the same thing twice.
- **AI** (`backend/crates/functions/src/owner_ai.rs`): the database works out every figure as the owner and
  sends plain lines with no customer in them. A sentence with a number that is not in those lines is dropped,
  and a bar stays only when its name and number stand together in one fact. A failed answer gives the Credits
  back. 30 answers an hour. The AI changes nothing.
- **Delivered** always means the real delivery date. A day starts at midnight in India.
- Not shown: profit per car (no purchase cost is recorded) and the service workshop.

## Tests

`npm run test:owner:sql` (every number against the records, one showroom, an empty dealership),
`test:owner-desk:sql` (limits, questions, goals, alerts, emails), `test:owner-ai:sql` (AI, Credits, security,
report preview), and `cargo test -p functions owner_ai`.
