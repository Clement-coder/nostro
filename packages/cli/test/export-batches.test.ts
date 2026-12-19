/**
 * nostro export: destinations and numbered batches (#208), and QuickBooks
 * and Xero files for a real wallet (#207).
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { AssetId } from '@nostro-labs/nostro'
import { Money, NATIVE, asset } from '@nostro-labs/nostro'
import { SqliteStore } from '@nostro-labs/store-sqlite'
import { migrated, nostro } from './helpers.js'

const T = 'default'
const USDC = asset('USDC', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN')

interface Line { account: string; side: 'debit' | 'credit'; value: string; asset?: AssetId; entity?: string }

async function post(cwd: string, day: string, lines: Line[], description = 'Manual'): Promise<void> {
  const store = new SqliteStore({ filename: join(cwd, 'nostro.db') })
  try {
    await store.transaction((tx) => tx.postJournalEntry({
      tenantId: T, kind: 'manual', effectiveAt: new Date(`${day}T12:00:00Z`), description,
      lines: lines.map((l) => ({
        account: l.account, role: 'other' as const, side: l.side, amount: Money.parse(l.value, l.asset ?? USDC),
        ...(l.entity === undefined ? {} : { entityId: l.entity }),
      })),
    }))
  } finally {
    await store.close()
  }
}

const receipt = (cwd: string, day: string, value: string) =>
  post(cwd, day, [{ account: 'assets:wallet', side: 'debit', value }, { account: 'income:sales', side: 'credit', value }])

/** One USDC receipt and its XLM fee: every Stellar wallet has two assets. */
async function wallet(cwd: string, day: string, usdc: string, fee = '0.00001'): Promise<void> {
  await receipt(cwd, day, usdc)
  await post(cwd, day, [
    { account: 'expenses:fees', side: 'debit', value: fee, asset: NATIVE },
    { account: 'assets:wallet', side: 'credit', value: fee, asset: NATIVE },
  ], 'Network fee')
}

const seqs = (csv: string) => [...new Set(csv.split('\r\n').slice(1).filter(Boolean).map((r) => r.split(',')[1]))]

describe('export destinations and batches', () => {
  it('exports a backdated correction and a late movement exactly once', async () => {
    const cwd = await migrated()
    await receipt(cwd, '2026-10-05', '10')
    const first = await nostro(cwd, ['export', '--destination', 'books', '--output', 'b1.csv'])
    expect(first).toMatchObject({ code: 0 })
    expect(seqs(readFileSync(join(cwd, 'b1.csv'), 'utf8'))).toEqual(['1'])

    await receipt(cwd, '2026-09-20', '2') // backdated correction
    await receipt(cwd, '2026-11-02', '3') // late movement
    expect(await nostro(cwd, ['export', '--destination', 'books', '--output', 'b2.csv'])).toMatchObject({ code: 0 })
    expect(seqs(readFileSync(join(cwd, 'b2.csv'), 'utf8'))).toEqual(['2', '3'])
    expect(await nostro(cwd, ['export', '--destination', 'books', '--output', 'b3.csv'])).toMatchObject({ code: 0, stdout: 'Nothing new to export to books.\n' })
    expect(existsSync(join(cwd, 'b3.csv'))).toBe(false)

    const listed = JSON.parse((await nostro(cwd, ['export', '--batches', '--destination', 'books', '--json'])).stdout) as Record<string, unknown>[]
    expect(listed.map((b) => [b.number, b.firstSeq, b.lastSeq, b.format, b.lineCount])).toEqual([[1, 1, 1, 'csv', 2], [2, 2, 3, 'csv', 4]])
    expect(listed[1]!.totals).toEqual({ [USDC]: '5.0000000' })
    expect(listed[1]!.checksum).toBe(createHash('sha256').update(readFileSync(join(cwd, 'b2.csv'))).digest('hex'))
    const text = await nostro(cwd, ['export', '--batches'])
    expect(text.stdout.split('\r\n')[0]).toBe('destination,number,format,first_seq,last_seq,entity,line_count,totals,checksum,created_at')
  })

  it('writes a batch again byte for byte, and reports one that changed', async () => {
    const cwd = await migrated()
    await receipt(cwd, '2026-10-05', '10')
    await nostro(cwd, ['export', '--destination', 'books', '--output', 'b1.csv'])
    const again = await nostro(cwd, ['export', '--destination', 'books', '--batch', '1', '--output', 'again.csv'])
    expect(again).toMatchObject({ code: 0 })
    expect(readFileSync(join(cwd, 'again.csv'))).toEqual(readFileSync(join(cwd, 'b1.csv')))

    // Change what batch 1 shows: rename its description in place (as a later valuation would change a column).
    const db = join(cwd, 'nostro.db')
    const store = new SqliteStore({ filename: db })
    await store.close()
    const Database = (await import('better-sqlite3')).default
    const raw = new Database(db)
    raw.exec('DROP TRIGGER IF EXISTS journal_entries_no_update')
    for (const { name } of raw.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'journal_entries'").all() as { name: string }[]) {
      raw.exec(`DROP TRIGGER ${name}`)
    }
    raw.prepare("UPDATE journal_entries SET description = 'Changed'").run()
    raw.close()
    const changed = await nostro(cwd, ['export', '--destination', 'books', '--batch', '1', '--output', 'changed.csv'])
    expect(changed.code).toBe(1)
    expect(changed.stderr).toContain('differs from the file first written')
    expect(readFileSync(join(cwd, 'changed.csv'), 'utf8')).toContain('Changed')
  })

  it('fixes the format and entity by the first batch, and refuses --from and --to', async () => {
    const cwd = await migrated()
    await receipt(cwd, '2026-10-05', '10')
    await nostro(cwd, ['export', '--destination', 'books'])
    await receipt(cwd, '2026-10-06', '1')
    writeFileSync(join(cwd, 'c.json'), JSON.stringify({ [USDC]: 'USDC' }))
    expect((await nostro(cwd, ['export', '--destination', 'books', '--format', 'beancount', '--commodity-map', 'c.json'])).stderr).toContain('a different format is refused')
    expect((await nostro(cwd, ['export', '--destination', 'books', '--entity', 'alpha'])).stderr).toContain('a different --entity is refused')
    expect((await nostro(cwd, ['export', '--destination', 'books', '--to', '2026-11-01'])).code).toBe(2)
  })

  it('leaves a claimed batch that can be written again when the write fails', async () => {
    const cwd = await migrated()
    await receipt(cwd, '2026-10-05', '10')
    // The target exists: the batch is claimed only after the files are ready, so this claims nothing.
    writeFileSync(join(cwd, 'taken.csv'), 'x')
    expect((await nostro(cwd, ['export', '--destination', 'books', '--output', 'taken.csv'])).code).toBe(1)
    expect(JSON.parse((await nostro(cwd, ['export', '--batches', '--json'])).stdout)).toEqual([])
    // A directory in the way makes the rename fail after the claim.
    const { mkdirSync } = await import('node:fs')
    mkdirSync(join(cwd, 'dir.csv', 'inner'), { recursive: true })
    const failed = await nostro(cwd, ['export', '--destination', 'books', '--output', 'dir.csv', '--force'])
    expect(failed.code).toBe(1)
    expect(failed.stderr).toContain('was claimed but not written')
    expect(failed.stderr).toContain('--batch 1')
    expect(readdirSync(cwd).filter((f) => f.endsWith('.partial'))).toEqual([])
    const rewrite = await nostro(cwd, ['export', '--destination', 'books', '--batch', '1', '--output', 'b1.csv'])
    expect(rewrite).toMatchObject({ code: 0 })
    expect(seqs(readFileSync(join(cwd, 'b1.csv'), 'utf8'))).toEqual(['1'])
  })

  it('never shares an entry between two exports started together', async () => {
    const cwd = await migrated()
    for (let i = 1; i <= 4; i++) await receipt(cwd, '2026-10-05', String(i))
    const runs = await Promise.all([1, 2, 3].map((i) => nostro(cwd, ['export', '--destination', 'books', '--output', `r${i}.csv`])))
    for (const run of runs) expect(run.code).toBe(0)
    const all = [1, 2, 3].flatMap((i) => existsSync(join(cwd, `r${i}.csv`)) ? seqs(readFileSync(join(cwd, `r${i}.csv`), 'utf8')) : [])
    expect(all.sort()).toEqual(['1', '2', '3', '4'])
  })

  it('opens each Beancount account once across batches, and names an entry dated before its open', async () => {
    const cwd = await migrated()
    writeFileSync(join(cwd, 'c.json'), JSON.stringify({ [USDC]: 'USDC' }))
    const args = ['export', '--destination', 'ledger', '--format', 'beancount', '--commodity-map', 'c.json']
    await receipt(cwd, '2026-10-05', '10')
    expect(await nostro(cwd, [...args, '--output', 'one.beancount'])).toMatchObject({ code: 0 })
    await receipt(cwd, '2026-10-07', '2')
    await post(cwd, '2026-10-08', [{ account: 'assets:wallet', side: 'debit', value: '1' }, { account: 'income:other', side: 'credit', value: '1' }])
    expect(await nostro(cwd, [...args, '--output', 'two.beancount'])).toMatchObject({ code: 0 })
    const one = readFileSync(join(cwd, 'one.beancount'), 'utf8')
    const two = readFileSync(join(cwd, 'two.beancount'), 'utf8')
    expect(one).toContain('open Assets:Wallet')
    expect(two).not.toContain('open Assets:Wallet')
    expect(two).toContain('2026-10-08 open Income:Other')
    const joined = join(cwd, 'joined.beancount')
    writeFileSync(joined, `option "operating_currency" "USDC"\n\n${one}${two}`)
    try {
      execFileSync('bean-check', [joined], { stdio: 'pipe' })
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { stderr?: Buffer }
      if (e.code !== 'ENOENT') throw new Error(`bean-check: ${e.stderr?.toString() ?? e.message}`)
    }

    await receipt(cwd, '2026-09-01', '1') // before Assets:Wallet's open date in batch 1
    const early = await nostro(cwd, [...args, '--output', 'three.beancount'])
    expect(early.code).toBe(1)
    expect(early.stderr).toContain('Assets:Wallet')
  })
})

describe('QuickBooks and Xero for a real wallet', () => {
  const map = (cwd: string, extra: Record<string, string> = {}) =>
    writeFileSync(join(cwd, 'map.json'), JSON.stringify({ 'assets:wallet': 'Wallet', 'income:sales': 'Sales', 'expenses:fees': 'Fees', 'equity:rounding': 'Rounding', ...extra }))

  it('exports once per asset, rounded to 2 decimals, and each file balances', async () => {
    const cwd = await migrated()
    await wallet(cwd, '2026-10-05', '10.005', '0.0123')
    await wallet(cwd, '2026-10-06', '3.333', '0.004')
    map(cwd)
    const refused = await nostro(cwd, ['export', '--format', 'quickbooks', '--account-map', 'map.json'])
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain('--asset')
    expect(refused.stderr).toContain(USDC)
    expect(refused.stderr).toContain('native')
    for (const [format, assetId] of [['quickbooks', USDC], ['xero', USDC], ['quickbooks', 'native']] as const) {
      const out = `${format}-${assetId === USDC ? 'usdc' : 'xlm'}.csv`
      const run = await nostro(cwd, ['export', '--format', format, '--asset', assetId, '--account-map', 'map.json', '--output', out])
      expect(run, `${format} ${assetId}`).toMatchObject({ code: 0 })
      const rows = readFileSync(join(cwd, out), 'utf8').split('\r\n').filter(Boolean).slice(1).map((r) => r.split(','))
      const [debit, credit] = format === 'quickbooks' ? [3, 4] : [5, 6]
      let sum = 0n
      for (const r of rows) {
        for (const cell of [r[debit]!, r[credit]!]) if (cell !== '') expect(cell).toMatch(/^\d+\.\d{2}$/)
        sum += BigInt((r[debit] || '0').replace('.', '')) - BigInt((r[credit] || '0').replace('.', ''))
      }
      expect(sum).toBe(0n)
      if (format === 'quickbooks') for (const r of rows) expect(r[0]!.length).toBeLessThanOrEqual(21)
    }
  })

  it('needs only the accounts in the output, including the rounding account if used', async () => {
    const cwd = await migrated()
    await wallet(cwd, '2026-10-05', '10')
    writeFileSync(join(cwd, 'map.json'), JSON.stringify({ 'assets:wallet': 'Wallet', 'income:sales': 'Sales' }))
    expect(await nostro(cwd, ['export', '--format', 'quickbooks', '--asset', USDC, '--account-map', 'map.json'])).toMatchObject({ code: 0 })
    const unmapped = await nostro(cwd, ['export', '--format', 'xero', '--asset', 'native', '--account-map', 'map.json', '--decimals', '7'])
    expect(unmapped.code).toBe(1)
    expect(unmapped.stderr).toContain('No Xero account mapping for "expenses:fees"')
  })

  it('splits at the limit without cutting an entry, all or nothing, and to stdout refuses', async () => {
    const cwd = await migrated()
    for (let i = 0; i < 160; i++) await receipt(cwd, '2026-10-05', '1') // 320 lines, Xero holds 300
    map(cwd)
    const args = ['export', '--format', 'xero', '--asset', USDC, '--account-map', 'map.json']
    const stdout = await nostro(cwd, args)
    expect(stdout.code).toBe(1)
    expect(stdout.stderr).toContain('more than one file')

    writeFileSync(join(cwd, 'x-2.csv'), 'in the way')
    const blocked = await nostro(cwd, [...args, '--output', 'x.csv'])
    expect(blocked.code).toBe(1)
    expect(existsSync(join(cwd, 'x-1.csv'))).toBe(false)
    expect(readdirSync(cwd).filter((f) => f.endsWith('.partial'))).toEqual([])

    expect(await nostro(cwd, [...args, '--output', 'x.csv', '--force'])).toMatchObject({ code: 0 })
    const one = readFileSync(join(cwd, 'x-1.csv'), 'utf8').split('\r\n').filter(Boolean)
    const two = readFileSync(join(cwd, 'x-2.csv'), 'utf8').split('\r\n').filter(Boolean)
    expect(one[0]).toBe(two[0])
    expect(one.length - 1).toBe(300)
    expect(two.length - 1).toBe(20)
    expect(existsSync(join(cwd, 'x.csv'))).toBe(false)
  }, 120_000)

  it('refuses an entry that alone exceeds the limit', async () => {
    const cwd = await migrated()
    const lines: Line[] = [{ account: 'assets:wallet', side: 'debit', value: '301' }]
    for (let i = 0; i < 301; i++) lines.push({ account: 'income:sales', side: 'credit', value: '1' })
    await post(cwd, '2026-10-05', lines)
    map(cwd)
    const run = await nostro(cwd, ['export', '--format', 'xero', '--asset', USDC, '--account-map', 'map.json', '--output', 'big.csv'])
    expect(run.code).toBe(1)
    expect(run.stderr).toContain('one file holds at most 300')
    expect(existsSync(join(cwd, 'big.csv'))).toBe(false)
  }, 60_000)
})
