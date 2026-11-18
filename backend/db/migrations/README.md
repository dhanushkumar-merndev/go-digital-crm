# Database changes

One file per change, named `<yyyymmddhhmm>_<what>.sql`, applied in name order by
`infra/scripts/db-migrate.sh` (and by `deploy.sh` on the main server). Each file runs once in
its own transaction and is recorded in `app_private.schema_versions` with its checksum.

- Never edit a file after it has been applied anywhere: write a new one.
- To change a function, copy its current body from the database (`pg_get_functiondef`) and
  edit that, so a later fix is not reverted by an older copy.
- `backend/db/schema.sql` is the starting point and is not edited for changes.
