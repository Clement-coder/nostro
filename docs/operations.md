# Operations guide

## Import history older than Horizon

First sync the account on the target network so the database contains its first Horizon movement.
Then query Hubble's public `crypto-stellar.crypto_stellar.token_transfers` table and import the JSONL:

```sh
ACCOUNT=G...
START=2015-09-30
END=$(date -u +%Y-%m-%d)
bq query --use_legacy_sql=false --format=json \
  --parameter="account:STRING:${ACCOUNT}" \
  --parameter="start:TIMESTAMP:${START} 00:00:00+00" \
  --parameter="end:TIMESTAMP:${END} 00:00:00+00" \
  < fixtures/hubble/query.sql \
  | jq -r '.[].row' > export.jsonl
nostro import-history --network public --account "$ACCOUNT" --file export.jsonl --json
```

The query uses the data-dictionary names `closed_at`, `amount_raw`, `event_topic`, `from`, `to`,
`asset_type`, `asset_code`, and `asset_issuer`; it joins `history_transactions` by
`transaction_hash` to attach `memo_type` and `memo`. Hubble marks `amount` as deprecated: its fixed
seven-decimal scaling is wrong for some tokens, so the importer reads exact `amount_raw` strings.
The TTP dictionary documents negative fee rows as refunds; fee rows are summed per transaction.
See the [Hubble token transfer data dictionary](https://github.com/stellar/stellar-dbt-public/blob/master/models/docs/sources/token_transfers_raw.md),
the [curated token transfer model](https://github.com/stellar/stellar-dbt-public/blob/master/models/marts/tokens/transfers/token_transfers.yml),
and the [transaction memo dictionary](https://github.com/stellar/stellar-dbt-public/blob/master/models/docs/sources/history_transactions.md).

`import-history` streams rows and commits batches of 500. It skips and counts rows at or after the
first Horizon movement and contract-token rows. It refuses accounts with an opening balance. Keep the
date range no later than your intended backfill: BigQuery partitions this table by `closed_at`, and
the account filter does not avoid scanning unrelated rows in the selected dates. BigQuery can charge
for scanned bytes; check the query estimate before running it. Hubble updates in batches, so recent
history may lag Horizon. The import records data from the selected export only and does not call
Google or Horizon itself.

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
