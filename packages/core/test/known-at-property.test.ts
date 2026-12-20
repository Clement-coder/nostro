/**
 * Property test for issue #219:
 * A trial balance produced with `knownAt` must never change, regardless
 * of what is posted into the journal after that instant.
 *
 * We build a store with a controllable clock, post N entries, snapshot with
 * knownAt (the clock at that point), advance the clock, post M more entries
 * with effective dates inside the same window, and confirm that the trial
 * balance with the original knownAt is identical to the original.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { MemoryStore, Money, asset, trialBalance } from '../src/index.js'

const USDC = asset('USDC', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN')
const ACCOUNT = `G${'A'.repeat(55)}`

let counter = 0
const nextId = () => `knownAt-prop-${++counter}`

/** Post a balanced entry in the given store with a controlled clock. */
async function postEntry(
  store: MemoryStore,
  tenantId: string,
  raw: bigint,
  effectiveAt: Date,
): Promise<void> {
  const amount = Money.fromRaw(raw, USDC)
  const { inserted } = await store.transaction((tx) =>
    tx.insertMovements([
      {
        tenantId,
        network: 'testnet',
        source: 'horizon',
        externalId: nextId(),
        account: ACCOUNT,
        direction: 'credit',
        kind: 'transfer',
        amount,
        ledger: 100,
        occurredAt: effectiveAt,
      },
    ]),
  )
  const m = inserted[0]!
  await store.transaction((tx) =>
    tx.postJournalEntry({
      tenantId,
      movementId: m.id,
      postingNo: 1,
      kind: 'initial',
      effectiveAt,
      description: 'test',
      lines: [
        { account: `assets:cash`, role: 'cash', side: 'debit', amount },
        { account: `liabilities:unapplied`, role: 'unapplied', side: 'credit', amount },
      ],
    }),
  )
}

describe('trialBalance knownAt immutability (issue #219)', () => {
  it('a report produced with knownAt never changes after later posts', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.bigInt({ min: 1n, max: 1_000_000_0000000n }), { minLength: 1, maxLength: 5 }),
        fc.array(fc.bigInt({ min: 1n, max: 1_000_000_0000000n }), { minLength: 1, maxLength: 5 }),
        async (initialAmounts, laterAmounts) => {
          const tenantId = `prop-${nextId()}`

          // Use a controllable clock: initial postings happen at t=1000ms,
          // the knownAt snapshot is at t=1000ms, later postings at t=2000ms.
          const T_INITIAL = 1_000
          const T_LATER = 2_000
          let clockMs = T_INITIAL

          const store = new MemoryStore({ now: () => new Date(clockMs) })

          const t0 = new Date('2026-10-01T00:00:00Z')

          // Post initial entries at t=1000ms
          clockMs = T_INITIAL
          for (const raw of initialAmounts) {
            await postEntry(store, tenantId, raw, t0)
          }

          // knownAt = current clock (all initial postings have postedAt = T_INITIAL)
          const knownAt = new Date(clockMs) // 1000ms

          // Record the trial balance at knownAt
          const before = await trialBalance({ store, tenantId, knownAt })

          // Advance clock and post more entries
          clockMs = T_LATER
          for (const raw of laterAmounts) {
            await postEntry(store, tenantId, raw, t0)
          }

          // The knownAt-gated report must be identical
          const after = await trialBalance({ store, tenantId, knownAt })

          const serialize = (r: typeof before) =>
            JSON.stringify(
              r.lines.map((l) => ({
                account: l.account,
                asset: l.asset,
                totalDebits: l.totalDebits.toString(),
                totalCredits: l.totalCredits.toString(),
              })),
            )

          expect(serialize(after)).toBe(serialize(before))

          await store.close()
        },
      ),
      { numRuns: 50 },
    )
  })

  it('without knownAt, later posts DO change the report (confirms the test is meaningful)', async () => {
    let clockMs = 1000
    const store = new MemoryStore({ now: () => new Date(clockMs) })
    const tenantId = 'prop-baseline'
    const t0 = new Date('2026-10-01T00:00:00Z')

    clockMs = 1000
    await postEntry(store, tenantId, 100_000_0000000n, t0)
    const before = await trialBalance({ store, tenantId })

    clockMs = 2000
    await postEntry(store, tenantId, 50_000_0000000n, t0)
    const after = await trialBalance({ store, tenantId })

    expect(after.lines.find((l) => l.account === 'assets:cash')?.totalDebits).not.toBe(
      before.lines.find((l) => l.account === 'assets:cash')?.totalDebits,
    )

    await store.close()
  })
})
