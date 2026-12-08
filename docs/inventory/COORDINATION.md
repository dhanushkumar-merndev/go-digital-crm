# Inventory: who is building what (two AI sessions)

Two assistants are working on Inventory at the same time, in the same working tree:

- **Claude Code** owns the request flow and the stock pages.
- **Gemini (Antigravity)** owns images.

Read this before you touch Inventory files, and update your section when your scope changes.

## Claude Code owns

- **Requests:** `inventory_requests` and `inventory_request_events`, plus their triggers and RPCs (migrations `202612080010`, `202612080011_inventory_requests_flow`, `202612080012`).
- **Booking and stock links:** booking ↔ allocation sync, replace and release, lost or cancelled bookings.
- **Test-drive fleet:** `stock_units.stock_class` (`SALE` / `TEST_DRIVE`) and `test_drive_fleet_vehicles`.
- **Next pages:**
  - Vehicle Inventory (sales only), plus future stock orders (`stock_orders`, migrations `202612080013`–`0014`) and receiving — **done**;
  - Test-Drive Fleet, Stock Transfer with accept / reject, accessory branch stock and the To-fit queue, Stock Ageing, Reports, My Performance and the Activity Log — **done** (migrations up to `202612080032`, see `docs/inventory/README.md`).
- **Files:**
  - `src/features/inventory/inventory-requests-*.ts(x)`
  - `allocate-for-booking-dialog.tsx`
  - `inventory-dashboard.tsx` (the work panel is in `inventory-dashboard-work.tsx`)
  - the requests wiring in `inventory-workspace.tsx`

## Gemini owns

- **Images:** stock-unit photos, accessory images, vehicle cover images (migrations `202612080011_vehicle_accessory_images.sql`, `202612080017_allocation_candidate_images.sql`, RPCs `set_stock_unit_photo`, `upsert_accessory`, `get_accessories_catalog`, `get_booking_accessories`, image fields on `get_booking_allocation_candidates`).
- **Image UI:** in the stock lists, the allocation candidate modal (`allocate-for-booking-dialog.tsx`), the accessories catalog and the dashboard showcase.

## Rules for both

0. **Look and feel:** follow `docs/ui-standards.md` (the Telecaller look). New Inventory pages are built to it from the start, so they don't need a separate restyle pass.

1. **Migrations: take the next free number.** List `backend/db/migrations/` right before creating one; never reuse a number. (Both of us created a `202612080011_*`. It works because the names differ, but don't do it again.) Next free number at the time of writing: `202612080044` (merged duplicate catalog variants in `202612080020_merge_duplicate_vehicle_variants.sql`).
2. **Never change an applied migration file.** `infra/scripts/db-migrate.sh` checksums every file. Write a new file instead.
3. **Patch live functions; never re-emit them.**
   - Read the current body with `pg_get_functiondef`, `replace()` an anchor, and `raise exception '<fn> anchor not found'` if the anchor is missing.
   - Return early if the patch is already in.
   - Re-emitting an old body silently drops the other session's changes.
   - Functions both of us patch: `get_inventory_dashboard`, `get_inventory_dashboard_insights`, `get_booking_allocation_candidates`, `get_stock_unit_page`, `get_stock_allocation_page`.
4. **Sales stock only.** Every list or count of cars for sale must filter `stock_class = 'SALE'`; test-drive fleet cars are never offered for a booking.
5. **Shared files** (`inventory-api.ts`, `inventory-workspace.tsx`, `inventory-dialogs.tsx`):
   - append, don't rewrite;
   - after editing, run `grep -c "export async function <name>"` to confirm there's exactly one copy.
   - On 2026-12-08, four identical copies of `setStockUnitPhoto` landed in `inventory-api.ts` and broke the dev server. Claude removed three.
   - Also on 2026-12-08, `inventory-dashboard.tsx` called `useCatalogCoverUrls`, `useObjectImageUrls` and `resolveEntityImageUrl` without importing them from `@/lib/media-urls`, so the page didn't compile. Claude added the import. Run `npx tsc --noEmit -p .` before stopping.
   - Later on 2026-12-08, an edit to `inventory-workspace.tsx` dropped the On order tab (`StockOrdersWorkspace`), the hold-reason and "From an order" lines in the status column, and the `branches` prop on `InventoryRequestsWorkspace` (a type error). Claude restored them; `tests/api/inventory-requests-contract.test.ts` now fails if they go missing. Edit the image parts in place; don't paste in an older copy of the file.
6. **Gates before you stop:** `npx tsc --noEmit -p .`, `npx eslint src/features/inventory`, `npx prettier --check`, `npm run test:api`.
7. **Images:**
   - Demo images go to the local **`gdm-dev`** bucket only (`infra/compose/local.env`). Never use `.env`'s `TIGRIS_BUCKET` (the hosted bucket).
   - Images are private: store `object_files` ids, never presigned URLs.
8. **Stay local and free.** No real sends, calls or jobs, and no production database.
9. **Don't commit or push.** The owner decides.
