/**
 * Shared pieces of the QuickBooks and Xero exports: which lines go out, the
 * checks made before the first row, and splitting a long export into files
 * without cutting an entry in two.
 */
import type { JournalEntry, JournalLine, MovementValuation } from '../model/index.js'
import { Money, NATIVE } from '../money/index.js'
import { journalExportEntries } from './csv.js'
import type { JournalCsvOptions } from './csv.js'

export interface LedgerExportOptions extends JournalCsvOptions {
  readonly accountMap: Readonly<Record<string, string>>
  /**
   * Export only lines of this full asset id. Required when the journal holds
   * more than one asset, unless `inReportingCurrency` is true (in which case
   * the multi-asset restriction is lifted automatically).
   */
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
  // In reporting currency mode the multi-asset restriction is lifted: amounts are converted.
  if (assets.size > 1 && options.inReportingCurrency !== true) {
    throw new Error(
      `${product} export contains multiple assets (${[...assets].sort().join(', ')}); ` +
        'pass --asset with one of them to export one asset at a time.',
    )
  }
  const [first] = [...unmapped].sort()
  if (first !== undefined) throw new Error(`No ${product} account mapping for ${JSON.stringify(first)}.`)
  return throughSeq
}

// ---------------------------------------------------------------------------
// Helpers shared by quickbooks.ts and xero.ts for reporting-currency mode.
// ---------------------------------------------------------------------------

function convertLineRaw(
  lineRaw: bigint,
  lineDecimals: number,
  priceN: bigint,
  priceD: bigint,
  reportingDecimals: number,
): bigint {
  const numScale = 10n ** BigInt(reportingDecimals)
  const denScale = 10n ** BigInt(lineDecimals)
  const num = lineRaw * numScale * priceN
  const den = denScale * priceD
  return (num + den / 2n) / den
}

function distributeReporting(
  lineSizes: readonly bigint[],
  totalRaw: bigint,
  reportingTotalRaw: bigint,
): bigint[] {
  if (totalRaw === 0n) return lineSizes.map(() => 0n)
  const quotients: bigint[] = []
  const remainders: bigint[] = []
  let sumQuotients = 0n
  for (const size of lineSizes) {
    const num = size * reportingTotalRaw
    const q = num / totalRaw
    const r = num % totalRaw
    quotients.push(q)
    remainders.push(r)
    sumQuotients += q
  }
  let leftover = reportingTotalRaw - sumQuotients
  if (leftover < 0n) leftover = 0n
  const indices = lineSizes.map((_, i) => i).sort((a, b) => {
    const diff = remainders[b]! - remainders[a]!
    return diff > 0n ? 1 : diff < 0n ? -1 : a - b
  })
  const result = [...quotients]
  for (let i = 0; i < leftover; i++) result[indices[i % indices.length]!]! += 1n
  return result
}

export function formatReportingAmount(raw: bigint, decimals: number): string {
  const neg = raw < 0n
  const abs = neg ? -raw : raw
  const digits = abs.toString().padStart(decimals + 1, '0')
  const whole = digits.slice(0, digits.length - decimals)
  const fraction = digits.slice(digits.length - decimals)
  const body = decimals === 0 ? whole : `${whole}.${fraction}`
  return neg ? `-${body}` : body
}

export interface LineReportingAmount {
  readonly raw: bigint
  readonly decimals: number
  readonly asset: string
  /** Original amount string for use in description. */
  readonly originalStr: string
  readonly originalAsset: string
}

/**
 * Compute per-visible-line reporting amounts for one entry in
 * reporting-currency mode. Returns null when inReportingCurrency is not set.
 * Throws if a movement has no valuation and no manual price covers its asset.
 */
export function computeLineReportingAmounts(
  entry: JournalEntry,
  options: LedgerExportOptions,
  valuation: MovementValuation | null,
): LineReportingAmount[] | null {
  if (options.inReportingCurrency !== true) return null

  const reportingDecimals = options.reportingDecimals ?? 2
  const reportingAsset = options.reportingAsset!
  const lines = visibleLines(entry, options)
  if (lines.length === 0) return []

  // Build manual price map: asset → { n, d }
  const manualPriceMap = new Map<string, { n: bigint; d: bigint }>()
  if (options.manualPrices !== undefined) {
    for (const mp of options.manualPrices) {
      // Use NATIVE as a dummy asset id since we only care about the raw integer.
      const m = Money.parse(mp.price, NATIVE, reportingDecimals)
      manualPriceMap.set(mp.asset, { n: m.raw, d: 10n ** BigInt(reportingDecimals) })
    }
  }

  if (valuation !== null) {
    // Distribute the valuation total across visible lines by proportion.
    // The denominator must be the movement total (debit total = credit total),
    // not the sum of visible lines (which may be a subset).
    // Compute from the full entry's debit total to get the movement amount.
    const debitTotal = entry.lines.reduce((s, l) => l.side === 'debit' ? s + l.amount.raw : s, 0n)
    const movementTotal = debitTotal > 0n ? debitTotal : lines.reduce((s, l) => s + l.amount.raw, 0n)
    const lineSizes = lines.map((l) => l.amount.raw)

    let reportingTotalRaw: bigint
    if (valuation.reportingAsset === reportingAsset) {
      const diff = reportingDecimals - valuation.value.decimals
      reportingTotalRaw = diff >= 0
        ? valuation.value.raw * 10n ** BigInt(diff)
        : valuation.value.raw / 10n ** BigInt(-diff)
    } else {
      reportingTotalRaw = convertLineRaw(
        movementTotal,
        lines[0]!.amount.decimals,
        valuation.priceNumerator,
        valuation.priceDenominator,
        reportingDecimals,
      )
    }

    const shares = distributeReporting(lineSizes, movementTotal, reportingTotalRaw)
    return lines.map((line, i) => ({
      raw: shares[i]!,
      decimals: reportingDecimals,
      asset: reportingAsset,
      originalStr: line.amount.toString(),
      originalAsset: line.amount.asset,
    }))
  }

  // No stored valuation — use manual prices or identity.
  const result: LineReportingAmount[] = []
  for (const line of lines) {
    const a = line.amount.asset
    if (a === reportingAsset) {
      const diff = reportingDecimals - line.amount.decimals
      const raw = diff >= 0
        ? line.amount.raw * 10n ** BigInt(diff)
        : line.amount.raw / 10n ** BigInt(-diff)
      result.push({ raw, decimals: reportingDecimals, asset: reportingAsset, originalStr: line.amount.toString(), originalAsset: a })
    } else {
      const mp = manualPriceMap.get(a)
      if (mp === undefined) {
        const context = entry.movementId !== null
          ? `movement ${entry.movementId}`
          : `entry ${entry.id} (no movement)`
        throw new Error(
          `No reporting price for asset ${a} on ${context}; ` +
            `pass --price ${a}=<decimal> or run valueMovements() first.`,
        )
      }
      const raw = convertLineRaw(line.amount.raw, line.amount.decimals, mp.n, mp.d, reportingDecimals)
      result.push({ raw, decimals: reportingDecimals, asset: reportingAsset, originalStr: line.amount.toString(), originalAsset: a })
    }
  }
  return result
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
