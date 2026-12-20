/**
 * Conformance tests for `TenantAdminStore`.
 *
 * Verifies listing tenants, dry-run previews, active-resource refusal, and
 * removing one tenant while leaving every record of another tenant intact.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { TenantAdminStore } from '@nostro-labs/nostro'
import { Money, NATIVE, TenantRemovalBlockedError, eventCursorKey } from '@nostro-labs/nostro'
import type { ConformanceOptions } from './contract.js'
import { assertContractVersion } from './contract.js'

const ACCT_A = `G${'A'.repeat(55)}`
const ACCT_B = `G${'B'.repeat(55)}`
const DIGEST_A = 'a'.repeat(64)
const DIGEST_B = 'b'.repeat(64)

async function seedTenant(store: TenantAdminStore, tenantId: string, account: string, digest: string) {
  const { inserted } = await store.transaction((tx) =>
    tx.insertMovements([
      {
        tenantId,
        network: 'testnet',
        source: 'horizon',
        externalId: `${tenantId}-m1`,
        account,
        direction: 'credit',
        kind: 'transfer',
        amount: Money.parse('10', NATIVE),
        ledger: 1,
        occurredAt: new Date('2026-10-01T00:00:00Z'),
      },
    ]),
  )
  const movement = inserted[0]!
  await store.transaction((tx) =>
    tx.insertMovementSourceRecords([{
      tenantId, movementId: movement.id, network: 'testnet', kind: 'effect', id: `${tenantId}-effect`, digest: 'e'.repeat(64),
      json: { id: `${tenantId}-effect` }, firstSeenAt: new Date('2026-10-01T00:00:00Z'),
    }]),
  )
  const expectation = await store.transaction((tx) =>
    tx.insertExpectation({
      tenantId,
      reference: `INV-${tenantId}`,
      account,
      amount: Money.parse('10', NATIVE),
    }),
  )
  await store.transaction((tx) =>
    tx.postJournalEntry({
      tenantId,
      movementId: movement.id,
      postingNo: 1,
      kind: 'initial',
      description: `Received 10 XLM for ${tenantId}`,
      lines: [
        { account: 'cash', role: 'cash', side: 'debit', amount: movement.amount },
        { account: 'unapplied', role: 'unapplied', side: 'credit', amount: movement.amount },
      ],
    }),
  )
  await store.transaction((tx) =>
    tx.openException({
      tenantId,
      code: 'UNMATCHED_NO_CANDIDATE',
      movementId: movement.id,
      detail: `exception for ${tenantId}`,
    }),
  )
  await store.transaction((tx) =>
    tx.insertEntity({
      tenantId,
      id: `ent-${tenantId}`,
      name: `Entity ${tenantId}`,
    }),
  )
  await store.transaction((tx) =>
    tx.setCursor(eventCursorKey(tenantId, 'hook-1'), '0'),
  )
  const apiKey = await store.transaction((tx) =>
    tx.insertApiKey({
      id: `key-${tenantId}`,
      tenantId,
      label: `key for ${tenantId}`,
      digest,
      scopes: ['read'],
      createdAt: new Date('2026-10-02T00:00:00Z'),
    }),
  )
  await store.transaction((tx) =>
    tx.addWatchedAccount({
      tenantId,
      account,
      source: 'api',
      addedAt: new Date('2026-10-02T00:00:00Z'),
    }),
  )
  await store.transaction((tx) =>
    tx.recordSyncState({
      tenantId,
      network: 'testnet',
      source: 'horizon',
      account,
      cursor: '100',
      lastAttemptAt: new Date('2026-10-03T00:00:00Z'),
      lastSuccessAt: new Date('2026-10-03T00:00:00Z'),
      caughtUp: true,
      lastError: null,
      lastErrorAt: null,
    }),
  )
  return { movement, expectation, apiKey }
}

export function describeTenantAdminConformance(
  name: string,
  makeStore: () => TenantAdminStore | Promise<TenantAdminStore>,
  options: ConformanceOptions,
): void {
  assertContractVersion(options.contractVersion)

  describe(`${name} TenantAdminStore`, () => {
    let store: TenantAdminStore

    beforeEach(async () => {
      store = await makeStore()
    })

    afterEach(async () => {
      await store.close()
    })

    it('lists tenants with movement, journal, exception counts and activity bounds', async () => {
      expect(await store.listTenants()).toEqual([])
      await seedTenant(store, 'alpha', ACCT_A, DIGEST_A)
      await seedTenant(store, 'beta', ACCT_B, DIGEST_B)

      const tenants = await store.listTenants()
      expect(tenants.map((t) => t.tenantId)).toEqual(['alpha', 'beta'])
      for (const t of tenants) {
        expect(t.movements).toBe(1)
        expect(t.journalEntries).toBe(1)
        expect(t.openExceptions).toBe(1)
        expect(t.firstActivity).toBeInstanceOf(Date)
        expect(t.lastActivity).toBeInstanceOf(Date)
        expect(t.lastActivity!.getTime()).toBeGreaterThanOrEqual(t.firstActivity!.getTime())
      }
    })

    it('refuses removal while watched accounts or unrevoked API keys exist', async () => {
      const seeded = await seedTenant(store, 'leaving', ACCT_A, DIGEST_A)
      let caught: unknown
      try {
        await store.removeTenant({ tenantId: 'leaving', actor: 'op', reason: 'left' })
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(TenantRemovalBlockedError)
      const blocked = caught as TenantRemovalBlockedError
      expect(blocked.tenantId).toBe('leaving')
      expect(blocked.watchedAccounts).toEqual([ACCT_A])
      expect(blocked.activeApiKeys).toEqual([{ id: seeded.apiKey.id, label: 'key for leaving' }])

      // Nothing was deleted.
      expect(await store.listMovements({ tenantId: 'leaving' })).toHaveLength(1)
    })

    it('supports dryRun without deleting data or changing other tenants', async () => {
      await seedTenant(store, 'leaving', ACCT_A, DIGEST_A)
      await seedTenant(store, 'staying', ACCT_B, DIGEST_B)

      const preview = await store.removeTenant({
        tenantId: 'leaving',
        actor: 'op',
        reason: 'dry run check',
        dryRun: true,
      })
      expect(preview.counts.movements).toBe(1)
      expect(preview.counts.journal_entries).toBe(1)
      expect(preview.counts.exceptions).toBe(1)
      expect(preview.blockers?.watchedAccounts).toEqual([ACCT_A])
      expect(preview.blockers?.activeApiKeys).toHaveLength(1)

      expect((await store.listTenants()).map((t) => t.tenantId)).toEqual(['leaving', 'staying'])
      expect(await store.listMovements({ tenantId: 'leaving' })).toHaveLength(1)
    })

    it('removes one of two tenants and leaves every record of the other unchanged', async () => {
      const leaving = await seedTenant(store, 'leaving', ACCT_A, DIGEST_A)
      const staying = await seedTenant(store, 'staying', ACCT_B, DIGEST_B)

      // Clear active resources for the leaving tenant only.
      await store.transaction(async (tx) => {
        await tx.removeWatchedAccount('leaving', ACCT_A)
        await tx.revokeApiKey(leaving.apiKey.id, new Date('2026-10-04T00:00:00Z'))
      })

      const beforeStaying = {
        movements: await store.listMovements({ tenantId: 'staying' }),
        expectations: await store.listExpectations({ tenantId: 'staying' }),
        journal: await store.listJournalEntries({ tenantId: 'staying' }),
        exceptions: await store.listExceptions({ tenantId: 'staying' }),
        events: await store.listEvents({ tenantId: 'staying' }),
        entities: await store.listEntities({ tenantId: 'staying' }),
        watched: await store.listWatchedAccounts('staying'),
        keys: await store.listApiKeys('staying'),
        sync: await store.listSyncState('staying'),
      }

      const removed = await store.removeTenant({
        tenantId: 'leaving',
        actor: 'alice@example.com',
        reason: 'contract ended',
      })
      expect(removed.tenantId).toBe('leaving')
      expect(removed.actor).toBe('alice@example.com')
      expect(removed.reason).toBe('contract ended')
      expect(removed.counts.movements).toBe(1)
      expect(removed.counts.expectations).toBe(1)
      expect(removed.counts.journal_entries).toBe(1)
      expect(removed.counts.journal_lines).toBe(2)
      expect(removed.counts.exceptions).toBe(1)
      expect(removed.counts.events).toBeGreaterThan(0)
      expect(removed.counts.api_keys).toBe(1)
      expect(removed.counts.movement_source_records).toBe(1)
      expect(removed.counts.source_records).toBe(1)

      // Leaving tenant is completely gone.
      expect((await store.listTenants()).map((t) => t.tenantId)).toEqual(['staying'])
      expect(await store.listMovements({ tenantId: 'leaving' })).toEqual([])
      expect(await store.listMovementSourceRecords('leaving', leaving.movement.id)).toEqual([])
      expect(await store.listExpectations({ tenantId: 'leaving' })).toEqual([])
      expect(await store.listJournalEntries({ tenantId: 'leaving' })).toEqual([])
      expect(await store.listExceptions({ tenantId: 'leaving' })).toEqual([])
      expect(await store.listEvents({ tenantId: 'leaving' })).toEqual([])
      expect(await store.listEntities({ tenantId: 'leaving' })).toEqual([])
      expect(await store.listApiKeys('leaving')).toEqual([])
      expect(await store.listWatchedAccounts('leaving')).toEqual([])
      expect(await store.listSyncState('leaving')).toEqual([])
      expect(await store.getCursor(eventCursorKey('leaving', 'hook-1'))).toBeNull()

      // Staying tenant is byte-for-byte unchanged.
      expect(await store.listMovements({ tenantId: 'staying' })).toEqual(beforeStaying.movements)
      expect(await store.listMovementSourceRecords('staying', staying.movement.id)).toHaveLength(1)
      expect(await store.listExpectations({ tenantId: 'staying' })).toEqual(beforeStaying.expectations)
      expect(await store.listJournalEntries({ tenantId: 'staying' })).toEqual(beforeStaying.journal)
      expect(await store.listExceptions({ tenantId: 'staying' })).toEqual(beforeStaying.exceptions)
      expect(await store.listEvents({ tenantId: 'staying' })).toEqual(beforeStaying.events)
      expect(await store.listEntities({ tenantId: 'staying' })).toEqual(beforeStaying.entities)
      expect(await store.listWatchedAccounts('staying')).toEqual(beforeStaying.watched)
      expect(await store.listApiKeys('staying')).toEqual(beforeStaying.keys)
      expect(await store.listSyncState('staying')).toEqual(beforeStaying.sync)
      expect((await store.getMovement('staying', staying.movement.id))?.id).toBe(staying.movement.id)
    })
  })
}
