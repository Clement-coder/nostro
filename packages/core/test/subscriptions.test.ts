import { expect, it, vi } from 'vitest'
import { MemoryStore, Money, NATIVE, generateExpectations, reconcile } from '../src/index.js'

it('uses a single schedule query for idle rounds and skips ended schedules', async () => {
  const store = new MemoryStore()
  const sc = await store.transaction(tx => tx.insertSchedule({
    tenantId: 't', account: 'G' + 'A'.repeat(55), amount: Money.parse('10', NATIVE),
    referencePattern: 'INV-{period}', cadence: { type: 'daily' }, startAt: new Date('2024-01-01'),
  }))
  const run = (until: string) => generateExpectations({ store, tenantId: 't', until: new Date(until) })
  expect((await run('2024-03-01')).created).toBe(61)
  const list = vi.spyOn(store, 'listSchedules')
  const tx = vi.spyOn(store, 'transaction')
  const lookup = vi.spyOn(store, 'getExpectationByReference')
  expect((await run('2024-03-01')).created).toBe(0)
  expect(list).toHaveBeenCalledTimes(1)
  expect(tx).not.toHaveBeenCalled()
  expect(lookup).not.toHaveBeenCalled()
  await store.transaction(t => t.endSchedule('t', sc.id, new Date('2024-03-01')))
  expect((await run('2026-03-01')).created).toBe(0)
})

it('keeps cross-schedule ties ambiguous and never rolls excess into the next period', async () => {
  for (const separate of [true, false]) {
    const store = new MemoryStore()
    const tenantId = 't'
    const account = 'G' + 'A'.repeat(55)
    const memo = { type: 'text' as const, value: 'FIXED' }
    for (const prefix of separate ? ['A', 'B'] : ['A']) {
      await store.transaction(tx => tx.insertSchedule({
        tenantId, account, amount: Money.parse('10', NATIVE), memo,
        referencePattern: prefix + '-{period}', cadence: { type: 'daily' }, startAt: new Date('2026-01-01'),
      }))
    }
    await generateExpectations({ store, tenantId, until: new Date('2026-01-02') })
    await store.transaction(tx => tx.insertMovements([{
      tenantId, account, memo, network: 'testnet', source: 'horizon', externalId: 'payment',
      direction: 'credit', kind: 'transfer', amount: Money.parse('15', NATIVE), ledger: 1,
      occurredAt: new Date('2026-01-02'),
    }]))
    await reconcile({ store, tenantId })
    expect((await store.listExceptions({ tenantId }))[0]?.code).toBe(separate ? 'AMBIGUOUS_MATCH' : 'OVERPAYMENT')
    expect((await store.getExpectationByReference(tenantId, 'A-2026-01-02'))?.status).toBe('open')
  }
})
