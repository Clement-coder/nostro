import type { JournalEntry } from '../model/index.js'
import { journalCsvCell, journalCsvRow, journalExportEntries } from './csv.js'
import type { LedgerExportOptions } from './ledger-export.js'
import { validateLedgerExport, visibleLines } from './ledger-export.js'

export const JOURNAL_QUICKBOOKS_COLUMNS = [
  'Journal No.',
  'Journal Date',
  'Account Name',
  'Debits',
  'Credits',
  'Description',
] as const

/** Intuit asks for import files of fewer than 1,000 rows; the header is one of them. */
export const QUICKBOOKS_ROW_LIMIT = 998

/** QuickBooks Online journal numbers (DocNumber) hold at most 21 characters. */
export const QUICKBOOKS_JOURNAL_NO_LENGTH = 21

export type JournalQuickBooksOptions = LedgerExportOptions

/** A stable, short journal number: the entry's seq, unique within the tenant. */
export function quickBooksJournalNo(entry: JournalEntry): string {
  return `N${entry.seq}`
}

function entryRows(entry: JournalEntry, options: JournalQuickBooksOptions): string[] {
  return visibleLines(entry, options).map((line) =>
    journalCsvRow([
      journalCsvCell(quickBooksJournalNo(entry)),
      journalCsvCell(entry.effectiveAt.toISOString().slice(0, 10)),
      journalCsvCell(options.accountMap[line.account]!, true),
      journalCsvCell(line.side === 'debit' ? line.amount.toString() : null),
      journalCsvCell(line.side === 'credit' ? line.amount.toString() : null),
      journalCsvCell(entry.description, true),
    ]),
  )
}

export const QUICKBOOKS_HEADER = journalCsvRow(JOURNAL_QUICKBOOKS_COLUMNS.map((column) => column))

/** Each entry's rows, after the checks; no header. For splitting into files. */
export async function* journalQuickBooksEntries(options: JournalQuickBooksOptions): AsyncGenerator<{ id: string; rows: string[] }> {
  const throughSeq = await validateLedgerExport(options, 'QuickBooks')
  for await (const entry of journalExportEntries({ ...options, throughSeq })) {
    yield { id: entry.id, rows: entryRows(entry, options) }
  }
}

/** QuickBooks Online journal-entry CSV, one row per journal line, as one file. */
export async function* journalQuickBooksRows(options: JournalQuickBooksOptions): AsyncGenerator<string> {
  const entries = journalQuickBooksEntries(options)
  const first = await entries.next()
  yield QUICKBOOKS_HEADER
  if (first.done === true) return
  yield* first.value.rows
  for await (const entry of entries) yield* entry.rows
}
