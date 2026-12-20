import { describe, expect, it } from 'vitest'
import type { Store, StoreTx } from '../src/index.js'
import { MemoryStore, Money, NATIVE, reconcile } from '../src/index.js'

const T = 'acme'
const A = `G${'A'.repeat(55)}`
const B = `G${'B'.repeat(55)}`

describe('reconcile expectation cache (#230)', () => {
  it('reads 1,000 open expectations once across 100 movements, plus only those that changed', async () => {
    const base = new MemoryStore()
    const expectations = Array.from({ length: 1_000 }, (_, i) => ({
      tenantId: T,
      reference: `INV-${i + 1}`,
      account: A,
      amount: Money.parse('10', NATIVE),
    }))
    await base.transaction((tx) => tx.insertExpectations(expectations))

    const movements = Array.from({ length: 100 }, (_, i) => ({
      tenantId: T,
      network: 'testnet',
      source: 'horizon',
      externalId: `ext-${i + 1}`,
      account: A,
      direction: 'credit' as const,
      kind: 'transfer' as const,
      amount: Money.parse('10', NATIVE),
      counterparty: B,
      memo: i < 5 ? { type: 'text' as const, value: `INV-${i + 1}` } : null,
      ledger: 100 + i,
      occurredAt: new Date('2026-10-01T00:00:00Z'),
    }))
    await base.transaction((tx) => tx.insertMovements(movements))

    let expectationRowsRead = 0
    const tracked: Store = new Proxy(base, {
      get(target, prop, receiver) {
        if (prop === 'transaction') {
          return async <R>(fn: (tx: StoreTx) => Promise<R>) =>
            target.transaction(async (tx) => {
              const wrappedTx = new Proxy(tx, {
                get(tTarget, tProp, tReceiver) {
                  if (tProp === 'listExpectations') {
                    return async (...args: Parameters<StoreTx['listExpectations']>) => {
                      const rows = await tTarget.listExpectations(...args)
                      expectationRowsRead += rows.length
                      return rows
                    }
                  }
                  return Reflect.get(tTarget, tProp, tReceiver)
                },
              })
              return fn(wrappedTx)
            })
        }
        return Reflect.get(target, prop, receiver)
      },
    })

    const report = await reconcile({ store: tracked, tenantId: T, limit: 100 })
    expect(report.allocated).toBe(5)
    expect(report.processed).toBe(100)
    // 1,000 read once + 5 settled expectations reloaded after their events
    expect(expectationRowsRead).toBeLessThanOrEqual(1_010)
  })

  it('sees expectations created, amended, cancelled, and paid concurrently by another worker', async () => {
    const store = new MemoryStore()
    const eAmend = await store.transaction((tx) =>
      tx.insertExpectation({ tenantId: T, reference: 'INV-AMEND', account: A, amount: Money.parse('10', NATIVE) }),
    )
    const eCancel = await store.transaction((tx) =>
      tx.insertExpectation({ tenantId: T, reference: 'INV-CANCEL', account: A, amount: Money.parse('15', NATIVE) }),
    )
    const ePay = await store.transaction((tx) =>
      tx.insertExpectation({ tenantId: T, reference: 'INV-PAY', account: A, amount: Money.parse('20', NATIVE) }),
    )

    const externalPayment = await store.transaction((tx) =>
      tx.insertMovements([
        {
          tenantId: T,
          network: 'testnet',
          source: 'horizon',
          externalId: 'ext-worker-pay',
          account: A,
          direction: 'credit',
          kind: 'transfer',
          amount: Money.parse('20', NATIVE),
          ledger: 50,
          occurredAt: new Date('2026-10-01T00:00:00Z'),
        },
      ]),
    )

    // 5 movements: first loads the cache, then concurrent worker mutates expectations between movements
    await store.transaction((tx) =>
      tx.insertMovements([
        { tenantId: T, network: 'testnet', source: 'horizon', externalId: 'm1', account: A, direction: 'credit', kind: 'transfer', amount: Money.parse('1', NATIVE), ledger: 101, occurredAt: new Date('2026-10-01T00:00:00Z') },
        { tenantId: T, network: 'testnet', source: 'horizon', externalId: 'm2', account: A, direction: 'credit', kind: 'transfer', amount: Money.parse('25', NATIVE), memo: { type: 'text', value: 'INV-NEW' }, ledger: 102, occurredAt: new Date('2026-10-01T00:00:00Z') },
        { tenantId: T, network: 'testnet', source: 'horizon', externalId: 'm3', account: A, direction: 'credit', kind: 'transfer', amount: Money.parse('12', NATIVE), memo: { type: 'text', value: 'INV-AMEND' }, ledger: 103, occurredAt: new Date('2026-10-01T00:00:00Z') },
        { tenantId: T, network: 'testnet', source: 'horizon', externalId: 'm4', account: A, direction: 'credit', kind: 'transfer', amount: Money.parse('15', NATIVE), memo: { type: 'text', value: 'INV-CANCEL' }, ledger: 104, occurredAt: new Date('2026-10-01T00:00:00Z') },
        { tenantId: T, network: 'testnet', source: 'horizon', externalId: 'm5', account: A, direction: 'credit', kind: 'transfer', amount: Money.parse('20', NATIVE), memo: { type: 'text', value: 'INV-PAY' }, ledger: 105, occurredAt: new Date('2026-10-01T00:00:00Z') },
      ]),
    )

    let txCount = 0
    const hooked: Store = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === 'transaction') {
          return async <R>(fn: (tx: StoreTx) => Promise<R>) => {
            const res = await target.transaction(fn)
            txCount++
            if (txCount === 1) {
              // Concurrent changes after first movement commits: create, amend, cancel, pay
              await target.transaction(async (wtx) => {
                await wtx.insertExpectation({ tenantId: T, reference: 'INV-NEW', account: A, amount: Money.parse('25', NATIVE) })
                await wtx.amendExpectation(T, eAmend.id, { amount: Money.parse('12', NATIVE) }, 'updated amount')
                await wtx.cancelExpectation(T, eCancel.id, 'cancelled')
                await wtx.allocate({ tenantId: T, movementId: externalPayment.inserted[0]!.id, expectationId: ePay.id, amount: Money.parse('20', NATIVE), strategy: 'manual' })
                await wtx.setDisposition(T, externalPayment.inserted[0]!.id, 'allocated')
              })
            }
            return res
          }
        }
        return Reflect.get(target, prop, receiver)
      },
    })

    const report = await reconcile({ store: hooked, tenantId: T, limit: 100 })
    // m2 settles INV-NEW (created), m3 settles INV-AMEND (amended to 12), m4 sees INV-CANCEL is cancelled, m5 sees INV-PAY is settled (DUPLICATE_PAYMENT)
    expect(report.allocated).toBe(2)
    expect(report.exceptions.DUPLICATE_PAYMENT).toBe(1)
  })
})
