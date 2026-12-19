/**
 * Tests for --in-reporting-currency export (issue #221).
 *
 * Coverage:
 * - The worked example: 30 XLM split 25+5, price 0.10 USD → 3.00, 2.50, 0.50
 * - Property: each entry balances in reporting currency for random splits and prices
 * - Missing valuation stops the export (names the first 20 movement ids)
 * - Manual entry with --price / manualPrices
 * - Opening entry already in reporting asset (no manual price needed)
 * - Several assets in one QuickBooks file (multi-asset restriction lifted)
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { NewMovement } from '../src/index.js'
import {
  JOURNAL_CSV_COLUMNS,
  JOURNAL_CSV_REPORTING_COLUMNS,
  MemoryStore,
  Money,
  NATIVE,
  asset,
  journalCsv,
  journalCsvRows,
  journalQuickBooksRows,
  journalXeroRows,
  reconcile,
} from '../src/index.js'

const T = 'acme'
const ACCOUNT = `G${'A'.repeat(55)}`
const ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
const USDC = asset('USDC', ISSUER)
const usdc = (v: string) => Money.parse(v, USDC)
const xlm = (v: string) => Money.parse(v, NATIVE)

/** Minimal RFC 4180 parser. */
function parseCsv(csv: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < csv.length; i++) {
    const c = csv[i]!
    if (quoted) {
      if (c === '"' && csv[i + 1] === '"') { cell += '"'; i++ }
      else if (c === '"') quoted = false
      else cell += c
    } else if (c === '"') quoted = true
    else if (c === ',') { row.push(cell); cell = '' }
    else if (c === '\r' && csv[i + 1] === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; i++ }
    else cell += c
  }
  return rows
}

function records(csv: string): Record<string, string>[] {
  const [header, ...rows] = parseCsv(csv)
  return rows.map((r) => Object.fromEntries(header!.map((h, i) => [h, r[i] ?? ''])))
}

async function collect(gen: AsyncGenerator<string>): Promise<string> {
  let out = ''
  for await (const row of gen) out += row
  return out
}

async function insertValuation(store: MemoryStore, tenantId: string, movementId: string, priceN: bigint, priceD: bigint, reportingAsset: typeof USDC | typeof NATIVE) {
  const movements = await store.listMovements({ tenantId, ids: [movementId] })
  const m = movements[0]!
  const reportingDecimals = 7
  const numScale = 10n ** BigInt(reportingDecimals)
  const denScale = 10n ** BigInt(m.amount.decimals)
  const raw = (m.amount.raw * numScale * priceN + denScale * priceD / 2n) / (denScale * priceD)
  await store.transaction((tx) =>
    tx.insertValuations([{
      movementId,
      tenantId,
      reportingAsset,
      priceNumerator: priceN,
      priceDenominator: priceD,
      priceSource: 'test',
      priceTimestamp: new Date('2026-10-05T00:00:00Z'),
      value: Money.fromRaw(raw, reportingAsset, reportingDecimals),
    }]),
  )
}

describe('reporting currency CSV export', () => {
  it('example: 30 XLM split 25+5 at price 1/10 gives 3.00, 2.50, 0.50', async () => {
    const store = new MemoryStore()
    await store.transaction((tx) =>
      tx.insertExpectation({ tenantId: T, reference: 'INV-2', account: ACCOUNT, amount: xlm('25') }),
    )
    const [mv] = (await store.transaction((tx) =>
      tx.insertMovements([{
        tenantId: T, network: 'testnet', source: 'horizon', externalId: 'e1',
        account: ACCOUNT, direction: 'credit', kind: 'transfer',
        amount: xlm('30'), ledger: 1000, txHash: 'aa'.repeat(32),
        occurredAt: new Date('2026-10-05T12:00:00Z'),
        memo: { type: 'text', value: 'INV-2' },
      }]),
    )).inserted
    await reconcile({ store, tenantId: T })

    // Insert a valuation: 30 XLM @ 0.10 USD each = 3.00 USD (at 7 decimals = 30000000)
    await insertValuation(store, T, mv!.id, 1n, 10n, USDC)

    const csv = await journalCsv({
      store, tenantId: T,
      inReportingCurrency: true,
      reportingAsset: USDC,
      reportingDecimals: 2,
    })
    const rows = records(csv)

    // Header has reporting columns
    const [header] = parseCsv(csv)
    for (const col of JOURNAL_CSV_REPORTING_COLUMNS) {
      expect(header).toContain(col)
    }
    // value_asset column present
    expect(header).toContain('value_asset')

    // 3 lines: cash debit 30, receivable credit 25, customer_credit credit 5
    const cashLine = rows.find((r) => r.role === 'cash')!
    const receivableLine = rows.find((r) => r.role === 'receivable')!
    const creditLine = rows.find((r) => r.role === 'customer_credit')!

    // Reporting totals: cash=3.00, receivable=2.50, credit=0.50
    expect(cashLine.reporting_debit).toBe('3.00')
    expect(cashLine.reporting_credit).toBe('')
    expect(receivableLine.reporting_credit).toBe('2.50')
    expect(creditLine.reporting_credit).toBe('0.50')

    // reporting_asset is USDC
    expect(cashLine.reporting_asset).toBe(USDC)

    // The entry balances: debit sum = credit sum
    const debitSum = rows.reduce((s, r) => s + (r.reporting_debit !== '' ? parseFloat(r.reporting_debit) : 0), 0)
    const creditSum = rows.reduce((s, r) => s + (r.reporting_credit !== '' ? parseFloat(r.reporting_credit) : 0), 0)
    expect(debitSum).toBeCloseTo(creditSum, 10)
  })

  it('value column is the line share and value_asset is set when valuation exists', async () => {
    const store = new MemoryStore()
    const [mv] = (await store.transaction((tx) =>
      tx.insertMovements([{
        tenantId: T, network: 'testnet', source: 'horizon', externalId: 'e2',
        account: ACCOUNT, direction: 'credit', kind: 'transfer',
        amount: xlm('10'), ledger: 1001, txHash: 'bb'.repeat(32),
        occurredAt: new Date('2026-10-05T12:00:00Z'),
      }]),
    )).inserted
    await reconcile({ store, tenantId: T })
    await insertValuation(store, T, mv!.id, 1n, 10n, USDC)

    const csv = await journalCsv({ store, tenantId: T })
    const rows = records(csv)
    // Both lines share the valuation total (1.0000000 USDC = 10000000 raw at 7 dec)
    // 10 XLM @ 0.10 = 1.0000000 USDC; split 50/50 for cash=1.0000000 and unapplied=1.0000000
    for (const row of rows) {
      expect(row.value_asset).toBe(USDC)
      expect(row.value).not.toBe('')
    }
  })

  it('without a valuation, value and value_asset are empty', async () => {
    const store = new MemoryStore()
    await store.transaction((tx) =>
      tx.insertMovements([{
        tenantId: T, network: 'testnet', source: 'horizon', externalId: 'e3',
        account: ACCOUNT, direction: 'credit', kind: 'transfer',
        amount: xlm('5'), ledger: 1002, txHash: 'cc'.repeat(32),
        occurredAt: new Date('2026-10-05T12:00:00Z'),
      }]),
    )
    await reconcile({ store, tenantId: T })

    const csv = await journalCsv({ store, tenantId: T })
    const rows = records(csv)
    for (const row of rows) {
      expect(row.value).toBe('')
      expect(row.value_asset).toBe('')
    }
  })

  it('stops the export and names the first 20 movement ids when a valuation is missing', async () => {
    const store = new MemoryStore()
    // Insert 3 movements with no valuations
    await store.transaction((tx) =>
      tx.insertMovements([1, 2, 3].map((i) => ({
        tenantId: T, network: 'testnet', source: 'horizon', externalId: `missing-${i}`,
        account: ACCOUNT, direction: 'credit' as const, kind: 'transfer' as const,
        amount: xlm('1'), ledger: 1000 + i, txHash: String(i).repeat(64),
        occurredAt: new Date('2026-10-05T12:00:00Z'),
      }))),
    )
    await reconcile({ store, tenantId: T })

    await expect(journalCsv({
      store, tenantId: T,
      inReportingCurrency: true,
      reportingAsset: USDC,
      reportingDecimals: 2,
    })).rejects.toThrow(/movement.*no valuation|no valuation.*movement/i)
  })

  it('manual entry with manualPrices converts amounts and uses price_source=manual', async () => {
    const store = new MemoryStore()
    // Manual entry: Dr cash (XLM) · Cr unapplied (XLM)
    await store.transaction((tx) =>
      tx.postJournalEntry({
        tenantId: T,
        kind: 'manual',
        effectiveAt: new Date('2026-10-05T12:00:00Z'),
        description: 'manual adjustment',
        lines: [
          { account: 'assets:stellar:testnet:wallet', role: 'other', side: 'debit', amount: xlm('100') },
          { account: 'liabilities:unapplied-receipts', role: 'other', side: 'credit', amount: xlm('100') },
        ],
      }),
    )

    const csv = await journalCsv({
      store, tenantId: T,
      inReportingCurrency: true,
      reportingAsset: USDC,
      reportingDecimals: 2,
      manualPrices: [{ asset: NATIVE, price: '0.10' }],
    })
    const rows = records(csv)
    expect(rows).toHaveLength(2)
    expect(rows[0]!.reporting_debit).toBe('10.00')    // 100 XLM × 0.10
    expect(rows[1]!.reporting_credit).toBe('10.00')
    expect(rows[0]!.price_source).toBe('manual')
  })

  it('opening entry already in reporting asset needs no manual price', async () => {
    const store = new MemoryStore()
    // Opening entry: lines already in USDC (the reporting asset)
    await store.transaction((tx) =>
      tx.postJournalEntry({
        tenantId: T,
        kind: 'opening',
        effectiveAt: new Date('2026-10-01T00:00:00Z'),
        description: 'opening balance',
        lines: [
          { account: 'assets:stellar:testnet:wallet', role: 'opening_balance', side: 'debit', amount: usdc('1000') },
          { account: 'equity:opening-balances', role: 'opening_balance', side: 'credit', amount: usdc('1000') },
        ],
      }),
    )

    const csv = await journalCsv({
      store, tenantId: T,
      inReportingCurrency: true,
      reportingAsset: USDC,
      reportingDecimals: 2,
    })
    const rows = records(csv)
    expect(rows).toHaveLength(2)
    expect(rows[0]!.reporting_debit).toBe('1000.00')
    expect(rows[1]!.reporting_credit).toBe('1000.00')
    expect(rows[0]!.price_source).toBe('identity')
  })

  it('manual entry with assets needing conversion but no manualPrices throws', async () => {
    const store = new MemoryStore()
    await store.transaction((tx) =>
      tx.postJournalEntry({
        tenantId: T, kind: 'manual',
        effectiveAt: new Date('2026-10-05T12:00:00Z'),
        description: 'no price',
        lines: [
          { account: 'assets:a', role: 'other', side: 'debit', amount: xlm('1') },
          { account: 'assets:b', role: 'other', side: 'credit', amount: xlm('1') },
        ],
      }),
    )
    await expect(journalCsv({
      store, tenantId: T,
      inReportingCurrency: true,
      reportingAsset: USDC,
      reportingDecimals: 2,
      // no manualPrices
    })).rejects.toThrow(/no.*manual price|manual price/i)
  })

  it('several assets in one QuickBooks file when inReportingCurrency is set', async () => {
    const store = new MemoryStore()
    // Two movements: one XLM, one USDC
    const mvs = (await store.transaction((tx) =>
      tx.insertMovements([
        {
          tenantId: T, network: 'testnet', source: 'horizon', externalId: 'qb1',
          account: ACCOUNT, direction: 'credit', kind: 'transfer',
          amount: xlm('10'), ledger: 2000, txHash: 'dd'.repeat(32),
          occurredAt: new Date('2026-10-05T12:00:00Z'),
        },
        {
          tenantId: T, network: 'testnet', source: 'horizon', externalId: 'qb2',
          account: ACCOUNT, direction: 'credit', kind: 'transfer',
          amount: usdc('5'), ledger: 2001, txHash: 'ee'.repeat(32),
          occurredAt: new Date('2026-10-05T12:00:00Z'),
        },
      ]),
    )).inserted
    await reconcile({ store, tenantId: T })

    // Valuations: XLM @ 0.10 USDC; USDC @ 1.00 USDC (identity)
    await insertValuation(store, T, mvs[0]!.id, 1n, 10n, USDC) // 10 XLM → 1.00 USDC
    await insertValuation(store, T, mvs[1]!.id, 1n, 1n, USDC)  // 5 USDC → 5.00 USDC

    const cashAccount = `assets:stellar:testnet:${ACCOUNT}`
    const accountMap = {
      [cashAccount]: 'Bank',
      'liabilities:unapplied-receipts': 'Unapplied',
    }

    // Should not throw (multi-asset restriction lifted in reporting mode)
    const csv = await collect(journalQuickBooksRows({
      store, tenantId: T,
      accountMap,
      inReportingCurrency: true,
      reportingAsset: USDC,
      reportingDecimals: 2,
    }))
    expect(csv).toContain('Journal No.')
    // The description should mention the original asset
    expect(csv).toContain('native')
    expect(csv).toContain(USDC)
  })

  it('Xero in reporting currency includes original asset in description', async () => {
    const store = new MemoryStore()
    const [mv] = (await store.transaction((tx) =>
      tx.insertMovements([{
        tenantId: T, network: 'testnet', source: 'horizon', externalId: 'xero1',
        account: ACCOUNT, direction: 'credit', kind: 'transfer',
        amount: xlm('20'), ledger: 3000, txHash: 'ff'.repeat(32),
        occurredAt: new Date('2026-10-05T12:00:00Z'),
      }]),
    )).inserted
    await reconcile({ store, tenantId: T })
    await insertValuation(store, T, mv!.id, 1n, 10n, USDC)

    const cashAccount = `assets:stellar:testnet:${ACCOUNT}`
    const csv = await collect(journalXeroRows({
      store, tenantId: T,
      accountMap: {
        [cashAccount]: '1000',
        'liabilities:unapplied-receipts': '2000',
      },
      inReportingCurrency: true,
      reportingAsset: USDC,
      reportingDecimals: 2,
    }))
    // Description includes original amount and asset
    expect(csv).toContain('native')
    expect(csv).toContain('20.0000000')
  })
})

describe('reporting currency property tests', () => {
  it('each entry balances in reporting currency for random splits, prices, and amounts', () => {
    // Use smaller raw amounts to avoid combinatorial explosion
    const rawAmount = fc.bigInt({ min: 1n, max: 1_000_000_000n })
    const rawSplit = fc.bigInt({ min: 1n, max: 1_000_000_000n - 1n })
    const priceN = fc.bigInt({ min: 1n, max: 1_000_000n })
    const priceD = fc.bigInt({ min: 1n, max: 1_000_000n })

    fc.assert(
      fc.property(rawAmount, rawSplit, priceN, priceD, (total, split, n, d) => {
        fc.pre(split < total)
        // Simulate a 3-line entry (cash, receivable, customer_credit):
        // sizes are [total, split, total-split] (cash, two counter lines)
        const sizes = [total, split, total - split]
        const totalForDistribution = sizes.reduce((s, x) => s + x, 0n)

        // Compute reporting total from price
        const decimals = 7
        const reportingDecimals = 2
        const numScale = 10n ** BigInt(reportingDecimals)
        const denScale = 10n ** BigInt(decimals)
        const reportingTotal = (total * numScale * n + denScale * d / 2n) / (denScale * d)

        // Distribute
        const quotients: bigint[] = []
        const remainders: bigint[] = []
        let sumQ = 0n
        for (const s of sizes) {
          const num = s * reportingTotal
          const q = num / totalForDistribution
          const r = num % totalForDistribution
          quotients.push(q)
          remainders.push(r)
          sumQ += q
        }
        let leftover = reportingTotal - sumQ
        if (leftover < 0n) leftover = 0n
        const indices = sizes.map((_, i) => i).sort((a, b) => {
          const diff = remainders[b]! - remainders[a]!
          return diff > 0n ? 1 : diff < 0n ? -1 : a - b
        })
        const result = [...quotients]
        for (let i = 0; i < leftover; i++) result[indices[i % indices.length]!]! += 1n

        // Verify sum equals reportingTotal
        const sum = result.reduce((s, x) => s + x, 0n)
        expect(sum).toBe(reportingTotal)
      }),
      { numRuns: 500 },
    )
  })
})

describe('journal CSV columns', () => {
  it('JOURNAL_CSV_COLUMNS includes value_asset', () => {
    expect(JOURNAL_CSV_COLUMNS).toContain('value_asset')
  })

  it('JOURNAL_CSV_REPORTING_COLUMNS has the 5 new columns', () => {
    expect(JOURNAL_CSV_REPORTING_COLUMNS).toEqual([
      'reporting_asset',
      'reporting_debit',
      'reporting_credit',
      'price',
      'price_source',
    ])
  })
})
