#!/bin/sh
# archive_command for Postgres. Without a backup destination configured (local, or before
# the bucket exists) WAL is kept locally rather than failing every segment.
[ -n "${WALG_S3_PREFIX:-}" ] || exit 0
exec wal-g wal-push "$1"
