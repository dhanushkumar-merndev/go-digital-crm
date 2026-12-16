# Delivery desk: Delivery Manager and Delivery Executive

Built 2026-12-17 (owner plan). The desk hands every sold car to its customer. It shows what is still
holding each car back (car, loan, insurance, number, payment, accessories), runs the **PDI**, the
**preparation** and **documents** checklists, books a **slot in a delivery bay**, and records the
**handover** with a **gate pass** for security.

## Owner decisions (2026-12-16)

- A case opens for **every booking** (trigger on bookings; older bookings were back-filled). The desk
  sees what is pending from the day the car is booked. A cancelled booking cancels its open case; a
  reactivated booking reopens the same case.
- **Payment is a hard gate.** The car cannot be marked Ready or Delivered (`DELIVERY_NEEDS_PAYMENT`)
  until the balance is covered by the customer's payments plus a bank DO still to be disbursed.
  Only the **Delivery Manager** can allow a car through without full payment, with a reason. It is
  audited, shown on the case and the dashboard, and has its own report (Manager only).
- **The Delivery desk records the PDI** and names the technician who checked the car. An open
  defect blocks Ready; a fixed one needs a note on what was done. Only the Manager reopens a
  passed PDI.
- **Delivery bays and time slots.** Each showroom has its bays; slot length, working hours and how
  far ahead a slot can be booked are settings. One car per bay at a time (`DELIVERY_SLOT_TAKEN`).
  A slot can be booked any time after booking, but stays tentative until the car is Ready.
- People rules are the same as Finance, Insurance and RTO. The **Executive** works their branches'
  queue, opens on **My cases**, **Takes** unassigned cases and works only their own. Only the
  **Manager** assigns, allows payment, reopens a PDI or a cancelled case, and edits bays and settings.
- The booking's **Sales Consultant** sees the Delivery card (booking sheet, Customer 360 →
  Operations): status, promised date, slot, what is still blocking, the gate pass. They are told
  when the car is ready, the slot is booked or moved, and when it is delivered.
- **Only the Delivery desk** makes a car Ready for delivery or Delivered. Inventory cannot set
  those car statuses by hand (`USE_DELIVERY_DESK`), and the booking follows the car, so nobody can
  skip the gates or the gate pass.
- The old generic delivery desk, its five-line checklist and PDI dialog are retired
  (`USE_DELIVERY_DESK`). Cars delivered before keep their old checklist as history.

## The flow

| #   | Who      | What                                                                                                                                                       | Status    |
| --- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| 1   | Sales    | Booking saved. A case opens with the promised date from the booking.                                                                                       | Waiting   |
| 2   | Delivery | Take the case (or the Manager assigns, one or many).                                                                                                       | Waiting   |
| 3   | —        | Inventory allocates a car. The preparation and documents checklists are added.                                                                             | Preparing |
| 4   | Delivery | **PDI**: 21 points (exterior, interior, mechanical, electrical, tyres). Defects noted, fixed, then passed in the technician's name.                        | Preparing |
| 5   | Delivery | **Preparation**: yard, wash, interior, fuel, plates or TR sticker, tool kit. **Documents**: invoice, policy, RC/TR, Form 22, warranty book.                | Preparing |
| 6   | —        | Readiness, in this order: car, loan cleared, insured, number or valid TR, payment, accessories fitted, PDI, preparation, documents.                        | Preparing |
| 7   | Manager  | If the money is short and the dealership agrees: **Allow without full payment**, with a reason.                                                            | Preparing |
| 8   | Delivery | **Mark ready** once every line is green. Refused with the first red line's code. **Take back from ready** if something changes.                            | Ready     |
| 9   | Delivery | **Slot**: pick a free bay and time; move or cancel it (history kept); record that the customer was told, and how (by hand, never as sent).                 | Ready     |
| 10  | Delivery | **Handover**: odometer, fuel, keys, walk-around, documents handed, at least one photo, the signed acknowledgement. Gate pass `GP-<branch>-<yyyymm>-<nnn>`. | Delivered |
| 11  | —        | The car leaves stock, the booking is Delivered, Sales and Customer Care are told, the customer's timeline shows it.                                        | Delivered |

Cancel needs a reason; a cancelled case is reopened only by the Manager, with a reason, and never
while its booking is cancelled. Optional checklist lines (accessories checked on the car, accessories
invoice) never hold the car back.

## Pages (both roles)

| Page           | What it gives                                                                                                                                                                                                                                                                                                                                         |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dashboard      | Not taken, today, tomorrow, ready, waiting, past the promised date, delivered this month, on time, days booking → delivery. Blocked by each department, needs action now, readiness funnel, deliveries per day. Manager: team load, payment overrides, feedback.                                                                                      |
| Deliveries     | Tabs My cases, Not taken, Needs action, Waiting, Preparing, Ready, Slot booked, Today, Delivered, Closed, All, with counts. Search booking, customer, phone, chassis, number, gate pass; filters branch, bay, person, dates, blocker; bulk assign. Case sheet: Overview (readiness, payment), PDI, Preparation & documents, Slot, Handover, Timeline. |
| Planner        | Day and week by bay; book a not-slotted car into a free slot; Bays & settings (Manager edits, Executive views).                                                                                                                                                                                                                                       |
| Feedback       | Delivered cars and their feedback; the Executive sees the cars they delivered.                                                                                                                                                                                                                                                                        |
| Reports        | Delivery register (with gate pass), Pending deliveries with blockers, Delayed against the promised date, Bay use, Feedback, Payment overrides (Manager).                                                                                                                                                                                              |
| My Performance | Open now, delivered, on time, days booking → delivery and ready → delivery, PDIs passed, marked ready, slots moved, customer rating; the Manager can view each person.                                                                                                                                                                                |

Old links (`pending-checklist`, `ready-for-delivery`, `delivered`, `delivery-photos`) open the matching
Deliveries tab.

## Code

- Migrations `backend/db/migrations/202612170001…0006` (foundation, booking sync, reads, work, reports and links, Ready and Delivered only from the desk).
- Web: `src/features/delivery/` (`delivery-desk.tsx` maps the pages); `DeliveryStatusCard` on the booking sheet and Customer 360.
- Tests: `npm run test:delivery:sql` (`tests/sql/delivery-flows.sql`, every flow as demo users, rolled
  back) and `npm run test:e2e:delivery` (`tests/e2e/delivery-flow.spec.mjs`, booking → take → PDI with a
  defect → checklists → payment override → ready → slot → handover on screen, as Delivery Executive,
  Delivery Manager and Sales; cleans up after itself). `tests/api/delivery-contract.test.ts` keeps the
  owner decisions and wiring in place.
- Demo data: `scripts/sql/seed-demo-delivery.sql`, undo with `scripts/sql/unseed-demo-delivery.sql`.
- Scripts that deliver a car go through the desk: `deliverBooking` in `scripts/desk-flows.mjs`.

## Not in this pass

Automatic WhatsApp or SMS to the customer (slot reminders, the delivery photo); the desk records
"customer told" by hand. Customer Care follow-up calls after delivery (Customer Relationship pass).
Exchange car pickup papers, Forms 29/30 (Exchange pass); Delivery only shows "exchange car to collect".
