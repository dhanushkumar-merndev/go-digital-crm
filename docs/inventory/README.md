# Inventory (stock desk)

Status: **complete** (2026-12-08). Roles: Inventory Manager (`inventory`) and Inventory Executive
(`inventory-executive`). Every page uses the Telecaller look described in [`docs/ui-standards.md`](../ui-standards.md).

## Pages

| Page              | Manager | Executive | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------- | ------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dashboard         | ✓       | ✓         | Stock counts; **Needs action now**; stock stages, model mix and branch charts; cars waiting with **Pick a car**; tabs: Requests & team (team load is manager only), Waiting & shortages, Unsold ageing, Incoming & orders, Test-drive fleet health.                                                                                                                                                                                                                                                             |
| Vehicle Inventory | ✓       | ✓         | Tabs: **By model** (every model with in stock, available, allocated, ready, arriving, on order, demo fleet and bookings waiting; "short N" when bookings outnumber free cars), In stock, Available, Allocated, On hold, Delivered, **On order**, **Arrival checks** (8-item check with photos; damage puts the car on hold), **Stock count** (start, scan VINs, close for the found / missing / extra report). Each car has purchase cost, yard and key location.                                               |
| Test-Drive Fleet  | ✓       | ✓         | Demo cars with registration, insurance, PUC, odometer, condition, service and drives. Tabs: All, Ready, Needs attention, On a drive, Retired. **Update** (right-side panel). The manager also has **Add from sales stock** and **Retire**.                                                                                                                                                                                                                                                                      |
| Stock Allocation  | ✓       | ✓         | The request queue. Tabs: Booking cars, Test-drive cars, Replace / release. Actions: take, pick a car, **assign fleet car**, order a car for a booking, replace, release, mark failed, reassign (manager), note, timeline. Has a **Raised** date range and an **Allocation history** tab.                                                                                                                                                                                                                        |
| Stock Ageing      | ✓       | ✓         | Unsold cars only, with age-band tabs, a per-variant **what to do** table (allocate, transfer, discount approval, push to Sales) and the car list.                                                                                                                                                                                                                                                                                                                                                               |
| Stock Transfer    | ✓       | ✓         | Transfers between branches. Tabs: Open, To send, To receive, In transit, My requests, Closed, All. Actions: **Request a car** (chips show how many free cars each other showroom holds and each model; photo cards, oldest first; a summary of where the car comes from), **Send a car**, Dispatch, Accept, Reject on arrival, Change arrival date, Cancel request. The transfer number opens a **timeline** (requested, dispatched, accepted or rejected, with who and when). Also has a **Movement log** tab. |
| Accessories       | ✓       | ✓         | Tabs: Catalogue (with images; categories are the dealership's own, and **New category** in the form adds one, or **Request a category** for people who cannot), **Branch stock** (receive, adjust, reorder level), **To fit** (reserve, mark fitted, cancel / return), **Movements**.                                                                                                                                                                                                                           |
| Reports           | ✓       | ✓         | Stock register, stock ageing, request turnaround, replacements and releases, branch transfers, test-drive fleet, accessory stock, team work. CSV, XLSX or PDF, limited to the requester's branches.                                                                                                                                                                                                                                                                                                             |
| My Performance    | ✓       | ✓         | Requests taken / done / failed, on time, average take-to-done, allocations, cars received, transfers, accessories fitted and demo cars assigned. Charts by day and by kind. The manager also sees **Each person**.                                                                                                                                                                                                                                                                                              |
| Activity Log      | ✓       | —         | Every stock-desk action from the audit trail, by area, person and date.                                                                                                                                                                                                                                                                                                                                                                                                                                         |

## Flows

- **Booking → car:**
  - a confirmed booking opens a `BOOKING_CAR` request;
  - an executive takes it and either picks a car (the booking becomes Allocated) or orders one, and the ordered car is allocated when it arrives;
  - a variant or colour change opens `REPLACE_CAR`;
  - a cancelled or lost booking cancels the request, or opens `RELEASE_CAR` if a car is held, and releasing it cancels the booking.
- **Test drive → demo car:**
  - Sales books with **Inventory will assign the car**, which opens a `TEST_DRIVE_CAR` request;
  - **Assign fleet car** checks condition, papers and the time slot, then sets the car and its registration;
  - a drive cannot start without a car (web and mobile show "Waiting for a car").
- **Transfer:**
  - request (receiving branch) or send (holding branch);
  - dispatch: the car goes in transit;
  - accept: the branch moves and a `BRANCH_TRANSFER` movement is logged;
  - reject: the car goes back.
- **Delivery → car:** the Delivery desk moves the allocated car and its booking along.
  - Marking the delivery Ready or Scheduled makes both "Ready for delivery".
  - Marking it Delivered makes both Delivered, so the car leaves In stock by itself.
  - Moving the delivery back to planning puts them back to Allocated.
  - A delivery without an allocated car cannot be marked ready (`DELIVERY_CAR_NOT_ALLOCATED`).
  - Inventory can still change the car's status by hand.
- **Prices:** each car has a purchase cost (seen only by people who update inventory). The
  variant's ex-showroom price is what quotations auto-fill; the Inventory Manager can set it at
  intake when it is missing. The booking keeps the quotation price, and the car detail shows the
  manager the margin.
- **Missing items:** **Request it** on a colour, model or variant (or accessory, or accessory category) asks an
  administrator. Approve creates it and fills it into the record that asked; both sides are notified.
- **Retire with drives booked:** the dialog lists them, with Move to another car or Send back to wait.
- **Allocation history** shows each allocation's stage: Allocated, Ready for delivery, Delivered, Released or Cancelled.
- **Accessory:**
  - receive stock in a branch;
  - reserve it for a booking;
  - fit it (stock goes down);
  - cancel before fitting (released) or after fitting (returned);
  - a cancelled booking cancels unfitted accessories.

## Database (migrations `202612080001`–`202612080043`, `202612090044`–`202612090047`)

- **Tables:**
  - `inventory_requests`, `inventory_request_events`
  - `test_drive_fleet_vehicles`; `stock_units.stock_class` (`SALE` / `TEST_DRIVE`), `hold_reason`, `stock_order_id`
  - `stock_orders`
  - `stock_transfers`
  - `accessory_branch_stock`, `accessory_stock_movements`
  - `test_drive_appointments.requested_variant_id`
- **Main functions:**
  - requests: `get_inventory_request_page`, `update_inventory_request`, `replace_stock_allocation`;
  - orders: `get_stock_order_page`, `create_stock_order`, `update_stock_order`, `receive_stock_order`;
  - fleet: `get_test_drive_fleet_page`, `update_test_drive_fleet_vehicle`, `move_stock_unit_to_fleet`, `retire_fleet_vehicle`, `get_fleet_assign_candidates`, `assign_fleet_car`;
  - transfers: `create_stock_transfer`, `update_stock_transfer`, `get_stock_transfer_page`, `get_transfer_request_candidates`;
  - categories (0045): `accessory_categories`, `get_accessory_categories`, `add_accessory_category`; `upsert_accessory` now accepts `accessories.manage` (before, no role could save an accessory);
  - transfer request (0047): `get_transfer_request_options` (counts per showroom and model, cars with photos);
  - accessories: `adjust_accessory_stock`, `set_accessory_reorder_level`, `update_booking_accessory_fitment`, `get_accessory_stock_page`, `get_accessory_fitment_page`, `get_accessory_movement_page`;
  - dashboard, ageing and performance: `get_stock_ageing_summary`, `get_inventory_dashboard_work`, `get_inventory_work_performance`;
  - activity log: `get_inventory_activity_log`;
  - reports: `app_private.inventory_report_rows`.
- **Rules:**
  - every write checks permission and branch;
  - conflicts raise PT409;
  - privileged actions write `audit_logs`;
  - nothing is hard-deleted.

## Tests

- `npm run test:inventory:sql` runs every flow above **against the local database as the real demo users** in a rolled-back transaction (43 checks). `tests/sql/report-emails.sql` covers categories and report emails (27 checks).
- `npm run test:e2e:inventory` walks the car's journey in a browser (headless; see `TEST-PLAN.md`
  for the headed command) and puts the demo back afterwards.
- The plain-language stories are in [`TEST-PLAN.md`](TEST-PLAN.md).
- `npm run test:api` runs the contract checks: `tests/api/inventory-requests-contract.test.ts`, `inventory-dashboard-contract.test.ts`, `inventory-complete-contract.test.ts` and `report-emails-contract.test.ts`.

## Demo data

- `scripts/sql/seed-demo-inventory.sql` fills "Go Digital Demo Motors (Test Only)" with:
  - fleet papers, some expiring;
  - stock orders in every state;
  - transfers in every state;
  - 24 accessories with branch stock and booking lines;
  - requests being worked;
  - two test drives waiting for a car.
- It also gives the Inventory Manager Bengaluru Demo and Whitefield, through the Client Admin's user-administration RPC.
- `scripts/sql/unseed-demo-inventory.sql` undoes it.
