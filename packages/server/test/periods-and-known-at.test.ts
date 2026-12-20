/**
 * Routes for accounting periods (issue #220) and for reproducing a report as
 * it was known at an instant, plus the entries that changed it (issue #219).
 */
import { describe, expect, it } from 'vitest'
import { MemoryStore, Money, NATIVE } from '@nostro-labs/nostro'
import { apiKeys, createServer } from '../src/index.js'

const T = 'acme'
const A = `G${'A'.repeat(55)}`
const KEY = 'b'.repeat(64)
const headers = { authorization: `Bearer ${KEY}` }
const EFFECTIVE = new Date('2026-10-05T00:00:00Z')
const THROUGH = '2026-10-31T23:59:59.999Z'

let counter = 0

async function postEntry(store: MemoryStore, raw: bigint): Promise<string> {
  const amount = Money.fromRaw(raw, NATIVE)
  const { inserted } = await store.transaction((tx) =>
    tx.insertMovements([{
      tenantId: T, network: 'testnet', source: 'fixture', externalId: `srv-${++counter}`,
      account: A, direction: 'credit', kind: 'transfer', amount,
      ledger: 1000 + counter, occurredAt: EFFECTIVE,
    }]),
  )
  const m = inserted[0]!
  await store.transaction((tx) =>
    tx.postJournalEntry({
      tenantId: T, movementId: m.id, postingNo: 1, kind: 'initial', effectiveAt: EFFECTIVE,
      description: `payment ${counter}`,
      lines: [
        { account: 'assets:cash', role: 'cash', side: 'debit', amount },
        { account: 'liabilities:unapplied-receipts', role: 'unapplied', side: 'credit', amount },
      ],
    }),
  )
  return m.id
}

describe('period routes (issue #220)', () => {
  it('checks, closes with a recorded reason, keeps the history, and refuses to go backwards', async () => {
    const store = new MemoryStore()
    const server = createServer({ store, authenticate: apiKeys({ [KEY]: T }) })
    await server.ready()

    expect((await server.inject({ method: 'GET', url: '/v1/periods', headers })).statusCode).toBe(200)
    expect((await server.inject({ method: 'GET', url: '/v1/periods', headers })).json()).toEqual([])

    // A pending movement and an unsynced watched account block the close.
    await store.transaction(async (tx) => {
      await tx.insertMovements([{
        tenantId: T, network: 'testnet', source: 'fixture', externalId: 'late-payment',
        account: A, direction: 'credit', kind: 'transfer', amount: Money.parse('7', NATIVE),
        ledger: 900, occurredAt: new Date('2026-10-20T00:00:00Z'),
      }])
      await tx.addWatchedAccount({ tenantId: T, account: A, source: 'api', addedAt: new Date('2026-10-01T00:00:00Z') })
    })

    const check = await server.inject({ method: 'GET', url: `/v1/periods/check?through=${THROUGH}`, headers })
    expect(check.statusCode).toBe(422)
    expect(check.json()).toMatchObject({
      ok: false,
      pendingMovements: { count: 1 },
      syncBehind: { count: 1, accounts: [{ account: A, reason: 'never_synced' }] },
    })

    const refused = await server.inject({ method: 'POST', url: '/v1/periods/close', headers, payload: { through: THROUGH } })
    expect(refused.statusCode).toBe(422)
    expect(refused.json()).toMatchObject({ code: 'journal_period_has_blockers' })

    const accepted = await server.inject({
      method: 'POST', url: '/v1/periods/close', headers,
      payload: { through: THROUGH, acceptOpen: 'payer dispute still open' },
    })
    expect(accepted.statusCode).toBe(accepted.json().closed === true ? 200 : accepted.statusCode)
    expect(accepted.json()).toMatchObject({ closed: true })

    const history = (await server.inject({ method: 'GET', url: '/v1/periods', headers })).json()
    expect(history).toHaveLength(1)
    expect(history[0]).toMatchObject({ action: 'close', acceptedOpen: 'payer dispute still open' })
    expect(history[0].blockerCounts).toMatchObject({ pendingMovements: 1, syncBehindAccounts: 1 })

    const backwards = await server.inject({
      method: 'POST', url: '/v1/periods/close', headers, payload: { through: '2026-09-30T23:59:59.999Z' },
    })
    expect(backwards.statusCode).toBe(409)
    expect(backwards.json()).toMatchObject({ code: 'journal_period_backwards' })

    const reopened = await server.inject({ method: 'POST', url: '/v1/periods/reopen', headers, payload: { reason: 'late October payment' } })
    expect(reopened.statusCode).toBe(200)
    expect(reopened.json()).toMatchObject({ reopened: true, reason: 'late October payment' })

    const reopenedTwice = await server.inject({ method: 'POST', url: '/v1/periods/reopen', headers, payload: { reason: 'again' } })
    expect(reopenedTwice.statusCode).toBe(409)
    expect(reopenedTwice.json()).toMatchObject({ code: 'journal_period_not_closed' })

    expect((await server.inject({ method: 'GET', url: '/v1/periods/check', headers })).statusCode).toBe(400)
    await store.close()
  })
})

describe('knownAt report routes (issue #219)', () => {
  it('reproduces a report at an instant and lists the entries that changed it', async () => {
    // A clock the test sets, so the expectation's history has exact times.
    let ms = Date.parse('2026-10-01T00:00:00Z')
    const store = new MemoryStore({ now: () => new Date(ms) })
    const at = (iso: string) => {
      ms = Date.parse(iso)
    }
    const server = createServer({ store, authenticate: apiKeys({ [KEY]: T }) })
    await server.ready()

    // An invoice of 10 on 1 October, amended to 12 on 10 October.
    const past = await store.transaction((tx) =>
      tx.insertExpectation({ tenantId: T, reference: 'INV-PAST', account: A, amount: Money.parse('10', NATIVE), dueAt: new Date('2026-10-01T00:00:00Z') }),
    )
    at('2026-10-10T00:00:00Z')
    await store.transaction((tx) => tx.amendExpectation(T, past.id, { amount: Money.parse('12', NATIVE) }, 'corrected'))

    at(new Date().toISOString())
    await postEntry(store, 10_0000000n)
    await postEntry(store, 4_0000000n)
    const entries = await store.listJournalEntries({ tenantId: T })
    const cutoff = entries[0]!.postedAt
    let cashKnownAt = 0n
    for (const e of entries) {
      if (e.postedAt.getTime() > cutoff.getTime()) continue
      for (const line of e.lines) {
        if (line.account !== 'assets:cash') continue
        cashKnownAt += line.side === 'debit' ? line.amount.raw : -line.amount.raw
      }
    }

    const early = await server.inject({ method: 'GET', url: `/v1/reports/trial-balance?knownAt=${cutoff.toISOString()}`, headers })
    expect(early.statusCode).toBe(200)
    expect(early.json().balanced).toBe(true)

    const earlyLedger = (await server.inject({
      method: 'GET',
      url: `/v1/reports/ledger?account=assets:cash&asset=native&knownAt=${cutoff.toISOString()}`,
      headers,
    })).json()
    expect(earlyLedger.closingBalance).toBe(cashKnownAt.toString())

    const changes = (await server.inject({
      method: 'GET',
      url: `/v1/reports/changes?knownAt=${new Date(Date.now() + 60_000).toISOString()}`,
      headers,
    })).json()
    expect(changes.entries).toHaveLength(entries.length)
    expect(changes.knownAtBefore).toBeNull()
    expect(changes.entries[0].accountEffects).toBeInstanceOf(Object)
    expect(Object.values(changes.entries[0].accountEffects)[0]).toBeTypeOf('string')

    expect((await server.inject({ method: 'GET', url: '/v1/reports/changes', headers })).statusCode).toBe(400)

    // Aging has a route now, with its asOf and buckets; a past asOf sees the
    // terms of that day, not today's.
    const agingPast = (await server.inject({ method: 'GET', url: '/v1/reports/aging?asOf=2026-10-07T00:00:00Z', headers })).json()
    expect(agingPast.receivables.items[0]).toMatchObject({ reference: 'INV-PAST', originalAmount: '10.0000000' })
    const agingNow = (await server.inject({ method: 'GET', url: '/v1/reports/aging?asOf=2030-01-01T00:00:00Z&buckets=15,30,90', headers })).json()
    expect(agingNow.receivables.items[0]).toMatchObject({ reference: 'INV-PAST', originalAmount: '12.0000000', remainingAmount: '12.0000000' })

    // A pruned event log is refused, never guessed.
    await store.transaction((tx) => tx.pruneEventsBefore(T, new Date('2026-10-15T00:00:00Z')))
    const pruned = await server.inject({ method: 'GET', url: '/v1/reports/aging?asOf=2026-10-07T00:00:00Z', headers })
    expect(pruned.statusCode).toBe(422)
    expect(pruned.json()).toMatchObject({ type: 'aging_history_pruned' })

    await store.close()
  })
})
