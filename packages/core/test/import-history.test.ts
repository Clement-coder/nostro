import { describe, expect, it } from 'vitest'
import { FakeHorizon, hash } from 'nostro-testkit'
import type { HubbleTransferRow } from '../src/index.js'
import {
  HorizonBalanceSource,
  HorizonEffectsSource,
  HorizonFeesSource,
  MemoryStore,
  NATIVE,
  Money,
  asset,
  doctor,
  importHistory,
  sync,
} from '../src/index.js'

const T = 'hubble-import'
const A = `G${'A'.repeat(55)}`
const B = `G${'B'.repeat(55)}`
const ISSUER = `G${'C'.repeat(55)}`
const tx = (n: number) => n.toString(16).padStart(64, '0')
const close = '2025-01-01T00:00:00Z'

function row(overrides: Partial<HubbleTransferRow> = {}): HubbleTransferRow {
  return {
    transaction_hash: tx(1), operation_id: 11, event_topic: 'transfer', from: B, to: A,
    to_muxed: null, to_muxed_id: null, asset_type: 'native', asset_code: null, asset_issuer: null,
    amount_raw: '12500000', ledger_sequence: 10, closed_at: close, memo_type: 'MemoTypeMemoText', memo: 'HUBBLE-1',
    ...overrides,
  }
}

async function* rows(values: readonly HubbleTransferRow[]): AsyncGenerator<HubbleTransferRow> {
  for (const value of values) yield value
}

describe('importHistory', () => {
  it('imports every supported topic, skips contract rows, aggregates fee refunds, and handles duplicates', async () => {
    const store = new MemoryStore()
    const repeated = row({ transaction_hash: tx(2), amount_raw: '100', memo_type: 'MemoTypeMemoNone', memo: null })
    const report = await importHistory({
      store, tenantId: T, network: 'public', account: A,
      rows: rows([
        row(),
        repeated,
        repeated,
        row({ transaction_hash: tx(3), event_topic: 'mint', from: null, to: A, amount_raw: '200' }),
        row({ transaction_hash: tx(4), event_topic: 'burn', from: A, to: null, amount_raw: '300' }),
        row({ transaction_hash: tx(5), event_topic: 'clawback', from: A, to: ISSUER, amount_raw: '400' }),
        row({ transaction_hash: tx(6), event_topic: 'fee', operation_id: null, from: A, to: null, amount_raw: '100' }),
        row({ transaction_hash: tx(6), event_topic: 'fee', operation_id: null, from: A, to: null, amount_raw: '-25' }),
        row({ transaction_hash: tx(7), event_topic: 'transfer', asset_type: 'contract', amount_raw: '9' }),
      ]),
    })
    const movements = await store.listMovements({ tenantId: T, account: A })
    expect(report).toMatchObject({ imported: 7, duplicates: 0, skippedContracts: 1, firstHorizonLedger: null })
    expect(movements.map((m) => [m.kind, m.direction, m.amount.toString()]).sort()).toEqual([
      ['burn', 'debit', '0.0000300'],
      ['clawback', 'debit', '0.0000400'],
      ['fee', 'debit', '0.0000075'],
      ['mint', 'credit', '0.0000200'],
      ['transfer', 'credit', '0.0000100'],
      ['transfer', 'credit', '0.0000100'],
      ['transfer', 'credit', '1.2500000'],
    ])
    expect(new Set(movements.filter((m) => m.txHash === tx(2)).map((m) => m.externalId)).size).toBe(2)
    expect((await store.listMovements({ tenantId: T })).find((m) => m.txHash === tx(1))?.memo).toEqual({ type: 'text', value: 'HUBBLE-1' })
    const again = await importHistory({ store, tenantId: T, network: 'public', account: A, rows: rows([
      row(), repeated, repeated,
      row({ transaction_hash: tx(3), event_topic: 'mint', from: null, to: A, amount_raw: '200' }),
      row({ transaction_hash: tx(4), event_topic: 'burn', from: A, to: null, amount_raw: '300' }),
      row({ transaction_hash: tx(5), event_topic: 'clawback', from: A, to: ISSUER, amount_raw: '400' }),
      row({ transaction_hash: tx(6), event_topic: 'fee', operation_id: null, from: A, to: null, amount_raw: '100' }),
      row({ transaction_hash: tx(6), event_topic: 'fee', operation_id: null, from: A, to: null, amount_raw: '-25' }),
    ]) })
    expect(again).toMatchObject({ imported: 0, duplicates: 7 })
    expect(await store.listMovements({ tenantId: T })).toHaveLength(7)
  })

  it('assigns the same external ids when distinct rows are shuffled', async () => {
    const first = new MemoryStore()
    const second = new MemoryStore()
    const a = row({ transaction_hash: tx(10), amount_raw: '1' })
    const b = row({ transaction_hash: tx(11), amount_raw: '2' })
    const duplicate = row({ transaction_hash: tx(12), amount_raw: '3' })
    await importHistory({ store: first, tenantId: T, network: 'public', account: A, rows: rows([a, b, duplicate, duplicate]) })
    await importHistory({ store: second, tenantId: T, network: 'public', account: A, rows: rows([duplicate, b, duplicate, a]) })
    const ids = async (store: MemoryStore) => (await store.listMovements({ tenantId: T })).map((m) => m.externalId).sort()
    expect(await ids(first)).toEqual(await ids(second))
  })

  it('keeps the sender and receiver movements distinct when both accounts are imported', async () => {
    const store = new MemoryStore()
    const transfer = row({ transaction_hash: tx(13), amount_raw: '5' })
    await importHistory({ store, tenantId: T, network: 'public', account: A, rows: rows([transfer]) })
    await importHistory({ store, tenantId: T, network: 'public', account: B, rows: rows([transfer]) })
    const movements = await store.listMovements({ tenantId: T })
    expect(movements).toHaveLength(2)
    expect(movements.map((m) => [m.account, m.direction])).toEqual([[A, 'credit'], [B, 'debit']])
    expect(movements[0]!.externalId).not.toBe(movements[1]!.externalId)
  })

  it('reads amount_raw exactly and ignores Hubble’s deprecated amount', async () => {
    const store = new MemoryStore()
    await importHistory({ store, tenantId: T, network: 'public', account: A, rows: rows([row({
      transaction_hash: tx(20), asset_type: 'credit_alphanum4', asset_code: 'USD', asset_issuer: ISSUER,
      amount_raw: '9007199254740993', amount: 1,
    })]) })
    const [movement] = await store.listMovements({ tenantId: T, account: A })
    expect(movement!.amount).toEqual(Money.fromRaw(9_007_199_254_740_993n, asset('USD', ISSUER)))
  })

  it('stops at the bad row number without committing the incomplete batch', async () => {
    const store = new MemoryStore()
    await expect(importHistory({ store, tenantId: T, network: 'public', account: A, rows: rows([
      row(), row({ amount_raw: '1.5' }),
    ]) })).rejects.toThrow('row 2: amount_raw must be an exact integer string')
    expect(await store.listMovements({ tenantId: T })).toEqual([])
  })

  it('refuses accounts with opening balances', async () => {
    const store = new MemoryStore()
    await store.transaction((t) => t.insertAccountOpening({
      tenantId: T, network: 'public', account: A, ledger: 10,
      balances: [{ amount: Money.parse('1', NATIVE), lastModifiedLedger: 10 }],
    }))
    await expect(importHistory({ store, tenantId: T, network: 'public', account: A, rows: rows([row()]) }))
      .rejects.toThrow('an opening balance exists')
  })

  it('imports below the Horizon seam, skips later rows, then attests after Horizon sync', async () => {
    const h = new FakeHorizon()
    h.payment(20, B, A, '3')
    h.accounts.set(A, { id: A, last_modified_ledger: 20, balances: [{ balance: '5.0000000', asset_type: 'native' }] })
    const client = h.client()
    const effects = new HorizonEffectsSource({ client, network: 'testnet' })
    const fees = new HorizonFeesSource({ client, network: 'testnet' })
    const store = new MemoryStore()
    await sync({ store, source: effects, tenantId: T, accounts: [A] })
    await sync({ store, source: fees, tenantId: T, accounts: [A] })
    const report = await importHistory({
      store, tenantId: T, network: 'testnet', account: A,
      rows: rows([
        row({ transaction_hash: hash(90), ledger_sequence: 10, amount_raw: '20000000' }),
        row({ transaction_hash: hash(91), ledger_sequence: 20, amount_raw: '30000000' }),
      ]),
    })
    expect(report).toMatchObject({ imported: 1, skippedAfterHorizon: 1, firstHorizonLedger: 20 })
    await sync({ store, source: effects, tenantId: T, accounts: [A] })
    const checked = await doctor({ store, tenantId: T, attest: {
      balances: new HorizonBalanceSource({ client, network: 'testnet' }), sources: [effects, fees], accounts: [A], attempts: 1,
    } })
    expect(checked.ok).toBe(true)
    const movements = await store.listMovements({ tenantId: T, account: A })
    expect(movements).toHaveLength(2)
    expect(movements.map((m) => [m.source, m.amount.toString()]).sort()).toEqual([
      ['horizon', '3.0000000'], ['hubble', '2.0000000'],
    ])
    expect(movements.some((m) => m.source === 'hubble' && m.amount.asset !== NATIVE)).toBe(false)
  })
})
