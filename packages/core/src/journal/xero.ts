import type { JournalEntry } from '../model/index.js'
import { journalCsvCell, journalCsvRow, journalExportEntries } from './csv.js'
import type { LedgerExportOptions } from './ledger-export.js'
import { validateLedgerExport, visibleLines } from './ledger-export.js'

export const JOURNAL_XERO_COLUMNS = [
  'Narration',
  'Date',
  'AccountCode',
  'Description',
  'TaxRate',
  'Debit',
  'Credit',
] as const

/** Xero imports at most 300 manual-journal lines per file. */
export const XERO_LINE_LIMIT = 300

export interface JournalXeroOptions extends LedgerExportOptions {
  /** The tax rate name already configured in Xero. Defaults to "No Tax". */
  readonly taxRate?: string
}

function entryRows(entry: JournalEntry, options: JournalXeroOptions, taxRate: string): string[] {
  const narration = `${entry.id} ${entry.description}`
  return visibleLines(entry, options).map((line) =>
    journalCsvRow([
      journalCsvCell(narration, true),
      journalCsvCell(entry.effectiveAt.toISOString().slice(0, 10)),
      journalCsvCell(options.accountMap[line.account]!, true),
      journalCsvCell(entry.description, true),
      journalCsvCell(taxRate, true),
      journalCsvCell(line.side === 'debit' ? line.amount.toString() : null),
      journalCsvCell(line.side === 'credit' ? line.amount.toString() : null),
    ]),
  )
}

export const XERO_HEADER = journalCsvRow(JOURNAL_XERO_COLUMNS.map((column) => column))

/** Each entry's rows, after the checks; no header. For splitting into files. */
export async function* journalXeroEntries(options: JournalXeroOptions): AsyncGenerator<{ id: string; rows: string[] }> {
  if (options.taxRate !== undefined && options.taxRate.trim() === '') {
    throw new Error('Xero tax rate must not be empty.')
  }
  const throughSeq = await validateLedgerExport(options, 'Xero')
  const taxRate = options.taxRate ?? 'No Tax'
  for await (const entry of journalExportEntries({ ...options, throughSeq })) {
    yield { id: entry.id, rows: entryRows(entry, options, taxRate) }
  }
}

/**
 * Xero manual-journal CSV, grouped by a unique narration and effective date,
 * as one file. Refuses more than XERO_LINE_LIMIT lines: split with
 * `journalXeroEntries` and `splitByEntry`.
 */
export async function* journalXeroRows(options: JournalXeroOptions): AsyncGenerator<string> {
  const rows: string[] = []
  for await (const entry of journalXeroEntries(options)) {
    rows.push(...entry.rows)
    if (rows.length > XERO_LINE_LIMIT) {
      throw new Error(`Xero manual journal imports are limited to ${XERO_LINE_LIMIT} lines per file; split this export.`)
    }
  }
  yield XERO_HEADER
  yield* rows
}
