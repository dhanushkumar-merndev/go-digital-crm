# Finance test plan: a car loan, in plain steps

Each story says **who** does **what**, and **what they should see**. When the system refuses
something, it says **the reason shown**. Stories are checked by:

- `npm run test:finance:sql`: the database runs every flow as the real demo users and rolls back,
  so nothing is kept (74 checks);
- `npm run test:e2e:finance`: a browser does F1–F6 on screen against http://localhost:3200 and
  removes what it made. To watch it on the right monitor:

  ```
  E2E_VISIBLE_BROWSER=true E2E_SLOW_MO=400 \
  E2E_CHROMIUM_EXECUTABLE=~/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome \
  E2E_WINDOW_POSITION=1920,0 npm run test:e2e:finance
  ```

Demo logins (local only, role switcher): Finance Manager, Finance Executive and Sales Consultant
of **Go Digital Demo Motors (Test Only)**. With the demo seed, the Manager covers Bengaluru Demo
and Whitefield; the Executive covers Bengaluru Demo.

---

## F1. Sales books a car with finance

1. **Sales Consultant:** a booking with _Finance required_.
   - **Sees:** in the booking's payments sheet, the Finance card: _Documents pending_, _Not cleared
     yet_, the document list with **Upload**.
   - **Finance desk sees:** a notification and the case under **Not taken**.

## F2. The Executive takes it

1. **Finance Executive:** Finance Cases → **Not taken** → row menu → **Take this case**.
   - **Sees:** the case under **My cases**.
2. **Refusal:** another executive takes it at the same moment.
   - **Reason shown:** someone else has just taken it (refresh).
3. **Refusal:** the Executive tries to reassign.
   - **Reason shown:** only the Finance Manager assigns.

## F3. Loan figures and documents

1. **Executive:** case sheet → **Loan**: ₹9,00,000 for 60 months at 9.5 %.
   - **Sees:** EMI about ₹18,900; FOIR with a warning above 50 %.
2. **Documents**: verify, _seen in person_, or reject with a reason ("Photo is blurred").
   - **Sales Consultant sees:** the rejected item with its reason on the Finance card, and can upload again.
3. **Refusal:** applying to a lender before the required documents are verified.
   - **Reason shown:** documents are not complete yet.

## F4. Two lenders, a query, one approval

1. **Executive:** **Lenders** tab → apply to HDFC Bank and SBI.
   - **Sees:** both lenders; the case is _Application submitted_.
2. HDFC asks "Need 3 more months of bank statement" → **Query raised**.
   - **Sees:** the query on the Lenders tab; the case is _Query raised_; Sales is notified.
3. Query answered; HDFC approves ₹8,80,000 at 9.25 %; SBI rejects ("Low credit history").
4. **Choose** HDFC's offer.
   - **Sees:** the case is _Approved_; Sales is notified.
5. **Refusal:** editing the rejected SBI application.
   - **Reason shown:** this application is closed.

## F5. DO and disbursement

1. **Executive:** **DO & payout** → **DO received** (number, amount, date).
   - **Sales Consultant sees:** _Cleared for delivery_ on the Finance card.
2. **Disbursed** ₹8,80,000 with UTR.
   - **Sees:** the case is _Disbursed_; the booking shows a _Finance disbursement_ payment and a
     lower balance. Recording the same disbursement again does nothing.
   - **Executive does not see:** any payout figures.

## F6. Payout (Manager)

1. **Finance Manager:** **DO & payout** → **Update payout**: 1 %, ₹8,800 expected and received.
   - **Sees:** the Lender payout block; the case under **Disbursed**; the Payout report.
2. **Refusal:** the Executive records a payout or exports the Payout report.
   - **Reason shown:** Finance Manager only.

## F7. The booking changes (SQL checks)

- Booking cancelled → its open case is cancelled.
- Finance switched off → a case not yet approved is cancelled; switched back on → the same case reopens.

## F8. Who can see what (SQL checks)

- A case in a branch the user does not cover is _not found_ (Manager: Mysuru; Executive: Whitefield).
- Inventory or other desks cannot open Finance cases; signed-out callers cannot call any Finance function.
- The app cannot write Finance tables directly; everything goes through the Finance functions.
