# Operations guide

## Rechecking or backfilling a ledger range

Use `nostro reingest --account G... --from <ledger> --to <ledger>` to compare both Horizon feeds
over an inclusive range. The dry run is read-only; `--json` prints every `same`, `missing`,
`different`, and `extra` outcome, plus ranges Horizon cannot check. Differences exit 1. Ledgers before
Horizon's retained window or after its current latest ledger are marked not checked, and extras are
reported only inside the retained window.

Add `--apply` to insert missing movements as pending and open `SOURCE_GAP_DETECTED` exceptions for
changed facts. Extra stored movements are kept. The command does not move the sync cursor, so it is
safe to run alongside `nostro serve`. A stopped run reports its reading cursor and `nextFrom`; repeat
with the reported `--from` ledger (overlap is safe because movements are deduplicated).

## Safe shutdown and restart

`nostro serve` and `nostro sync` are safe to stop with `SIGTERM` or `SIGINT`.
The current pull is allowed to finish, and the cursor is committed in the same
transaction as its movements. Stop the process, then run the same command again:
it resumes from the saved cursor and the movement identity constraint makes a
replayed page harmless.

For a controlled deployment, send `SIGTERM`, wait for the process to exit with
status 0, and only then replace the container or database volume. A forced kill
may leave an unfinished transaction, but it cannot leave a partially advanced
cursor.

## SQLite backup and restore

Stop writers before copying a SQLite database. The simplest portable backup is:

```bash
nostro serve --db /var/lib/nostro/nostro.db &
PID=$!
kill -TERM "$PID"
wait "$PID"
cp --reflink=auto /var/lib/nostro/nostro.db /backups/nostro-$(date -u +%Y%m%dT%H%M%SZ).db
```

Restore by replacing the database while the service is stopped, then verify the
schema and invariants before accepting traffic:

```bash
cp /backups/nostro-20261124T120000Z.db /var/lib/nostro/nostro.db
nostro doctor --db /var/lib/nostro/nostro.db
nostro serve --db /var/lib/nostro/nostro.db
```

For PostgreSQL and MySQL, use consistent snapshot tools (`pg_dump --format=custom`
/ `pg_restore`, or `mysqldump --single-transaction`). Never copy live database
files from those servers.

CI runs `scripts/check-backup-restore.mjs` against a migrated SQLite database to
ensure a backup can be restored and opened by the current binary.
