/**
 * Tests for issue #219: `reportChanges()` explains the difference between two
 * snapshots of a report, entry by entry, with a per-account effect map.
 */
import { describe, expect, it } from 'vitest'
import { MemoryStore, Money, NATIVE, reportChanges, trialBalance } from '../src/index.js'

const T = 'acme'
const ACCOUNT = `G${'A'.repeat(55)}`
const EFFECTIVE = new Date('2026-10-05T00:00:00Z')

function clocked() {
  let ms = Date.parse('2026-11-01T09:00:00Z')
  const store = new MemoryStore({ now: () => new Date(ms) })
  const at = (iso: string) => {
    ms = Date.parse(iso)
  }
  return { store, at }
}

let counter = 0
async function postEntry(store: MemoryStore, raw: bigint) {
  const amount = Money.fromRaw(raw, NATIVE)
  const { inserted } = await store.transaction((tx) =>
    tx.insertMovements([
      {
        tenantId: T,
        network: 'testnet',
        source: 'horizon',
        externalId: `changes-${++counter}`,
        account: ACCOUNT,
        direction: 'credit',
        kind: 'transfer',
        amount,
        ledger: 1000 + counter,
        occurredAt: EFFECTIVE,
      },
    ]),
  )
  const m = inserted[0]!
  await store.transaction((tx) =>
    tx.postJournalEntry({
      tenantId: T,
      movementId: m.id,
      postingNo: 1,
      kind: 'initial',
      effectiveAt: EFFECTIVE,
      description: `payment ${counter}`,
      lines: [
        { account: 'assets:cash', role: 'cash', side: 'debit', amount },
        { account: 'liabilities:unapplied-receipts', role: 'unapplied', side: 'credit', amount },
      ],
    }),
  )
  return m
}

/** Net balance per account, as signed bigint keyed by account, for one report. */
function nets(report: Awaited<ReturnType<typeof trialBalance>>): Map<string, bigint> {
  return new Map(report.lines.map((l) => [l.account, l.netBalance]))
}

describe('report changes (issue #219)', () => {
  it('names exactly the entries posted between two snapshots, and its totals are the report difference', async () => {
    const { store, at } = clocked()

    await postEntry(store, 10_0000000n)
    await postEntry(store, 5_0000000n)
    const knownAtBefore = new Date('2026-11-01T09:00:00Z') // both entries posted here

    at('2026-11-01T10:00:00Z')
    const late = await postEntry(store, 4_0000000n) // the late payment
    at('2026-11-02T09:00:00Z')
    const knownAt = new Date('2026-11-02T09:00:00Z')

    const asOf = new Date('2026-11-30T00:00:00Z')
    const beforeReport = await trialBalance({ store, tenantId: T, asOf, knownAt: knownAtBefore })
    const afterReport = await trialBalance({ store, tenantId: T, asOf, knownAt })

    const changes = await reportChanges({ store, tenantId: T, asOf, knownAtBefore, knownAt })
    expect(changes.entries).toHaveLength(1)
    const entry = changes.entries[0]!
    expect(entry.movementId).toBe(late.id)
    expect(entry.description).toBe(`payment ${counter}`)
    expect(entry.postedAt.getTime()).toBeGreaterThan(knownAtBefore.getTime())
    expect(entry.postedAt.getTime()).toBeLessThanOrEqual(knownAt.getTime())

    // The per-account effects sum to the difference between the two reports.
    const beforeNets = nets(beforeReport)
    const afterNets = nets(afterReport)
    for (const account of ['assets:cash', 'liabilities:unapplied-receipts']) {
      const delta = (afterNets.get(account) ?? 0n) - (beforeNets.get(account) ?? 0n)
      expect(entry.accountEffects[`${account}\0native`]).toBe(delta)
    }

    await store.close()
  })

  it('returns every entry up to knownAt when no earlier snapshot is given', async () => {
    const { store } = clocked()
    await postEntry(store, 1_0000000n)
    await postEntry(store, 2_0000000n)
    const knownAt = new Date(Date.now() + 60_000)
    const changes = await reportChanges({ store, tenantId: T, knownAt })
    expect(changes.entries).toHaveLength(2)
    expect(changes.knownAtBefore).toBeNull()
    await store.close()
  })
})
