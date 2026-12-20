import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { FakeHorizon } from 'nostro-testkit'
import { Money, NATIVE } from '@nostro-labs/nostro'
import { SqliteStore } from '@nostro-labs/store-sqlite'
import { A, B, migrated, nostro } from './helpers.js'

const post = (...more: string[]) => ['journal', 'post', '--description', 'd', '--reason', 'r', '--line', 'a:other:debit:1', '--line', 'b:other:credit:1', ...more]

describe('nostro period', () => {
  it('closes through a whole UTC day, refuses entries in it, and reopens with a reason', async () => {
    const cwd = await migrated()
    expect(await nostro(cwd, ['period', 'close', '--through', '2026-09-30', '--note', 'Q3'])).toMatchObject({ code: 0, stdout: 'Closed default through 2026-09-30T23:59:59.999Z.\n' })
    expect((await nostro(cwd, post('--effective-at', '2026-09-30T23:00:00Z'))).code).not.toBe(0)
    expect((await nostro(cwd, post('--effective-at', '2026-10-01'))).code).toBe(0)
    expect(await nostro(cwd, ['period', 'reopen', '--reason', 'late invoice'])).toMatchObject({ code: 0, stdout: 'Reopened default: late invoice\n' })
    expect((await nostro(cwd, post('--effective-at', '2026-09-30T23:00:00Z'))).code).toBe(0)
    const closed = JSON.parse((await nostro(cwd, ['period', 'close', '--through', '2026-09-30T12:00:00Z', '--json'])).stdout)
    expect(closed).toEqual({ action: 'closed', tenantId: 'default', through: '2026-09-30T12:00:00.000Z', note: null, acceptOpen: null })
    expect(JSON.parse((await nostro(cwd, ['period', 'reopen', '--reason', 'x', '--json'])).stdout)).toEqual({ action: 'reopened', tenantId: 'default', reason: 'x' })
  })

  it('checks blockers before closing, records an accepted close, lists the history, and refuses to go backwards (issue #220)', async () => {
    const cwd = await migrated()
    const store = new SqliteStore({ filename: join(cwd, 'nostro.db') })
    await store.transaction(async (tx) => {
      await tx.insertMovements([{
        tenantId: 'default', account: A, network: 'testnet', source: 'fixture', externalId: 'late',
        direction: 'credit', kind: 'transfer', amount: Money.parse('7', NATIVE),
        occurredAt: new Date('2026-09-20T00:00:00Z'), ledger: 9,
      }])
      await tx.addWatchedAccount({ tenantId: 'default', account: B, source: 'api', addedAt: new Date('2026-09-01T00:00:00Z') })
    })
    await store.close()

    const check = await nostro(cwd, ['period', 'check', '--through', '2026-09-30', '--json'])
    expect(check.code, check.stderr).toBe(1)
    const report = JSON.parse(check.stdout)
    expect(report.ok).toBe(false)
    expect(report.pendingMovements.count).toBe(1)
    expect(report.syncBehind.count).toBe(1)
    expect(report.syncBehind.accounts[0]).toMatchObject({ account: B, reason: 'never_synced' })

    const refused = await nostro(cwd, ['period', 'close', '--through', '2026-09-30'])
    expect(refused.code).not.toBe(0)
    expect(refused.stderr).toContain('Cannot close through')
    expect(refused.stderr).toContain('accept-open')

    const accepted = await nostro(cwd, ['period', 'close', '--through', '2026-09-30', '--accept-open', 'September dispute open', '--json'])
    expect(accepted.code, accepted.stderr).toBe(0)
    expect(JSON.parse(accepted.stdout)).toMatchObject({ acceptOpen: 'September dispute open' })

    const backwards = await nostro(cwd, ['period', 'close', '--through', '2026-08-31'])
    expect(backwards.code).not.toBe(0)
    expect(backwards.stderr).toContain('journal_period_backwards')

    const list = await nostro(cwd, ['period', 'list'])
    expect(list.code, list.stderr).toBe(0)
    expect(list.stdout).toContain('close')
    expect(list.stdout).toContain('accepted-open: September dispute open')
    expect(list.stdout).toContain('blockers: pendingMovements=1')
    expect(list.stdout).toContain('syncBehindAccounts=1')

    const listJson = JSON.parse((await nostro(cwd, ['period', 'list', '--json'])).stdout)
    expect(listJson).toHaveLength(1)
    expect(listJson[0]).toMatchObject({ action: 'close', acceptedOpen: 'September dispute open' })
    expect(listJson[0].blockerCounts).toMatchObject({ pendingMovements: 1, syncBehindAccounts: 1 })
  })

  it('prints the check report as text, lists an empty and a reopened history (issue #220)', async () => {
    const cwd = await migrated()
    const empty = await nostro(cwd, ['period', 'list'])
    expect(empty).toMatchObject({ code: 0, stdout: 'No period actions recorded.\n' })
    expect(JSON.parse((await nostro(cwd, ['period', 'list', '--json'])).stdout)).toEqual([])

    const clean = await nostro(cwd, ['period', 'check', '--through', '2026-09-30'])
    expect(clean.code, clean.stderr).toBe(0)
    expect(clean.stdout).toContain('Period check through 2026-09-30T23:59:59.999Z for default:')
    expect(clean.stdout).toContain('no pending movements')
    expect(clean.stdout).toContain('no open exceptions')
    expect(clean.stdout).toContain('all watched accounts synced through the period')
    expect(clean.stdout).toContain('no decided movements without journal entries')
    expect(clean.stdout).toContain('OK: safe to close.')

    const store = new SqliteStore({ filename: join(cwd, 'nostro.db') })
    await store.transaction(async (tx) => {
      await tx.insertMovements([{
        tenantId: 'default', account: A, network: 'testnet', source: 'fixture', externalId: 'late',
        direction: 'credit', kind: 'transfer', amount: Money.parse('7', NATIVE),
        occurredAt: new Date('2026-09-20T00:00:00Z'), ledger: 9,
      }])
      await tx.addWatchedAccount({ tenantId: 'default', account: B, source: 'api', addedAt: new Date('2026-09-01T00:00:00Z') })
    })
    await store.close()

    const blocked = await nostro(cwd, ['period', 'check', '--through', '2026-09-30'])
    expect(blocked.code).toBe(1)
    expect(blocked.stdout).toContain('1 pending movement(s):')
    expect(blocked.stdout).toContain('1 watched account(s) not synced through the period:')
    expect(blocked.stdout).toContain(`${B}  (never_synced)`)
    expect(blocked.stdout).toContain('Blocked: resolve the issues above')

    expect((await nostro(cwd, ['period', 'close', '--through', '2026-09-30', '--note', 'Q3', '--accept-open', 'known'])).code).toBe(0)
    expect((await nostro(cwd, ['period', 'reopen', '--reason', 'late invoice'])).code).toBe(0)
    const list = await nostro(cwd, ['period', 'list'])
    expect(list.code, list.stderr).toBe(0)
    expect(list.stdout).toContain('note: Q3')
    expect(list.stdout).toContain('reopen   reason: late invoice')
  })

  it('refuses options that belong to the other action, or are missing', async () => {
    const cwd = await migrated()
    for (const [argv, message] of [
      [[], 'Use "nostro period check"'],
      [['bogus'], 'Use "nostro period check"'],
      [['check'], 'period check requires --through'],
      [['close'], 'requires --through'],
      [['close', '--through', '2026-09-30', '--reason', 'x'], '--reason only applies to period reopen'],
      [['reopen'], 'requires --reason'],
      [['reopen', '--reason', 'x', '--note', 'n'], 'only apply to period check/close'],
    ] as const) {
      const run = await nostro(cwd, ['period', ...argv])
      expect(run.code, argv.join(' ')).toBe(2)
      expect(run.stderr, argv.join(' ')).toContain(message)
    }
  })
})

describe('nostro open', () => {
  it('prints the opening balances, and refuses an account it cannot open from', async () => {
    const cwd = await migrated()
    const h = new FakeHorizon()
    h.latestLedger = 100
    h.accounts.set(A, { id: A, last_modified_ledger: 90, balances: [{ balance: '10', asset_type: 'native' }] })
    const open = (...argv: string[]) => nostro(cwd, ['open', ...argv], { fetch: h.fetch })
    const run = await open('--account', A)
    expect(run.code, run.stderr).toBe(0)
    expect(run.stdout).toMatch(new RegExp(`^ACCOUNT +NETWORK +LEDGER +ASSET +BALANCE +LAST CHANGED\\n${A}  testnet  100 +XLM +10\\.0000000  90\\n$`))
    expect((await open('--account', A, '--account', B)).stderr).toContain('exactly one --account')
    expect((await open('--account', B)).code).not.toBe(0)
    h.accounts.set(B, { id: B, last_modified_ledger: 90, balances: [] })
    expect(await open('--account', B)).toMatchObject({ code: 2, stderr: expect.stringContaining('has no on-chain balances') })
  })
})
