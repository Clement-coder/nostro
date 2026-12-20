/**
 * Intercompany balances and consolidation (issue #218).
 *
 * The worked example from the issue: three entities, A paid B 10 and C 7, and
 * the trial balance shows `assets:due-from 17` with nothing saying who owes
 * what. The report answers pair by pair, and `--consolidated` removes the
 * matched due amounts from the group's books.
 */
import { describe, expect, it } from 'vitest'
import type { NewMovement } from '../src/index.js'
import {
  MemoryStore,
  Money,
  NATIVE,
  asset,
  balanceSheet,
  closePeriod,
  intercompanyReport,
  reconcile,
  trialBalance,
} from '../src/index.js'

const T = 'group'
const A = `G${'A'.repeat(55)}`
const B = `G${'C'.repeat(55)}`
const C = `G${'E'.repeat(55)}`
const D = `G${'G'.repeat(55)}`
const USDC = asset('USDC', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN')
const usdc = (v: string) => Money.parse(v, USDC)
const xlm = (v: string) => Money.parse(v, NATIVE)

const DUE_FROM = 'assets:due-from'
const DUE_TO = 'liabilities:due-to'

let counter = 0
const txHash = () => (++counter).toString(16).padStart(64, '0')

function transfer(over: Partial<NewMovement>): NewMovement {
  counter += 1
  return {
    tenantId: T,
    network: 'testnet',
    source: 'horizon',
    externalId: `transfer-${counter}`,
    account: A,
    direction: 'debit',
    kind: 'transfer',
    amount: usdc('10'),
    counterparty: B,
    ledger: 1000 + counter,
    occurredAt: new Date('2026-10-05T12:00:00Z'),
    ...over,
  }
}

/** Legs of one internal transfer: `from` pays `to` the amount. */
function legs(
  from: string,
  to: string,
  amount: ReturnType<typeof usdc>,
  over: Partial<{ txHash: string; occurredAt: Date }> = {},
): [NewMovement, NewMovement] {
  const hash = over.txHash ?? txHash()
  const at = over.occurredAt ?? new Date('2026-10-05T12:00:00Z')
  return [
    transfer({ account: from, counterparty: to, direction: 'debit', amount, txHash: hash, occurredAt: at }),
    transfer({ account: to, counterparty: from, direction: 'credit', amount, txHash: hash, occurredAt: at }),
  ]
}

async function books(assignments: Readonly<Record<string, string>> = { [A]: 'alpha', [B]: 'beta', [C]: 'gamma' }) {
  const store = new MemoryStore({ now: () => new Date('2026-10-01T00:00:00Z') })
  await store.transaction(async (tx) => {
    const entities = new Set(Object.values(assignments))
    for (const id of entities) await tx.insertEntity({ tenantId: T, id, name: id === 'alpha' ? 'Alpha' : id === 'beta' ? 'Beta' : 'Gamma' })
    for (const [account, entityId] of Object.entries(assignments)) {
      await tx.assignAccountEntity({ tenantId: T, network: 'testnet', account, entityId })
    }
  })
  return store
}

const ingest = (store: MemoryStore, movements: readonly NewMovement[]) =>
  store.transaction((tx) => tx.insertMovements([...movements]))

const netOf = (report: Awaited<ReturnType<typeof trialBalance>>, account: string, asset: string) =>
  report.lines.find((l) => l.account === account && l.asset === asset)?.netBalance

const dueLines = async (store: MemoryStore) => {
  const entries = await store.listJournalEntries({ tenantId: T })
  return entries.flatMap((e) => e.lines).filter((l) => l.role === 'due_from' || l.role === 'due_to')
}

describe('intercompany report', () => {
  it('shows the worked example: 10 owed by B and 7 owed by C', async () => {
    const store = await books()
    await ingest(store, [...legs(A, B, usdc('10')), ...legs(A, C, usdc('7'))])
    await reconcile({ store, tenantId: T })

    const plain = await trialBalance({ store, tenantId: T })
    expect(netOf(plain, DUE_FROM, USDC)).toBe(usdc('17').raw)
    expect(netOf(plain, DUE_TO, USDC)).toBe(-usdc('17').raw)

    const report = await intercompanyReport({ store, tenantId: T })
    expect(report.agreed).toBe(true)
    expect(report.rows.map((r) => [r.entityA, r.entityB, r.paidAToB, r.paidBToA, r.net, r.owedBy])).toEqual([
      ['alpha', 'beta', usdc('10').raw, 0n, usdc('10').raw, 'beta'],
      ['alpha', 'gamma', usdc('7').raw, 0n, usdc('7').raw, 'gamma'],
    ])
    expect(report.rows[0]!.nameA).toBe('Alpha')
    expect(report.rows[0]!.nameB).toBe('Beta')

    const consolidated = await trialBalance({ store, tenantId: T, consolidated: true })
    expect(consolidated.consolidated).toBe(true)
    expect(netOf(consolidated, DUE_FROM, USDC)).toBe(0n)
    expect(netOf(consolidated, DUE_TO, USDC)).toBe(0n)
    expect(consolidated.balanced).toBe(true)
    expect(consolidated.eliminations).toEqual([
      { account: DUE_FROM, asset: USDC, role: 'due_from', decimals: 7, removed: usdc('17').raw },
      { account: DUE_TO, asset: USDC, role: 'due_to', decimals: 7, removed: usdc('17').raw },
    ])
    expect((await balanceSheet({ store, tenantId: T, consolidated: true })).balanced).toBe(true)
  })

  it('nets a payment back against the original transfer', async () => {
    const store = await books()
    await ingest(store, [...legs(A, B, usdc('10')), ...legs(B, A, usdc('4'))])
    await reconcile({ store, tenantId: T })
    const report = await intercompanyReport({ store, tenantId: T })
    expect(report.rows).toHaveLength(1)
    expect(report.rows[0]).toMatchObject({
      entityA: 'alpha',
      entityB: 'beta',
      paidAToB: usdc('10').raw,
      paidBToA: usdc('4').raw,
      net: usdc('6').raw,
      owedBy: 'beta',
      agreed: true,
    })
    const consolidated = await trialBalance({ store, tenantId: T, consolidated: true })
    // Both sides carry 14 in total, so consolidation removes them entirely; the
    // net 6 the pair still owes shows in the intercompany report, not the books.
    expect(netOf(consolidated, DUE_FROM, USDC)).toBe(0n)
    expect(netOf(consolidated, DUE_TO, USDC)).toBe(0n)
    expect(consolidated.eliminations.map((e) => [e.account, e.removed])).toEqual([
      [DUE_FROM, usdc('14').raw],
      [DUE_TO, usdc('14').raw],
    ])
  })

  it('keeps one row per pair and asset when transfers run in two assets', async () => {
    const store = await books()
    await ingest(store, [...legs(A, B, usdc('10')), ...legs(A, B, xlm('3'))])
    await reconcile({ store, tenantId: T })
    const report = await intercompanyReport({ store, tenantId: T })
    expect(report.rows.map((r) => [r.entityA, r.entityB, r.asset, r.net, r.owedBy])).toEqual([
      ['alpha', 'beta', 'native', xlm('3').raw, 'beta'],
      ['alpha', 'beta', USDC, usdc('10').raw, 'beta'],
    ])
    const consolidated = await trialBalance({ store, tenantId: T, consolidated: true })
    for (const assetId of [USDC, 'native']) {
      expect(netOf(consolidated, DUE_FROM, assetId)).toBe(0n)
      expect(netOf(consolidated, DUE_TO, assetId)).toBe(0n)
    }
    expect(consolidated.balanced).toBe(true)
  })

  it('treats an unassigned wallet as entity none', async () => {
    const store = await books({ [A]: 'alpha', [B]: 'beta', [C]: 'gamma' })
    await ingest(store, legs(A, D, usdc('9')))
    await reconcile({ store, tenantId: T })
    const report = await intercompanyReport({ store, tenantId: T })
    expect(report.rows).toHaveLength(1)
    expect(report.rows[0]).toMatchObject({
      entityA: 'alpha',
      entityB: 'none',
      nameB: null,
      net: usdc('9').raw,
      owedBy: 'none',
      agreed: true,
    })
    expect((await trialBalance({ store, tenantId: T, consolidated: true })).eliminations.map((e) => e.removed)).toEqual([
      usdc('9').raw,
      usdc('9').raw,
    ])
  })

  it('keeps a moved wallet with the entity that owned it when the money moved', async () => {
    const store = await books()
    await ingest(store, legs(A, B, usdc('10')))
    await reconcile({ store, tenantId: T })
    await store.transaction((tx) => tx.assignAccountEntity({ tenantId: T, network: 'testnet', account: B, entityId: 'gamma' }))
    await ingest(store, legs(A, B, usdc('2')))
    await reconcile({ store, tenantId: T })
    const report = await intercompanyReport({ store, tenantId: T })
    expect(report.rows.map((r) => [r.entityA, r.entityB, r.net, r.owedBy])).toEqual([
      ['alpha', 'beta', usdc('10').raw, 'beta'],
      ['alpha', 'gamma', usdc('2').raw, 'gamma'],
    ])
  })

  it('marks a pair whose second leg is booked after the closed period', async () => {
    const store = await books()
    const early = new Date('2026-10-05T12:00:00Z')
    const late = new Date('2026-10-20T12:00:00Z')
    const pair = legs(A, B, usdc('7'), { occurredAt: early })
    pair[1] = { ...pair[1]!, occurredAt: late }
    await ingest(store, pair)
    await closePeriod({ store, tenantId: T, through: new Date('2026-10-10T00:00:00Z'), note: 'October reported', acceptOpen: 'the second leg is still pending' })
    await reconcile({ store, tenantId: T })
    // Both legs exist; the payer's was moved past the close, the recipient's keeps its own later date.
    const due = await dueLines(store)
    expect(due.filter((l) => l.role === 'due_from')).toHaveLength(1)
    expect(due.filter((l) => l.role === 'due_to')).toHaveLength(1)

    const between = await intercompanyReport({ store, tenantId: T, asOf: new Date('2026-10-15T00:00:00Z') })
    expect(between.agreed).toBe(false)
    expect(between.rows).toHaveLength(1)
    expect(between.rows[0]).toMatchObject({ entityA: 'alpha', entityB: 'beta', agreed: false, owedBy: 'beta' })

    const after = await intercompanyReport({ store, tenantId: T, asOf: new Date('2026-11-01T00:00:00Z') })
    expect(after.agreed).toBe(true)
    expect(after.rows[0]).toMatchObject({ net: usdc('7').raw, agreed: true })
    expect((await intercompanyReport({ store, tenantId: T })).agreed).toBe(true)
  })

  it('refuses consolidation combined with an entity filter', async () => {
    const store = await books()
    await ingest(store, legs(A, B, usdc('10')))
    await reconcile({ store, tenantId: T })
    await expect(trialBalance({ store, tenantId: T, consolidated: true, entityId: 'alpha' })).rejects.toBeInstanceOf(Error)
    await expect(balanceSheet({ store, tenantId: T, consolidated: true, entityId: 'alpha' })).rejects.toThrow(/consolidated/)
    expect((await trialBalance({ store, tenantId: T, entityId: 'alpha' })).consolidated).toBe(false)
    expect((await trialBalance({ store, tenantId: T, entityId: 'alpha' })).eliminations).toEqual([])
  })

  it('property: consolidated books balance with no matched due amount left, whatever the transfers', async () => {
    // A deterministic generator: the same seed replays the same books.
    let seed = 0x21821821n
    const next = (bits: bigint): bigint => {
      seed = (seed ^ (seed << 13n)) & 0xffffffffffffffffn
      seed = (seed ^ (seed >> 7n)) & 0xffffffffffffffffn
      seed = (seed ^ (seed << 17n)) & 0xffffffffffffffffn
      return seed % bits
    }
    const ACCOUNTS = [A, B, C, D]
    const ASSETS = [USDC, NATIVE]

    for (let run = 0; run < 120; run++) {
      const store = await books({ [A]: 'alpha', [B]: 'beta', [C]: 'gamma' })
      const transfers: NewMovement[] = []
      const count = Number(next(7n))
      for (let i = 0; i < count; i++) {
        const from = ACCOUNTS[Number(next(4n))]!
        let to = ACCOUNTS[Number(next(4n))]!
        if (to === from) to = ACCOUNTS[(ACCOUNTS.indexOf(from) + 1) % ACCOUNTS.length]!
        const assetId = ASSETS[Number(next(2n))]!
        const amount = Money.fromRaw(next(2n ** 62n) + 1n, assetId)
        transfers.push(...legs(from, to, amount))
      }
      if (transfers.length > 0) await ingest(store, transfers)
      await reconcile({ store, tenantId: T })

      const report = await intercompanyReport({ store, tenantId: T })
      expect(report.agreed, `run ${run}`).toBe(true)

      const before = await trialBalance({ store, tenantId: T })
      const after = await trialBalance({ store, tenantId: T, consolidated: true })
      expect(after.consolidated, `run ${run}`).toBe(true)
      expect(after.balanced, `run ${run}`).toBe(true)
      expect((await balanceSheet({ store, tenantId: T, consolidated: true })).balanced, `run ${run}`).toBe(true)

      for (const assetId of [USDC, NATIVE]) {
        const dueFromBefore = netOf(before, DUE_FROM, assetId) ?? 0n
        const dueToBefore = netOf(before, DUE_TO, assetId) ?? 0n
        const dueFromAfter = netOf(after, DUE_FROM, assetId) ?? 0n
        const dueToAfter = netOf(after, DUE_TO, assetId) ?? 0n
        const matched = dueFromBefore < -dueToBefore ? dueFromBefore : -dueToBefore
        // The smaller side is eliminated entirely; the larger keeps only the unmatched residual.
        if (matched > 0n) {
          expect(dueFromAfter === 0n || dueToAfter === 0n, `run ${run} asset ${assetId}`).toBe(true)
          expect(dueFromAfter - (-dueToAfter), `run ${run}`).toBe(dueFromBefore + dueToBefore)
          const removed = after.eliminations
            .filter((e) => e.asset === assetId)
            .reduce((sum, e) => sum + e.removed, 0n)
          expect(removed, `run ${run}`).toBe(2n * matched)
        } else {
          expect(dueFromAfter, `run ${run}`).toBe(dueFromBefore)
          expect(dueToAfter, `run ${run}`).toBe(dueToBefore)
        }
      }

      // Every row's net is the owed amount between exactly its two entities.
      for (const row of report.rows) {
        expect(row.net, `run ${run}`).toBe(row.paidAToB - row.paidBToA)
        expect(row.owedBy === null || row.net !== 0n, `run ${run}`).toBe(true)
      }
    }
  })
})
