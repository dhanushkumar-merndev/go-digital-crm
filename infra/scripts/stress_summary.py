"""Writes summary.md for one stress.sh run: the crm-load step table joined with the server
CPU and database memory Prometheus saw during each step, and the user counts the size holds.

Usage (stress.sh calls it): stress_summary.py <out dir> <size> <cores> <think ms> <read %> <step s>
"""

import json
import re
import sys
from pathlib import Path

out, size, cores, think, read_share, step = sys.argv[1:7]
out = Path(out)
cores = int(cores)


def series(name):
    try:
        result = json.loads((out / f"prom-{name}.json").read_text())["data"]["result"]
    except (OSError, KeyError, ValueError):
        return {}
    if not result:
        return {}
    return {int(float(t)): float(v) for t, v in result[0]["values"]}


stage = series("stage")
cpu, dbcpu, dbmem = series("cpu"), series("dbcpu"), series("dbmem")


def per_stage(values, how):
    groups = {}
    times = sorted(stage)
    for t in times:
        users = int(stage[t])
        if users and t in values:
            groups.setdefault(users, []).append(values[t])
    result = {}
    for users, vals in groups.items():
        # Skip the first 15 s of each step: users are still starting.
        vals = vals[3:] or vals
        result[users] = how(vals)
    return result


cpu_avg = per_stage(cpu, lambda v: sum(v) / len(v))
dbcpu_avg = per_stage(dbcpu, lambda v: sum(v) / len(v))
dbmem_max = per_stage(dbmem, max)

rows = []
line = re.compile(r"^\s*(\d+)\s+([\d.]+)\s+(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(\d+)\s+(\d+)\s*$")
for text in (out / "load.txt").read_text().splitlines():
    match = line.match(text)
    if match:
        users, rps, r50, r95, rerr, wps, w50, w95, werr = match.groups()
        rows.append(
            dict(users=int(users), rps=float(rps), r50=int(r50), r95=int(r95), rerr=int(rerr),
                 wps=float(wps), w50=int(w50), w95=int(w95), werr=int(werr))
        )

comfortable = maximum = 0
table = []
for row in rows:
    users = row["users"]
    share = cpu_avg.get(users, 0) / cores
    errors = row["rerr"] + row["werr"]
    if errors == 0 and row["r95"] <= 300 and row["w95"] <= 800 and share <= 0.70:
        comfortable = users
    if errors == 0 and row["r95"] <= 800 and row["w95"] <= 2000 and share <= 0.95:
        maximum = users
    table.append(
        f"| {users} | {row['rps']:.0f} | {row['r50']} | {row['r95']} | {row['wps']:.1f} | "
        f"{row['w50']} | {row['w95']} | {errors} | {share * 100:.0f}% | "
        f"{dbcpu_avg.get(users, 0):.2f} | {dbmem_max.get(users, 0) / 2**30:.2f} GiB |"
    )

summary = f"""# Stress run: {size} server ({cores} vCPU)

Server containers (Postgres, crm-api, crm-worker, Caddy) pinned together to {cores} E-cores
of an i7-14700K, with the size's memory limits. Copy of production data (Nov 13 snapshot),
restored clean before the run. Offline: no internet, no provider keys.

Each user is a telecaller who acts every {int(think) / 1000:.0f} s on average (0.5x to 1.5x):
{read_share}% page views (My Leads, Follow-ups, lead detail, plus the reminder and
call-bar polls), the rest lead intake or follow-up writes. {step} s per step.

| Users | Reads/s | Read p50 ms | Read p95 ms | Writes/s | Write p50 ms | Write p95 ms | Errors | Server CPU | DB cores | DB memory |
| ----: | ------: | ----------: | ----------: | -------: | -----------: | -----------: | -----: | ---------: | -------: | --------: |
{chr(10).join(table)}

## What this size holds

- **Comfortable: {comfortable or 'under ' + str(rows[0]['users'] if rows else '?')} users** (read p95 under 300 ms, writes under 800 ms,
  no errors, server CPU under 70% so there is headroom for spikes and background jobs).
- **Maximum: {maximum or 'under ' + str(rows[0]['users'] if rows else '?')} users** before people notice slow pages (read p95
  under 800 ms, CPU under 95%).

A user here is a busy telecaller clicking every {int(think) / 1000:.0f} s all day. Managers and
operations staff act far less often, so a dealership's head count can be 2 to 3 times these
numbers. A VPS vCPU is usually a little slower than this E-core; take about 20% off for
a shared-core plan.
"""
(out / "summary.md").write_text(summary)
print(summary)
