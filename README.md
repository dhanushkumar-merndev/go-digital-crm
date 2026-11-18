# Go Digital Marketing CRM

Production-oriented foundation for the multi-tenant automobile dealership CRM defined in [AGENTS.md](./AGENTS.md).

## Included architecture

- Next.js 16, strict TypeScript, Tailwind CSS and shadcn-style primitives
- TanStack Query server-state defaults and TanStack Table server-pagination contracts
- Apache ECharts dashboards (line, bar, donut and funnel)
- Zustand for shared responsive UI state
- A modular Rust backend (`backend/`, axum) on Postgres 17:
  - `crm-api`: login with TOTP MFA, database calls, live updates and every `/functions/v1` handler.
    It answers the same URLs the Supabase client uses, so the web and mobile apps are unchanged
  - `crm-worker`: background jobs, retries and schedules, queued in Postgres
  - `crm-whatsapp`: personal WhatsApp sockets
  - `voice-server`: AI agent calls, IVR and staff calling
- PostgreSQL row-level security and RPC functions hold the business rules (`backend/db/schema.sql`, later changes in `backend/db/migrations`)
- Tigris private S3-compatible object adapter and direct presigned transfers
- Brevo transactional email boundary
- Expo Router mobile MVP for Telecaller and Sales Consultant, SecureStore sessions, AsyncStorage state and SQLite test-drive route buffering

The web app has an explicit local visual-preview mode. Preview data is isolated in `src/lib/demo-page-repository.ts` and is never rendered merely because configuration is missing. Production authorization and domain persistence live at the Supabase boundary.

## Local web development

```bash
pnpm install
pnpm dev
```

Open `http://localhost:3000`. Normal development requires configured Supabase public values and fails closed they are absent.

For local screenshot/manual QA only, set `NEXT_PUBLIC_ENABLE_LOCAL_PREVIEW=true` and run `pnpm dev`. The flag must be the literal `true`, is honored only when `NODE_ENV=development`, and exposes a floating role switcher plus isolated sample workspaces. Open `/` to start on the Sales Consultant dashboard, then use the floating **Dev role** button to jump directly to any role dashboard. This simulates the UI role preset only; it never changes a real account, permission, or data scope. The flag is ignored by production builds even if accidentally set.

## Configuration

Copy `.env.example` to `.env.local` and supply the configured project values. `NEXT_PUBLIC_SUPABASE_URL` points at crm-api. Never expose `SUPABASE_SERVICE_ROLE_KEY`, Tigris credentials, Brevo credentials, encryption keys or provider secrets through `NEXT_PUBLIC_*` or `EXPO_PUBLIC_*` variables.

Add the deployed `/auth/callback` URL to Supabase Auth redirect URLs; the recovery request adds a validated `next=/reset-password` query. Password-recovery delivery also requires production custom SMTP (Brevo per `AGENTS.md`). Public `NEXT_PUBLIC_*` values are embedded at build time, so configure them before the Vercel build rather than only after deployment.

Sample workspace records remain preview-only. Until each live Supabase query/RPC adapter is wired, configured deployments display a closed data-boundary state instead of demo customer or lead data.

Run the whole backend locally in Docker (database, the four Rust services, Mailpit,
Prometheus and Grafana):

```bash
cp infra/compose/local.env.example infra/compose/local.env   # fill in local-only values
docker compose -f infra/compose/compose.local.yml --env-file infra/compose/local.env up -d
```

Servers, deploys, backups and scaling are described in [infra/README.md](./infra/README.md):
one VPS to start, more app servers through Terraform when needed. Provider and encryption
secrets live only in the server env files, never in database rows readable by clients.

## Mobile

Create `mobile/.env.local` from `mobile/.env.example` and set only
`EXPO_PUBLIC_SUPABASE_URL` and `EXPO_PUBLIC_SUPABASE_ANON_KEY`. Expo loads environment files from
the `mobile/` project directory, and these public values are embedded in the mobile bundle. Never
copy server or provider secrets into that file.

```bash
pnpm dlx node@24.18.0 mobile/node_modules/expo/bin/cli start mobile --clear --android
```

Fully stop the old Metro process before restarting it after any environment change. For EAS builds,
configure the same two public values separately in the selected preview or production environment.
Provider/service credentials never belong in Expo variables. Test-drive background location
requires a development or production build; Expo Go cannot validate every background-location
behavior.

## Verification

```bash
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test:api
pnpm build
pnpm --dir mobile typecheck
(cd backend && cargo fmt --all --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace)
infra/scripts/check-port-ledger.sh
```

Automated tests intentionally cover backend/API/domain contracts only. UI validation remains manual per the product contract.

Production release order, environment ownership, rollback guidance and current external blockers are documented in [infra/README.md](./infra/README.md) and [the deployment runbook](./docs/deployment-runbook.md). Repository deployment commands are pinned, but they are never executed by CI automatically; production changes require an authorized operator and the release gates in that runbook.

## Important invariants

- Customer UUID is the source of truth; phone/email are match/search identifiers only.
- Possible customer matches require an explicit authorized link decision.
- `Pending` is derived work state and never a lead lifecycle value.
- Role and data scope remain independent; scope ceilings are enforced server-side.
- There is no Team Leader role.
- Ordinary product actions soft-delete business data.
- Large/private objects use Tigris object keys plus short-lived server-authorized URLs.
