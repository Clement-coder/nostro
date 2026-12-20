/**
 * Tests for issue #219: aging at a past `asOf` uses each expectation's terms
 * of that day, rebuilt from the amendment and cancellation events, and refuses
 * to guess when the event log was pruned past what it needs.
 */
import { describe, expect, it } from 'vitest'
import { AgingHistoryPrunedError, MemoryStore, Money, asset, agingReport } from '../src/index.js'

const T = 'acme'
const A = `G${'A'.repeat(55)}`
const ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
const USDC = asset('USDC', ISSUER)
const usdc = (v: string) => Money.parse(v, USDC)

/** A store whose clock the test sets explicitly, so event times are exact. */
function clocked() {
  let ms = Date.parse('2026-10-01T00:00:00Z')
  const store = new MemoryStore({ now: () => new Date(ms) })
  const at = (iso: string) => {
    ms = Date.parse(iso)
  }
  return { store, at }
}

async function expect1(store: MemoryStore, reference: string, dueAt: Date) {
  const e = await store.transaction((tx) =>
    tx.insertExpectation({ tenantId: T, reference, account: A, amount: usdc('10'), dueAt }),
  )
  return e
}

describe('aging at a past asOf (issue #219)', () => {
  it('uses the amount and due date the invoice carried on that day', async () => {
    const { store, at } = clocked()
    const created = await expect1(store, 'INV-1', new Date('2026-10-01T00:00:00Z'))

    at('2026-10-10T00:00:00Z')
    await store.transaction((tx) =>
      tx.amendExpectation(T, created.id, { amount: usdc('20'), dueAt: new Date('2026-10-15T00:00:00Z') }, 'corrected after a call'),
    )

    const before = await agingReport({ store, tenantId: T, asOf: new Date('2026-10-07T00:00:00Z') })
    const early = before.receivables.items.find((i) => i.reference === 'INV-1')!
    expect(early.originalAmount.toString()).toBe('10.0000000')
    expect(early.dueAt?.toISOString()).toBe('2026-10-01T00:00:00.000Z')

    const after = await agingReport({ store, tenantId: T, asOf: new Date('2026-10-12T00:00:00Z') })
    const late = after.receivables.items.find((i) => i.reference === 'INV-1')!
    expect(late.originalAmount.toString()).toBe('20.0000000')
    expect(late.dueAt?.toISOString()).toBe('2026-10-15T00:00:00.000Z')

    await store.close()
  })

  it('counts an invoice only on days it was not cancelled', async () => {
    const { store, at } = clocked()
    const created = await expect1(store, 'INV-2', new Date('2026-10-01T00:00:00Z'))

    at('2026-10-10T00:00:00Z')
    await store.transaction((tx) => tx.cancelExpectation(T, created.id, 'customer withdrew'))

    const before = await agingReport({ store, tenantId: T, asOf: new Date('2026-10-07T00:00:00Z') })
    expect(before.receivables.items.some((i) => i.reference === 'INV-2')).toBe(true)

    const after = await agingReport({ store, tenantId: T, asOf: new Date('2026-10-12T00:00:00Z') })
    expect(after.receivables.items.some((i) => i.reference === 'INV-2')).toBe(false)

    await store.close()
  })

  it('refuses to guess when the events it needs were pruned', async () => {
    const { store, at } = clocked()
    const created = await expect1(store, 'INV-3', new Date('2026-10-01T00:00:00Z'))

    at('2026-10-10T00:00:00Z')
    await store.transaction((tx) =>
      tx.amendExpectation(T, created.id, { amount: usdc('20') }, 'corrected'),
    )

    // A later event survives the prune, so the retained log visibly starts
    // after the amendment the report would need.
    at('2026-10-20T00:00:00Z')
    await expect1(store, 'INV-4', new Date('2026-10-20T00:00:00Z'))
    await store.transaction((tx) => tx.pruneEventsBefore(T, new Date('2026-10-15T00:00:00Z')))

    await expect(
      agingReport({ store, tenantId: T, asOf: new Date('2026-10-07T00:00:00Z') }),
    ).rejects.toBeInstanceOf(AgingHistoryPrunedError)
    await expect(
      agingReport({ store, tenantId: T, asOf: new Date('2026-10-07T00:00:00Z') }),
    ).rejects.toThrow(/pruned/)

    // A current-day report still works: it reads today's terms, not history.
    const now = await agingReport({ store, tenantId: T, asOf: new Date('2026-10-25T00:00:00Z') })
    expect(now.receivables.items.find((i) => i.reference === 'INV-3')!.originalAmount.toString()).toBe('20.0000000')

    await store.close()
  })
})
