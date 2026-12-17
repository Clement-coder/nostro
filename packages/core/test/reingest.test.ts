import { describe, expect, it } from 'vitest'
import { FakeHorizon } from 'nostro-testkit'
import type { MovementSource, NewMovement } from '../src/index.js'
import { HorizonBalanceSource, HorizonEffectsSource, HorizonFeesSource, MemoryStore, Money, NATIVE, doctor, reingest, sync } from '../src/index.js'

const tenantId = 'reingest-tenant'
const account = `G${'A'.repeat(55)}`
const counterparty = `G${'B'.repeat(55)}`

function history(source: 'effects' | 'fees') {
  const horizon = new FakeHorizon()
  horizon.elderLedger = 9
  horizon.latestLedger = 13
  horizon.payment(10, account, counterparty, '1')
  horizon.payment(11, account, counterparty, '2')
  horizon.payment(12, account, counterparty, '3')
  const client = horizon.client()
  const movementSource: MovementSource = source === 'effects'
    ? new HorizonEffectsSource({ client, network: 'testnet' })
    : new HorizonFeesSource({ client, network: 'testnet' })
  return { horizon, source: movementSource }
}

describe('reingest', () => {
  it.each(['effects', 'fees'] as const)('reports every outcome and applies idempotently for the %s feed', async (feed) => {
    const { source } = history(feed)
    const pulled = await source.pull({ tenantId, account, cursor: '0', limit: 200 })
    expect(pulled.movements).toHaveLength(3)
    const [same, , different] = pulled.movements
    const extra: NewMovement = { ...same!, externalId: `extra-${feed}`, ledger: 13, amount: Money.parse('4', NATIVE) }
    const beforeWindow: NewMovement = { ...same!, externalId: `before-${feed}`, ledger: 8 }
    const store = new MemoryStore()
    await store.transaction(async (tx) => {
      await tx.insertMovements([
        same!,
        { ...different!, amount: Money.parse('99', NATIVE) },
        extra,
        beforeWindow,
      ])
      await tx.setCursor({ tenantId, network: source.network, source: source.name, account }, 'keep-this-cursor')
    })
    const countBefore = (await store.listMovements({ tenantId })).length

    const dry = await reingest({ store, source, tenantId, account, from: 8, to: 13 })
    expect(dry.outcomes.map((outcome) => outcome.outcome).sort()).toEqual(['different', 'extra', 'missing', 'same'])
    expect(dry.notChecked).toEqual([{ from: 8, to: 8, reason: 'before_horizon_window' }])
    expect((await store.listMovements({ tenantId })).length).toBe(countBefore)
    expect(await store.listExceptions({ tenantId })).toEqual([])
    expect(await store.getCursor({ tenantId, network: source.network, source: source.name, account })).toBe('keep-this-cursor')

    const firstApply = await reingest({ store, source, tenantId, account, from: 8, to: 13, apply: true })
    expect(firstApply.outcomes.map((outcome) => outcome.outcome).sort()).toEqual(['different', 'extra', 'missing', 'same'])
    const movementCount = (await store.listMovements({ tenantId })).length
    const exceptions = await store.listExceptions({ tenantId, code: 'SOURCE_GAP_DETECTED' })
    expect(movementCount).toBe(countBefore + 1)
    expect(exceptions).toHaveLength(1)
    expect((await store.listMovements({ tenantId })).some((m) => m.externalId === extra.externalId)).toBe(true)
    const secondApply = await reingest({ store, source, tenantId, account, from: 8, to: 13, apply: true })
    expect(secondApply.outcomes.map((outcome) => outcome.outcome).sort()).toEqual(['different', 'extra', 'same', 'same'])
    expect((await store.listMovements({ tenantId })).length).toBe(movementCount)
    expect(await store.listExceptions({ tenantId, code: 'SOURCE_GAP_DETECTED' })).toHaveLength(1)
    expect(await store.getCursor({ tenantId, network: source.network, source: source.name, account })).toBe('keep-this-cursor')
  })

  it('does not move the sync cursor when sync and reingest ingest the same effect concurrently', async () => {
    const { source } = history('effects')
    const store = new MemoryStore()
    const expected = await source.pull({ tenantId, account, cursor: null, limit: 200 })
    await Promise.all([
      sync({ store, source, tenantId, accounts: [account] }),
      reingest({ store, source, tenantId, account, from: 10, to: 13, apply: true }),
    ])
    expect(await store.listMovements({ tenantId })).toHaveLength(3)
    expect(await store.getCursor({ tenantId, network: source.network, source: source.name, account })).toBe(expected.cursor)
  })

  it('backfills an account first synced at latest so balance attestation passes', async () => {
    const horizon = new FakeHorizon()
    horizon.createAccount(5, account)
    horizon.payment(10, counterparty, account, '5')
    horizon.latestLedger = 10
    horizon.accounts.set(account, {
      id: account,
      last_modified_ledger: 10,
      balances: [{ asset_type: 'native', balance: '5.0000000', last_modified_ledger: 10 }],
    })
    const client = horizon.client()
    const effects = new HorizonEffectsSource({ client, network: 'testnet', start: 'latest' })
    const fees = new HorizonFeesSource({ client, network: 'testnet', start: 'latest' })
    const store = new MemoryStore()
    await sync({ store, source: effects, tenantId, accounts: [account] })
    await sync({ store, source: fees, tenantId, accounts: [account] })
    expect(await store.listMovements({ tenantId })).toEqual([])

    await reingest({ store, source: new HorizonEffectsSource({ client, network: 'testnet' }), tenantId, account, from: 5, to: 10, apply: true })
    await reingest({ store, source: new HorizonFeesSource({ client, network: 'testnet' }), tenantId, account, from: 5, to: 10, apply: true })
    const report = await doctor({
      store,
      tenantId,
      attest: { balances: new HorizonBalanceSource({ client, network: 'testnet' }), sources: [effects, fees], accounts: [account], retryDelayMs: 0 },
    })
    expect(report.ok).toBe(true)
  })
})
