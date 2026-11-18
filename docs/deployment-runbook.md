# Production deployment runbook

This runbook defines the release order and the minimum evidence required before a Go Digital
Marketing CRM production release on our own servers. How the servers, deploys, backups and
scaling work is in [infra/README.md](../infra/README.md); this file is the checklist around it.

## Release gates

Do not release until all of these are true:

- the GitHub `API and build checks` workflow is green: web checks, the fresh migration chain, and
  the Rust job (port ledger, `cargo fmt`, `cargo clippy -D warnings`, `cargo test --workspace`)
- `pnpm verify` passes with the pinned Node and pnpm toolchain
- `pnpm audit --prod` has no unaccepted high-severity findings; exceptions have an owner, expiry
  and compensating control
- the release has been rehearsed on staging: a restored production dump, every role page, sign-in
  with TOTP, webhook in, drip send, recording ingest, report export, WhatsApp, email, presigned
  upload and download, live call bar, one AI call and one click-to-call
- the stress run at the chosen server size meets the targets with about 30% headroom
- every runtime env file passes the validator without printing values
- provider applications, OAuth redirect URLs, webhook URLs and permissions point at the new domain
- Brevo sender domain and templates are approved; the Tigris bucket is private
- the weekly test restore has passed at least once (`backup.sh verify`, alert
  `BackupRestoreCheckFailed` silent) and the off-server copy of `BACKUP_ENCRYPTION_KEY` is recorded
- an outside port scan shows only 80 and 443 open
- approved screenshots and acceptance flows have been manually checked on desktop and release
  mobile builds
- rollback owners and incident contacts are recorded

## Pinned toolchain

| Tool      | Repository pin                               | Purpose                                  |
| --------- | -------------------------------------------- | ---------------------------------------- |
| Node.js   | `24.18.0`                                    | Next.js build and Expo tooling           |
| pnpm      | `11.21.0`                                    | workspace install and scripts            |
| Rust      | `1.99` (`backend/Dockerfile`), MSRV `1.90`   | crm-api, crm-worker, crm-whatsapp, voice |
| Postgres  | 17 + pgvector (`infra/docker/db.Dockerfile`) | the database, same build as before       |
| WAL-G     | `3.0.9` in the db image                      | continuous backups                       |
| Terraform | `infra/terraform`                            | servers                                  |
| EAS CLI   | `22.0.0`                                     | mobile preview/production builds         |

Review these pins as normal dependency maintenance; never float production tooling to `latest`.

## Environment separation

Staging and production are separate servers, separate databases and separate buckets. Staging
must never hold write access to production files: the retention purge deletes objects.

| Runtime     | Configuration location                     | Values                                                                                 |
| ----------- | ------------------------------------------ | -------------------------------------------------------------------------------------- |
| Servers     | `infra/compose/prod.env` (never committed) | every server secret; `deploy.sh` ships it with mode 600                                |
| Web build   | build arguments of the `web` image         | `NEXT_PUBLIC_SUPABASE_URL` (the crm-api domain), anon key, `NEXT_PUBLIC_VOICE_CALLING` |
| Expo mobile | EAS `preview` / `production` environments  | `EXPO_PUBLIC_SUPABASE_URL`, `EXPO_PUBLIC_SUPABASE_ANON_KEY`                            |
| Terraform   | operator shell only                        | Contabo and Hostinger API credentials                                                  |

`NEXT_PUBLIC_*` and `EXPO_PUBLIC_*` values are compiled into client bundles and are public by
design. Service keys, provider credentials and storage credentials never use either prefix.
`INTEGRATION_ENCRYPTION_KEY` must stay the same as before the move, or saved connector secrets will
not decrypt.

Validate env files without exposing values:

```bash
pnpm env:check:web
pnpm env:check:mobile
pnpm env:check:example
node scripts/validate-env.mjs --target api --mode production
node scripts/validate-env.mjs --target worker --mode production
```

## 1. Verify the release candidate

```bash
pnpm install --frozen-lockfile
pnpm verify
(cd backend && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace)
infra/scripts/check-port-ledger.sh
```

`pnpm verify` covers formatting, ESLint, strict TypeScript, mobile TypeScript, the API/backend
contract tests and a Next.js production build. It intentionally has no UI automation.

## 2. Build images

CI builds and pushes, tagged with the commit: `crm-api`, `crm-worker`, `crm-whatsapp`,
`voice-server` (from `backend/`), `db` and `web` (from `infra/docker/`).

## 3. Deploy

```bash
infra/scripts/deploy.sh --inventory infra/terraform/envs/production/inventory.json \
  --env-file infra/compose/prod.env --tag <sha> --dry-run   # read the per-server files
infra/scripts/deploy.sh --inventory infra/terraform/envs/production/inventory.json \
  --env-file infra/compose/prod.env --tag <sha>
```

The main server goes first: database changes once each (`db-migrate.sh`), then each service in
turn behind its health check, then the app servers one at a time. Database changes must be
additive or backward-compatible, because the previous release keeps running until its turn.

After the deploy, watch Grafana (jobs, errors, reply times, call quality) for 30 minutes.

## Performance budget

Measure on staging at the production server size with a realistically large tenant; report p50
and p95 separately. A tiny demo tenant is only a correctness smoke test.

- first 25-row list call: p95 below 500 ms for indexed filters and ordinary page depths
- dashboard cached: p95 below 250 ms; cold: p95 below 750 ms
- warm navigation shows useful content inside 1 second; cold navigation shows the skeleton at once
  and useful content inside 2 seconds

Run `EXPLAIN (ANALYZE, BUFFERS)` for owner/date/status filters on staging fixtures and review
`pg_stat_statements` after each load run. Do not claim the budget from reading code.

## 4. Build the Expo mobile application

`mobile/eas.json` defines internal preview and store production profiles. Set
`EXPO_PUBLIC_SUPABASE_URL` to the crm-api domain in both EAS environments. Ship the build with the
new address before the cut-over.

```bash
pnpm mobile:doctor
pnpm mobile:build:preview
pnpm mobile:build:production
```

Store submission is separate from building.

## Rollback and recovery

- Application: run `deploy.sh` with the last known-good `--tag`.
- Database: never improvise a down migration against business data. Prefer a reviewed forward fix;
  for a wrong delete or bad data, `restore.sh --target-time` (see infra/README.md). The replaced
  database is kept as a separate volume.
- Lost main server: rebuild with Terraform and restore from backup (infra/README.md).
- Expo: halt the store rollout or restore the prior store version.
- During the first 2 weeks after go-live, the hosted setup on `main` stays intact as the rollback.

## Current external setup blockers

- servers not yet ordered; sizes come from the stress run
- provider consoles (Meta, Google, WhatsApp, Plivo, portals) must be re-pointed to the new domain
- the backup bucket and its encryption key must be created and the key stored off the servers
- `mobile/app.json` does not yet contain an authorized EAS project ID
- voice: a real AI call, an incoming IVR call and the Android app on a real phone are not yet tested
- manual screenshot and acceptance QA must reach the product-wide Definition of Done before launch

## Official references

- [Next.js self-hosting](https://nextjs.org/docs/app/guides/self-hosting)
- [PostgreSQL continuous archiving](https://www.postgresql.org/docs/17/continuous-archiving.html)
- [WAL-G for PostgreSQL](https://wal-g.readthedocs.io/PostgreSQL/)
- [Docker Compose](https://docs.docker.com/compose/)
- [Expo EAS build configuration](https://docs.expo.dev/build/eas-json/)
