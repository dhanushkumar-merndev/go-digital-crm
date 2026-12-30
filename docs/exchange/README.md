# Exchange desk: Exchange Manager and Exchange Executive

Built 2026-12-18 (owner plan). The desk values the customer's old car and takes it in as part
payment for the new one. It books and records a **30-point inspection** with the background checks
(RC, insurance, loan, challans), **prices** the car (the Manager approves a price above their limit),
**offers** it with a validity date, collects the **papers**, **takes the car in** (paying off any loan)
with the agreed price **credited to the booking**, and follows the **RC transfer** into the dealer's
name before the car goes to the used-car yard.

## Owner decisions (2026-12-16)

- **Sales can ask for a valuation from the enquiry, before booking** (My Leads row menu, Customer
  360, or the Sales Exchange page). The car comes from the enquiry's old car or is typed in; the
  enquiry records the exchange and the car. When the enquiry is booked, the case **moves onto the
  booking**. A booking marked "exchange required" with no case opens one. A cancelled booking cancels
  the open case and a reactivated booking reopens it; a lost enquiry with no booking cancels its case.
- **The agreed price is credited to the booking when the old car is taken in**: a booking payment of
  mode `EXCHANGE`, worth the agreed price less the loan the dealer pays off to the customer's bank.
  If the payoff is larger, the customer owes the shortfall. Only the Exchange desk writes that credit
  (`EXCHANGE_CREDIT_FROM_EXCHANGE_DESK`): Sales cannot void it, and cancelling a taken-in exchange
  (Manager only) reverses it.
- **Until the car is taken in, Delivery counts the accepted exchange as expected** (`exchange_pending`
  in the payment check, like a bank DO), and **Delivered is refused until the old car is in**
  (`DELIVERY_NEEDS_EXCHANGE_CAR`). The Delivery case shows "Exchange car to come".
- **Price approval:** the Executive proposes a price. Up to the Manager's limit (Settings, ₹3,00,000
  by default) it can be offered at once; above it, the **Exchange Manager approves** (at the same or a
  changed price) or sends it back with a note. The Executive can never offer more than the approved
  price (`EXCHANGE_OFFER_NEEDS_APPROVAL`).
- **The desk follows the car until ownership is transferred:** pickup papers, loan payoff, RC transfer
  filed at the RTO, RC in the dealer's name (new RC uploaded), then Completed and sent to the used-car
  yard. Resale stock is not part of this pass.
- People rules are the same as Finance, Insurance, RTO and Delivery. The **Executive** works their
  branches' queue, opens on **My cases**, **Takes** unassigned cases and works only their own. Only the
  **Manager** assigns, approves prices above the limit, cancels after pickup, reopens and edits
  settings.
- The **Sales Consultant** sees the Exchange card (booking sheet, Customer 360 → Operations): stage,
  the offer, the agreed price, the credit and the RC transfer. They record the customer's answer
  (Accepted or Declined with a reason) and are told when the offer is ready, the price was approved
  and the car is taken in. The desk's internal valuation (market value, refurbishment) is not shown
  to Sales.
- **The old car is a payment, not a lower price** (2026-12-30). On the quotation it is a line of type
  `EXCHANGE`: the on-road price and the booking's value leave it out, and "Customer pays" shows the
  price less the old car. It is not a discount, so it never asks for approval. A booking with such a
  line always opens the exchange case, because only this desk can credit the car.
- **Exchange module switched off:** there is no desk to check or credit the car, so its value lowers the
  price and counts as a discount that needs approval above the limit. If the desk later takes that
  car in, the amount already off the price is not credited again.
- The **quotation's Exchange Value** is filled from the agreed price, or the current offer before the
  customer accepts, until the consultant types their own figure.
- The old generic exchange desk and the old Sales request screen are retired (`USE_EXCHANGE_DESK`).

## The flow

| #   | Who               | What                                                                                                                                                                                                                                                                                                                                                                               | Status               |
| --- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| 1   | Sales             | **Ask for valuation** from the enquiry: registration, make, model, year, km, owners, colour, expected price. Or the booking opens the case.                                                                                                                                                                                                                                        | Requested            |
| 2   | Exchange          | Take the case (or the Manager assigns, one or many).                                                                                                                                                                                                                                                                                                                               | Requested            |
| 3   | Exchange          | **Book the inspection**: date, time, at the showroom or the customer's place (with the address). Move it if needed.                                                                                                                                                                                                                                                                | Inspection scheduled |
| 4   | Exchange          | **Inspect**: 30 points (body, glass, tyres, interior, AC, electricals, engine, gearbox, suspension, brakes, accident, flood, odometer, service history, keys), each Good / Average / Poor / N.A. with a note; photos; the car's details; RC matches, insurance (type, valid till, claims), on loan (bank, outstanding), pending challans; overall condition. A draft can be saved. | Inspection scheduled |
| 5   | Exchange          | **Price**: market value, refurbishment, our price, against what the customer expects.                                                                                                                                                                                                                                                                                              | Evaluated            |
| 6   | Manager           | Above the limit: **Approve** (optionally at another price) or **Send back** with a note.                                                                                                                                                                                                                                                                                           | Evaluated            |
| 7   | Exchange          | **Offer**: price, valid till (settings: 7 days), how the customer was told (recorded by hand). **Revise** it, or lower it after a re-check.                                                                                                                                                                                                                                        | Offered              |
| 8   | Sales or Exchange | The customer's answer: **Accepted**, or **Declined** with a reason. An expired offer cannot be accepted (`EXCHANGE_OFFER_EXPIRED`); offer again.                                                                                                                                                                                                                                   | Accepted / Rejected  |
| 9   | Exchange          | **Papers** at pickup: original RC, both keys, owner ID and address, PAN, Form 29 (x2), Form 30, signed sale note, insurance copy; PUC and service book if available. For the transfer: Form 28 when asked; Form 35 and the bank NOC when on a loan.                                                                                                                                | Accepted             |
| 10  | Exchange          | **Car taken in** (needs a booking and the pickup papers): km now (not below the inspection), the car in the condition inspected, the loan payoff (amount, bank, date). The credit is posted to the booking and Delivery is told.                                                                                                                                                   | Taken in             |
| 11  | Exchange          | **RC transfer**: filed at the RTO (date, office; needs the transfer papers), then transferred (date, new RC uploaded). The car goes to the used-car yard.                                                                                                                                                                                                                          | Completed            |

Cancel needs a reason. After the car is taken in, only the Manager cancels, and the credit is
reversed. Cancelled and declined cases are reopened by the Manager.

## Pages (both roles)

| Page               | What it gives                                                                                                                                                                                                                                                                                                                                   |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dashboard          | Open, not taken, inspections today, to price, waiting approval, offers out (expiring), to take in, RC transfers pending (papers missing), conversion, gap to ask. Needs action now, inspections today and tomorrow, exchange funnel, old cars by make, offers and acceptances by week. Manager: team load.                                      |
| Exchange Requests  | Tabs My cases, Not taken, Needs action, To inspect, To price, Approval, Offered, Accepted, Taken in, Completed, Closed, All, with counts. Search case, registration, customer, phone, booking; filters branch, make, person, dates, sort; bulk assign. Case sheet: Overview, Inspection, Price & offer, Pickup & papers, RC transfer, Timeline. |
| Evaluations        | The inspection calendar for the week by person, still to book, inspected lately with the price.                                                                                                                                                                                                                                                 |
| Accepted Exchanges | Accepted and taken-in cars: papers, loan payoff, credit, RC transfer.                                                                                                                                                                                                                                                                           |
| Reports            | Exchange register, Open exchanges, Offers and conversion, RC transfers, Loan payoffs, Price approvals (Manager).                                                                                                                                                                                                                                |
| My Performance     | Inspections, offers, accepted %, days from request to offer and from accepted to transfer; daily chart. The Manager also gets Each person and the Exchange settings (approval limit, offer validity, inspection points on or off).                                                                                                              |

Sales Consultant: **Exchange** is "my exchange requests" with the offers and Accept / Decline.

## Code

- Migrations `backend/db/migrations/202612180001…0005` (foundation, booking and lead sync, reads, work, reports and links).
- Web: `src/features/exchange/` (`exchange-desk.tsx` maps the pages); `ExchangeRequestDialog` on My Leads and Customer 360; `ExchangeStatusCard` on the booking sheet and Customer 360; the quotation prefill in `src/features/sales/quotation-create-view.tsx`.
- Tests: `npm run test:exchange:sql` (`tests/sql/exchange-flows.sql`, every flow as demo users, rolled
  back) and `npm run test:e2e:exchange` (`tests/e2e/exchange-flow.spec.mjs`: My Leads → valuation →
  take → inspection on a car with a loan → price above the limit → Manager approves lower → offer →
  Sales records accepted → quotation prefilled → booking takes the case → papers → taken in with the
  loan payoff and the credit → RC transfer → Completed, as Sales, Exchange Executive and Exchange
  Manager; cleans up after itself). `tests/api/exchange-contract.test.ts` keeps the owner decisions
  and wiring in place.
- Demo data: `scripts/sql/seed-demo-exchange.sql`, undo with `scripts/sql/unseed-demo-exchange.sql`.

## Not in this pass

Used-car resale stock (refurbishment jobs, selling or auction, profit per car). Paid lookups (Vahan RC
check, challans, loan status, price guides); the desk enters them by hand. Automatic WhatsApp or SMS
of the offer; the desk records "customer told" by hand.
