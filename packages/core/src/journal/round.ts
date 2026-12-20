/**
 * Exact, deterministic precision reduction for a journal export.
 *
 * The rounded form of an entry depends only on the entries with a lower
 * `seq`, whatever their date or entity. Feed a rounder every entry in `seq`
 * order from the start of the journal, and filter what it returns: then a
 * month exported alone and the same month inside a year export are the same.
 *
 * Fractions are carried per account, asset and entity, so each account's
 * exported balance stays within one minor unit of its exact balance. When an
 * entity's lines in an entry balance exactly, its rounded lines balance too;
 * a unit that cannot be placed on one of its lines goes to
 * `equity:rounding`, carrying that entity.
 */
import type { JournalEntry, JournalLine } from '../model/index.js'
import { Money } from '../money/index.js'

export const ROUNDING_ACCOUNT = 'equity:rounding'

interface Balance {
  exact: bigint
  exported: bigint
}

interface Item {
  readonly line: JournalLine
  readonly key: string
  readonly factor: bigint
  readonly index: number
  signed: bigint
}

function rounded(raw: bigint, factor: bigint): bigint {
  const negative = raw < 0n
  const absolute = negative ? -raw : raw
  const units = (absolute + factor / 2n) / factor
  return negative ? -units : units
}

const entityOf = (line: JournalLine): string | null => line.entityId ?? null

/** Carries fractional balances between entries, separately for each account, asset and entity. */
export class JournalRounder {
  private readonly balances = new Map<string, Balance>()

  constructor(readonly decimals: number) {
    if (!Number.isInteger(decimals) || decimals < 0 || decimals > 38) {
      throw new RangeError('Export decimals must be an integer between 0 and 38.')
    }
  }

  /** Round one entry. Call it for every entry, in `seq` order, before any filter. */
  round(entry: JournalEntry): JournalEntry {
    const items: Item[] = []
    for (const [index, line] of entry.lines.entries()) {
      if (this.decimals > line.amount.decimals) {
        throw new RangeError(`Export decimals exceed source precision for ${line.amount.asset}.`)
      }
      const factor = 10n ** BigInt(line.amount.decimals - this.decimals)
      const key = JSON.stringify([line.account, line.amount.asset, entityOf(line)])
      const previous = this.balances.get(key) ?? { exact: 0n, exported: 0n }
      const signed = line.side === 'debit' ? line.amount.raw : -line.amount.raw
      const exact = previous.exact + signed
      const exported = rounded(exact, factor)
      this.balances.set(key, { exact, exported })
      items.push({ line, key, factor, index, signed: exported - previous.exported })
    }

    // Each (asset, entity) whose exact lines balance is brought back into
    // balance on its own. What is left of each asset is balanced together.
    const groups = new Map<string, Item[]>()
    for (const item of items) {
      const group = JSON.stringify([item.line.amount.asset, entityOf(item.line)])
      groups.set(group, [...(groups.get(group) ?? []), item])
    }
    const pools: { asset: JournalLine['amount']['asset']; entity: string | null; items: Item[] }[] = []
    const leftovers = new Map<JournalLine['amount']['asset'], Item[]>()
    for (const group of groups.values()) {
      const first = group[0]!.line
      const exactSum = group.reduce((sum, item) => sum + (item.line.side === 'debit' ? item.line.amount.raw : -item.line.amount.raw), 0n)
      if (exactSum === 0n) {
        pools.push({ asset: first.amount.asset, entity: entityOf(first), items: group })
      } else {
        leftovers.set(first.amount.asset, [...(leftovers.get(first.amount.asset) ?? []), ...group])
      }
    }
    for (const [asset, group] of leftovers) pools.push({ asset, entity: null, items: group })

    const rounding: JournalLine[] = []
    for (const pool of pools) {
      const imbalance = this.balance(pool.items)
      if (imbalance !== 0n) {
        rounding.push({
          account: ROUNDING_ACCOUNT,
          entityId: pool.entity,
          role: 'conversion',
          side: imbalance > 0n ? 'credit' : 'debit',
          amount: Money.fromRaw(imbalance > 0n ? imbalance : -imbalance, pool.asset, this.decimals),
          expectationId: null,
          exceptionId: null,
        })
      }
    }

    const lines: JournalLine[] = []
    for (const item of items) {
      if (item.signed === 0n) continue
      lines.push({
        ...item.line,
        side: item.signed > 0n ? 'debit' : 'credit',
        amount: Money.fromRaw(item.signed > 0n ? item.signed : -item.signed, item.line.amount.asset, this.decimals),
      })
    }
    return { ...entry, lines: [...lines, ...rounding] }
  }

  /**
   * Move whole units between the pool's lines until it sums to zero, keeping
   * each account within one unit of its exact balance. Returns what is left.
   */
  private balance(pool: Item[]): bigint {
    let imbalance = pool.reduce((sum, item) => sum + item.signed, 0n)
    while (imbalance !== 0n) {
      const adjustment = imbalance > 0n ? -1n : 1n
      const candidates = pool.filter((item) => {
        const current = this.balances.get(item.key)!
        const error = current.exact - (current.exported + adjustment) * item.factor
        return error > -item.factor && error < item.factor
      })
      if (candidates.length === 0) break
      candidates.sort((a, b) => {
        const aPreferred = (a.line.side === 'debit' ? 1n : -1n) === adjustment
        const bPreferred = (b.line.side === 'debit' ? 1n : -1n) === adjustment
        if (aPreferred !== bPreferred) return aPreferred ? -1 : 1
        const aBalance = this.balances.get(a.key)!
        const bBalance = this.balances.get(b.key)!
        // Compare remainders in source units scaled to a common factor.
        const aRemainder = (aBalance.exact - aBalance.exported * a.factor) * b.factor
        const bRemainder = (bBalance.exact - bBalance.exported * b.factor) * a.factor
        if (aRemainder !== bRemainder) return adjustment * aRemainder > adjustment * bRemainder ? -1 : 1
        return a.index - b.index
      })
      const chosen = candidates[0]!
      chosen.signed += adjustment
      this.balances.get(chosen.key)!.exported += adjustment
      imbalance += adjustment
    }
    return imbalance
  }
}
