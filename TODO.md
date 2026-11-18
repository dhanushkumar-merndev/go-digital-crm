# TODO: Rust backend on VPS (branch `vps-self-hosted`)

Updated 2026-11-18. Everything not listed here is built and checked. The client summary
is `~/Downloads/GDM-CRM-Progress-Report.pdf`; capacity numbers are in
`stress-results/2026-11-18-capacity.md`.

## Needs something from the owner

- [ ] **Spare phone number** for the personal WhatsApp QR scan (link, send, receive,
      reconnect on a real phone). About 15 minutes once the number is available.
- [ ] **Go-live inputs**: servers (Contabo main server; the size comes from the capacity
      report, 8 vCPU / 16–32 GB recommended), real provider keys in `prod.env`, the domain
      and DNS access, and a production backup bucket plus `BACKUP_ENCRYPTION_KEY`.
- [ ] **When to commit** the branch. Nothing is committed yet.

## Left to run (no owner input needed)

- [ ] **Voice + CRM together.** Voice alone is done (100 calls on 2 cores, reply p95
      1.26 s, no stutter: `stress-results/2026-11-18-voice-alone/`). Still to run: the CRM
      8-core stress at 800 users with 100 and 200 calls on top. The last attempt stopped on
      a Docker build-cache race (two images unpacking the same crate at once); build the
      images one at a time first, then run it again.
- [ ] Remove the throwaway test objects from the `gdm-dev` bucket (the report CSV and the
      test recording) after any further checks.

## Go-live steps (once the inputs above arrive)

1. `terraform apply` for the main server; run `deploy.sh --init-db` on staging and rehearse
   with a production dump (TOTP login, password login, connector secrets decrypt).
2. Ship a mobile build pointing at the new address.
3. Outside calling hours: freeze writes on hosted, take the final dump, restore it.
4. Re-register webhook and callback URLs with Meta, Plivo, the portals and Google.
5. Switch DNS; watch logs, jobs, calls and the Grafana capacity dashboard.
6. Keep hosted `main` untouched for two weeks as the rollback, then retire it.
7. After go-live, real checks on the server: one AI call, one click-to-call, one incoming
   IVR call, the Android incoming-call screen on a real phone, outside port scan (only 80
   and 443 open), kill-each-service test, recovery drill from backup.

## Known issues found during testing (not blockers)

- Round-robin assignment locks the `teams` row `FOR UPDATE`, which blocks lead inserts
  under heavy load. Fix: `FOR NO KEY UPDATE` (not applied yet).
- In the production snapshot the 4 royal telecallers are `ACCOUNT_LOCKED`, and telecallers
  lack `appointment.view` (their Appointments page returns 403).
- `get_lead_workspace_page_v2` slows as one user's lead count grows.
