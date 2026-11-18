#!/usr/bin/env bash
# Fails when a TypeScript source changed after its Rust port (backend/port-ledger.toml),
# so a change on `main` is never silently missing from the Rust backend.
# Update the Rust side, then set that entry's source_commit to the new commit.
# The TypeScript sources live only on `main` (this branch removed them), so their history is
# read from LEDGER_REF: origin/main in CI, else the local main.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$root"
if [ -z "${LEDGER_REF:-}" ]; then
  for candidate in origin/main main; do
    if git rev-parse --verify --quiet "$candidate" >/dev/null; then LEDGER_REF="$candidate"; break; fi
  done
fi
[ -n "${LEDGER_REF:-}" ] || { echo "no main branch to compare against; set LEDGER_REF" >&2; exit 2; }
export LEDGER_REF
python3 - <<'PY'
import os, subprocess, sys, tomllib
ref = os.environ['LEDGER_REF']
ledger = tomllib.load(open('backend/port-ledger.toml', 'rb'))
stale = []
for kind in ('job', 'shared', 'function', 'service'):
    for entry in ledger.get(kind, []):
        if entry['status'] != 'ported':
            continue
        current = subprocess.check_output(
            ['git', 'log', '-1', '--format=%H', ref, '--', entry['source']]).decode().strip()
        if current != entry['source_commit']:
            stale.append(f"{entry['source']} changed in {current[:8]} after its port "
                         f"({entry['source_commit'][:8]}); update {entry['rust']}")
counts = {kind: sum(1 for e in ledger.get(kind, []) if e['status'] == 'ported')
          for kind in ('job', 'shared', 'function', 'service')}
print(f"ported: {counts['job']} jobs, {counts['shared']} shared, {counts['function']} functions, "
      f"{counts['service']} service files")
if stale:
    print('\n'.join(stale))
    sys.exit(1)
PY
