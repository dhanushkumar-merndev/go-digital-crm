# Accessories desk: Accessories Manager and Accessories Executive

Built 2026-12-20 (owner plan of 2026-12-17). The desk sells and fits accessories the way a dealership's
accessories counter works. Sales picks a **pack for the model** or single items on the quotation;
the booking hands them to the desk as a **fitting job**. The desk **reserves parts** from branch
stock, **orders** what is short from **suppliers**, **fits** them with before and after photos,
and runs a **quality check** before Delivery may hand the car over. It also adds items the customer
asks for later (they raise what the customer pays) and sells over the **counter** after delivery.

## Owner decisions (2026-12-17)

- **A new Accessories Manager** (`accessories_manager`, route `/accessories-manager`) next to the
  Accessories Executive (`/accessories-executive`). The **Manager** assigns work, approves discounts
  above the limit and returns after fitting, places supplier orders, corrects stock, and edits the
  catalogue, packs, prices and settings. The **Executive** works their branches' queue, opens on
  **My jobs**, takes unassigned jobs, reserves, fits, checks, drafts orders, receives goods and
  sells over the counter.
- **Sales picks on the quotation, the desk can add more.** The quotation's Accessories line is a
  picker: a pack for the model (Essential, Premium…) or single catalogue items, at catalogue price.
  A plain "Other accessories" amount is still allowed; it is billed but not fitted by the desk.
  Booking copies the picks to the booking as `ORDERED` items (a pack expands to its items, its
  price shared across them) and opens one fitting job. Items the desk adds later
  (`source = DESK`) raise the booking's payable, so Delivery's payment check collects them.
- **Discount limit:** the Executive may sell up to the limit off MRP (Settings, 10% by default).
  Above it, the item or counter sale **waits for the Manager**. Nothing is fitted or sold until
  approved.
- **Delivery waits for the job:** the "Accessories fitted" line reads the fitting job. It is clear
  when there are no items or the job is **Done** (quality check passed); otherwise it says what the
  job waits for.
- **Returns:** an item not yet fitted is removed and its stock released. A fitted item comes back
  only with the Manager's approval, and the stock goes back (`RETURNED`).
- **Supplier orders:** the Executive drafts and sends to the Manager; only the **Manager places**
  the order. Goods received add branch stock, and jobs waiting for those parts reserve them and
  move to Ready. A **reorder alert** tells the desk each morning (09:00–12:00 IST) about items
  below their reorder level with no open order.
- **Counter sales** after delivery: an existing customer (search) or a walk-in (name and mobile),
  items from branch stock (`SOLD`), payment mode and reference, and the **bill number from the
  dealer's DMS**. The CRM records it and **does not make a GST invoice**. Fitting is optional and
  opens a job linked to the sale. Cancel is Manager-only and puts the stock back.
- **Inventory only reads accessories now**: branch stock, the catalogue and movements. Fitting,
  orders and catalogue editing moved to the desk; the old booking-accessory functions answer
  `USE_ACCESSORIES_DESK`. Catalogue and category requests are approved by the Accessories Manager
  (or an organization admin).
- The **Sales Consultant** sees the Accessories card on the booking sheet and Customer 360: the
  items, the job's stage and what it waits for, add-ons, and the Delivery line. They can **ask the
  desk** for a change (a note on the job). **Delivery** sees the same card on the delivery case.
- **Free or paid per showroom (owner decision 2026-12-18).** On Catalogue, **Free / paid** lets the
  Accessories Manager make an item free for **all showrooms** (head office's setting, which also
  covers showrooms opened later; only someone who sees every showroom sets it, anyone else's "all"
  means each of their showrooms), **selected showrooms** or **one**, with an optional **free until**
  date. A showroom's own setting wins over head office; clearing it puts the showroom back on head
  office; an expired date stops counting by itself. Free means the customer pays nothing: the
  quotation line keeps the list price with an equal adjustment, is not a discount to approve, and
  the booking copies it at ₹0 marked free. An item the desk adds after booking is free the same way.
  Stock still moves. Counter sales and packs keep their own prices. Every change is audited
  (`accessory.free_set` / `paid_set` / `free_cleared`).

## The flow

| #   | Who                | What                                                                                                                      | Stage           |
| --- | ------------------ | ------------------------------------------------------------------------------------------------------------------------- | --------------- |
| 1   | Sales              | Pick a pack or items on the quotation; book.                                                                              | —               |
| 2   | (booking)          | The items are copied to the booking; a fitting job opens in the booking's branch, due a day before the expected delivery. | Waiting         |
| 3   | Accessories        | Take the job (or the Manager assigns, one or many).                                                                       | Waiting         |
| 4   | Accessories        | **Reserve parts** from branch stock. Short items wait for a supplier order.                                               | Waiting (parts) |
| 5   | Accessories / Mgr. | Draft a supplier order, the Manager places it, receive the goods: the job reserves them.                                  | Waiting → Ready |
| 6   | (inventory)        | The car is allocated to the booking.                                                                                      | Ready           |
| 7   | Accessories        | **Start fitting**: the fitter's name, before photos.                                                                      | Fitting         |
| 8   | Accessories        | **Mark fitted** (all or some items); stock goes out (`FITTED`).                                                           | Quality check   |
| 9   | Accessories        | **Quality check**: every point OK or Not OK, after photos. A fail needs a note and sends the job back to fitting.         | Done / Fitting  |
| 10  | (delivery)         | Delivery's Accessories line is clear; Sales and Delivery are told.                                                        | Done            |

Adding an item to a Done job (the customer asked for more before delivery) reopens it. Cancelling a
booking cancels its open job and releases the parts. Cancel needs a reason.

## Pages (both roles)

| Page           | What it gives                                                                                                                                                                                                                                                                                                           |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dashboard      | Jobs to fit, waiting for the car, waiting for parts, in quality check, due in 3 days, sales this month, per car, counter sales, low stock; the Manager's "For you to approve". Needs action now; sales by category, sales by week (on cars and counter), top items. Manager: team load and per car by Sales Consultant. |
| Fitting Jobs   | Tabs My jobs, Not taken, Waiting, Ready, Fitting, Quality check, Done, Cancelled, All, with counts. Search job, booking, sale, customer, phone; branch, person, sort; bulk assign (Manager). Job sheet: Overview, Items, Photos & QC, Timeline.                                                                         |
| Counter Sales  | Today, This month, To approve, Cancelled, All. New counter sale (customer or walk-in, items, discount, payment, DMS bill, fitting). Sale sheet with approve / decline / cancel for the Manager.                                                                                                                         |
| Stock & Orders | Branch stock (Manager corrects stock and reorder levels), Low stock with "Order N items", Supplier orders (Open, Drafts, To place, On order, Received, Cancelled, All), Suppliers (Manager edits), Movements.                                                                                                           |
| Catalogue      | Items (MRP, our cost, margin, HSN, models it fits, photo), Packs per model, Categories, Requests. The Manager edits; the Executive reads.                                                                                                                                                                               |
| Reports        | Accessory sales, per car, fitting register, stock valuation, supplier orders, returns, team (Manager).                                                                                                                                                                                                                  |
| My Performance | Jobs done, on time, passed QC first time, items fitted, counter sales, added after booking, open now; daily chart. The Manager also gets Each person and Settings (discount limit, days before delivery a job is due, low-stock alerts, quality check points).                                                          |

## Code

- Migrations `backend/db/migrations/202612200001…0006` (foundation, booking sync and patches,
  reads, work, reports and links, quotation items and the Customer 360 cards) and
  `202612220001_accessory_free_offers.sql` (free or paid per showroom; tested by
  `npm run test:accessories-free:sql`).
- Worker: `accessories_reorder` in `backend/crates/crm-worker/src/tasks/minute.rs`; push opens
  `accessory_job`, `accessory_order` and `accessory_sale`.
- Web: `src/features/accessories/` (`accessories-desk.tsx` maps the pages); `AccessoryPickerDialog`
  on the quotation; `AccessoriesStatusCard` on the booking sheet, Customer 360 and the delivery
  case; Inventory's read-only view in `src/features/inventory/accessories-workspace.tsx`.
- Tests: `npm run test:accessories:sql` (`tests/sql/accessories-flows.sql`, every flow as demo
  users, rolled back) and `npm run test:e2e:accessories` (`tests/e2e/accessories-flow.spec.mjs`:
  Sales picks a pack → booking opens the job → take and reserve, one part short → supplier order
  drafted, placed by the Manager, received → fitting → failed check → fitted again → passed, Delivery
  clear → add-on above the limit approved by the Manager → counter sale with fitting → the Manager's
  Each person and Settings; cleans up after itself). `npm run test:e2e:accessories:buttons`
  (`tests/e2e/accessories-buttons.spec.mjs`) presses every other button on the demo data: assign,
  put back, note, decline, remove, cancel job, quality check, return asked and approved, counter
  sale declined / approved / cancelled, supplier added and edited, order cancelled and part
  received, catalogue item, pack and category, stock adjustment, Settings, a report file, Sales'
  "Ask the desk"; it rebuilds the demo data at the end. Its photo step needs `E2E_UPLOADS=true`
  where the bucket accepts uploads from the browser (the local dev bucket does not: CORS).
  `tests/api/accessories-contract.test.ts` keeps
  the owner decisions and wiring in place.
- Demo data: `scripts/sql/seed-demo-accessories.sql`, undo with
  `scripts/sql/unseed-demo-accessories.sql`. The Accessories Manager demo users come from
  `scripts/sql/demo-accessories-manager-users.sql`.

## Not in this pass

A GST tax invoice (the bill number comes from the dealer's DMS). Workshop job cards for service
visits. Supplier portals or electronic orders to the OEM; orders are recorded here and placed by
phone or email.
