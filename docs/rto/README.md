# RTO desk: RTO Manager and RTO Executive

Built 2026-12-16 (owner plan). The desk registers every car the dealership sells: the papers, road
tax and fees, the application on **Vahan**, queries from the RTO, a **temporary registration** when
needed, the **number**, the **HSRP number plate** and the **RC card**.

## Owner decisions (2026-12-16)

- A case opens for **every booking** (trigger on bookings; bookings without a case were back-filled).
  Papers are collected early. The application goes on Vahan only once the car is **allocated**,
  **insured**, the papers are in, road tax is paid and an RTO office is chosen.
- **Delivery waits for RTO.** Delivery cannot mark a car Delivered until it has a **registration
  number or a valid temporary registration** (`DELIVERY_NEEDS_REGISTRATION`). The plate and RC card
  may follow after delivery.
- **Collected vs paid** (the quotation's RTO line against tax and fees actually paid) is for the
  **RTO Manager only**. The executive never receives it from the database.
- People rules are the same as Finance and Insurance. The **Executive** works their branches' queue,
  opens on **My cases**, **Takes** unassigned cases and works only their own. Only the **Manager**
  assigns, corrects a number, edits offices, the checklist and the fee rates.
- The booking's **Sales Consultant** sees the RTO status (booking sheet, Customer 360 → Operations)
  and can **upload** missing papers. They are told when a paper is rejected, the number is allotted
  and the RC card is ready.
- The old generic RTO desk is closed (`USE_RTO_DESK`).

## The flow

| #   | Who         | What                                                                                                                                                           | Status       |
| --- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| 1   | Sales       | Booking saved. A case opens with the quotation's RTO amount, the branch's office and a checklist.                                                              | Documents    |
| 2   | RTO         | Take the case (or the Manager assigns). Fix the registration type, buyer, office, choice number.                                                               | Documents    |
| 3   | RTO / Sales | Papers: Form 20/21/22, invoice, ID/PAN or Form 60, address proof, photo; Form 34 on a loan; company or BH papers. Insurance is ticked from the Insurance desk. | Documents    |
| 4   | RTO         | Tax & fees: estimate from the office's rates, then record what Vahan charged with the receipt.                                                                 | Documents    |
| 5   | RTO         | **Apply on Vahan** with the application number. Refused until allocated, insured, papers, tax, office.                                                         | On Vahan     |
| 6   | RTO         | The RTO raises a query → fix → **Resubmit** (count kept).                                                                                                      | Query raised |
| 7   | RTO         | **Temporary registration** (number, valid till). Clears delivery while valid.                                                                                  | Temporary    |
| 8   | RTO         | **Number allotted** (format checked, unique). Sales, Delivery and Customer 360 see it.                                                                         | Registered   |
| 9   | RTO         | Plate ordered → received → fitted (photo) → fitment uploaded on Vahan.                                                                                         | Registered   |
| 10  | RTO         | RC card posted by the RTO → received at showroom → handed to the customer (or posted to them).                                                                 | Registered   |
| 11  | —           | Fitment uploaded and RC handed over (or sent direct) → **Completed**. A temporary-only case completes when the TR is handed over.                              | Completed    |

Cancel needs a reason; a registered case is cancelled only by the Manager.

## Pages (both roles)

| Page           | What it gives                                                                                                                                                                                                                                                 |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dashboard      | Open, not taken, papers to collect, ready to submit, on Vahan (late), due before delivery, registered, plates to fit, RC to hand over, TR expiring. Needs action list, funnel, daily line, registrations by office; Manager: team load and collected vs paid. |
| RTO Cases      | Tabs My cases … All with counts; search case, booking, customer, phone, chassis, number, application no.; filters; bulk assign; the case sheet (Overview, Documents, Tax & fees, Vahan, Plate & RC, Timeline).                                                |
| Plates & RC    | Batch work: plates to order / receive / fit, fitment to upload, RC to receive / hand over.                                                                                                                                                                    |
| RTO Offices    | Offices and the branches they serve, the document checklist, tax and fee rates, settings.                                                                                                                                                                     |
| Reports        | RTO register, Pending registrations, Tax and fees paid, Plates and RC pending, Temporary registrations, RTO team work, Collected vs paid (Manager).                                                                                                           |
| My Performance | Applied, numbers allotted, queries, days booking→number and on Vahan, plates fitted, RC handed; the Manager can view each person.                                                                                                                             |

## Code

- Migrations `backend/db/migrations/202612160001…0005` (foundation, booking sync, reads, work, reports and links).
- Web: `src/features/rto/` (`rto-desk.tsx` maps the pages); `RtoStatusCard` on the booking sheet and Customer 360.
- Tests: `npm run test:rto:sql` (`tests/sql/rto-flows.sql`, every flow as demo users, rolled back) and
  `npm run test:e2e:rto` (`tests/e2e/rto-flow.spec.mjs`, booking → Vahan → query → number → plate and RC
  on screen, as Sales, RTO Executive, RTO Manager and Delivery; cleans up after itself).
- Demo data: `scripts/sql/seed-demo-rto.sql`, undo with `scripts/sql/unseed-demo-rto.sql`.
- Scripts that deliver a car register it first: `registerBooking` in `scripts/desk-flows.mjs`.

## Not in this pass

Live Vahan/Parivahan API (applications and numbers are recorded by hand), used-car ownership transfer
(Forms 29/30), commercial vehicles, choice-number auction automation.
