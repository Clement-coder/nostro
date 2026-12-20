/**
 * Tenant dump and load (#233), as executable tests every store runs.
 *
 * A tenant that touches every record kind the dump carries is dumped, loaded
 * into a fresh store of the same kind, and dumped again: apart from the
 * store-assigned sequence numbers, the two dumps must say the same thing, and a
 * webhook consumer must carry on from where it was without a resend.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Store } from '@nostro-labs/nostro'
import {
  Money,
  NATIVE,
  asset,
  deliverWebhooks,
  doctor,
  dumpTenant,
  eventCursorKey,
  loadTenant,
  postJournal,
  reconcile,
  generateExpectations,
  rewindConsumer,
} from '@nostro-labs/nostro'
import type { ConformanceOptions } from './contract.js'
import { assertContractVersion } from './contract.js'

const T = 'dump-tenant'
const OTHER_TENANT = 'dump-bystander'
const ACCOUNT = `G${'A'.repeat(55)}`
const OTHER_ACCOUNT = `G${'C'.repeat(55)}`
const PAYER = `G${'B'.repeat(55)}`
const CIRCLE = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
const USDC = asset('USDC', CIRCLE)
const usdc = (v: string) => Money.parse(v, USDC)
const AT = new Date('2026-10-01T12:00:00Z')
const SECRET = 's'.repeat(64)

/** Store-assigned positions: a load renumbers them, so they are left out of the comparison. */
const RENUMBERED = new Set(['seq', 'eventSeq', 'fromSeq', 'toSeq', 'firstSeq', 'lastSeq', 'prunedThrough'])

async function collect(lines: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = []
  for await (const line of lines) out.push(line)
  return out
}

function comparable(lines: readonly string[]): unknown[] {
  const outbox = eventCursorKey(T, '')
  return lines.map((line) => {
    const parsed = JSON.parse(line) as { kind: string; data?: Record<string, unknown> }
    if (parsed.kind === 'footer') return { kind: 'footer', counts: (parsed as unknown as { counts: unknown }).counts }
    // The second dump omits no keys: the load never copied them.
    if (parsed.kind === 'header') return { ...parsed, omittedApiKeys: undefined }
    if (parsed.data === undefined) return parsed
    const data: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(parsed.data)) if (!RENUMBERED.has(k)) data[k] = v
    if (parsed.kind === 'cursor' && data.network === outbox.network && data.source === outbox.source) delete data.value
    return { kind: parsed.kind, data }
  })
}

export function describeDumpLoadConformance(
  name: string,
  makeStore: () => Store | Promise<Store>,
  options: ConformanceOptions,
): void {
  assertContractVersion(options.contractVersion)
  describe(`Dump and load: ${name}`, () => {
    const opened: Store[] = []
    const open = async () => {
      const store = await makeStore()
      opened.push(store)
      return store
    }
    let src: Store

    beforeEach(async () => {
      src = await open()
    })
    afterEach(async () => {
      for (const store of opened.splice(0)) await store.close()
    })

    async function populate(store: Store): Promise<string[]> {
      const delivered: string[] = []
      const fetch = (async (_url: unknown, init?: { body?: unknown }) => {
        delivered.push((JSON.parse(String(init?.body)) as { id: string }).id)
        return new Response('ok', { status: 200 })
      }) as typeof globalThis.fetch

      await store.transaction(async (tx) => {
        await tx.insertApiKey({ id: 'dump-key', tenantId: T, label: 'prod', digest: 'd'.repeat(64), scopes: ['read'], createdAt: AT })
        await tx.insertEntity({ tenantId: T, id: 'ops', name: 'Operations' })
        await tx.assignAccountEntity({ tenantId: T, network: 'testnet', account: ACCOUNT, entityId: 'ops' })
        await tx.assignAccountEntity({ tenantId: T, network: 'testnet', account: OTHER_ACCOUNT, entityId: 'ops' })
        await tx.insertAccountOpening({
          tenantId: T, network: 'testnet', account: ACCOUNT, ledger: 1, occurredAt: new Date('2026-09-01T00:00:00Z'),
          balances: [{ amount: usdc('5'), lastModifiedLedger: 1 }], note: 'migrated',
        })
        await tx.addWatchedAccount({ tenantId: T, account: ACCOUNT, source: 'api', addedAt: AT })
        await tx.recordSyncState({
          tenantId: T, network: 'testnet', source: 'horizon', account: ACCOUNT, cursor: '1234-1',
          lastAttemptAt: AT, lastSuccessAt: AT, caughtUp: true, lastError: null, lastErrorAt: null,
        })
        await tx.setCursor({ tenantId: T, network: 'testnet', source: 'horizon', account: ACCOUNT }, '1234-1')
        await tx.insertSchedule({
          tenantId: T, referencePattern: 'RENT-{YYYY}-{MM}', account: ACCOUNT, amount: usdc('100'),
          memo: { type: 'text', value: 'rent' }, payers: [PAYER], cadence: { type: 'monthly', dayOfMonth: 1 }, startAt: AT,
        })
        await tx.insertExpectations([
          { tenantId: T, reference: 'INV-1', account: ACCOUNT, amount: usdc('10'), payers: [PAYER], dueAt: new Date('2026-10-15T00:00:00Z') },
          { tenantId: T, reference: 'INV-2', account: ACCOUNT, amount: usdc('20'), memo: { type: 'text', value: 'second invoice' } },
        ])
        await tx.insertMovements([
          {
            tenantId: T, network: 'testnet', source: 'horizon', externalId: 'pay-1', account: ACCOUNT, direction: 'credit',
            kind: 'transfer', amount: usdc('10'), counterparty: PAYER, memo: { type: 'text', value: 'INV-1' }, ledger: 100,
            txHash: '1'.repeat(64), occurredAt: AT,
          },
          {
            tenantId: T, network: 'testnet', source: 'horizon', externalId: 'stray', account: ACCOUNT, direction: 'credit',
            kind: 'transfer', amount: usdc('7'), counterparty: PAYER, ledger: 101, txHash: '2'.repeat(64), occurredAt: AT,
          },
          {
            tenantId: T, network: 'testnet', source: 'horizon', externalId: 'xlm-in', account: ACCOUNT, direction: 'credit',
            kind: 'transfer', amount: Money.parse('3', NATIVE), counterparty: PAYER, ledger: 102, txHash: '3'.repeat(64), occurredAt: AT,
          },
          {
            tenantId: T, network: 'testnet', source: 'horizon', externalId: 'xlm-back', account: ACCOUNT, direction: 'debit',
            kind: 'transfer', amount: Money.parse('3', NATIVE), counterparty: PAYER, memo: { type: 'return', value: '3'.repeat(64) },
            ledger: 103, txHash: '4'.repeat(64), occurredAt: new Date('2026-10-02T12:00:00Z'),
          },
        ])
      })
      // Someone else's books in the same store must neither leak into the dump nor block the load.
      await store.transaction((tx) =>
        tx.insertExpectation({ tenantId: OTHER_TENANT, reference: 'INV-1', account: ACCOUNT, amount: usdc('1') }),
      )

      expect((await reconcile({ store, tenantId: T })).errors).toEqual([])
      expect((await postJournal({ store, tenantId: T })).errors).toEqual([])

      const [paid] = await store.listMovements({ tenantId: T, limit: 1 })
      await store.transaction(async (tx) => {
        await tx.insertValuations([{
          tenantId: T, movementId: paid!.id, reportingAsset: USDC, value: usdc('10'), priceNumerator: 1n, priceDenominator: 1n,
          priceSource: 'manual', priceTimestamp: AT, valuedAt: AT,
        }])
        await tx.insertMovementSourceRecords([{
          tenantId: T, movementId: paid!.id, network: 'testnet', kind: 'effect', id: 'effect-pay-1', digest: 'd'.repeat(64),
          json: { id: 'effect-pay-1', type: 'account_credited', amount: '10.0000000' }, firstSeenAt: AT,
        }])
        await tx.closeJournalPeriod(T, new Date('2026-09-30T23:59:59Z'), 'September closed')
      })
      const entries = await store.listJournalEntries({ tenantId: T })
      expect(entries.length).toBeGreaterThan(0)
      expect(await store.exportClaimBatch({
        tenantId: T, destination: 'ledger.csv', number: 1, format: 'csv', firstSeq: entries[0]!.seq,
        lastSeq: entries.at(-1)!.seq, entityId: null, lineCount: entries.length, totals: { [USDC]: '10.0000000' }, checksum: 'c'.repeat(64),
      })).not.toBeNull()

      await deliverWebhooks({ store, tenantId: T, url: 'https://hooks.example/wh', secret: SECRET, fetch })
      expect(delivered.length).toBeGreaterThan(1)
      const position = await store.getLatestEventSeq(T)
      const events = await store.listEvents({ tenantId: T })
      await rewindConsumer(store, { tenantId: T, consumer: 'webhook', expectedSeq: position, toSeq: events.at(-2)!.seq, actor: 'ops', at: AT })
      await deliverWebhooks({ store, tenantId: T, url: 'https://hooks.example/wh', secret: SECRET, fetch })
      return delivered
    }

    it('preserves generated periods and schedule offsets on restore', async () => {
      const sc = await src.transaction(tx => tx.insertSchedule({
        tenantId: T, account: ACCOUNT, referencePattern: 'SUB-{period}', amount: usdc('10'),
        cadence: { type: 'daily' }, startAt: AT, dueAfterDays: 2, expiresAfterDays: 7,
      }))
      await generateExpectations({ store: src, tenantId: T, until: AT })
      const dst = await open()
      await loadTenant({ store: dst, source: await collect(dumpTenant({ store: src, tenantId: T })) })
      const restored = await dst.getSchedule(T, sc.id)
      expect(restored?.generatedThrough).toBeInstanceOf(Date)
      expect(restored).toEqual(await src.getSchedule(T, sc.id))
      const [invoice] = await dst.listExpectations({ tenantId: T })
      expect(invoice?.scheduleId).toBe(sc.id)
      expect(invoice?.schedulePeriod).toBe(AT.toISOString().slice(0, 10))
    })

    it('loads a dump into an empty store so that it dumps the same books again', async () => {
      const delivered = await populate(src)
      const first = await collect(dumpTenant({ store: src, tenantId: T, pageSize: 2 }))
      const kinds = new Set(first.map((line) => (JSON.parse(line) as { kind: string }).kind))
      for (const kind of [
        'entity', 'account_entity', 'account_opening', 'watched_account', 'sync_state', 'cursor', 'schedule', 'expectation',
        'movement', 'allocation', 'movement_source_record', 'exception', 'decision', 'refund_link', 'movement_valuation', 'journal_period',
        'journal_entry', 'export_batch', 'event', 'delivery_attempt', 'rewind',
      ]) {
        expect(kinds, kind).toContain(kind)
      }

      const dst = await open()
      // The target may hold other tenants: only this one has to be empty.
      await dst.transaction((tx) =>
        tx.insertExpectation({ tenantId: OTHER_TENANT, reference: 'INV-1', account: ACCOUNT, amount: usdc('1') }),
      )
      const summary = await loadTenant({ store: dst, source: first })
      expect(summary).toMatchObject({ tenantId: T, omittedApiKeys: 1 })
      expect(await dst.listApiKeys(T)).toEqual([])

      const second = await collect(dumpTenant({ store: dst, tenantId: T, pageSize: 2 }))
      expect(comparable(second)).toEqual(comparable(first))
      expect((await doctor({ store: dst, tenantId: T })).findings).toEqual((await doctor({ store: src, tenantId: T })).findings)
      expect(await dst.getJournalPeriod(T)).toEqual(await src.getJournalPeriod(T))
      const [paidSrc] = await src.listMovements({ tenantId: T, limit: 1 })
      expect(await dst.listMovementSourceRecords(T, paidSrc!.id)).toEqual(await src.listMovementSourceRecords(T, paidSrc!.id))
      expect(await dst.exportGetMark(T, 'ledger.csv')).toBe(String((await dst.listJournalEntries({ tenantId: T })).at(-1)!.seq))

      // The webhook consumer resumes where it stopped: nothing is resent, and new events are delivered.
      const resent: string[] = []
      const fetch = (async (_url: unknown, init?: { body?: unknown }) => {
        resent.push((JSON.parse(String(init?.body)) as { id: string }).id)
        return new Response('ok', { status: 200 })
      }) as typeof globalThis.fetch
      await deliverWebhooks({ store: dst, tenantId: T, url: 'https://hooks.example/wh', secret: SECRET, fetch })
      expect(resent).toEqual([])
      const later = await dst.transaction((tx) => tx.openException({ tenantId: T, code: 'MEMO_MISSING', account: ACCOUNT, detail: 'after load' }))
      await deliverWebhooks({ store: dst, tenantId: T, url: 'https://hooks.example/wh', secret: SECRET, fetch })
      expect(resent).toHaveLength(1)
      expect(delivered).not.toContain(resent[0])
      expect((await dst.listEvents({ tenantId: T })).at(-1)!.subjectId).toBe(later.id)
    })

    it('refuses a tenant that already has records, and leaves nothing behind when a dump is cut or changed', async () => {
      await populate(src)
      const lines = await collect(dumpTenant({ store: src, tenantId: T }))

      await expect(loadTenant({ store: src, source: lines })).rejects.toThrow(/already exists/)

      const cut = await open()
      await expect(loadTenant({ store: cut, source: lines.slice(0, -1) })).rejects.toThrow(/missing footer/)
      expect(await cut.listMovements({ tenantId: T })).toEqual([])
      expect(await cut.listEvents({ tenantId: T })).toEqual([])
      expect(await cut.exportListBatches(T)).toEqual([])

      const changed = [...lines]
      const at = changed.findIndex((line) => line.includes('"kind":"movement"'))
      changed[at] = changed[at]!.replace('pay-1', 'pay-X')
      const tampered = await open()
      await expect(loadTenant({ store: tampered, source: changed })).rejects.toThrow(/checksum mismatch/)
      expect(await tampered.listMovements({ tenantId: T })).toEqual([])
      expect(await tampered.listExpectations({ tenantId: T })).toEqual([])
    })
  })
}
