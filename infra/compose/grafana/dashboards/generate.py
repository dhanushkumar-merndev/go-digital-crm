#!/usr/bin/env python3
"""Writes the Grafana service boards into json/ (crm-capacity.json is hand-made and kept).

    python3 infra/compose/grafana/dashboards/generate.py

Edit the board definitions below, then run this and commit the JSON. Grafana loads json/
at start (provider.yml) and does not allow saving edits in the UI.
"""

import json
from pathlib import Path

OUT = Path(__file__).with_name("json")
PROM = {"type": "prometheus", "uid": "prometheus"}
LOKI = {"type": "loki", "uid": "loki"}


class Board:
    def __init__(self, uid, title, tags, refresh="30s", span="now-6h"):
        self.uid, self.title, self.tags = uid, title, tags
        self.refresh, self.span = refresh, span
        self.panels, self.vars = [], []
        self.x = self.y = self.row_h = 0
        self.next_id = 1

    def _place(self, w, h):
        if self.x + w > 24:
            self.x, self.y = 0, self.y + self.row_h
            self.row_h = 0
        pos = {"x": self.x, "y": self.y, "w": w, "h": h}
        self.x += w
        self.row_h = max(self.row_h, h)
        return pos

    def row(self, title):
        if self.x:
            self.x, self.y = 0, self.y + self.row_h
        self.panels.append(
            {"id": self._id(), "type": "row", "title": title, "collapsed": False,
             "gridPos": {"x": 0, "y": self.y, "w": 24, "h": 1}, "panels": []})
        self.y += 1
        self.row_h = 0

    def _id(self):
        self.next_id += 1
        return self.next_id

    def _targets(self, queries, ds):
        out = []
        for i, q in enumerate(queries):
            expr, legend = q if isinstance(q, tuple) else (q, "")
            out.append({"datasource": ds, "expr": expr, "legendFormat": legend,
                        "refId": chr(65 + i)})
        return out

    def stat(self, title, queries, unit="short", w=4, h=4, desc="", thresholds=None,
             mappings=None, decimals=None):
        steps = thresholds or [{"color": "green", "value": None}]
        defaults = {"unit": unit, "thresholds": {"mode": "absolute", "steps": steps}}
        if mappings:
            defaults["mappings"] = mappings
        if decimals is not None:
            defaults["decimals"] = decimals
        self.panels.append({
            "id": self._id(), "type": "stat", "title": title, "description": desc,
            "datasource": PROM, "gridPos": self._place(w, h),
            "targets": self._targets(queries, PROM),
            "fieldConfig": {"defaults": defaults, "overrides": []},
            "options": {"reduceOptions": {"calcs": ["lastNotNull"], "fields": "", "values": False},
                        "colorMode": "background", "graphMode": "none", "textMode": "auto",
                        "justifyMode": "auto", "orientation": "auto"}})

    def ts(self, title, queries, unit="short", w=12, h=8, desc="", stack=False, bars=False):
        custom = {"lineWidth": 2, "fillOpacity": 10 if not stack else 40,
                  "stacking": {"mode": "normal" if stack else "none"}}
        if bars:
            custom.update({"drawStyle": "bars", "fillOpacity": 80})
        self.panels.append({
            "id": self._id(), "type": "timeseries", "title": title, "description": desc,
            "datasource": PROM, "gridPos": self._place(w, h),
            "targets": self._targets(queries, PROM),
            "fieldConfig": {"defaults": {"unit": unit, "custom": custom}, "overrides": []},
            "options": {"legend": {"displayMode": "table", "placement": "bottom",
                                   "calcs": ["mean", "max", "lastNotNull"]},
                        "tooltip": {"mode": "multi", "sort": "desc"}}})

    def table(self, title, queries, w=24, h=8, desc="", unit="short"):
        targets = self._targets(queries, PROM)
        for t in targets:
            t.update({"instant": True, "format": "table"})
        self.panels.append({
            "id": self._id(), "type": "table", "title": title, "description": desc,
            "datasource": PROM, "gridPos": self._place(w, h), "targets": targets,
            "fieldConfig": {"defaults": {"unit": unit}, "overrides": []},
            "transformations": [{"id": "merge", "options": {}},
                                {"id": "organize", "options": {"excludeByName": {"Time": True}}}],
            "options": {"showHeader": True, "cellHeight": "sm"}})

    def logs(self, title, expr, w=24, h=16):
        self.panels.append({
            "id": self._id(), "type": "logs", "title": title, "datasource": LOKI,
            "gridPos": self._place(w, h),
            "targets": [{"datasource": LOKI, "expr": expr, "refId": "A"}],
            "options": {"showTime": True, "wrapLogMessage": True, "sortOrder": "Descending",
                        "enableLogDetails": True, "dedupStrategy": "none"}})

    def loki_ts(self, title, expr, legend, w=24, h=7):
        self.panels.append({
            "id": self._id(), "type": "timeseries", "title": title, "datasource": LOKI,
            "gridPos": self._place(w, h),
            "targets": [{"datasource": LOKI, "expr": expr, "legendFormat": legend, "refId": "A"}],
            "fieldConfig": {"defaults": {"custom": {"drawStyle": "bars", "fillOpacity": 80,
                                                    "stacking": {"mode": "normal"}}},
                            "overrides": []},
            "options": {"legend": {"displayMode": "list", "placement": "bottom"},
                        "tooltip": {"mode": "multi"}}})

    def var(self, name, label, query, ds=PROM, multi=True):
        self.vars.append({
            "name": name, "label": label, "type": "query", "datasource": ds,
            "query": query, "refresh": 2, "includeAll": True, "multi": multi,
            "allValue": ".*", "current": {"text": "All", "value": "$__all"}, "sort": 1})

    def write(self):
        board = {
            "uid": self.uid, "title": self.title, "tags": self.tags, "timezone": "browser",
            "schemaVersion": 41, "version": 1, "refresh": self.refresh,
            "time": {"from": self.span, "to": "now"}, "annotations": {"list": []},
            "templating": {"list": self.vars}, "panels": self.panels,
            "links": [{"title": "CRM boards", "type": "dashboards", "tags": ["crm"],
                       "asDropdown": True, "includeVars": False, "keepTime": True}]}
        (OUT / f"{self.uid}.json").write_text(json.dumps(board, indent=2) + "\n")


RED_AT = lambda v: [{"color": "green", "value": None}, {"color": "red", "value": v}]
AMBER_RED = lambda a, r: [{"color": "green", "value": None}, {"color": "orange", "value": a},
                          {"color": "red", "value": r}]
UPDOWN = [{"type": "value", "options": {"0": {"text": "DOWN", "color": "red"},
                                        "1": {"text": "UP", "color": "green"}}}]


def overview():
    b = Board("crm-overview", "CRM overview", ["crm", "overview"])
    b.row("Is everything up?")
    for job in ["crm-api", "crm-worker", "crm-whatsapp", "voice-server", "postgres", "caddy",
                "node", "loki"]:
        b.stat(job, [f'min(up{{job="{job}"}}) or vector(0)'], w=3, h=3,
               thresholds=[{"color": "red", "value": None}, {"color": "green", "value": 1}],
               mappings=UPDOWN)
    b.stat("Public site", ['min(probe_success{job="blackbox-public"}) or vector(0)'], w=4, h=3,
           thresholds=[{"color": "red", "value": None}, {"color": "green", "value": 1}],
           mappings=UPDOWN, desc="Probed from the main server through Caddy and TLS.")
    b.stat("TLS certificate days left",
           ['min((probe_ssl_earliest_cert_expiry{job="blackbox-public"} - time()) / 86400)'],
           unit="none", w=4, h=3, decimals=0,
           thresholds=[{"color": "red", "value": None}, {"color": "orange", "value": 7},
                       {"color": "green", "value": 14}])
    b.stat("Alerts firing now", ['count(ALERTS{alertstate="firing",alertname!="Watchdog"}) or vector(0)'],
           w=4, h=3, thresholds=AMBER_RED(1, 3))
    b.stat("Hours since last backup",
           ["(time() - gdm_backup_last_success_timestamp_seconds) / 3600"], unit="none", w=4, h=3,
           decimals=1, thresholds=AMBER_RED(24, 26))
    b.stat("Signed-in browser tabs", ["sum(crm_api_realtime_sockets)"], w=4, h=3)
    b.stat("Live AI calls", ["sum(voice_active_calls) or vector(0)"], w=4, h=3)
    b.table("Firing alerts", ['ALERTS{alertstate="firing",alertname!="Watchdog"}'], h=6,
            desc="Each row is an alert Prometheus is sending to Alertmanager now.")
    b.row("Health checks")
    b.table("Probe results", [
        ('probe_success{job=~"blackbox-.*"}', "up"),
        ('probe_http_status_code{job=~"blackbox-.*"}', "status"),
        ('probe_duration_seconds{job=~"blackbox-.*"}', "seconds")], h=8)
    b.ts("Probe time", [('probe_duration_seconds{job=~"blackbox-.*"}', "{{instance}}")], unit="s",
         w=24)
    b.row("Traffic at a glance")
    b.ts("Requests per second by surface",
         [("sum by (surface) (rate(crm_api_requests_total[5m]))", "{{surface}}")], unit="reqps")
    b.ts("Server errors per second",
         [('sum by (surface) (rate(crm_api_requests_total{status="5xx"}[5m]))', "{{surface}}"),
          ('sum by (provider) (rate(crm_provider_calls_total{outcome!="ok"}[5m]))',
           "provider {{provider}}")], unit="reqps")
    b.write()


def api():
    b = Board("crm-api", "crm-api", ["crm", "api"])
    b.var("function", "Function", 'label_values(crm_api_function_requests_total, function)')
    b.row("Overall")
    b.stat("Requests / s", ["sum(rate(crm_api_requests_total[5m]))"], unit="reqps")
    b.stat("p95 reply (database calls)", [
        'histogram_quantile(0.95, sum by (le) (rate(crm_api_request_duration_seconds_bucket{surface="rest"}[5m])))'],
        unit="s", thresholds=AMBER_RED(0.3, 0.5))
    b.stat("5xx share", [
        'sum(rate(crm_api_requests_total{status="5xx"}[5m])) / clamp_min(sum(rate(crm_api_requests_total[5m])), 1e-9)'],
        unit="percentunit", thresholds=AMBER_RED(0.005, 0.01))
    b.stat("In flight", ["sum(crm_api_requests_in_flight)"])
    b.stat("Realtime sockets", ["sum(crm_api_realtime_sockets)"])
    b.stat("Idle DB connections", ["sum(crm_api_db_pool_idle)"],
           thresholds=[{"color": "red", "value": None}, {"color": "green", "value": 1}])
    b.ts("Requests per second by surface and status",
         [("sum by (surface, status) (rate(crm_api_requests_total[5m]))", "{{surface}} {{status}}")],
         unit="reqps")
    b.ts("p95 reply by surface", [(
        "histogram_quantile(0.95, sum by (le, surface) (rate(crm_api_request_duration_seconds_bucket[5m])))",
        "{{surface}}")], unit="s")
    b.ts("DB pool per instance", [("crm_api_db_pool_connections", "open {{instance}}"),
                                  ("crm_api_db_pool_idle", "idle {{instance}}")], w=24)
    b.row("Functions (/functions/v1/…)")
    b.table("Busiest and failing functions (last hour)", [
        ('sum by (function) (increase(crm_api_function_requests_total{function=~"$function"}[1h]))', "calls"),
        ('sum by (function) (increase(crm_api_function_requests_total{function=~"$function",status="5xx"}[1h]))', "5xx"),
        ('sum by (function) (increase(crm_api_function_requests_total{function=~"$function",status="4xx"}[1h]))', "4xx"),
        ('histogram_quantile(0.95, sum by (le, function) (rate(crm_api_function_duration_seconds_bucket{function=~"$function"}[1h])))', "p95 s")],
        h=10)
    b.ts("Calls per second by function", [(
        'sum by (function) (rate(crm_api_function_requests_total{function=~"$function"}[5m]))',
        "{{function}}")], unit="reqps")
    b.ts("p95 by function", [(
        'histogram_quantile(0.95, sum by (le, function) (rate(crm_api_function_duration_seconds_bucket{function=~"$function"}[5m])))',
        "{{function}}")], unit="s")
    b.ts("5xx by function", [(
        'sum by (function) (rate(crm_api_function_requests_total{function=~"$function",status="5xx"}[5m]))',
        "{{function}}")], unit="reqps", w=24)
    b.write()


def jobs():
    b = Board("crm-jobs", "Worker and jobs", ["crm", "worker"])
    b.var("task", "Task", "label_values(crm_worker_jobs_total, task)")
    b.row("Now")
    b.stat("Workers up", ['sum(up{job="crm-worker"}) or vector(0)'],
           thresholds=[{"color": "red", "value": None}, {"color": "green", "value": 1}])
    b.stat("Jobs running", ["sum(crm_worker_jobs_running)"])
    b.stat("Ready, waiting to start", ["sum(gdm_jobs_ready) or vector(0)"],
           thresholds=AMBER_RED(50, 500))
    b.stat("Oldest ready job waited", ["max(gdm_jobs_oldest_ready_seconds) or vector(0)"], unit="s",
           thresholds=AMBER_RED(120, 600))
    b.stat("Failed (last hour)", ['sum(gdm_jobs_finished_1h_count{status="failed"}) or vector(0)'],
           thresholds=AMBER_RED(1, 20))
    b.stat("Scheduled later", ["sum(gdm_jobs_queued) - sum(gdm_jobs_ready) or vector(0)"])
    b.row("Per task")
    b.table("Tasks (last hour, from the database)", [
        ('sum by (task) (gdm_jobs_finished_1h_count{status="succeeded"})', "succeeded"),
        ('sum by (task) (gdm_jobs_finished_1h_count{status="failed"})', "failed"),
        ('sum by (task) (gdm_jobs_finished_1h_count{status="cancelled"})', "cancelled"),
        ("sum by (task) (gdm_jobs_ready)", "ready now"),
        ("max by (task) (gdm_jobs_oldest_ready_seconds)", "oldest wait s")], h=10)
    b.ts("Finished per minute by outcome", [(
        'sum by (outcome) (rate(crm_worker_jobs_total{task=~"$task"}[5m])) * 60', "{{outcome}}")],
        stack=True)
    b.ts("Failures per minute by task", [(
        'sum by (task) (rate(crm_worker_jobs_total{task=~"$task",outcome=~"failed|retried"}[5m])) * 60',
        "{{task}}")])
    b.ts("Ready jobs by task", [('sum by (task) (gdm_jobs_ready{task=~"$task"})', "{{task}}")])
    b.ts("Oldest ready wait by task", [(
        'max by (task) (gdm_jobs_oldest_ready_seconds{task=~"$task"})', "{{task}}")], unit="s")
    b.ts("Running by task", [('sum by (task) (crm_worker_jobs_running{task=~"$task"})', "{{task}}")],
         w=24)
    b.write()


def providers():
    b = Board("crm-providers", "Providers", ["crm", "providers"])
    b.var("provider", "Provider", "label_values(crm_provider_calls_total, provider)")
    b.table("Calls in the last hour", [
        ('sum by (provider) (increase(crm_provider_calls_total{provider=~"$provider"}[1h]))', "calls"),
        ('sum by (provider) (increase(crm_provider_calls_total{provider=~"$provider",outcome="rejected"}[1h]))', "rejected (4xx)"),
        ('sum by (provider) (increase(crm_provider_calls_total{provider=~"$provider",outcome="error"}[1h]))', "error (5xx / timeout)"),
        ('histogram_quantile(0.95, sum by (le, provider) (rate(crm_provider_call_duration_seconds_bucket{provider=~"$provider"}[1h])))', "p95 s")],
        h=9, desc="Counted in crm-api and crm-worker. Rejected usually means a bad or expired key.")
    b.ts("Failure share by provider", [(
        'sum by (provider) (rate(crm_provider_calls_total{provider=~"$provider",outcome!="ok"}[10m])) / clamp_min(sum by (provider) (rate(crm_provider_calls_total{provider=~"$provider"}[10m])), 1e-9)',
        "{{provider}}")], unit="percentunit")
    b.ts("p95 latency by provider", [(
        'histogram_quantile(0.95, sum by (le, provider) (rate(crm_provider_call_duration_seconds_bucket{provider=~"$provider"}[10m])))',
        "{{provider}}")], unit="s")
    b.ts("Calls per minute by provider and outcome", [(
        'sum by (provider, outcome) (rate(crm_provider_calls_total{provider=~"$provider"}[5m])) * 60',
        "{{provider}} {{outcome}}")], w=24)
    b.row("Voice providers (from the voice server)")
    b.ts("Sarvam errors per minute", [(
        "sum by (service, code) (rate(sarvam_errors_total[5m])) * 60", "{{service}} {{code}}")])
    b.ts("LLM retries and fallbacks per minute", [
        ("sum by (model) (rate(llm_retries_total[5m])) * 60", "retry {{model}}"),
        ("sum(rate(llm_fallbacks_total[5m])) * 60", "fallback")])
    b.write()


def voice():
    b = Board("crm-voice", "Voice AI", ["crm", "voice"])
    b.row("Now")
    b.stat("Live AI calls", ["sum(voice_active_calls) or vector(0)"])
    b.stat("Live staff calls", ["sum(voice_live_staff_legs) or vector(0)"])
    b.stat("Desk screens open", ["sum(voice_desk_screens) or vector(0)"])
    b.stat("Panics (24h)", ["sum(increase(voice_panics_total[24h])) or vector(0)"],
           thresholds=RED_AT(1))
    b.stat("Spend today (₹)", ["sum(increase(voice_cost_paise_total[24h])) / 100 or vector(0)"],
           unit="none", decimals=0)
    b.stat("CPU used of limit", ["sum(voice_cpu_cores_used) / sum(voice_cpu_limit_cores)"],
           unit="percentunit", thresholds=AMBER_RED(0.7, 0.9))
    b.row("Calls")
    b.ts("Calls finished per hour by outcome", [(
        "sum by (outcome) (increase(voice_calls_total[1h]))", "{{outcome}}")], stack=True, bars=True)
    b.ts("Live calls", [("sum(voice_active_calls)", "AI"), ("sum(voice_live_staff_legs)", "staff")])
    b.row("How fast the agent answers")
    b.ts("p95 per turn stage (ms after the caller stops)", [(
        "histogram_quantile(0.95, sum by (le, stage) (rate(voice_turn_stage_ms_bucket[10m])))",
        "{{stage}}")], unit="ms")
    b.ts("Greeting latency p50 / p95", [
        ("histogram_quantile(0.5, sum by (le) (rate(voice_greeting_latency_ms_bucket[10m])))", "p50"),
        ("histogram_quantile(0.95, sum by (le) (rate(voice_greeting_latency_ms_bucket[10m])))", "p95")],
        unit="ms")
    b.ts("Audio gaps per minute", [
        ("sum(rate(voice_playout_gaps_total[5m])) * 60", "playout gaps"),
        ("sum(rate(voice_relay_gaps_total[5m])) * 60", "relay gaps"),
        ("sum(rate(voice_barge_ins_total[5m])) * 60", "barge-ins")])
    b.ts("Provider errors per minute", [
        ("sum by (service) (rate(sarvam_errors_total[5m])) * 60", "sarvam {{service}}"),
        ("sum(rate(voice_tts_failures_total[5m])) * 60", "tts failures"),
        ("sum(rate(llm_fallbacks_total[5m])) * 60", "llm fallbacks")])
    b.row("Cost and usage")
    b.ts("Spend per hour by service (₹)", [(
        "sum by (service) (increase(voice_cost_paise_total[1h])) / 100", "{{service}}")],
        stack=True, bars=True)
    b.ts("LLM tokens per minute", [(
        "sum by (kind) (rate(voice_llm_tokens_total[5m])) * 60", "{{kind}}")])
    b.ts("HTTP requests by route", [(
        'sum by (route, status) (rate(http_requests_total{job="voice-server"}[5m]))',
        "{{route}} {{status}}")], unit="reqps", w=24)
    b.write()


def whatsapp():
    b = Board("crm-whatsapp", "Personal WhatsApp", ["crm", "whatsapp"])
    b.stat("Connected numbers", ["sum(crm_whatsapp_sessions)"], w=6)
    b.stat("Copies up", ['sum(up{job="crm-whatsapp"}) or vector(0)'], w=6,
           thresholds=[{"color": "red", "value": None}, {"color": "green", "value": 1}])
    b.stat("Send failures (1h)", ["sum(increase(crm_whatsapp_send_failures_total[1h]))"], w=6,
           thresholds=AMBER_RED(1, 10))
    b.stat("Logged out (24h)", ['sum(increase(crm_whatsapp_disconnects_total{reason="logged_out"}[24h]))'],
           w=6, thresholds=AMBER_RED(1, 5))
    b.ts("Connected numbers per copy", [("crm_whatsapp_sessions", "{{instance}}")])
    b.ts("Disconnects per hour by reason", [(
        "sum by (reason) (increase(crm_whatsapp_disconnects_total[1h]))", "{{reason}}")],
        stack=True, bars=True)
    b.ts("Memory per copy", [("crm_whatsapp_rss_bytes", "{{instance}}")], unit="bytes")
    b.ts("Requests forwarded to the owning copy / min", [(
        "sum(rate(crm_whatsapp_forwarded_total[5m])) * 60", "forwarded")])
    b.write()


def postgres():
    b = Board("crm-postgres", "Postgres", ["crm", "database"])
    db = 'datname="postgres"'
    b.stat("Up", ["min(pg_up)"], thresholds=[{"color": "red", "value": None}, {"color": "green", "value": 1}],
           mappings=UPDOWN)
    b.stat("Connections used", ["sum(pg_stat_activity_count) / max(pg_settings_max_connections)"],
           unit="percentunit", thresholds=AMBER_RED(0.6, 0.8))
    b.stat("Cache hit", [f"sum(rate(pg_stat_database_blks_hit{{{db}}}[5m])) / clamp_min(sum(rate(pg_stat_database_blks_hit{{{db}}}[5m])) + sum(rate(pg_stat_database_blks_read{{{db}}}[5m])), 1)"],
           unit="percentunit", decimals=2,
           thresholds=[{"color": "red", "value": None}, {"color": "orange", "value": 0.95},
                       {"color": "green", "value": 0.99}])
    b.stat("Database size", [f"sum(pg_database_size_bytes{{{db}}})"], unit="bytes")
    b.stat("WAL archive failures (24h)", ["sum(increase(pg_stat_archiver_failed_count[24h]))"],
           thresholds=RED_AT(1))
    b.stat("Deadlocks (24h)", [f"sum(increase(pg_stat_database_deadlocks{{{db}}}[24h]))"],
           thresholds=AMBER_RED(1, 10))
    b.ts("Transactions per second", [
        (f"sum(rate(pg_stat_database_xact_commit{{{db}}}[5m]))", "commits"),
        (f"sum(rate(pg_stat_database_xact_rollback{{{db}}}[5m]))", "rollbacks")])
    b.ts("Connections by state", [(f"sum by (state) (pg_stat_activity_count{{{db}}})", "{{state}}")],
         stack=True)
    b.ts("Rows per second", [
        (f"sum(rate(pg_stat_database_tup_fetched{{{db}}}[5m]))", "fetched"),
        (f"sum(rate(pg_stat_database_tup_inserted{{{db}}}[5m]))", "inserted"),
        (f"sum(rate(pg_stat_database_tup_updated{{{db}}}[5m]))", "updated"),
        (f"sum(rate(pg_stat_database_tup_deleted{{{db}}}[5m]))", "deleted")])
    b.ts("Locks by mode", [(f"sum by (mode) (pg_locks_count{{{db}}})", "{{mode}}")])
    b.ts("Temp files written / s", [(f"sum(rate(pg_stat_database_temp_bytes{{{db}}}[5m]))", "temp bytes")],
         unit="Bps")
    b.ts("WAL kept by replication slots", [(
        "max by (slot_name) (gdm_replication_slots_retained_bytes)", "{{slot_name}}")], unit="bytes")
    b.write()


def hosts():
    b = Board("crm-hosts", "Servers and containers", ["crm", "hosts"])
    b.var("instance", "Server", 'label_values(node_uname_info, instance)')
    inst = 'instance=~"$instance"'
    b.stat("Servers", ["count(node_uname_info)"])
    b.stat("CPU busy", [f'1 - avg(rate(node_cpu_seconds_total{{mode="idle",{inst}}}[5m]))'],
           unit="percentunit", thresholds=AMBER_RED(0.6, 0.8))
    b.stat("CPU steal", [f'avg(rate(node_cpu_seconds_total{{mode="steal",{inst}}}[5m]))'],
           unit="percentunit", thresholds=AMBER_RED(0.05, 0.1))
    b.stat("Memory free", [f"min(node_memory_MemAvailable_bytes{{{inst}}} / node_memory_MemTotal_bytes{{{inst}}})"],
           unit="percentunit",
           thresholds=[{"color": "red", "value": None}, {"color": "orange", "value": 0.1},
                       {"color": "green", "value": 0.2}])
    b.stat("Fullest disk", [f'max(1 - node_filesystem_avail_bytes{{fstype!~"tmpfs|overlay",{inst}}} / node_filesystem_size_bytes{{fstype!~"tmpfs|overlay",{inst}}})'],
           unit="percentunit", thresholds=AMBER_RED(0.7, 0.85))
    b.stat("Container restarts (24h)", ['sum(changes(container_start_time_seconds{container_label_com_docker_compose_service!=""}[24h]))'],
           thresholds=AMBER_RED(1, 5))
    b.ts("CPU by mode", [(f'sum by (instance, mode) (rate(node_cpu_seconds_total{{mode!="idle",{inst}}}[5m]))',
                          "{{instance}} {{mode}}")], stack=True)
    b.ts("Memory available", [(f"node_memory_MemAvailable_bytes{{{inst}}}", "{{instance}}")], unit="bytes")
    b.ts("Disk used", [(f'1 - node_filesystem_avail_bytes{{fstype!~"tmpfs|overlay",{inst}}} / node_filesystem_size_bytes{{fstype!~"tmpfs|overlay",{inst}}}',
                        "{{instance}} {{mountpoint}}")], unit="percentunit")
    b.ts("Network", [
        (f'sum by (instance) (rate(node_network_receive_bytes_total{{device!~"lo|veth.*|docker.*|br-.*",{inst}}}[5m]))', "in {{instance}}"),
        (f'sum by (instance) (rate(node_network_transmit_bytes_total{{device!~"lo|veth.*|docker.*|br-.*",{inst}}}[5m]))', "out {{instance}}")],
        unit="Bps")
    b.row("Containers")
    svc = "container_label_com_docker_compose_service"
    b.ts("CPU by container (vCPUs)", [(
        f'sum by ({svc}) (rate(container_cpu_usage_seconds_total{{{svc}!=""}}[5m]))', f"{{{{{svc}}}}}")])
    b.ts("Memory by container", [(
        f'sum by ({svc}) (container_memory_working_set_bytes{{{svc}!=""}})', f"{{{{{svc}}}}}")], unit="bytes")
    b.table("Memory used of limit", [(
        f'max by ({svc}, instance) (container_memory_working_set_bytes{{{svc}!=""}} / (container_spec_memory_limit_bytes > 0))',
        "used")], unit="percentunit", h=9)
    b.write()


def logs():
    b = Board("crm-logs", "Logs", ["crm", "logs"], refresh="", span="now-1h")
    b.var("service", "Service", "label_values(service)", ds=LOKI)
    b.var("level", "Level", "label_values(level)", ds=LOKI)
    b.vars.append({"name": "search", "label": "Contains", "type": "textbox", "query": "",
                   "current": {"text": "", "value": ""}})
    b.loki_ts("Log lines per minute by level",
              'sum by (level) (count_over_time({service=~"$service", level=~"$level"} |= "$search" [1m]))',
              "{{level}}")
    b.logs("Logs", '{service=~"$service", level=~"$level"} |= "$search"')
    b.write()


if __name__ == "__main__":
    for build in (overview, api, jobs, providers, voice, whatsapp, postgres, hosts, logs):
        build()
    print("wrote", ", ".join(sorted(p.name for p in OUT.glob("*.json"))))
