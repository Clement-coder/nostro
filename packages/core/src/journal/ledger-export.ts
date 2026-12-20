/**
 * Shared pieces of the QuickBooks and Xero exports: which lines go out, the
 * checks made before the first row, and splitting a long export into files
 * without cutting an entry in two.
 */
import type { JournalEntry, JournalLine } from '../model/index.js'
import { journalExportEntries } from './csv.js'
import type { JournalCsvOptions } from './csv.js'

export interface LedgerExportOptions extends JournalCsvOptions {
  readonly accountMap: Readonly<Record<string, string>>
  /** Export only lines of this full asset id. Required when the journal holds more than one. */
  readonly asset?: string
}

export function visibleLines(entry: JournalEntry, options: LedgerExportOptions): JournalLine[] {
  return entry.lines.filter(
    (line) =>
      (options.entityId === undefined || line.entityId === options.entityId) &&
      (options.asset === undefined || line.amount.asset === options.asset),
  )
}

/** Check mappings and assets over the lines that will be written; returns the snapshot's last seq. */
export async function validateLedgerExport(options: LedgerExportOptions, product: string): Promise<number> {
  const assets = new Set<string>()
  let throughSeq = options.throughSeq ?? 0
  const unmapped = new Set<string>()
  for await (const entry of journalExportEntries(options)) {
    if (options.throughSeq === undefined) throughSeq = Math.max(throughSeq, entry.seq)
    for (const line of visibleLines(entry, options)) {
      assets.add(line.amount.asset)
      const mapped = options.accountMap[line.account]
      if (!Object.hasOwn(options.accountMap, line.account) || typeof mapped !== 'string' || mapped.trim() === '') {
        unmapped.add(line.account)
      }
    }
  }
  if (assets.size > 1) {
    throw new Error(
      `${product} export contains multiple assets (${[...assets].sort().join(', ')}); ` +
        'pass --asset with one of them to export one asset at a time.',
    )
  }
  const [first] = [...unmapped].sort()
  if (first !== undefined) throw new Error(`No ${product} account mapping for ${JSON.stringify(first)}.`)
  return throughSeq
}

/**
 * Group an export's entries into files of at most `limit` data rows each.
 * Yields each entry's rows with the number (from 1) of the file they belong
 * in. An entry is never cut in two; one that alone exceeds the limit is an error.
 */
export async function* splitByEntry(
  entries: AsyncIterable<{ readonly id: string; readonly rows: readonly string[] }>,
  limit: number,
): AsyncGenerator<{ readonly file: number; readonly rows: readonly string[] }> {
  let file = 1
  let used = 0
  for await (const entry of entries) {
    if (entry.rows.length === 0) continue
    if (entry.rows.length > limit) {
      throw new Error(`Journal entry ${entry.id} has ${entry.rows.length} lines; one file holds at most ${limit}.`)
    }
    if (used + entry.rows.length > limit) {
      file += 1
      used = 0
    }
    used += entry.rows.length
    yield { file, rows: entry.rows }
  }
}
