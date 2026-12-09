# Inventory test plan: the car's journey, in plain steps

How to read this: each story says **who** does **what**, and **what they should see**. When the
system refuses something, the story says **the fix it offers**. Every story is checked twice:

- `npm run test:inventory:sql`: the database runs it as the real demo users and rolls back, so
  nothing is kept;
- `npm run test:e2e:inventory`: a browser does it on screen. Add `HEADED=1` to watch it, or
  `SLOW=600` to slow each click to 0.6 s.

Demo logins (local only): Inventory Manager, Inventory Executive, Sales Consultant, Delivery
Manager and Client Admin of **Go Digital Demo Motors (Test Only)**.

---

## S1. A car arrives

1. **Inventory Executive:** Vehicle Inventory → **Intake stock unit**. They pick the branch and variant, type the VIN and chassis, then the purchase cost, yard ("Yard B · Bay 12") and key location.
   - **Sees:** the car under **In stock** and **Available**, with the yard shown under the branch.
2. **Inventory Executive:** the **Arrival checks** tab shows the car under **To check**. **Check car**, everything OK, then **Save · all fine**.
   - **Sees:** Passed.
3. **If something is damaged:** mark Body and paint as Damaged, note "scratch on rear bumper", add a photo, then save.
   - **Sees:** the car is **On hold** with the reason "Arrival damage: Body and paint".
4. **Refusal:** the same VIN again.
   - **Fix offered:** "A vehicle with this VIN or chassis number already exists."
5. **Missing colour:** in the colour box, **Request it** → "Cosmic Gold".
   - **Client Admin sees:** a notification, and CRM Configuration → Requests → **Approve and add**.
   - **Executive sees:** a notification, and the colour in the list.

6. **A new brand or variant:** in Intake stock unit, under Variant: **Request a new vehicle** →
   Maruti Suzuki · Swift · ZXi Plus · Pearl Arctic White → **Send request**.
   - **Client Admin sees:** a notification, and CRM Configuration → Requests → **Approve and add**.
     Every missing part (brand, model, variant, colour) is created in one go.
   - **Executive sees:** the new variant in the Intake list, takes the car in, and the model
     shows under **By model**. (Browser test story S7.)

## S2. A car becomes a demo car, and goes on a test drive

1. **Inventory Manager:** Test-Drive Fleet → **Add from sales stock**: pick the car and give its registration.
   - **Sees:** it under Ready.
2. **Sales Consultant:** books a test drive with **Inventory will assign the car**.
   - **Sees:** "Waiting for a car"; the drive cannot start yet.
3. **Inventory Executive:** Stock Allocation → **Test-drive cars** → **Assign fleet car** → pick the demo car.
   - **Sales Consultant sees:** the car and its registration on the drive.
4. **Refusal:** the manager tries to **Retire** that demo car.
   - **Fix offered:** the dialog lists the booked drive, with **Move to another car** or **Send back to wait**, or "Hand back 1 drive and retire".

## S3. A customer books, and Inventory gives them a car

1. **Sales Consultant:** quotation, then booking. The booking keeps the quotation price.
2. **Inventory Executive:** Stock Allocation → **Booking cars** → **Take** → **Pick a car** → choose a matching Available car.
   - **Sees:** the booking is Allocated, and the car moves to **Allocated**.
3. **Inventory Manager:** opens the car.
   - **Sees:** purchase cost, booking price and **margin**. A Sales Consultant never sees cost.

## S4. No car in stock: order one

1. **Inventory Executive:** on a waiting booking, **Order a car**, with an expected date.
   - **Sees:** the booking In process; the order under **On order**.
2. **Inventory Executive:** the order → **Receive cars**, typing the VIN.
   - **Sees:** the new car allocated to that booking straight away, and an arrival check to do.

## S5. The Delivery Manager hands the car over

1. **Delivery Manager:** opens the delivery, completes the checklist, sets the delivery date, then marks it **Ready**.
   - **Inventory sees:** the car becomes **Ready for delivery**; Allocation history says Ready for delivery.
2. **Delivery Manager:** marks it **Delivered**, with the handover time and signature.
   - **Inventory sees:** the car leaves **In stock** by itself and shows under **Delivered**. Allocation history says **Delivered**, and the booking is Delivered.
3. **Refusal:** marking Ready a delivery whose booking has no car yet.
   - **Fix offered:** "No car is allocated to this booking yet. Ask Inventory to allocate one…"

## S6. Moving stock and counting it

1. **Inventory Manager (Whitefield):** Stock Transfer → **Request a car** from another branch.
   - **The holding branch:** **Dispatch**; the car shows **In transit**.
   - **The receiving branch:** **Accept**, giving the yard and key location. The car joins that branch, and an arrival check opens.
2. **Inventory Manager:** Vehicle Inventory → **Stock count** → **Start a stock count**. Staff scan VINs (**Found**); a VIN not on the list becomes **Extra**. **Close count** gives the found / missing / extra report.
3. **By model:** Vehicle Inventory → **By model** shows every model with its counts; a model with more bookings than free cars shows "short N".

## S7. Every refusal comes with its fix

| Refusal                                | What the person sees                                            |
| -------------------------------------- | --------------------------------------------------------------- |
| Retire a demo car with drives booked   | The drives listed, with Move to another car / Send back to wait |
| Deliver without an allocated car       | "Ask Inventory to allocate one"                                 |
| Duplicate VIN                          | "A vehicle with this VIN or chassis number already exists"      |
| Missing colour, model or variant       | **Request it**: the admin approves, and it is filled in         |
| Transfer a car that just got allocated | "Pick another car from the list"                                |
| Photo upload fails                     | The item saves without the photo, and an amber note says so     |
| Report needs a branch                  | "Pick one of your branches for this report"                     |

---

## After a run

Both tests clean up after themselves: the SQL test rolls back, and the browser test soft-deletes
the cars and bookings it created. If a browser run is stopped halfway, run
`scripts/sql/cleanup-e2e-test-cars.sql`.
