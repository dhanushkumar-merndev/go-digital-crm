# Running the CRM on your own servers

Everything here runs the same product in Docker. Choose the size with one number:

| Layout                | How                                        | What runs where                                                                                                                                                                                    |
| --------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One VPS               | `app_node_count = 0`                       | The main server runs everything: Postgres, crm-api, crm-worker, crm-whatsapp, voice-server, web, Caddy, monitoring                                                                                 |
| Main plus app servers | `app_node_count = 2` (any number up to 10) | The main server as above, plus app servers running crm-api, crm-worker, crm-whatsapp and web. Caddy on the main server spreads requests over all of them and skips one that fails its health check |
| Plus a standby        | `standby_enabled = true`                   | A Hostinger server in a second company, kept ready to take over (database copy over WireGuard)                                                                                                     |

Adding servers is done on command (`terraform apply`, then `deploy.sh`). It is not automatic
scaling: both providers bill servers by the month.

## Folders

| Path                        | What                                                                       |
| --------------------------- | -------------------------------------------------------------------------- |
| `compose/compose.local.yml` | The whole product on a laptop                                              |
| `compose/compose.prod.yml`  | The servers. Profile `main` adds the database, voice, Caddy and monitoring |
| `compose/Caddyfile.prod`    | HTTPS, routing and load balancing                                          |
| `compose/monitoring/`       | Prometheus scrape config, alert rules, Alertmanager, blackbox, Loki, Alloy |
| `compose/prod.env.example`  | Every setting the servers need. Copy to `prod.env`; never commit it        |
| `docker/`                   | Images: `db` (Postgres 17 + pgvector + WAL-G), `web` (Next.js standalone)  |
| `terraform/`                | Servers as code: Contabo main and app servers, Hostinger standby, DNS      |
| `scripts/deploy.sh`         | Ships one release to every server                                          |
| `scripts/build-images.sh`   | Builds the local images, one at a time, sized to the machine               |
| `scripts/db-load.sh`        | Loads an empty database (schema, then optional data snapshot)              |
| `scripts/db-migrate.sh`     | Applies later database changes once each (`app_private.schema_versions`)   |
| `scripts/backup.sh`         | Daily full backup, weekly test restore (runs on the main server)           |
| `scripts/restore.sh`        | Rebuilds the database from backups, optionally to a moment in time         |

## First setup

1. **Images.** `.github/workflows/images.yml` builds and pushes them to
   `ghcr.io/<owner>/gdm/<name>:<git sha>` on every push to `vps-self-hosted` (or run it by
   hand): `crm-api`, `crm-worker`, `crm-whatsapp`, `voice-server` (from `backend/`), `db` and
   `web` (from `infra/docker/`). Next.js puts public values into the build, so set the
   repository variables `NEXT_PUBLIC_SUPABASE_URL=https://<domain>` and
   `NEXT_PUBLIC_SUPABASE_ANON_KEY=<ANON_KEY>` first. The voice image carries its speech and
   knowledge-base models, pinned and checksum-checked in `backend/Dockerfile.voice`.
   Servers only pull: set `IMAGE_REGISTRY=ghcr.io/<owner>/gdm`, `REGISTRY_USERNAME` and a
   `read:packages` token as `REGISTRY_PASSWORD` in `prod.env`.
   Locally, `scripts/build-images.sh` builds the `gdm/*:local` images one at a time with
   half the cores, so the machine stays usable.
2. **Settings.** `cp compose/prod.env.example compose/prod.env` and fill it. Keep
   `INTEGRATION_ENCRYPTION_KEY` the same as hosted, or saved connector secrets will not
   decrypt. Keep a copy of `BACKUP_ENCRYPTION_KEY` off the servers: backups cannot be read
   without it.
3. **Servers.**
   ```sh
   cd terraform/envs/production
   cp production.tfvars.example production.tfvars   # fill in IDs and your SSH key
   export CNTB_OAUTH2_CLIENT_ID=... CNTB_OAUTH2_CLIENT_SECRET=... CNTB_OAUTH2_USER=... CNTB_OAUTH2_PASS=...
   export HOSTINGER_API_TOKEN=...                     # only if the standby or DNS is used
   terraform init
   terraform plan -var-file=production.tfvars         # read it: applying orders servers
   terraform apply -var-file=production.tfvars
   terraform output -json inventory > inventory.json
   ```
   Each server prepares itself on first boot (`terraform/templates/bootstrap.sh.tftpl`):
   Docker, a `deploy` user with your key, SSH keys only, host firewall, swap.
4. **First deploy** (empty database):
   ```sh
   infra/scripts/deploy.sh --inventory infra/terraform/envs/production/inventory.json \
     --env-file infra/compose/prod.env --tag <sha> --init-db
   ```
   Point the domain at `main_ip` if Terraform does not manage the DNS. Caddy gets the
   certificate by itself once the name resolves.

## Every release

```sh
infra/scripts/deploy.sh --inventory .../inventory.json --env-file infra/compose/prod.env --tag <sha>
```

The main server goes first (database changes, then each service in turn, each waiting for its
health check), then the app servers one at a time. `--dry-run` writes the per-server files to a
temporary folder without touching any server.

## Growing

| Need                        | Change                                                                                          |
| --------------------------- | ----------------------------------------------------------------------------------------------- |
| More room for everyone      | A bigger `main_product_id` (Contabo resizes in place)                                           |
| More web and API capacity   | Raise `app_node_count`, `terraform apply`, refresh `inventory.json`, `deploy.sh`                |
| Fewer servers               | Lower `app_node_count`, run `deploy.sh` first so Caddy stops using them, then `terraform apply` |
| A second database for reads | Set `READ_REPLICA_URL`; read-only calls go there                                                |

WhatsApp numbers stay on the copy that holds them: a request reaching another copy is passed
to the owner (`PERSONAL_WHATSAPP_ADVERTISE_URL`, set by `deploy.sh`). The voice server stays
a single copy on the main server for now.

## Backups and recovery

| What         | When                                                         | Where it shows                    |
| ------------ | ------------------------------------------------------------ | --------------------------------- |
| WAL shipping | Continuously (each finished segment, at least once a minute) | Alert `WalArchiveFailing`         |
| Full backup  | Daily, 21:30 UTC (03:00 India), keeps 14                     | Alert `BackupLate` after 26 hours |
| Test restore | Weekly, Saturday 23:00 UTC                                   | Alert `BackupRestoreCheckFailed`  |

Restore on the main server:

```sh
/opt/gdm/bin/restore.sh --yes-replace-database                                   # newest state
/opt/gdm/bin/restore.sh --yes-replace-database --target-time '2026-11-16 09:30:00+05:30'
```

The database being replaced is kept as a separate Docker volume, never deleted.

If the main server is lost: `terraform apply -replace=module.stack.module.main.contabo_instance.this`,
refresh `inventory.json`, `deploy.sh` (without `--init-db`), `restore.sh`, then `deploy.sh` again.

## Monitoring

Grafana listens on the main server's loopback only:

```sh
ssh -L 3001:127.0.0.1:3001 deploy@<main_ip>    # then open http://127.0.0.1:3001
```

Start at **CRM overview**: it shows whether every service is up, whether the public site
answers, how many days the TLS certificate has left, the age of the last backup, and every
alert firing now. Each board links to the others (top right, "CRM boards").

### What is monitored

| Service                                                                                                                              | How Prometheus reads it                                                                                                               | Board                  | Alerts                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------- |
| crm-api                                                                                                                              | `/metrics`: requests and latency per surface **and per function** (`crm_api_function_*`), in flight, realtime sockets, DB pool        | crm-api, CRM capacity  | ServerErrors, RepliesSlow, FunctionErrors, DatabasePoolExhausted                      |
| crm-worker                                                                                                                           | `/metrics`: jobs by task and outcome, running; plus the queue in Postgres (`gdm_jobs_*`: ready, oldest wait, failed in the last hour) | Worker and jobs        | WorkerNotRunning, JobQueueStuck, JobsFailing                                          |
| Outside providers (Brevo, Tigris, Meta Graph, WhatsApp Cloud, MSG91, AI providers, Groq, Sarvam, IndiaMART, Turnstile, voice server) | `crm_provider_calls_total{provider,outcome}` and latency, counted by crm-api and crm-worker (`platform::outbound`)                    | Providers              | ProviderFailing                                                                       |
| voice-server                                                                                                                         | `/metrics`: live calls, calls by outcome, per-turn latency, Sarvam errors, LLM fallbacks, cost, panics                                | Voice AI               | VoicePanics, VoiceCallsFailing, VoiceReplySlow, SarvamErrors                          |
| crm-whatsapp                                                                                                                         | `/metrics`: connected numbers, disconnects by reason, send failures, memory                                                           | Personal WhatsApp      | WhatsAppSessionsDropped, WhatsAppSendsFailing                                         |
| web                                                                                                                                  | blackbox probe of `/api/health`                                                                                                       | CRM overview           | HealthCheckFailing                                                                    |
| Caddy                                                                                                                                | `:9180/metrics` (container network only)                                                                                              | — (in Prometheus)      | via PublicSiteDown                                                                    |
| Public site and TLS                                                                                                                  | blackbox-exporter probes `https://<domain>/`, `/health`, `/auth/v1/health`                                                            | CRM overview           | PublicSiteDown, CertExpiringSoon                                                      |
| Postgres                                                                                                                             | postgres-exporter, plus `monitoring/pg-queries.yml`                                                                                   | Postgres               | DatabaseDown, DatabaseConnectionsHigh, WalArchiveFailing, ReplicationSlotRetainingWal |
| Backups                                                                                                                              | node-exporter textfile from `backup.sh`                                                                                               | CRM overview           | BackupLate, BackupRestoreCheckFailed, RestoreRequested                                |
| Servers                                                                                                                              | node-exporter (every server)                                                                                                          | Servers and containers | ServiceDown, DiskFilling, DiskNearlyFull, MemoryLow, CpuBusy, CpuStealHigh            |
| Containers                                                                                                                           | cadvisor (every server)                                                                                                               | Servers and containers | ContainerRestarting, ContainerNearMemoryLimit                                         |
| Logs                                                                                                                                 | alloy on every server → Loki on main, 14 days                                                                                         | Logs                   | ServicePanicked, ErrorLogBurst (Loki ruler, `monitoring/loki-rules/`)                 |
| Monitoring itself                                                                                                                    | Watchdog → Healthchecks.io; Prometheus scrapes Prometheus, Alertmanager, Loki                                                         | —                      | Watchdog, TargetsMissing                                                              |

Boards are generated: edit `compose/grafana/dashboards/generate.py`, run it, commit the JSON.
`crm-capacity.json` is hand-made and left alone.

### Alerts

Alerts go by email (Alertmanager, `ALERT_*` settings). Two things cannot be watched from
the main server itself, because they take the watcher down with them. Set both up once:

1. **Dead-man switch.** On [healthchecks.io](https://healthchecks.io) (free) add a check with
   period 5 minutes and grace 10 minutes, and put its ping URL in `prod.env` as
   `HEALTHCHECKS_PING_URL`. The always-firing `Watchdog` alert pings it every 5 minutes;
   when the server, Prometheus or Alertmanager stops, the pings stop and Healthchecks emails
   you. Until it is set, `deploy.sh` warns on every deploy.
2. **Outside uptime check.** On UptimeRobot or Better Stack (free) add an HTTPS monitor for
   `https://<domain>/health`, every 5 minutes, alerting your email. This catches a network
   or DNS fault the server cannot see.

`RepliesSlow` and `CpuBusy` fire when the server nears the user count the stress test
measured for its size: time for the next size up.

## Stress test: how many users a size holds

Runs offline on a laptop, free. The server containers are pinned to as many cores as the
size has and capped at its memory; the data is a clean copy of production restored before
every run.

```sh
infra/scripts/stress.sh 2x8     # or 4x16, 8x32 (infra/compose/stress/sizes/)
infra/scripts/stress.sh 4x16 --ramp=50,100,200 --step=120 --think=3000
infra/scripts/stress.sh down
```

Watch it live in Grafana at `http://127.0.0.1:56130` (set "Server vCPUs" to the size). Each
run writes `stress-results/<time>-<size>/summary.md` with a row per user step and the
comfortable and maximum user counts. A user is a busy telecaller acting every 3 s: 80% page
views, 20% lead intake and follow-up writes (`backend/crates/load`).

## Security

- Only Caddy is public (80 and 443). The provider firewall and the host firewall both block
  everything else; SSH is open only to `admin_cidrs`.
- App ports are published on the private network only (on a single server, on loopback).
- The web container is not on the database network.
- Each service has its own database login. crm-api gets `prod.env` minus the secrets it
  never uses; app servers get placeholders for the main-only secrets.
- Terraform state holds server IDs and IP addresses, never application secrets.
