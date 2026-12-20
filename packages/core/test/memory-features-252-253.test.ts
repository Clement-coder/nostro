import { describe, expect, it } from 'vitest'
import { MemoryStore, Money, NATIVE, parseAsset } from '../src/index.js'

const G1 = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'
const G2 = 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBJ5G'

describe('MemoryStore features #252 & #253', () => {
  it('filters by amount, due date, reference prefix and pages desc', async () => {
    const store = new MemoryStore()
    const usdc = parseAsset(`USDC:${G2}`)
    await store.transaction(async (tx) => {
      await tx.insertMovements([
        {
          tenantId: 't1',
          network: 'testnet',
          source: 'horizon',
          externalId: 'm1',
          txHash: '1'.repeat(64),
          ledger: 1,
          occurredAt: new Date('2026-10-01T00:00:00Z'),
          account: G1,
          counterparty: G2,
          direction: 'credit',
          kind: 'transfer',
          amount: Money.parse('5', usdc),
          memo: null,
        },
        {
          tenantId: 't1',
          network: 'testnet',
          source: 'horizon',
          externalId: 'm2',
          txHash: '2'.repeat(64),
          ledger: 2,
          occurredAt: new Date('2026-10-02T00:00:00Z'),
          account: G1,
          counterparty: G2,
          direction: 'credit',
          kind: 'transfer',
          amount: Money.parse('20', usdc),
          memo: null,
        },
      ])
      await tx.insertExpectation({
        tenantId: 't1',
        reference: 'INV%_1',
        account: G1,
        amount: Money.parse('15', usdc),
        dueAt: new Date('2020-01-01T00:00:00Z'),
      })
      await tx.insertExpectation({
        tenantId: 't1',
        reference: 'OTHER_2',
        account: G1,
        amount: Money.parse('30', usdc),
        dueAt: new Date('2030-01-01T00:00:00Z'),
      })
      await tx.insertApiWrite({
        requestId: 'r1',
        phase: 'started',
        tenantId: 't1',
        occurredAt: new Date('2026-10-01T00:00:00Z'),
        keyId: 'k1',
        keyLabel: 'ci',
        method: 'POST',
        operationId: 'createEntity',
        subjectId: 'e1',
        bodySha256: 'a'.repeat(64),
        statusCode: null,
        problemCode: null,
      })
      await tx.insertApiWrite({
        requestId: 'r1',
        phase: 'finished',
        tenantId: 't1',
        occurredAt: new Date('2026-10-01T00:00:01Z'),
        keyId: 'k1',
        keyLabel: 'ci',
        method: 'POST',
        operationId: 'createEntity',
        subjectId: 'e1',
        bodySha256: 'a'.repeat(64),
        statusCode: 201,
        problemCode: null,
      })
    })

    const mExact = await store.listMovements({ tenantId: 't1', amount: Money.parse('5', usdc) })
    expect(mExact.map((m) => m.externalId)).toEqual(['m1'])
    const mRange = await store.listMovements({
      tenantId: 't1',
      minAmount: Money.parse('5', usdc),
      maxAmount: Money.parse('20', usdc),
      order: 'desc',
      limit: 1,
    })
    expect(mRange.map((m) => m.externalId)).toEqual(['m2'])
    const mPage2 = await store.listMovements({ tenantId: 't1', order: 'desc', afterSeq: mRange[0]!.seq })
    expect(mPage2.map((m) => m.externalId)).toEqual(['m1'])

    const eFiltered = await store.listExpectations({
      tenantId: 't1',
      dueFrom: new Date('2019-01-01T00:00:00Z'),
      dueTo: new Date('2025-01-01T00:00:00Z'),
      overdueBefore: new Date('2025-01-01T00:00:00Z'),
      referencePrefix: 'INV%_',
      minAmount: Money.parse('10', usdc),
      maxAmount: Money.parse('20', usdc),
      order: 'desc',
    })
    expect(eFiltered.map((e) => e.reference)).toEqual(['INV%_1'])

    const eMiss = await store.listExpectations({ tenantId: 't1', amount: Money.parse('99', NATIVE) })
    expect(eMiss).toEqual([])

    const audits = await store.listApiWrites({
      tenantId: 't1',
      keyId: 'k1',
      subjectId: 'e1',
      operationId: 'createEntity',
      from: new Date('2026-09-01T00:00:00Z'),
      to: new Date('2026-11-01T00:00:00Z'),
      order: 'desc',
    })
    expect(audits).toHaveLength(1)
    expect(audits[0]!.statusCode).toBe(201)
  })
})
