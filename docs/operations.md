# Operations guide

## Retaining Horizon source records

By default, sync stores normalized movements only. To retain the raw Horizon records used to create
each movement, pass `--keep-source-records` to `nostro sync` or `nostro serve`; library users can set
`sourceRecords: true` in `SyncOptions`. `nostro show <movement-id> --source` and
`GET /v1/movements/{id}/source-records` read the retained evidence. The API uses the `read` scope.

The median effect and its operation in the project fixtures use about 3.2 KB, or roughly 320 MB per
100,000 movements. Fees also retain their transaction records. The database controls compression.
This option only saves records encountered by future syncs; it does not backfill old movements, and
the records are not automatically pruned.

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

## Listing and removing tenants

`nostro` keeps multiple tenants in one database. Listing and removing tenants are
operator-only commands run directly against the database (they are not on
`StoreReader` and not exposed over the HTTP API):

```bash
nostro tenants --db /var/lib/nostro/nostro.db
nostro tenants --db /var/lib/nostro/nostro.db --json
```

Each row reports the tenant id, number of movements, journal entries and open
exceptions, and the first and last recorded activity timestamps.

To preview deleting a tenant that has left without changing anything:

```bash
nostro tenants remove acme --dry-run --db /var/lib/nostro/nostro.db
nostro tenants remove acme --dry-run --json --db /var/lib/nostro/nostro.db
```

To remove a tenant permanently:

```bash
# Interactive: asks you to type the tenant id to confirm.
nostro tenants remove acme --actor alice@example.com --reason "Contract ended" --db /var/lib/nostro/nostro.db

# Non-interactive / scripts:
nostro tenants remove acme --yes --actor automation --reason "Contract ended" --json --db /var/lib/nostro/nostro.db
```

Removal runs in a single transaction and deletes from every table with a
`tenant_id` column. The append-only triggers on the journal, period actions,
refund links, and event log remain in place and accept deletes only while
`removeTenant()` is running and only for the targeted tenant.

Removal refuses while the tenant still has any watched accounts or unrevoked API
keys and lists them so you can stop watching those accounts and revoke the keys
first. One audit row stays in `tenant_removals` with `id`, `removed_tenant_id`,
`removed_at`, `actor`, `reason`, and deleted row counts per table; it holds no
payment data.

> **Retention and backups:** Accounting records often must be kept for years by
> law, and existing database backups still hold the removed tenant's data until
> those backups expire or are rotated. Checking legal retention obligations and
> handling backups is the operator's responsibility.
