import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { Money, parseAsset } from '@nostro-labs/nostro'
import { SqliteStore } from '../src/index.js'

const G1 = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'
const G2 = 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBJ5G'

describe('SqliteStore features #252 & #253', () => {
  it('uses new indexes and enforces append-only triggers on api_writes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nostro-sqlite-feat-'))
    const dbPath = join(dir, 'test.sqlite')
    const store = new SqliteStore({ filename: dbPath })
    await store.migrate()

    try {
      const usdc = parseAsset(`USDC:${G2}`)
      await store.transaction(async (tx) => {
        await tx.insertMovements([
          {
            tenantId: 'acme',
            network: 'testnet',
            source: 'horizon',
            externalId: 'm1',
            txHash: '1'.repeat(64),
            ledger: 10,
            occurredAt: new Date('2026-10-01T00:00:00Z'),
            account: G1,
            counterparty: G2,
            direction: 'credit',
            kind: 'transfer',
            amount: Money.parse('9', usdc),
            memo: null,
          },
          {
            tenantId: 'acme',
            network: 'testnet',
            source: 'horizon',
            externalId: 'm2',
            txHash: '2'.repeat(64),
            ledger: 11,
            occurredAt: new Date('2026-10-02T00:00:00Z'),
            account: G1,
            counterparty: G2,
            direction: 'credit',
            kind: 'transfer',
            amount: Money.fromRaw(1844674407370955161600n, usdc, 7),
            memo: null,
          },
        ])
        await tx.insertExpectation({
          tenantId: 'acme',
          reference: 'INV%_100',
          account: G1,
          amount: Money.parse('50', usdc),
          dueAt: new Date('2020-01-01T00:00:00Z'),
        })
        await tx.insertApiWrite({
          requestId: 'req-1',
          phase: 'started',
          tenantId: 'acme',
          occurredAt: new Date('2026-10-01T00:00:00Z'),
          keyId: 'k1',
          keyLabel: 'ci',
          method: 'POST',
          operationId: 'createEntity',
          subjectId: 'eu',
          bodySha256: 'a'.repeat(64),
          statusCode: null,
          problemCode: null,
        })
        await tx.insertApiWrite({
          requestId: 'req-1',
          phase: 'finished',
          tenantId: 'acme',
          occurredAt: new Date('2026-10-01T00:00:01Z'),
          keyId: 'k1',
          keyLabel: 'ci',
          method: 'POST',
          operationId: 'createEntity',
          subjectId: 'eu',
          bodySha256: 'a'.repeat(64),
          statusCode: 201,
          problemCode: null,
        })
      })

      const filtered = await store.listMovements({
        tenantId: 'acme',
        minAmount: Money.parse('10', usdc),
        order: 'desc',
      })
      expect(filtered.map((m) => m.externalId)).toEqual(['m2'])

      const audits = await store.listApiWrites({ tenantId: 'acme', order: 'desc' })
      expect(audits).toHaveLength(1)
      expect(audits[0]!.statusCode).toBe(201)

      const rawDb = new Database(dbPath)
      rawDb.function('nostro_tenant_removal_allowed', (_tenant: string) => 0)
      const movePlan = rawDb
        .prepare('EXPLAIN QUERY PLAN SELECT * FROM movements WHERE tenant_id = ? AND asset = ? ORDER BY seq DESC LIMIT 20')
        .all('acme', usdc)
      expect(JSON.stringify(movePlan)).toContain('movements_tenant_asset_seq')
      const expPlan = rawDb
        .prepare('EXPLAIN QUERY PLAN SELECT * FROM expectations WHERE tenant_id = ? AND due_at < ?')
        .all('acme', Date.now())
      expect(JSON.stringify(expPlan)).toContain('expectations_tenant_due_at')

      expect(() => rawDb.prepare('UPDATE api_writes SET status_code = 200').run()).toThrow(/append-only/)
      expect(() => rawDb.prepare('DELETE FROM api_writes').run()).toThrow(/append-only/)
      rawDb.close()
    } finally {
      await store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
