import { createHash } from 'node:crypto'
import { open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve } from 'node:path'
import type { ExportBatch, JournalCsvOptions, ManualPrice, Store } from '@nostro-labs/nostro'
import {
  QUICKBOOKS_HEADER,
  QUICKBOOKS_ROW_LIMIT,
  XERO_HEADER,
  XERO_LINE_LIMIT,
  allocationCsvRows,
  exceptionCsvRows,
  expectationCsvRows,
  journalBeancountRows,
  journalCsvRows,
  journalEntries,
  journalQuickBooksEntries,
  journalXeroEntries,
  movementCsvRows,
  parseAsset,
  renderOfx,
  splitByEntry,
  walletStatement,
} from '@nostro-labs/nostro'
import { createClient } from '@nostro-labs/client'
import { COMMON, CliError, UsageError, date, flag, integer, positionals, string, strings, tenant } from '../args.js'
import { problemError, remote, withBackend } from '../backend.js'
import type { Command } from '../command.js'
import { withStore } from '../command.js'
import { write } from '../io.js'

// Export formats are files or text streams; --json does not apply.
const { json: _json, ...options } = COMMON

const RECORD_KINDS = ['movements', 'expectations', 'exceptions', 'allocations'] as const
type RecordKind = (typeof RECORD_KINDS)[number]
type ExportKind = 'journal' | RecordKind
const JOURNAL_ONLY_OPTIONS = [
  'format',
  'decimals',
  'account',
  'asset',
  'currency',
  'entity',
  'account-map',
  'commodity-map',
  'tax-rate',
  'destination',
  'network',
  'batch',
  'in-reporting-currency',
  'price',
] as const

const DESTINATION_FORMATS = ['csv', 'quickbooks', 'xero', 'beancount']

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

async function readMap(path: string, cwd: string, label: string): Promise<Readonly<Record<string, string>>> {
  const resolved = resolve(cwd, path)
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(resolved, 'utf8'))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new UsageError(`Cannot read ${label} JSON map ${resolved}: ${message}`)
  }
  if (!isRecord(parsed) || Object.entries(parsed).some(([key, value]) => key === '' || typeof value !== 'string' || value.trim() === '')) {
    throw new UsageError(`${label} map must be a JSON object of non-empty string keys and values.`)
  }
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== 'string') throw new UsageError(`${label} map values must be strings.`)
    result[key] = value
  }
  return result
}


/** One output file's rows, in order. File numbers start at 1. */
interface Part {
  readonly file: number
  readonly rows: readonly string[]
}

async function* single(rows: AsyncIterable<string> | Iterable<string>): AsyncGenerator<Part> {
  for await (const row of rows) yield { file: 1, rows: [row] }
}

/** QuickBooks or Xero rows split into files at the row limit, each with its header. */
async function* split(header: string, entries: AsyncIterable<{ id: string; rows: string[] }>, limit: number): AsyncGenerator<Part> {
  let current = 0
  for await (const part of splitByEntry(entries, limit)) {
    if (part.file !== current) {
      current = part.file
      yield { file: current, rows: [header] }
    }
    yield part
  }
  if (current === 0) yield { file: 1, rows: [header] }
}

function numbered(path: string, file: number): string {
  const ext = extname(path)
  return join(dirname(path), `${basename(path, ext)}-${file}${ext}`)
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

interface Written {
  readonly paths: readonly string[]
  readonly rows: number
  readonly checksum: string
}

/**
 * Write the parts. To a file, each part goes to a temporary file first; only
 * when all are complete are they renamed into place, so either all files are
 * written or none. `beforeCommit` runs between the two (to claim a batch).
 */
async function emit(
  parts: AsyncIterable<Part>,
  output: string | undefined,
  force: boolean,
  io: Parameters<Command['run']>[1],
  beforeCommit: (checksum: string) => Promise<void> = async () => {},
): Promise<Written> {
  const hash = createHash('sha256')
  let rows = 0
  if (output === undefined) {
    // Hold back output until it is known to fit in one file.
    const held: string[] = []
    for await (const part of parts) {
      if (part.file > 1) throw new CliError('This export needs more than one file; pass --output <file> to split it.')
      for (const row of part.rows) {
        held.push(row)
        hash.update(row)
        rows += 1
      }
    }
    const checksum = hash.digest('hex')
    await beforeCommit(checksum)
    for (const row of held) await write(io.stdout, row)
    return { paths: [], rows, checksum }
  }

  const target = resolve(io.cwd, output)
  const temps = new Map<number, string>()
  const handles = new Map<number, Awaited<ReturnType<typeof open>>>()
  const cleanup = async () => {
    for (const handle of handles.values()) await handle.close().catch(() => {})
    for (const temp of temps.values()) await rm(temp, { force: true })
  }
  try {
    if (!force && (await exists(target))) throw new CliError(`${target} exists; pass --force to overwrite it.`)
    for await (const part of parts) {
      if (io.signal?.aborted === true) throw new CliError('Export aborted.')
      let handle = handles.get(part.file)
      if (handle === undefined) {
        const temp = `${target}.${process.pid}.${part.file}.partial`
        temps.set(part.file, temp)
        handle = await open(temp, 'wx')
        handles.set(part.file, handle)
      }
      for (const row of part.rows) {
        await handle.write(row)
        hash.update(row)
        rows += 1
      }
    }
    for (const handle of handles.values()) await handle.close()
    handles.clear()
    if (temps.size === 0) {
      const temp = `${target}.${process.pid}.1.partial`
      await writeFile(temp, '', { flag: 'wx' })
      temps.set(1, temp)
    }
  } catch (err) {
    await cleanup()
    throw err
  }

  const finals = [...temps.keys()].sort((a, b) => a - b).map((file) => [file, temps.size === 1 ? target : numbered(target, file)] as const)
  if (!force) {
    for (const [, path] of finals) {
      if (await exists(path)) {
        await cleanup()
        throw new CliError(`${path} exists; pass --force to overwrite it.`)
      }
    }
  }
  const checksum = hash.digest('hex')
  try {
    await beforeCommit(checksum)
  } catch (err) {
    await cleanup()
    throw err
  }
  const done: string[] = []
  try {
    for (const [file, path] of finals) {
      await rename(temps.get(file)!, path)
      done.push(path)
    }
  } catch (err) {
    // Half an export is worse than none.
    for (const path of done) await rm(path, { force: true })
    await cleanup()
    throw err
  }
  return { paths: finals.map(([, path]) => path), rows, checksum }
}

/** The last journal seq, read in pages so memory stays bounded. */
async function lastSeq(store: Store, tenantId: string, afterSeq: number | undefined): Promise<number> {
  let cursor = afterSeq
  let last = afterSeq ?? 0
  for (;;) {
    const page = await store.listJournalEntries({ tenantId, limit: 500, ...(cursor === undefined ? {} : { afterSeq: cursor }) })
    if (page.length === 0) return last
    last = page[page.length - 1]!.seq
    cursor = last
    if (page.length < 500) return last
  }
}

/** Line count and debit totals per asset for a batch's entries. */
async function controlTotals(options: JournalCsvOptions): Promise<{ lineCount: number; totals: Record<string, string> }> {
  let lineCount = 0
  const sums = new Map<string, { raw: bigint; decimals: number }>()
  for await (const entry of journalEntries(options)) {
    for (const line of entry.lines) {
      if (options.entityId !== undefined && line.entityId !== options.entityId) continue
      lineCount += 1
      if (line.side !== 'debit') continue
      const prior = sums.get(line.amount.asset) ?? { raw: 0n, decimals: line.amount.decimals }
      sums.set(line.amount.asset, { raw: prior.raw + line.amount.raw, decimals: line.amount.decimals })
    }
  }
  const totals: Record<string, string> = {}
  for (const [asset, { raw, decimals }] of [...sums].sort(([a], [b]) => a.localeCompare(b))) {
    const digits = raw.toString().padStart(decimals + 1, '0')
    totals[asset] = decimals === 0 ? digits : `${digits.slice(0, -decimals)}.${digits.slice(-decimals)}`
  }
  return { lineCount, totals }
}

function batchJson(batch: ExportBatch): Record<string, unknown> {
  return {
    destination: batch.destination,
    number: batch.number,
    format: batch.format === '' ? null : batch.format,
    firstSeq: batch.firstSeq,
    lastSeq: batch.lastSeq,
    entity: batch.entityId,
    lineCount: batch.lineCount,
    totals: batch.totals,
    checksum: batch.checksum === '' ? null : batch.checksum,
    createdAt: batch.createdAt.toISOString(),
  }
}

export const exportJournal: Command = {
  name: 'export',
  summary: 'Export the journal, movements, expectations, exceptions or allocations',
  usage: '[movements|expectations|exceptions|allocations] [--from <date>] [--to <date>] [--output <file>] [options]',
  help: `With no record type, writes journal entries effective in the range as CSV (RFC 4180, CRLF).
Pass movements, expectations, exceptions or allocations to export those records as CSV instead.
Spreadsheet exports guard text cells against formulas. To stdout unless --output is given.
Payer-written memo text is never written unless --include-memo is given with movements.

Options:
  --format <format>   journal only: csv (default), ofx, quickbooks, xero or beancount
  --decimals <n>      csv, quickbooks and xero: round amounts to n places (0–38), carrying
                      the remainder; quickbooks and xero default to 2. See docs/journal.md.
  --in-reporting-currency  Convert every entry to the reporting asset using stored valuations.
                      Adds reporting_asset, reporting_debit, reporting_credit, price and
                      price_source columns to CSV; replaces amounts in QuickBooks and Xero
                      and lifts the single-asset restriction. Requires --asset for the
                      reporting currency. A movement without a valuation stops the export.
  --price <ASSET>=<decimal>  Manual price for entries with no stored valuation (manual entries,
                      openings). E.g. --price native=0.10. Repeatable. The price is in the
                      reporting asset per 1 unit of ASSET. price_source will be "manual".
  --from <date>       On or after this (journal effective date; movements occurred_at;
                      expectations/allocations created_at; exceptions opened_at)
  --to <date>         Strictly before this, using the same field as --from
  --include-memo      Add the memo_value column to movements (default: omitted)
  --account <G...>    ofx: the wallet's Stellar address (or a full ledger account code)
  --network <name>    ofx: the network, when the address has records on more than one
  --asset <id>        Full asset id (CODE:ISSUER, or native). ofx: required.
                      quickbooks, xero: export only this asset's lines (omit with
                      --in-reporting-currency to export all assets in one file)
                      csv --in-reporting-currency: the reporting currency asset id.
  --currency <code>   ofx: ISO 4217 code for CURDEF; required unless the asset code is one
  --entity <id>       Only lines belonging to this entity
  --output <file>     Write to this file; it must not exist, unless --force. A long
                      quickbooks or xero export is split into <file>-1, <file>-2, ...
  --force             Overwrite --output (and every split file) if it exists
  --account-map <file> JSON map from nostro account codes to QuickBooks names or Xero codes
  --commodity-map <file> JSON map from full asset ids (CODE:ISSUER) to Beancount commodities
  --tax-rate <name>   Xero tax rate already configured in the organisation (default "No Tax")
  --destination <name> Export, as the next numbered batch, every entry not yet sent to
                      this destination. Not with --from or --to. csv, quickbooks, xero
                      or beancount; the format and --entity are fixed by the first batch.
  --batch <n>         With --destination: write batch n again. Exits 1 if it differs.
  --batches           List batches (of --destination, or all); with --json, as JSON
  --json              With --batches only
  --db <path|url>     SQLite file, or a postgres:// URL (env NOSTRO_DB; default ./nostro.db)
  --tenant <id>       Whose records to use (env NOSTRO_TENANT; default "default")
  -h, --help          Show this help

Examples:
  nostro export --format quickbooks --asset USDC:GA5Z... --account-map qb.json --output qb.csv
  nostro export --format csv --in-reporting-currency --asset USD:GA5Z... --price native=0.10
  nostro export --format ofx --account G... --asset USDC:GA5Z... --currency USD \\
    --from 2026-10-01 --to 2026-11-01 --output wallet.ofx
  nostro export --destination books --format beancount --commodity-map assets.json --output b2.beancount

Dates are 2026-10-31 (midnight UTC) or an instant with its offset, 2026-10-31T17:00:00+01:00.`,
  options: {
    ...options,
    json: { type: 'boolean' },
    format: { type: 'string' },
    decimals: { type: 'string' },
    from: { type: 'string' },
    to: { type: 'string' },
    account: { type: 'string' },
    network: { type: 'string' },
    asset: { type: 'string' },
    currency: { type: 'string' },
    entity: { type: 'string' },
    output: { type: 'string' },
    force: { type: 'boolean' },
    'include-memo': { type: 'boolean' },
    'account-map': { type: 'string' },
    'commodity-map': { type: 'string' },
    'tax-rate': { type: 'string' },
    destination: { type: 'string' },
    batch: { type: 'string' },
    batches: { type: 'boolean' },
    'in-reporting-currency': { type: 'boolean' },
    price: { type: 'string', multiple: true },
  },
  async run(args, io) {
    const kindArg = positionals(args, 1)[0]
    if (kindArg !== undefined && !(RECORD_KINDS as readonly string[]).includes(kindArg)) {
      throw new UsageError(`Unknown export type ${JSON.stringify(kindArg)}; use movements, expectations, exceptions or allocations.`)
    }
    const kind = (kindArg ?? 'journal') as ExportKind
    const recordExport = kind !== 'journal'
    const showBatches = flag(args, 'batches')
    if (flag(args, 'json') && !showBatches) throw new UsageError('--json only applies with --batches.')
    if (recordExport) {
      for (const name of JOURNAL_ONLY_OPTIONS) {
        if (string(args, name) !== undefined) throw new UsageError(`--${name} only applies to journal exports.`)
      }
      if (showBatches) throw new UsageError('--batches only applies to journal exports.')
      if (kind !== 'movements' && flag(args, 'include-memo')) {
        throw new UsageError('--include-memo only applies to movements exports.')
      }
    } else if (flag(args, 'include-memo')) {
      throw new UsageError('--include-memo only applies to movements exports.')
    }
    const tenantId = tenant(args, io)
    const from = date(args, 'from')
    const to = date(args, 'to')
    if (from !== undefined && to !== undefined && from >= to) throw new UsageError('--from must be before --to.')
    const formatArg = string(args, 'format')
    let format = formatArg ?? 'csv'
    if (!['csv', 'ofx', 'quickbooks', 'xero', 'beancount'].includes(format)) {
      throw new UsageError('--format must be csv, ofx, quickbooks, xero or beancount.')
    }
    const decimalsArg = string(args, 'decimals') === undefined ? undefined : integer(args, 'decimals', 7, 0, 38)
    if (decimalsArg !== undefined && !['csv', 'quickbooks', 'xero'].includes(format)) {
      throw new UsageError('--decimals only applies to csv, quickbooks and xero exports.')
    }
    const ofxAccount = string(args, 'account')
    const assetArg = string(args, 'asset')
    const ofxCurrency = string(args, 'currency')
    const ofxNetwork = string(args, 'network')
    const entityArg = string(args, 'entity')
    if (format === 'ofx') {
      if (ofxAccount === undefined) throw new UsageError('--format ofx requires --account <G...>.')
      if (assetArg === undefined) throw new UsageError('--format ofx requires --asset <id>.')
      if (from === undefined || to === undefined) throw new UsageError('--format ofx requires --from and --to.')
    } else {
      if (ofxAccount !== undefined || ofxCurrency !== undefined || ofxNetwork !== undefined) {
        throw new UsageError('--account, --network and --currency only apply to OFX exports.')
      }
      if (assetArg !== undefined && format !== 'quickbooks' && format !== 'xero' && format !== 'csv') {
        throw new UsageError('--asset only applies to ofx, csv, quickbooks and xero exports.')
      }
      if (assetArg !== undefined && format === 'csv' && !flag(args, 'in-reporting-currency')) {
        throw new UsageError('--asset with csv only applies when --in-reporting-currency is set (to specify the reporting currency).')
      }
    }
    const assetId = assetArg === undefined ? undefined : parseAsset(assetArg)
    const accountMapPath = string(args, 'account-map')
    const commodityMapPath = string(args, 'commodity-map')
    const taxRate = string(args, 'tax-rate')
    if ((format === 'quickbooks' || format === 'xero') && accountMapPath === undefined) {
      throw new UsageError(`--format ${format} requires --account-map <file>.`)
    }
    if (format !== 'quickbooks' && format !== 'xero' && accountMapPath !== undefined) {
      throw new UsageError('--account-map only applies to quickbooks and xero exports.')
    }
    if (format === 'beancount' && commodityMapPath === undefined) {
      throw new UsageError('--format beancount requires --commodity-map <file>.')
    }
    if (format !== 'beancount' && commodityMapPath !== undefined) {
      throw new UsageError('--commodity-map only applies to beancount exports.')
    }
    if (format !== 'xero' && taxRate !== undefined) {
      throw new UsageError('--tax-rate only applies to xero exports.')
    }

    const inReportingCurrency = flag(args, 'in-reporting-currency')
    if (inReportingCurrency && !['csv', 'quickbooks', 'xero'].includes(format)) {
      throw new UsageError('--in-reporting-currency only applies to csv, quickbooks and xero exports.')
    }
    if (inReportingCurrency && format === 'csv' && assetArg === undefined) {
      throw new UsageError('--in-reporting-currency with csv requires --asset <reporting-currency-id>.')
    }
    if (inReportingCurrency && (format === 'quickbooks' || format === 'xero') && assetArg === undefined) {
      throw new UsageError(`--in-reporting-currency with ${format} requires --asset <reporting-currency-id>.`)
    }

    // Parse --price ASSET=decimal entries.
    const manualPrices: ManualPrice[] = []
    for (const raw of strings(args, 'price')) {
      const eq = raw.indexOf('=')
      if (eq === -1) throw new UsageError(`--price must be ASSET=decimal, e.g. --price native=0.10; got ${JSON.stringify(raw)}.`)
      const priceAsset = raw.slice(0, eq).trim()
      const priceVal = raw.slice(eq + 1).trim()
      if (priceAsset === '' || priceVal === '') throw new UsageError(`--price must be ASSET=decimal, got ${JSON.stringify(raw)}.`)
      if (!/^\d+(\.\d+)?$/.test(priceVal)) throw new UsageError(`--price value must be a non-negative decimal, got ${JSON.stringify(priceVal)}.`)
      manualPrices.push({ asset: parseAsset(priceAsset), price: priceVal })
    }
    if (manualPrices.length > 0 && !inReportingCurrency) {
      throw new UsageError('--price only applies with --in-reporting-currency.')
    }

    const output = string(args, 'output')
    const force = flag(args, 'force')
    if (output === undefined && force) throw new UsageError('--force only applies with --output.')

    const destination = string(args, 'destination')
    const batchArg = string(args, 'batch') === undefined ? undefined : integer(args, 'batch', 1, 1, Number.MAX_SAFE_INTEGER)
    if (destination !== undefined) {
      if (from !== undefined || to !== undefined) {
        throw new UsageError('--from and --to cannot be used with --destination; a batch holds every entry not yet exported.')
      }
      if (!showBatches && !DESTINATION_FORMATS.includes(format)) {
        throw new UsageError('--destination applies to csv, quickbooks, xero and beancount exports.')
      }
    }
    if (batchArg !== undefined && destination === undefined) throw new UsageError('--batch requires --destination <name>.')
    if (batchArg !== undefined && showBatches) throw new UsageError('--batch and --batches cannot be used together.')

    const remoteConfig = remote(args, io)
    if (remoteConfig !== undefined) {
      if (decimalsArg !== undefined) throw new UsageError('--decimals needs a local database; --api exports exact amounts.')
      if (destination !== undefined || showBatches) throw new UsageError('--destination and --batches need a local database.')
      const client = createClient({ baseUrl: remoteConfig.url, apiKey: remoteConfig.key })

      async function* streamParts(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<Part> {
        const decoder = new TextDecoder()
        for await (const chunk of chunks) {
          const text = decoder.decode(chunk, { stream: true })
          if (text !== '') yield { file: 1, rows: [text] }
        }
        const tail = decoder.decode()
        if (tail !== '') yield { file: 1, rows: [tail] }
      }

      try {
        if (recordExport) {
          const chunks =
            kind === 'movements'
              ? client.exportMovementsCsv({
                  ...(flag(args, 'include-memo') ? { includeMemo: 'true' } : {}),
                  ...(from === undefined ? {} : { from: from.toISOString() }),
                  ...(to === undefined ? {} : { to: to.toISOString() }),
                })
              : kind === 'expectations'
                ? client.exportExpectationsCsv()
                : kind === 'exceptions'
                  ? client.exportExceptionsCsv()
                  : client.exportAllocationsCsv()
          const written = await emit(streamParts(chunks), output, force, io)
          if (output !== undefined) await write(io.stdout, `Wrote ${kind} to ${written.paths.join(', ')}.\n`)
          return 0
        }

        if (format === 'csv') {
          const text = await withBackend(args, io, (backend) =>
            backend.journalCsv({
              tenantId,
              ...(from === undefined ? {} : { from }),
              ...(to === undefined ? {} : { to }),
              ...(entityArg === undefined ? {} : { entityId: entityArg }),
            }),
          )
          if (output === undefined) {
            await write(io.stdout, text)
          } else {
            async function* textPart(): AsyncGenerator<Part> {
              if (text !== '') yield { file: 1, rows: [text] }
            }
            const written = await emit(textPart(), output, force, io)
            await write(io.stdout, `Wrote journal line(s) to ${written.paths.join(', ')}.\n`)
          }
          return 0
        }

        const accountMap = accountMapPath === undefined ? undefined : await readMap(accountMapPath, io.cwd, 'account')
        const commodityMap = commodityMapPath === undefined ? undefined : await readMap(commodityMapPath, io.cwd, 'commodity')
        const chunks = client.exportAccounting(format as 'quickbooks' | 'xero' | 'beancount' | 'ofx', {
          ...(from === undefined ? {} : { from: from.toISOString() }),
          ...(to === undefined ? {} : { to: to.toISOString() }),
          ...(entityArg === undefined ? {} : { entityId: entityArg }),
          ...(ofxAccount === undefined ? {} : { account: ofxAccount }),
          ...(assetArg === undefined ? {} : { asset: assetArg }),
          ...(ofxCurrency === undefined ? {} : { currency: ofxCurrency }),
          ...(accountMap === undefined ? {} : { accountMap }),
          ...(commodityMap === undefined ? {} : { commodityMap }),
        })
        const written = await emit(streamParts(chunks), output, force, io)
        if (output !== undefined) await write(io.stdout, `Wrote ${format} export to ${written.paths.join(', ')}.\n`)
        return 0
      } catch (err) {
        throw problemError(err)
      }
    }

    return withStore(args, io, async (store) => {
      if (showBatches) {
        const batches = await store.exportListBatches(tenantId, destination)
        if (flag(args, 'json')) {
          await write(io.stdout, `${JSON.stringify(batches.map(batchJson), null, 2)}\n`)
        } else {
          await write(io.stdout, 'destination,number,format,first_seq,last_seq,entity,line_count,totals,checksum,created_at\r\n')
          for (const b of batches) {
            const totals = Object.entries(b.totals).map(([asset, total]) => `${asset}=${total}`).join(';')
            await write(io.stdout, `${[b.destination, b.number, b.format, b.firstSeq, b.lastSeq, b.entityId ?? '', b.lineCount, totals, b.checksum, b.createdAt.toISOString()]
              .map((cell) => {
                const text = String(cell)
                return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
              }).join(',')}\r\n`)
          }
        }
        return 0
      }

      const accountMap = accountMapPath === undefined ? undefined : await readMap(accountMapPath, io.cwd, 'account')
      const commodityMap = commodityMapPath === undefined ? undefined : await readMap(commodityMapPath, io.cwd, 'commodity')
      let entityId = entityArg

      const journalParts = (range: { afterSeq?: number; throughSeq?: number }): { parts: AsyncIterable<Part>; noun: string } => {
        const decimals = decimalsArg ?? (format === 'quickbooks' || format === 'xero' ? 2 : undefined)
        const reportingOpts = inReportingCurrency ? {
          inReportingCurrency: true as const,
          reportingAsset: assetId!,
          ...(manualPrices.length > 0 ? { manualPrices } : {}),
        } : {}
        const base: JournalCsvOptions = {
          store, tenantId,
          ...range,
          ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }),
          ...(entityId === undefined ? {} : { entityId }),
          ...(decimals === undefined ? {} : { decimals }),
          ...reportingOpts,
        }
        if (format === 'quickbooks' || format === 'xero') {
          // In reporting-currency mode, --asset is the reporting asset (not an asset filter).
          // Without reporting mode, --asset filters to one asset's lines.
          const assetFilter = !inReportingCurrency && assetId !== undefined ? { asset: assetId } : {}
          const options = { ...base, accountMap: accountMap!, ...assetFilter }
          return format === 'quickbooks'
            ? { parts: split(QUICKBOOKS_HEADER, journalQuickBooksEntries(options), QUICKBOOKS_ROW_LIMIT), noun: 'journal line(s)' }
            : { parts: split(XERO_HEADER, journalXeroEntries({ ...options, ...(taxRate === undefined ? {} : { taxRate }) }), XERO_LINE_LIMIT), noun: 'journal line(s)' }
        }
        if (format === 'beancount') return { parts: single(journalBeancountRows({ ...base, commodityMap: commodityMap! })), noun: 'Beancount' }
        return { parts: single(journalCsvRows(base)), noun: 'journal line(s)' }
      }

      const report = async (written: Written, noun: string, prefix = 'Wrote') => {
        if (written.paths.length === 0) return
        const where = written.paths.length === 1 ? written.paths[0]! : `${written.paths.length} files: ${written.paths.join(', ')}`
        const message =
          format === 'beancount'
            ? `${prefix} Beancount ledger to ${where}.\n`
            : format === 'ofx'
              ? `${prefix} OFX statement to ${where}.\n`
              : `${prefix} ${Math.max(0, written.rows - written.paths.length)} ${noun} to ${where}.\n`
        await write(io.stdout, message)
      }

      if (recordExport) {
        const range = { store, tenantId, ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }) }
        let rows: AsyncGenerator<string>
        let noun: string
        if (kind === 'movements') {
          rows = movementCsvRows({ ...range, ...(flag(args, 'include-memo') ? { includeMemo: true } : {}) })
          noun = 'movement row(s)'
        } else if (kind === 'expectations') {
          rows = expectationCsvRows(range)
          noun = 'expectation row(s)'
        } else if (kind === 'exceptions') {
          rows = exceptionCsvRows(range)
          noun = 'exception row(s)'
        } else {
          rows = allocationCsvRows(range)
          noun = 'allocation row(s)'
        }
        await report(await emit(single(rows), output, force, io), noun)
        return 0
      }

      if (format === 'ofx') {
        const statement = await walletStatement({
          store, tenantId, account: ofxAccount!, asset: assetId!, from: from!, to: to!,
          ...(ofxNetwork === undefined ? {} : { network: ofxNetwork }),
          ...(entityId === undefined ? {} : { entityId }),
          ...(ofxCurrency === undefined ? {} : { currencyCode: ofxCurrency }),
        }).catch((err: unknown) => {
          throw new CliError(err instanceof Error ? err.message : String(err))
        })
        await report(await emit(single([renderOfx(statement)]), output, force, io), '')
        return 0
      }

      if (destination === undefined) {
        const { parts, noun } = journalParts({})
        await report(await emit(parts, output, force, io), noun)
        return 0
      }

      // Destinations: numbered batches, claimed before any file is written.
      for (;;) {
        const batches = await store.exportListBatches(tenantId, destination)
        const fixed = batches.find((b) => b.format !== '')
        if (batchArg !== undefined) {
          const batch = batches.find((b) => b.number === batchArg)
          if (batch === undefined) throw new CliError(`${destination} has no batch ${batchArg}; see nostro export --batches --destination ${destination}.`)
          if (batch.format === '') throw new CliError(`Batch ${batchArg} of ${destination} has no file to write again.`)
          if (formatArg !== undefined && formatArg !== batch.format) throw new UsageError(`Batch ${batchArg} of ${destination} is ${batch.format}, not ${formatArg}.`)
          if (entityArg !== undefined && entityArg !== batch.entityId) throw new UsageError(`Batch ${batchArg} of ${destination} is for entity ${batch.entityId ?? '(all)'}.`)
          format = batch.format
          entityId = batch.entityId ?? undefined
          const { parts, noun } = journalParts({ afterSeq: batch.firstSeq - 1, throughSeq: batch.lastSeq })
          const written = await emit(parts, output, force, io)
          await report(written, noun, `Batch ${batch.number}: wrote`)
          if (written.checksum !== batch.checksum) {
            await write(io.stderr, `nostro: batch ${batch.number} of ${destination} differs from the file first written ` +
              `(SHA-256 ${batch.checksum}, now ${written.checksum}); something it contains has changed since, such as a valuation.\n`)
            return 1
          }
          return 0
        }
        if (fixed !== undefined) {
          if (formatArg !== undefined && formatArg !== fixed.format) {
            throw new UsageError(`${destination} receives ${fixed.format} (batch ${fixed.number}); a different format is refused.`)
          }
          if ((entityArg ?? null) !== fixed.entityId) {
            throw new UsageError(`${destination} receives ${fixed.entityId === null ? 'every entity' : `entity ${fixed.entityId}`} (batch ${fixed.number}); a different --entity is refused.`)
          }
          format = fixed.format
        }
        const last = batches.at(-1)
        const afterSeq = last?.lastSeq ?? 0
        const throughSeq = await lastSeq(store, tenantId, afterSeq)
        if (throughSeq <= afterSeq) {
          await write(io.stdout, `Nothing new to export to ${destination}.\n`)
          return 0
        }
        const number = last === undefined ? 1 : last.number + 1
        const range = { afterSeq, throughSeq }
        const { parts, noun } = journalParts(range)
        let lost = false
        const claim: { batch: ExportBatch | null } = { batch: null }
        try {
          const written = await emit(parts, output, force, io, async (checksum) => {
            const control = await controlTotals({ store, tenantId, ...range, ...(entityId === undefined ? {} : { entityId }) })
            claim.batch = await store.exportClaimBatch({
              tenantId, destination, number, format, firstSeq: afterSeq + 1, lastSeq: throughSeq,
              entityId: entityId ?? null, ...control, checksum,
            })
            if (claim.batch === null) {
              lost = true
              throw new CliError('lost the race for this batch')
            }
          })
          await report(written, noun, `Batch ${number}: wrote`)
          return 0
        } catch (err) {
          if (lost) continue // Another export took these entries; export what is left, or nothing.
          if (claim.batch !== null) {
            const again = ['nostro export', `--destination ${destination}`, `--batch ${number}`]
            if (format !== 'csv') again.push(`--format ${format}`)
            if (accountMapPath !== undefined) again.push(`--account-map ${accountMapPath}`)
            if (commodityMapPath !== undefined) again.push(`--commodity-map ${commodityMapPath}`)
            if (taxRate !== undefined) again.push(`--tax-rate ${JSON.stringify(taxRate)}`)
            if (assetArg !== undefined) again.push(`--asset ${assetArg}`)
            if (decimalsArg !== undefined) again.push(`--decimals ${decimalsArg}`)
            if (output !== undefined) again.push(`--output ${output}`)
            const message = err instanceof Error ? err.message : String(err)
            throw new CliError(`Batch ${number} of ${destination} was claimed but not written (${message}). Nothing is lost; write it with:\n  ${again.join(' ')}`)
          }
          throw err
        }
      }
    })
  },
}
