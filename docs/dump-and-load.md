# Tenant Dump and Load

`dumpTenant()` and `loadTenant()` (and `nostro dump` / `nostro load`) carry one tenant's complete books from one store to another — for example, moving from SQLite to PostgreSQL or MySQL.

## NDJSON Format (Version 1)

1. **Header (line 1):**
   ```json
   {"kind":"header","version":1,"tenantId":"acme","omittedApiKeys":2}
   ```
2. **Records (lines 2..N-1):** One JSON object per line with `"kind"` and `"data"`:
   `entity`, `account_entity`, `account_opening`, `watched_account`, `sync_state`, `schedule`, `expectation`, `movement`, `allocation`, `exception`, `decision`, `internal_transfer_link`, `refund_link`, `movement_valuation`, `journal_period`, `journal_entry`, `export_batch`, `accrual_mode`, `event`, `event_prune_state`, `cursor`, `delivery_attempt`, `rewind`.
3. **Footer (last line):**
   ```json
   {"kind":"footer","counts":{"movement":120,"event":45},"sha256":"<hex>"}
   ```
   `sha256` covers every byte before the footer line.

## Guarantees and Caveats

- **Stop writers before dumping.** `dumpTenant()` reads page-by-page and fails if the tenant's latest event `seq` changes between start and end.
- **Transactional load.** `loadRecords()` writes everything in one database transaction, refuses any tenant that already has records, and runs `checkMovement()` on every loaded movement before committing.
- **`seq` translation:** Ids, timestamps, posting numbers, and event ids stay the same; the target assigns new `seq` values in the original order. Webhook consumer cursors (`eventCursorKey`) are translated to the new `seq` values automatically so delivery continues without missing or duplicating events.
- **API client `seq` cursors:** A `seq` position saved externally by an API client (`?after=<seq>`) is **not** valid on the target database, because the target assigns new `seq` values.
- **API keys:** API keys are never dumped. `nostro load` prints how many keys were left out; issue new keys on the target with `nostro keys create`.
