import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterAll, describe, expect, it } from 'vitest'
import type { MovementSource, StoreTx } from '@nostro-labs/nostro'
import {
  DISPOSITIONS,
  EVENT_TYPES,
  EXCEPTION_CODES,
  EXPECTATION_STATUSES,
  JOURNAL_ENTRY_KINDS,
  LINE_ROLES,
  MOVEMENT_KINDS,
  sweepExpectations,
  Money,
  NATIVE,
  STORE_CONTRACT_VERSION,
  SchemaChecksumError,
  SchemaVersionError,
  TENANT_DELETE_ORDER,
  doctor,
  reingest,
  sync,
} from '@nostro-labs/nostro'
import { describeStoreConformance, describeStoreProperties, describeTenantAdminConformance } from '@nostro-labs/store-conformance'
import { SqliteStore, registerJournalFunctions } from '../src/index.js'
import { MIGRATIONS, SCHEMA_LISTS } from '../src/schema.js'

const dir = mkdtempSync(join(tmpdir(), 'nostro-sqlite-'))
let files = 0
const freshFile = () => join(dir, `store-${++files}.db`)

async function freshStore(filename = freshFile()): Promise<SqliteStore> {
  const store = new SqliteStore({ filename })
  await store.migrate()
  return store
}

afterAll(() => rmSync(dir, { recursive: true, force: true }))

describeStoreConformance('SqliteStore', () => freshStore(), { contractVersion: STORE_CONTRACT_VERSION })
describeTenantAdminConformance('SqliteStore', () => freshStore(), { contractVersion: STORE_CONTRACT_VERSION })
describeStoreProperties(
  'SqliteStore',
  async (now) => {
    const store = new SqliteStore({ filename: freshFile(), now })
    await store.migrate()
    return store
  },
  { contractVersion: STORE_CONTRACT_VERSION, runs: 25, differential: true },
)

describe('reingest dry run', () => {
  it('leaves every database table unchanged', async () => {
    const store = await freshStore()
    const movement = {
      tenantId: 'dry-run', network: 'testnet', source: 'horizon', externalId: 'dry-run-horizon',
      account: `G${'A'.repeat(55)}`, direction: 'credit' as const, kind: 'transfer' as const,
      amount: Money.parse('1', NATIVE), ledger: 10, occurredAt: new Date('2026-10-01T00:00:00Z'),
    }
    const cursorKey = { tenantId: movement.tenantId, network: movement.network, source: movement.source, account: movement.account }
    await store.transaction(async tx => {
      await tx.insertMovements([{ ...movement, externalId: 'already-stored' }])
      await tx.setCursor(cursorKey, 'cursor-stays')
    })
    const source: MovementSource = {
      name: movement.source,
      network: movement.network,
      async historyWindow() { return { elderLedger: 1, latestLedger: 10 } },
      async pull() { return { movements: [movement], cursor: 'page-end', caughtUp: true } },
    }
    const snapshot = () => {
      const db = (store as unknown as { writer: Database.Database }).writer
      const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as { name: string }[]
      return Object.fromEntries(tables.map(({ name }) => [name,
        db.prepare(`SELECT * FROM "${name}"`).all().map(row => JSON.stringify(row)).sort(),
      ]))
    }
    const before = snapshot()
    try {
      const report = await reingest({ store, source, tenantId: movement.tenantId, account: movement.account, from: 10, to: 10 })
      expect(report.outcomes.map(o => o.outcome)).toEqual(['missing', 'extra'])
      expect(snapshot()).toEqual(before)
    } finally {
      await store.close()
    }
  })
})

describe('sync with source-record retention off', () => {
  it('writes the same rows to every table as the pre-feature batch transaction', async () => {
    const now = () => new Date('2026-10-01T00:00:00.000Z')
    const makeDeterministicStore = () => {
      let id = 0
      return new SqliteStore({ filename: freshFile(), now, ids: () => `00000000-0000-4000-8000-${String(++id).padStart(12, '0')}` })
    }
    const source: MovementSource = {
      name: 'test-source',
      network: 'testnet',
      async pull({ tenantId, account }) {
        return {
          movements: [{ tenantId, network: 'testnet', source: 'test-source', externalId: 'effect-1', account,
            direction: 'credit', kind: 'transfer', amount: Money.parse('1', NATIVE), ledger: 10,
            occurredAt: new Date('2026-09-30T00:00:00.000Z') }],
          cursor: 'cursor-1',
          caughtUp: true,
        }
      },
    }
    const current = makeDeterministicStore()
    const baseline = makeDeterministicStore()
    await current.migrate()
    await baseline.migrate()
    const tenantId = 'table-snapshot'
    const account = `G${'A'.repeat(55)}`
    try {
      await sync({ store: current, source, tenantId, accounts: [account] })

      // Equivalent to the old sync write path: read the cursor, insert the
      // batch, and advance the cursor in the same transaction.
      const key = { tenantId, network: source.network, source: source.name, account }
      const cursor = await baseline.getCursor(key)
      const pulled = await source.pull({ tenantId, account, cursor, limit: 200 })
      await baseline.transaction(async tx => {
        expect(await tx.getCursor(key)).toBe(cursor)
        await tx.insertMovements(pulled.movements)
        if (pulled.cursor !== null && pulled.cursor !== cursor) await tx.setCursor(key, pulled.cursor)
      })

      const snapshot = (store: SqliteStore) => {
        const db = (store as unknown as { writer: Database.Database }).writer
        const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as { name: string }[]
        return Object.fromEntries(tables.map(({ name }) => [name,
          db.prepare(`SELECT * FROM "${name}"`).all().map(row => JSON.stringify(row)).sort(),
        ]))
      }
      expect(snapshot(current)).toEqual(snapshot(baseline))
    } finally {
      await current.close()
      await baseline.close()
    }
  })
})

/** A store file holding one movement and its initial journal entry. */
async function journaled(): Promise<string> {
  const filename = freshFile()
  const store = await freshStore(filename)
  const { inserted } = await store.transaction((tx) =>
    tx.insertMovements([
      {
        tenantId: 't',
        network: 'testnet',
        source: 'horizon',
        externalId: 'e1',
        account: `G${'A'.repeat(55)}`,
        direction: 'credit',
        kind: 'transfer',
        amount: Money.parse('10', NATIVE),
        ledger: 1,
        occurredAt: new Date('2026-10-05T00:00:00Z'),
      },
    ]),
  )
  const m = inserted[0]!
  await store.transaction((tx) =>
    tx.postJournalEntry({
      tenantId: 't',
      movementId: m.id,
      postingNo: 1,
      kind: 'initial',
      description: 'Received 10 XLM',
      lines: [
        { account: 'cash', role: 'cash', side: 'debit', amount: m.amount },
        { account: 'unapplied', role: 'unapplied', side: 'credit', amount: m.amount },
      ],
    }),
  )
  await store.close()
  return filename
}

interface RawLine {
  readonly side: 'debit' | 'credit'
  readonly amount: string
  readonly role?: string
  readonly asset?: string
  readonly decimals?: number
}

function rawDatabase(filename: string, register = true): Database.Database {
  const db = new Database(filename)
  if (register) registerJournalFunctions(db)
  return db
}

function rawEntry(db: Database.Database, id: string, lines: readonly RawLine[], movementId: string | null = null): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const [i, line] of lines.entries()) {
      db.prepare(
        `INSERT INTO journal_lines (entry_id, line_no, tenant_id, account, role, side, asset, decimals, amount)
         VALUES (?, ?, 't', 'x', ?, ?, ?, ?, ?)`,
      ).run(
        id,
        i + 1,
        line.role ?? 'other',
        line.side,
        line.asset ?? 'native',
        line.decimals ?? 7,
        line.amount,
      )
    }
    db.prepare(
      `INSERT INTO journal_entries (id, tenant_id, movement_id, posting_no, kind, effective_at, posted_at, description)
       VALUES (?, 't', ?, ?, 'reclass', 0, 0, 'raw')`,
    ).run(id, movementId, movementId === null ? null : 2)
    db.exec('COMMIT')
  } catch (err) {
    if (db.inTransaction) db.exec('ROLLBACK')
    throw err
  }
}

function movementOf(db: Database.Database): { id: string; asset: string; decimals: number } {
  return db.prepare('SELECT id, asset, decimals FROM movements LIMIT 1').get() as {
    id: string
    asset: string
    decimals: number
  }
}

function legacyJournal(filename: string, balanced: boolean): void {
  const db = new Database(filename)
  for (const migration of MIGRATIONS.slice(0, 14)) db.exec(migration)
  db.prepare(
    `INSERT INTO movements (id, tenant_id, network, source, external_id, revision, account, direction, kind,
       asset, decimals, amount, ledger, occurred_at, enrichment, disposition, created_at)
     VALUES ('m1', 't', 'testnet', 'horizon', 'e1', 1, 'G', 'credit', 'transfer', 'native', 7, '10', 1, 0, 'complete', 'pending', 0)`,
  ).run()
  db.prepare(
    `INSERT INTO journal_entries (id, tenant_id, movement_id, posting_no, kind, effective_at, posted_at, description)
     VALUES ('legacy', 't', 'm1', 1, 'initial', 0, 0, 'legacy')`,
  ).run()
  db.prepare(
    `INSERT INTO journal_lines (entry_id, line_no, tenant_id, account, role, side, asset, decimals, amount)
     VALUES ('legacy', 1, 't', 'cash', 'cash', 'debit', 'native', 7, '10')`,
  ).run()
  db.prepare(
    `INSERT INTO journal_lines (entry_id, line_no, tenant_id, account, role, side, asset, decimals, amount)
     VALUES ('legacy', 2, 't', 'unapplied', 'unapplied', 'credit', 'native', 7, ?)`,
  ).run(balanced ? '10' : '9')
  db.pragma('user_version = 14')
  db.close()
}

describe('SqliteStore', () => {
  it('refuses an in-memory database, which a second connection could not share', () => {
    for (const filename of ['', ':memory:', 'file::memory:?cache=shared']) {
      expect(() => new SqliteStore({ filename })).toThrow(/needs a database file/)
    }
  })

  it('retains existing allocations, positive amounts and unique live pairs across reversal migration', async () => {
    const filename = freshFile()
    const db = new Database(filename)
    registerJournalFunctions(db)
    for (const sql of MIGRATIONS.slice(0, -1)) db.exec(sql)
    db.pragma('user_version = ' + (MIGRATIONS.length - 1))
    db.exec(`
      INSERT INTO movements (id, tenant_id, network, source, external_id, revision, account, direction, kind,
        asset, decimals, amount, ledger, occurred_at, enrichment, disposition, created_at)
      VALUES ('m', 't', 'testnet', 'horizon', 'e1', 1, 'G', 'credit', 'transfer', 'native', 7, '10', 1, 0, 'complete', 'allocated', 0);
      INSERT INTO expectations (id, tenant_id, reference, account, direction, asset, decimals, amount, payers, status, metadata, created_at, updated_at)
      VALUES ('e', 't', 'INV', 'G', 'credit', 'native', 7, '10', '[]', 'settled', '{}', 0, 0);
      INSERT INTO allocations (id, tenant_id, movement_id, expectation_id, asset, decimals, amount, strategy, created_at)
      VALUES ('original', 't', 'm', 'e', 'native', 7, '10', 'manual', 0);
    `)
    db.close()
    const store = await freshStore(filename)
    expect((await store.listAllocations({ tenantId: 't' }))[0]?.id).toBe('original')
    await store.close()
    const upgraded = new Database(filename)
    registerJournalFunctions(upgraded)
    try {
      const insert = upgraded.prepare(`INSERT INTO allocations
        (id, tenant_id, movement_id, expectation_id, asset, decimals, amount, strategy, created_at)
        VALUES ('second', 't', 'm', 'e', 'native', 7, ?, 'manual', 1)`)
      expect(() => insert.run('10')).toThrow(/UNIQUE/)
      upgraded.exec("UPDATE allocations SET reversed_at = 1, reversal_reason = 'wrong' WHERE id = 'original'")
      expect(() => insert.run('0')).toThrow(/CHECK/)
      expect(() => insert.run('-1')).toThrow(/CHECK/)
      expect(insert.run('10').changes).toBe(1)
    } finally {
      upgraded.close()
    }
  })

  it('preserves dismissed expiries across the expiry index upgrade', async () => {
    const filename = freshFile()
    const db = new Database(filename)
    registerJournalFunctions(db)
    // Stop just before the expiry index upgrade; later migrations run on top of it too.
    const upgrade = MIGRATIONS.findIndex((sql) => sql.includes('CREATE INDEX expectations_expiry'))
    for (const sql of MIGRATIONS.slice(0, upgrade)) db.exec(sql)
    db.pragma('user_version = ' + upgrade)
    // Today's insertExpectation writes the schedule columns a later migration adds; lend them for the seed.
    db.exec('ALTER TABLE expectations ADD COLUMN schedule_id TEXT; ALTER TABLE expectations ADD COLUMN schedule_period TEXT')
    db.close()
    const old = new SqliteStore({ filename })
    await old.transaction(async tx => {
      const e = await tx.insertExpectation({
        tenantId: 't', reference: 'EXP', account: 'G' + 'A'.repeat(55),
        amount: Money.parse('10', NATIVE), expiresAt: new Date('2026-01-01'),
      })
      const x = await tx.openException({
        tenantId: 't', code: 'EXPECTATION_EXPIRED', expectationId: e.id,
        account: e.account, amount: e.amount, detail: 'expired', evidence: { status: 'open' },
      })
      await tx.resolveException('t', x.id, { status: 'dismissed', note: 'seen' })
    })
    await old.close()
    const seeded = new Database(filename)
    seeded.exec('ALTER TABLE expectations DROP COLUMN schedule_id; ALTER TABLE expectations DROP COLUMN schedule_period')
    seeded.close()
    const store = await freshStore(filename)
    try {
      const report = await sweepExpectations({ store, tenantId: 't', asOf: new Date('2026-02-01') })
      expect(report).toMatchObject({ expired: 0, skipped: 1, errors: [] })
    } finally {
      await store.close()
    }
  })

  it('migrates idempotently and records the schema version', async () => {
    const filename = freshFile()
    const store = new SqliteStore({ filename })
    expect(await store.schemaVersion()).toEqual({ current: 0, latest: MIGRATIONS.length })
    await store.migrate()
    await store.migrate()
    expect(await store.schemaVersion()).toEqual({ current: MIGRATIONS.length, latest: MIGRATIONS.length })
    await store.close()
    const db = new Database(filename, { readonly: true })
    expect(db.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length)
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal')
    db.close()
  })

  it('keeps amounts exact beyond 64 bits', async () => {
    const store = await freshStore()
    const e = await store.transaction((tx) =>
      tx.insertExpectation({
        tenantId: 't',
        reference: 'R',
        account: `G${'A'.repeat(55)}`,
        amount: Money.fromRaw(2n ** 100n + 7n, NATIVE),
      }),
    )
    expect((await store.getExpectation('t', e.id))!.amount.raw).toBe(2n ** 100n + 7n)
    await store.close()
  })

  it('enforces positive integer amounts in the database too, not only in code', async () => {
    const filename = freshFile()
    const store = await freshStore(filename)
    await store.close()
    const db = new Database(filename)
    for (const amount of ['0', '-5', '1.5', '007', '12a']) {
      expect(() =>
        db
          .prepare(
            `INSERT INTO expectations (id, tenant_id, reference, account, direction, asset, decimals, amount,
               payers, status, metadata, created_at, updated_at)
             VALUES (?, 't', ?, 'a', 'credit', 'native', 7, ?, '[]', 'open', '{}', 0, 0)`,
          )
          .run(`x${amount}`, `r${amount}`, amount),
      ).toThrow(/CHECK constraint/)
    }
    db.close()
  })

  it('refuses to edit or delete posted journal entries', async () => {
    const filename = await journaled()
    const db = rawDatabase(filename)
    for (const sql of [
      "UPDATE journal_entries SET description = 'edited'",
      'DELETE FROM journal_entries',
      "UPDATE journal_lines SET amount = '1'",
      'DELETE FROM journal_lines',
    ]) {
      expect(() => db.prepare(sql).run()).toThrow(/append-only/)
    }
    db.close()
    // A connection without nostro's functions cannot run the delete triggers' checks, so the delete still fails.
    const plain = rawDatabase(filename, false)
    expect(() => plain.prepare('DELETE FROM journal_entries').run()).toThrow(/append-only|no such function/)
    expect(() => plain.prepare('DELETE FROM journal_lines').run()).toThrow(/append-only|no such function/)
    expect(() => plain.prepare("UPDATE journal_entries SET description = 'edited'").run()).toThrow(/append-only/)
    expect((plain.prepare('SELECT COUNT(*) AS n FROM journal_entries').get() as { n: number }).n).toBeGreaterThan(0)
    plain.close()
  })

  it('doctor() reports unbalanced data written with the checks removed', async () => {
    const filename = await journaled()
    const db = new Database(filename)
    db.exec('DROP TRIGGER journal_lines_checked')
    db.prepare(
      `INSERT INTO journal_lines (entry_id, line_no, tenant_id, account, role, side, asset, decimals, amount)
       VALUES ((SELECT id FROM journal_entries), 3, 't', 'cash', 'cash', 'debit', 'native', 7, '1')`,
    ).run()
    db.close()
    const store = await freshStore(filename)
    const report = await doctor({ store, tenantId: 't' })
    expect(report.ok).toBe(false)
    expect(report.findings).toEqual([expect.objectContaining({ invariant: 'I3', code: 'journal_unbalanced' })])
    await store.close()
  })

  it('upgrades a version 1 database with data to the latest version', async () => {
    const filename = freshFile()
    const db = new Database(filename)
    db.exec(MIGRATIONS[0]!)
    db.prepare('INSERT INTO cursors(tenant_id,network,source,account,value) VALUES (?,?,?,?,?)').run('t','n','s','a','kept')
    db.pragma('user_version = 1')
    db.close()
    const upgraded = await freshStore(filename)
    expect(await upgraded.getCursor({ tenantId: 't', network: 'n', source: 's', account: 'a' })).toBe('kept')
    expect(await upgraded.listJournalEntries({ tenantId: 't' })).toEqual([])
    expect(await upgraded.listEvents({ tenantId: 't' })).toEqual([])
    await upgraded.close()
  })

  it('migrates a v6 database with duplicate muxed ids and refuses later duplicates', async () => {
    const filename = freshFile()
    const insertSql = `INSERT INTO expectations (id, tenant_id, reference, account, direction, asset, decimals, amount, muxed_id, payers, status, metadata, created_at, updated_at)
      VALUES (?, 't', ?, 'G${'A'.repeat(55)}', 'credit', 'native', 7, '1', '7', '[]', 'open', '{}', 0, 0)`

    const v6 = new Database(filename)
    for (const migration of MIGRATIONS.slice(0, 6)) v6.exec(migration)
    v6.pragma('user_version = 6')
    v6.prepare(insertSql).run('e1', 'r1')
    v6.prepare(insertSql).run('e2', 'r2')
    v6.close()

    const store = await freshStore(filename)
    expect(await store.schemaVersion()).toEqual({ current: MIGRATIONS.length, latest: MIGRATIONS.length })
    expect((await doctor({ store, tenantId: 't' })).findings).toEqual([
      expect.objectContaining({ code: 'muxed_id_duplicate' }),
    ])
    await store.transaction((tx) =>
      tx.amendExpectation('t', 'e1', { memo: { type: 'text', value: 'still here' } }, 'legacy duplicate'),
    )
    await store.close()

    const raw = new Database(filename)
    expect(() => raw.prepare(insertSql).run('e3', 'r3')).toThrow(/muxed id already used on account/)
    raw.close()
  })

  it('backfills the text-memo index when upgrading a database with existing rows', async () => {
    const filename = freshFile()
    const db = new Database(filename)
    for (const migration of MIGRATIONS.slice(0,5)) db.exec(migration)
    db.prepare(`INSERT INTO expectations(id,tenant_id,reference,account,direction,asset,decimals,amount,memo_type,memo_text,payers,status,metadata,created_at,updated_at)
      VALUES ('legacy','t','INV-9',?,'credit','native',7,'100000000','text',?,'[]','open','{}',0,0)`)
      .run(`G${'A'.repeat(55)}`, Buffer.from('REF-8'))
    db.pragma('user_version = 5')
    db.close()
    const e = { id: 'legacy' }
    const upgraded = await freshStore(filename)
    const ids = async (key: string) => (await upgraded.getExpectationsByNormalizedReference('t', key)).map((x) => x.id)
    expect(await ids('9')).toEqual([e.id])
    expect(await ids('8')).toEqual([e.id])
    expect(await ids('')).toEqual([])
    await upgraded.close()
  })

  it('keeps the event log prunable, and its sequence ahead of a log already pruned empty', async () => {
    const filename = freshFile()
    const db = new Database(filename)
    registerJournalFunctions(db)
    for (const migration of MIGRATIONS.slice(0, 24)) db.exec(migration)
    db.prepare(`INSERT INTO event_prune_state (tenant_id, pruned_through) VALUES ('t', 7)`).run()
    db.pragma('user_version = 24')
    db.close()

    const store = await freshStore(filename)
    const invoice = (tx: StoreTx, reference: string) =>
      tx.insertExpectation({ tenantId: 't', reference, account: `G${'A'.repeat(55)}`, amount: Money.parse('1', NATIVE) })
    await store.transaction((tx) => invoice(tx, 'INV-1'))
    // Past what was pruned, so a consumer resuming at 7 sees it.
    expect((await store.listEvents({ tenantId: 't' })).map((e) => e.seq)).toEqual([8])

    const raw = new Database(filename)
    registerJournalFunctions(raw)
    raw.function('nostro_event_prune_allowed', () => 0)
    expect(() => raw.prepare('DELETE FROM events').run()).toThrow(/append-only/)
    expect(() => raw.prepare(`UPDATE events SET type = 'journal.posted'`).run()).toThrow(/append-only/)
    raw.close()
    expect((await store.transaction((tx) => tx.pruneEventsBefore('t', new Date(Date.now() + 60_000))))).toEqual({ deleted: 1, prunedThrough: 8 })
    expect(await store.listEvents({ tenantId: 't' })).toEqual([])
    await store.close()
  })

  it('sees committed data across separate store instances on one file', async () => {
    const filename = freshFile()
    const a = await freshStore(filename)
    const b = new SqliteStore({ filename })
    await a.transaction((tx) => tx.setCursor({ tenantId: 't', network: 'n', source: 's', account: 'x' }, '42'))
    expect(await b.getCursor({ tenantId: 't', network: 'n', source: 's', account: 'x' })).toBe('42')
    await a.close()
    await b.close()
  })

  it('refuses an unbalanced entry written with raw SQL', async () => {
    const filename = await journaled()
    const db = rawDatabase(filename)
    expect(() =>
      rawEntry(db, 'raw-unbalanced', [
        { side: 'debit', amount: '10' },
        { side: 'credit', amount: '9' },
      ]),
    ).toThrow(/does not balance/)
    expect(() => rawEntry(db, 'raw-single', [{ side: 'debit', amount: '1' }])).toThrow(/fewer than two lines/)
    expect(db.prepare("SELECT 1 FROM journal_entries WHERE id = 'raw-unbalanced'").get()).toBeUndefined()
    db.close()
  })

  it('sums journal amounts exactly beyond 64 bits', async () => {
    const filename = await journaled()
    const db = rawDatabase(filename)
    const big = 2n ** 64n + 100n
    rawEntry(db, 'raw-huge', [
      { side: 'debit', amount: big.toString() },
      { side: 'credit', amount: (2n ** 64n).toString() },
      { side: 'credit', amount: '100' },
    ])
    const signedSum = 'nostro_signed_sum'
    const net = db
      .prepare(`SELECT ${signedSum}(side, amount) AS net FROM journal_lines WHERE entry_id = 'raw-huge'`)
      .get() as { net: string }
    expect(net.net).toBe('0')
    db.close()
  })

  it('refuses a raw entry whose cash leg disagrees with the movement', async () => {
    const filename = await journaled()
    const db = rawDatabase(filename)
    const m = movementOf(db)
    expect(() =>
      rawEntry(
        db,
        'raw-cash',
        [
          { side: 'credit', amount: '5', role: 'cash', asset: m.asset, decimals: m.decimals },
          { side: 'debit', amount: '5', role: 'unapplied', asset: m.asset, decimals: m.decimals },
        ],
        m.id,
      ),
    ).toThrow(/cash leg/)
    db.close()
  })

  it('fails closed for a raw client without the journal aggregates', async () => {
    const filename = await journaled()
    const db = rawDatabase(filename, false)
    expect(() =>
      rawEntry(db, 'raw-no-functions', [
        { side: 'debit', amount: '1' },
        { side: 'credit', amount: '1' },
      ]),
    ).toThrow(/nostro_signed_sum/)
    db.close()
  })

  it('migrates version 14 data that satisfies the journal rules', async () => {
    const filename = freshFile()
    legacyJournal(filename, true)
    const store = await freshStore(filename)
    expect(await store.schemaVersion()).toEqual({ current: MIGRATIONS.length, latest: MIGRATIONS.length })
    expect((await store.listJournalEntries({ tenantId: 't' })).map((e) => e.id)).toEqual(['legacy'])
    await store.close()
  })

  it('refuses to migrate version 14 data with an unbalanced entry', async () => {
    const filename = freshFile()
    legacyJournal(filename, false)
    const store = new SqliteStore({ filename })
    await expect(store.migrate()).rejects.toThrow(/legacy/)
    await store.close()
    const db = new Database(filename, { readonly: true })
    expect(db.pragma('user_version', { simple: true })).toBe(14)
    db.close()
  })

  it('refuses a newer database on migrate() and on first transaction() without changing anything', async () => {
    const filename = freshFile()
    const store = await freshStore(filename)
    await store.close()

    const db = new Database(filename)
    db.pragma('user_version = 99')
    db.close()

    const older = new SqliteStore({ filename })
    await expect(older.migrate()).rejects.toBeInstanceOf(SchemaVersionError)
    await expect(
      older.transaction(async (tx) => tx.listMovements({ tenantId: 't' })),
    ).rejects.toBeInstanceOf(SchemaVersionError)
    await older.close()

    const check = new Database(filename, { readonly: true })
    expect(check.pragma('user_version', { simple: true })).toBe(99)
    check.close()
  })

  it('refuses an edited migration checksum and names the migration', async () => {
    const filename = freshFile()
    const store = await freshStore(filename)
    await store.close()

    const db = new Database(filename)
    db.prepare('UPDATE migrations SET checksum = ? WHERE version = 1').run('0'.repeat(64))
    db.close()

    const reopened = new SqliteStore({ filename })
    await expect(reopened.migrate()).rejects.toThrow(/Migration 1 checksum mismatch/)
    await expect(reopened.migrate()).rejects.toBeInstanceOf(SchemaChecksumError)
    await reopened.close()
  })

  it('detects damaged schema objects via checkSchema()', async () => {
    const filename = freshFile()
    const store = await freshStore(filename)
    expect((await store.checkSchema()).ok).toBe(true)
    await store.close()

    const db = new Database(filename)
    db.exec('DROP TRIGGER events_no_delete')
    db.close()

    const damaged = new SqliteStore({ filename })
    const result = await damaged.checkSchema()
    expect(result.ok).toBe(false)
    expect(result.differences).toContainEqual(
      expect.objectContaining({ kind: 'trigger', name: 'events.events_no_delete', status: 'missing' }),
    )
    await damaged.close()
  })

  it('matches core value lists in schema.ts', () => {
    expect([...SCHEMA_LISTS.movementKinds]).toEqual([...MOVEMENT_KINDS])
    expect([...SCHEMA_LISTS.dispositions]).toEqual([...DISPOSITIONS])
    expect([...SCHEMA_LISTS.expectationStatuses]).toEqual([...EXPECTATION_STATUSES])
    expect([...SCHEMA_LISTS.exceptionCodes]).toEqual([...EXCEPTION_CODES])
    expect([...SCHEMA_LISTS.lineRoles]).toEqual([...LINE_ROLES])
    expect([...SCHEMA_LISTS.journalEntryKinds]).toEqual([...JOURNAL_ENTRY_KINDS])
    expect([...SCHEMA_LISTS.eventTypes]).toEqual([...EVENT_TYPES])
  })

  it('covers every table with a tenant_id column during tenant removal', async () => {
    const filename = freshFile()
    const store = await freshStore(filename)
    await store.close()

    const db = new Database(filename, { readonly: true })
    try {
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as { name: string }[]
      const withTenantId = tables
        .map((t) => t.name)
        .filter((name) =>
          (db.pragma(`table_info("${name}")`) as { name: string }[]).some((c) => c.name === 'tenant_id'),
        )
      const covered = new Set<string>(TENANT_DELETE_ORDER)
      const missing = withTenantId.filter((name) => !covered.has(name))
      expect(missing).toEqual([])
    } finally {
      db.close()
    }
  })

  it('keeps append-only delete triggers enforced after removal and rolls back half-way failures', async () => {
    const filename = freshFile()
    const store = await freshStore(filename)
    const acct = `G${'A'.repeat(55)}`
    const acct2 = `G${'B'.repeat(55)}`
    for (const [t, a] of [['leaving', acct], ['staying', acct2]] as const) {
      const { inserted } = await store.transaction((tx) =>
        tx.insertMovements([
          {
            tenantId: t,
            network: 'testnet',
            source: 'horizon',
            externalId: `${t}-1`,
            account: a,
            direction: 'credit',
            kind: 'transfer',
            amount: Money.parse('10', NATIVE),
            ledger: 1,
            occurredAt: new Date('2026-10-05T00:00:00Z'),
          },
        ]),
      )
      await store.transaction((tx) =>
        tx.postJournalEntry({
          tenantId: t,
          movementId: inserted[0]!.id,
          postingNo: 1,
          kind: 'initial',
          description: `init ${t}`,
          lines: [
            { account: 'cash', role: 'cash', side: 'debit', amount: inserted[0]!.amount },
            { account: 'unapplied', role: 'unapplied', side: 'credit', amount: inserted[0]!.amount },
          ],
        }),
      )
    }

    // Half-way failure leaves the tenant completely intact.
    const raw = rawDatabase(filename)
    raw.exec(`CREATE TRIGGER fail_mid_removal BEFORE DELETE ON movements BEGIN SELECT RAISE(ABORT, 'simulated failure'); END;`)
    await expect(store.removeTenant({ tenantId: 'leaving', actor: 'op', reason: 'test' })).rejects.toThrow(/simulated failure/)
    raw.exec('DROP TRIGGER fail_mid_removal')
    expect(await store.listJournalEntries({ tenantId: 'leaving' })).toHaveLength(1)
    expect(await store.listMovements({ tenantId: 'leaving' })).toHaveLength(1)
    expect(raw.prepare('SELECT COUNT(*) AS n FROM tenant_removals').get()).toEqual({ n: 0 })

    // Normal removal succeeds and writes one audit row with no payment data.
    const record = await store.removeTenant({ tenantId: 'leaving', actor: 'alice', reason: 'contract ended' })
    const audit = raw.prepare('SELECT * FROM tenant_removals WHERE id = ?').get(record.id) as Record<string, unknown>
    expect(audit.removed_tenant_id).toBe('leaving')
    expect(audit.actor).toBe('alice')
    expect(audit.reason).toBe('contract ended')
    expect(JSON.parse(String(audit.row_counts)).movements).toBe(1)

    // Raw DELETE on journal and events is still refused after removal.
    expect(() => raw.prepare("DELETE FROM journal_lines WHERE tenant_id = 'staying'").run()).toThrow(/append-only/)
    expect(() => raw.prepare("DELETE FROM journal_entries WHERE tenant_id = 'staying'").run()).toThrow(/append-only/)
    expect(() => raw.prepare("DELETE FROM events WHERE tenant_id = 'staying'").run()).toThrow(/append-only/)
    raw.close()
    await store.close()
  })

  it('removes a tenant with 50,000 movements while another tenant writes', async () => {
    const filename = freshFile()
    const store = await freshStore(filename)
    const raw = new Database(filename)
    const acct = `G${'A'.repeat(55)}`
    const now = Date.now()
    const insert = raw.prepare(
      `INSERT INTO movements (id, tenant_id, network, source, external_id, revision, account, direction, kind, asset, decimals, amount, ledger, occurred_at, enrichment, disposition, created_at)
       VALUES (?, 'big', 'testnet', 'horizon', ?, 1, ?, 'credit', 'transfer', 'native', 7, '10000000', 1, ?, 'complete', 'pending', ?)`,
    )
    raw.transaction(() => {
      for (let i = 0; i < 50_000; i++) insert.run(`big-${i}`, `ext-${i}`, acct, now, now)
    })()
    raw.close()

    const [removed, wrote] = await Promise.all([
      store.removeTenant({ tenantId: 'big', actor: 'op', reason: 'offboard' }),
      store.transaction((tx) =>
        tx.insertMovements([
          {
            tenantId: 'other',
            network: 'testnet',
            source: 'horizon',
            externalId: 'other-1',
            account: `G${'B'.repeat(55)}`,
            direction: 'credit',
            kind: 'transfer',
            amount: Money.parse('5', NATIVE),
            ledger: 1,
            occurredAt: new Date(now),
          },
        ]),
      ),
    ])
    expect(removed.counts.movements).toBe(50_000)
    expect(wrote.inserted).toHaveLength(1)
    expect(await store.listMovements({ tenantId: 'big' })).toEqual([])
    expect(await store.listMovements({ tenantId: 'other' })).toHaveLength(1)
    await store.close()
  }, 30_000)
})
