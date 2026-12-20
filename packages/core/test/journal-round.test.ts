/**
 * JournalRounder and `--decimals`: one rounded form for each entry, the same
 * in every export, whatever the date range or entity.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { JournalEntry, JournalLine, Store } from '../src/index.js'
import { JournalRounder, MemoryStore, Money, NATIVE, ROUNDING_ACCOUNT, asset, journalCsv, kindFromPrefix, reconcile } from '../src/index.js'

const T = 'acme'
const USDC = asset('USDC', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN')

/** A store that only serves the journal, enough for journalCsv. */
function journalStore(entries: readonly JournalEntry[]): Store {
  return {
    async listJournalEntries(q: { afterSeq?: number; limit?: number; effectiveFrom?: Date; effectiveBefore?: Date; entityId?: string }) {
      return entries
        .filter((e) => q.afterSeq === undefined || e.seq > q.afterSeq)
        .filter((e) => q.effectiveFrom === undefined || e.effectiveAt >= q.effectiveFrom)
        .filter((e) => q.effectiveBefore === undefined || e.effectiveAt < q.effectiveBefore)
        .filter((e) => q.entityId === undefined || e.lines.some((l) => l.entityId === q.entityId))
        .slice(0, q.limit ?? Infinity)
    },
    async listMovements() { return [] },
    async listExpectations() { return [] },
    async listExceptions() { return [] },
    async getValuation() { return null },
  } as unknown as Store
}

function line(account: string, side: 'debit' | 'credit', raw: bigint, entityId: string | null = null, a = USDC, decimals = 7): JournalLine {
  return { account, entityId, role: 'cash', side, amount: Money.fromRaw(raw, a, decimals), expectationId: null, exceptionId: null }
}

function entry(seq: number, day: Date, lines: JournalLine[]): JournalEntry {
  return {
    id: `e-${seq}`, seq, movementId: null, postingNo: null, kind: 'manual',
    effectiveAt: day, postedAt: new Date('2027-01-01T00:00:00Z'), description: `entry ${seq}`, lines,
  } as unknown as JournalEntry
}

interface Row { seq: number; account: string; entity: string; asset: string; signed: bigint }

function rows(csv: string): Row[] {
  const [, ...body] = csv.split('\r\n').filter((r) => r !== '')
  return body.map((r) => {
    const c = r.split(',')
    const debit = c[11]!, credit = c[12]!
    const value = (text: string) => BigInt(text.replace('.', ''))
    return { seq: Number(c[1]), account: c[7]!, entity: c[8]!, asset: c[10]!, signed: debit !== '' ? value(debit) : -value(credit) }
  })
}

const months = Array.from({ length: 13 }, (_, i) => new Date(Date.UTC(2026, i, 1)))
const ENTITIES = ['alpha', 'beta', 'gamma']
const ACCOUNTS = ['assets:wallet', 'income:sales', 'expenses:fees', 'liabilities:payable']

/** Random ledgers: entries balanced per entity, dated out of seq order. */
const ledger = (entityCount: number) =>
  fc.array(
    fc.record({
      month: fc.integer({ min: 0, max: 11 }),
      parts: fc.array(
        fc.record({
          entity: fc.integer({ min: 0, max: entityCount - 1 }),
          debit: fc.integer({ min: 0, max: ACCOUNTS.length - 1 }),
          credits: fc.array(fc.tuple(fc.integer({ min: 0, max: ACCOUNTS.length - 1 }), fc.bigInt({ min: 1n, max: 50_000_000n })), { minLength: 1, maxLength: 3 }),
        }),
        { minLength: 1, maxLength: 3 },
      ),
    }),
    { minLength: 1, maxLength: 40 },
  ).map((specs) =>
    specs.map((spec, i) => {
      const lines: JournalLine[] = []
      for (const part of spec.parts) {
        const entity = entityCount === 1 ? null : ENTITIES[part.entity]!
        const total = part.credits.reduce((s, [, raw]) => s + raw, 0n)
        lines.push(line(ACCOUNTS[part.debit]!, 'debit', total, entity))
        for (const [account, raw] of part.credits) lines.push(line(ACCOUNTS[account]!, 'credit', raw, entity))
      }
      return entry(i + 1, new Date(months[spec.month]!.getTime() + 3600_000), lines)
    }),
  )

function exactBalances(entries: readonly JournalEntry[], entity?: string): Map<string, bigint> {
  const out = new Map<string, bigint>()
  for (const e of entries) for (const l of e.lines) {
    if (entity !== undefined && l.entityId !== entity) continue
    const k = `${l.account}|${l.entityId ?? ''}`
    out.set(k, (out.get(k) ?? 0n) + (l.side === 'debit' ? l.amount.raw : -l.amount.raw))
  }
  return out
}

function exportedBalances(list: readonly Row[]): Map<string, bigint> {
  const out = new Map<string, bigint>()
  for (const r of list) out.set(`${r.account}|${r.entity}`, (out.get(`${r.account}|${r.entity}`) ?? 0n) + r.signed)
  return out
}

async function checkLedger(entries: readonly JournalEntry[], entity?: string): Promise<void> {
  const store = journalStore(entries)
  const base = { store, tenantId: T, decimals: 2, pageSize: 7, ...(entity === undefined ? {} : { entityId: entity }) }
  const full = rows(await journalCsv(base))

  // Each entry balances.
  const perEntry = new Map<number, bigint>()
  for (const r of full) perEntry.set(r.seq, (perEntry.get(r.seq) ?? 0n) + r.signed)
  for (const sum of perEntry.values()) expect(sum).toBe(0n)

  // Each account is within one minor unit (10^5 stroops) of its exact balance.
  const exact = exactBalances(entries, entity)
  const exported = exportedBalances(full)
  for (const [k, raw] of exact) {
    const diff = raw - (exported.get(k) ?? 0n) * 100_000n
    expect(diff > -100_000n && diff < 100_000n, `${k}: exact ${raw}, exported ${exported.get(k)}`).toBe(true)
  }

  // Any split by date adds up to the full export.
  const split: Row[] = []
  for (let m = 0; m < 12; m++) split.push(...rows(await journalCsv({ ...base, from: months[m]!, to: months[m + 1]! })))
  const key = (r: Row) => `${r.seq}|${r.account}|${r.entity}|${r.signed}`
  expect(split.map(key).sort()).toEqual(full.map(key).sort())
  const half = [
    ...rows(await journalCsv({ ...base, to: months[5]! })),
    ...rows(await journalCsv({ ...base, from: months[5]! })),
  ]
  expect(half.map(key).sort()).toEqual(full.map(key).sort())
}

describe('JournalRounder', () => {
  it('balances, stays within one unit, and adds up across any split by date', async () => {
    await fc.assert(fc.asyncProperty(ledger(1), (entries) => checkLedger(entries)), { numRuns: 60 })
  })

  it('does the same for each of several entities, and for all together', async () => {
    await fc.assert(
      fc.asyncProperty(ledger(3), async (entries) => {
        await checkLedger(entries)
        for (const entity of ENTITIES) await checkLedger(entries, entity)
      }),
      { numRuns: 40 },
    )
  })

  it('gives the rounding line the entity whose lines balanced', () => {
    const rounder = new JournalRounder(2)
    const out = rounder.round(entry(1, months[0]!, [
      line('assets:wallet', 'debit', 10n, 'alpha'),
      line('expenses:fees', 'credit', 4n, 'alpha'),
      line('income:sales', 'credit', 6n, 'alpha'),
    ]))
    for (const l of out.lines) expect(l.entityId).toBe('alpha')
  })

  it('carries network fees smaller than one cent until they add up to one', () => {
    const rounder = new JournalRounder(2)
    let fees = 0n
    let wallet = 0n
    for (let i = 1; i <= 2_000; i++) {
      // 0.00001 XLM per fee: a thousandth of a cent.
      const out = rounder.round(entry(i, months[0]!, [
        line('expenses:fees', 'debit', 100n, null, NATIVE),
        line('assets:wallet', 'credit', 100n, null, NATIVE),
      ]))
      for (const l of out.lines) {
        const s = l.side === 'debit' ? l.amount.raw : -l.amount.raw
        if (l.account === 'expenses:fees') fees += s
        if (l.account === 'assets:wallet') wallet += s
        expect(l.amount.decimals).toBe(2)
      }
    }
    // 2,000 × 0.00001 = 0.02
    expect(fees).toBe(2n)
    expect(wallet).toBe(-2n)
  })

  it('splits 10.00 three ways and keeps the entry balanced', () => {
    const rounder = new JournalRounder(2)
    const third = 33_333_333n
    const out = rounder.round(entry(1, months[0]!, [
      line('assets:wallet', 'debit', 100_000_000n),
      line('income:a', 'credit', third),
      line('income:b', 'credit', third),
      line('income:c', 'credit', 100_000_000n - 2n * third),
    ]))
    const signed = out.lines.map((l) => (l.side === 'debit' ? l.amount.raw : -l.amount.raw))
    expect(signed.reduce((a, b) => a + b, 0n)).toBe(0n)
    expect(out.lines.find((l) => l.account === 'assets:wallet')!.amount.toString()).toBe('10.00')
    expect(out.lines.filter((l) => l.account.startsWith('income:')).map((l) => l.amount.toString()).sort()).toEqual(['3.33', '3.33', '3.34'])
  })

  it('rounds amounts above 2^64 exactly', () => {
    const rounder = new JournalRounder(2)
    const big = (1n << 70n) + 123_456_789n
    const out = rounder.round(entry(1, months[0]!, [line('assets:wallet', 'debit', big), line('income:sales', 'credit', big)]))
    const expected = (big + 50_000n) / 100_000n
    expect(out.lines.map((l) => l.amount.raw)).toEqual([expected, expected])
  })

  it('books the remainder to equity:rounding, a known equity account', () => {
    expect(ROUNDING_ACCOUNT).toBe('equity:rounding')
    expect(kindFromPrefix(ROUNDING_ACCOUNT)).toBe('equity')
    const rounder = new JournalRounder(0)
    // 0.4 + 0.4 + 0.2 = 1: no line can take the unit without leaving its account more than one unit out.
    const out = rounder.round(entry(1, months[0]!, [
      line('assets:a', 'debit', 4n, null, USDC, 1),
      line('assets:b', 'debit', 4n, null, USDC, 1),
      line('assets:c', 'debit', 2n, null, USDC, 1),
      line('income:sales', 'credit', 10n, null, USDC, 1),
    ]))
    const signed = out.lines.map((l) => (l.side === 'debit' ? l.amount.raw : -l.amount.raw))
    expect(signed.reduce((a, b) => a + b, 0n)).toBe(0n)
  })
})

describe('journal CSV without --decimals', () => {
  it('is byte-identical to the golden file', async () => {
    let id = 0
    const store = new MemoryStore({ ids: () => `00000000-0000-4000-8000-${String(++id).padStart(12, '0')}`, now: () => new Date('2026-11-01T00:00:00Z') })
    const account = `G${'A'.repeat(55)}`
    await store.transaction((tx) =>
      tx.insertExpectation({ tenantId: T, reference: 'INV-1', account, amount: Money.parse('25', USDC) }),
    )
    await store.transaction((tx) =>
      tx.insertMovements([1, 2, 3].map((i) => ({
        tenantId: T, network: 'testnet', source: 'horizon', externalId: `effect-${i}`, account,
        direction: 'credit' as const, kind: 'transfer' as const, amount: Money.parse(['25', '10.1234567', '0.0000001'][i - 1]!, USDC),
        ledger: 1000 + i, txHash: String(i).repeat(64), occurredAt: new Date(`2026-10-0${i}T12:00:00Z`),
        ...(i === 1 ? { memo: { type: 'text' as const, value: 'INV-1' } } : {}),
      }))),
    )
    await reconcile({ store, tenantId: T })
    const csv = await journalCsv({ store, tenantId: T })
    const golden = fileURLToPath(new URL('./fixtures/journal-golden.csv', import.meta.url))
    if (process.env.UPDATE_GOLDEN === '1') writeFileSync(golden, csv)
    expect(csv).toBe(readFileSync(golden, 'utf8'))
  })
})
