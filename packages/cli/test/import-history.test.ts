import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Money, NATIVE } from '@nostro-labs/nostro'
import { SqliteStore } from '@nostro-labs/store-sqlite'
import { nostro, A, B, migrated } from './helpers.js'

function exportRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    transaction_hash: '1'.repeat(64), transaction_id: 1, operation_id: 2, event_topic: 'transfer',
    from: B, to: A, to_muxed: null, to_muxed_id: null, asset_type: 'native', asset_code: null,
    asset_issuer: null, amount_raw: '10000000', ledger_sequence: 10,
    closed_at: '2025-01-01T00:00:00Z', contract_id: null, memo_type: 'MemoTypeMemoText', memo: 'INV-1',
    ...over,
  }
}

describe('nostro import-history', () => {
  it('streams rows, skips at the first Horizon ledger, and is safe to repeat', async () => {
    const cwd = await migrated()
    const store = new SqliteStore({ filename: join(cwd, 'nostro.db') })
    await store.transaction((tx) => tx.insertMovements([{
      tenantId: 'default', network: 'testnet', source: 'horizon', externalId: 'horizon-1', account: A,
      direction: 'credit', kind: 'transfer', amount: Money.parse('3', NATIVE), counterparty: B,
      ledger: 20, occurredAt: new Date('2025-01-02T00:00:00Z'), txHash: '2'.repeat(64), operationId: '3',
    }]))
    await store.close()
    const file = 'history.jsonl'
    writeFileSync(join(cwd, file), [
      JSON.stringify(exportRow()),
      JSON.stringify(exportRow({ transaction_hash: '3'.repeat(64), ledger_sequence: 20, amount_raw: '30000000' })),
    ].join('\n') + '\n')

    const first = await nostro(cwd, ['import-history', '--network', 'testnet', '--account', A, '--file', file, '--json'])
    expect(first.code).toBe(0)
    expect(JSON.parse(first.stdout)).toMatchObject({ imported: 1, duplicates: 0, skippedAfterHorizon: 1, firstHorizonLedger: 20 })
    const second = await nostro(cwd, ['import-history', '--network', 'testnet', '--account', A, '--file', file, '--json'])
    expect(JSON.parse(second.stdout)).toMatchObject({ imported: 0, duplicates: 1 })
  })

  it('reports the physical JSONL line for a malformed row', async () => {
    const cwd = await migrated()
    writeFileSync(join(cwd, 'broken.jsonl'), `${JSON.stringify(exportRow())}\n\n${JSON.stringify(exportRow({ amount_raw: '1.25' }))}\n`)
    const run = await nostro(cwd, ['import-history', '--network', 'testnet', '--account', A, '--file', 'broken.jsonl'])
    expect(run.code).toBe(1)
    expect(run.stderr).toContain('line 3: amount_raw must be an exact integer string')
  })
})
