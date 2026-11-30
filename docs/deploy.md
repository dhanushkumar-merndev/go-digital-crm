# Deploy: one VPS now, separate services later

Today the whole CRM runs on **one VPS** (owner decision 2026-11-25). This file covers the deploy
on that one server, and the steps to split it into separate services on separate servers
later, in the order that pays off first.

The commands live in [infra/README.md](../infra/README.md); the release checklist is in
[deployment-runbook.md](deployment-runbook.md).

## 1. What runs today

One Contabo server (start: Cloud VPS 12; see `GDM-Server-Recommendation-Contabo.pdf`), one
`docker compose` file (`infra/compose/compose.prod.yml`, profile `main`):

| Container      | Code                                         | Job                                                         | State it keeps                            |
| -------------- | -------------------------------------------- | ----------------------------------------------------------- | ----------------------------------------- |
| `caddy`        | `infra/compose/Caddyfile.prod`               | HTTPS, routing by path, load balancing                      | Certificates                              |
| `web`          | Next.js (`src/`)                             | The web app                                                 | None                                      |
| `crm-api`      | `backend/crates/crm-api`                     | `/auth/v1`, `/rest/v1`, `/functions/v1`, `/realtime/v1`     | None (sockets only)                       |
| `crm-worker`   | `backend/crates/crm-worker`                  | Background jobs and schedules                               | None (queue is in Postgres)               |
| `crm-whatsapp` | `backend/crates/whatsapp`                    | Personal WhatsApp sockets                                   | Open sockets, guarded by a database lease |
| `voice-server` | `backend/voice`                              | AI calls, IVR, staff calling                                | **Live calls in memory**                  |
| `db`           | Postgres 17 + pgvector + WAL-G               | All data, business rules (RPCs), job queue, live-update bus | Everything                                |
| monitoring     | Prometheus, Alertmanager, Grafana, exporters | Dashboards and alerts                                       | Metrics                                   |

How the parts talk to each other (keep these contracts when splitting):

| From → to                                | How                                                                   |
| ---------------------------------------- | --------------------------------------------------------------------- |
| Browser / mobile → backend               | Supabase wire format through Caddy (paths above)                      |
| crm-api / worker / whatsapp → db         | Postgres, each with its own login (`01_service_logins.sql`)           |
| Any service → crm-worker                 | A row in the Postgres job queue (claimed with `SKIP LOCKED`)          |
| Database → live screens                  | `NOTIFY crm_realtime`; every crm-api copy `LISTEN`s                   |
| crm-api ↔ voice-server                   | HTTP: `VOICE_API_URL` one way, signed reports to `/functions/v1` back |
| Plivo → voice-server                     | Through Caddy: `/voice/plivo/*`, `/voice/desk/ws`                     |
| crm-api → WhatsApp copy holding a number | HTTP to its `PERSONAL_WHATSAPP_ADVERTISE_URL`                         |

## 2. Deploy on the one VPS

1. Fill `infra/compose/prod.env` from `prod.env.example` (live keys go here, never in git).
2. `terraform apply` in `infra/terraform/envs/production` with `app_node_count = 0` and
   `standby_enabled = false`, then `terraform output -json inventory > inventory.json`.
3. First time: `infra/scripts/deploy.sh --inventory … --env-file infra/compose/prod.env --tag <sha> --init-db`.
   Later releases: the same without `--init-db`.
4. Point DNS at `main_ip`. Caddy gets the certificate itself.
   Add `https://<CRM_DOMAIN>` to the Tigris bucket's CORS rules (methods GET, PUT, HEAD;
   headers `content-type` and `x-amz-checksum-sha256`). Browsers upload documents, photos and recordings straight to the
   bucket with presigned URLs; without the domain in CORS every upload fails in the browser
   while the API reports success for the presign.
5. Day one: run one test AI call and watch **Server CPU used → steal** on the Grafana CRM
   capacity dashboard. Alert `CpuStealHigh` emails when other Contabo customers take over 10%
   of the CPU for 15 minutes. If it fires often, or call audio breaks up, move to Cloud VDS M
   (dedicated cores): new server, restore from backup, outside working hours.

On one server, every app port listens on 127.0.0.1 only; Caddy (80, 443) is the only public
door. Backups, the weekly test restore and alerts run from the start.

## 3. Splitting into separate services later

Do it when the dashboard says so, not before: each split adds a server bill, a network hop and
more to watch. Signs: `CpuBusy` / `RepliesSlow` alerts at your user count, call audio breaking
while the CRM is busy, or the database using most of the CPU.

The backend is a **modular monolith on one shared Postgres**: separate processes, separate
logins, one database. Splitting means moving processes onto their own servers first. Giving a
service its own database is a much bigger, separate project (see step 7).

### Step 1. More copies of the stateless services (already built)

`app_node_count = 2` (up to 10) → `terraform apply` → refresh `inventory.json` → `deploy.sh`.
Each app server runs `crm-api`, `crm-worker`, `crm-whatsapp` and `web`; Caddy on the main server
spreads requests and skips a copy that fails its health check. Safe because:

- crm-api holds no state; live updates reach every copy through `LISTEN`.
- crm-worker claims jobs with `SKIP LOCKED` and dedupes schedule slots, so copies never run a
  job twice.
- A WhatsApp number stays on the copy holding its lease; other copies forward to it.
- Rate limits are shared in the database, not per copy.

### Step 2. Voice server on its own server (when calling is a daily campaign)

Not built yet. What to change:

| Where                       | Change                                                                                                                                                                                  |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `compose.prod.yml`          | Move `voice-server` from profile `main` to a new profile `voice`; its `DATABASE_URL` uses `${DB_HOST}` instead of `db`; `CRM_EDGE_BASE_URL` points at the main server's private address |
| Terraform `modules/stack`   | A `voice_node_enabled` flag and `voice_product_id`, one more `contabo-node` on the private network, a firewall allowing 8081 from the main server only, and `voice` in the inventory    |
| `deploy.sh`                 | Stage a voice server (`COMPOSE_PROFILES=voice`, `DB_HOST`, Plivo/Sarvam/voice secrets only); set `VOICE_API_URL=http://<voice private ip>:8081` on main and app servers                 |
| `Caddyfile.prod`            | `reverse_proxy` for `/voice/*` to `{$VOICE_UPSTREAM}` instead of `voice-server:8080`                                                                                                    |
| `monitoring/prometheus.yml` | The voice scrape target from a targets file, like crm-api                                                                                                                               |

Plivo's callback URL stays `https://<domain>/voice/...`, so nothing changes at Plivo. Keep the
dedicated-core plan (VDS) for this server: audio needs steady CPU.

**One voice copy only.** Live calls, who is online, call offers and the queue are held in that
process's memory. More than one voice copy needs: each call to record which copy owns it,
Plivo's per-call callback and audio URLs to point straight at that copy, and the in-memory
state moved to Postgres. About 1 to 2 weeks of work; Plivo's and Sarvam's limits on calls at
once usually come first.

### Step 3. Workers on their own servers (when jobs slow down pages)

Heavy jobs (imports, exports, AI, recordings) can starve page replies. Add a server role that
runs only `crm-worker`: in `deploy.sh` give app servers a service list per role
(`api`: crm-api + web; `worker`: crm-worker), and in Terraform a `worker_node_count` like
`app_node_count`. No code changes: the queue is already shared.

### Step 4. Database on its own server, plus a read copy

When Postgres uses most of the main server's CPU:

1. A bigger main server first (Contabo resizes in place). Cheapest fix.
2. Read copy: a Postgres streaming replica, then set `READ_REPLICA_URL` on crm-api. Read-only
   RPCs go there; a user who just saved stays on the primary for a few seconds.
3. Database alone on the main server: move the app containers off with steps 1–3, so the main
   server keeps only `db`, backups and monitoring. The connection settings (`DB_HOST`) already
   support this.

Backups, WAL shipping and `restore.sh` stay with the primary.

### Step 5. Web on its own (optional)

`web` holds no state and never touches the database. It can run on its own servers or a
hosting platform; only `WEB_UPSTREAMS` in Caddy (or DNS) changes. Next.js puts
`NEXT_PUBLIC_SUPABASE_URL` into the build, so it must point at the API's public URL.

### Step 6. Split crm-api by path (only if one part dominates)

crm-api is four routers in one process. `/functions/v1/*` handlers (`backend/crates/functions`)
are registered by name and could run as their own binary. To split:

- A new binary that mounts only the functions router (or only realtime).
- Caddy routes `/functions/v1/*` (or `/realtime/v1/*`) to its own upstream list.
- Every copy needs the same token-verifying public key (`JWT_SIGNING_KEY` / its public half and
  `JWT_PREVIOUS_PUBLIC_KEYS`), and the same database logins.

Only `crm-api` signs tokens; split services verify them.

### Step 7. A database per service (a separate project, not a config change)

The 800+ business rules live in Postgres as RPCs, and row-level security enforces tenant and
branch scope across shared tables (leads, customers, calls, bookings…). Giving a service its own
database means moving those rules into Rust, replacing cross-table joins with API calls or
events, and re-proving tenant isolation. Plan it only for a service with a clear boundary and a
measured need; the voice server is the best candidate (it already has its own `voice` schema).

## 4. Rules that keep splitting easy

- A new service gets its own database login with only the rights it needs.
- Background work goes through the Postgres job queue, never an in-memory list.
- Live updates go through `realtime.send` / `NOTIFY`, never a service-local channel.
- Nothing a service needs to keep between requests lives only in its memory, except the voice
  server's live calls (see step 2).
- Addresses of other services come from settings (`VOICE_API_URL`, `DB_HOST`,
  `READ_REPLICA_URL`, `*_UPSTREAMS`), never hard-coded hostnames.
- Secrets go only to the server that uses them (`deploy.sh` strips the rest).
