/**
 * Aging report for open expectations and unapplied/unexplained money (Issue #58, #219).
 *
 * All amounts are exact Money, never floats.
 *
 * ## Expectations
 * What is still owed on each open or partially paid expectation, in each asset,
 * grouped by days past `dueAt`. Expectations with no due date go in their own group.
 * Credit expectations (receivables) and debit expectations (payouts) are reported separately.
 *
 * As of a past date:
 * Each expectation's terms (amount, dueAt, status) are reconstructed from the
 * `expectation.amended` and `expectation.cancelled` events that existed at `asOf`.
 * If the event log has been pruned past the point needed to reconstruct state, the
 * function throws `AgingHistoryPrunedError` naming the earliest safe `asOf`.
 *
 * Only expectations and allocations created on or before `asOf` are included.
 *
 * ## Unexplained money
 * The open balance per movement in the `unapplied`, `customer_credit` and `unexplained` roles,
 * grouped by days since the movement, with the exception code that explains why.
 *
 * The report's unexplained totals equal the matching journal balances.
 */
import type { Allocation, Expectation, JournalEntry } from '../model/index.js'
import { expectationFromJson } from '../model/index.js'
import type { ExpectationJson } from '../model/index.js'
import type { AssetId } from '../money/index.js'
import { Money } from '../money/index.js'
import type { Store } from '../store/index.js'

export const DEFAULT_AGING_BUCKETS = [30, 60, 90] as const

/**
 * Thrown when the event log has been pruned past the point needed to
 * reconstruct expectation state for the requested `asOf`.
 *
 * `earliestSafeAsOf` is the earliest date that can be safely requested
 * (one millisecond after the pruned-through event's `createdAt`), or `null`
 * when it cannot be determined precisely.
 */
export class AgingHistoryPrunedError extends Error {
  constructor(
    readonly tenantId: string,
    readonly requestedAsOf: Date,
    readonly prunedThrough: number,
    readonly earliestSafeAsOf: Date | null,
  ) {
    super(
      `aging: event history before seq ${prunedThrough} has been pruned; ` +
        `cannot reconstruct expectation state as of ${requestedAsOf.toISOString()}` +
        (earliestSafeAsOf !== null ? `; earliest safe asOf is ${earliestSafeAsOf.toISOString()}` : ''),
    )
    this.name = 'AgingHistoryPrunedError'
  }
}

export interface AgingBucketSummary {
  readonly bucket: string
  readonly count: number
  readonly total: Money
}

export interface ExpectationAgingItem {
  readonly expectationId: string
  readonly reference: string
  readonly account: string
  readonly direction: 'credit' | 'debit'
  readonly asset: AssetId
  readonly originalAmount: Money
  readonly remainingAmount: Money
  readonly dueAt: Date | null
  readonly daysPastDue: number | null
  readonly bucket: string
}

export interface UnexplainedAgingItem {
  readonly movementId: string
  readonly occurredAt: Date
  readonly account: string
  readonly role: 'unapplied' | 'customer_credit' | 'unexplained'
  readonly asset: AssetId
  readonly amount: Money
  readonly daysSinceMovement: number
  readonly bucket: string
  readonly exceptionCode: string | null
}

export interface AgingReport {
  readonly tenantId: string
  readonly asOf: Date
  readonly buckets: readonly number[]
  /** Receivables (credit expectations). */
  readonly receivables: {
    readonly items: readonly ExpectationAgingItem[]
    readonly byAsset: readonly {
      readonly asset: AssetId
      readonly totalRemaining: Money
      readonly buckets: readonly AgingBucketSummary[]
    }[]
  }
  /** Payables / payouts (debit expectations). */
  readonly payables: {
    readonly items: readonly ExpectationAgingItem[]
    readonly byAsset: readonly {
      readonly asset: AssetId
      readonly totalRemaining: Money
      readonly buckets: readonly AgingBucketSummary[]
    }[]
  }
  /** Unexplained money: unapplied, customer_credit, unexplained. */
  readonly unexplainedMoney: {
    readonly items: readonly UnexplainedAgingItem[]
    readonly byRoleAndAsset: readonly {
      readonly role: 'unapplied' | 'customer_credit' | 'unexplained'
      readonly asset: AssetId
      readonly total: Money
      readonly buckets: readonly AgingBucketSummary[]
    }[]
  }
}

export interface AgingReportOptions {
  readonly store: Store
  readonly tenantId: string
  readonly entityId?: string
  readonly asOf?: Date
  readonly buckets?: readonly number[]
}

const MS_PER_DAY = 24 * 60 * 60 * 1000

export function bucketNameForDays(days: number, buckets: readonly number[]): string {
  if (days <= 0) return 'current'
  let lower = 1
  for (const b of buckets) {
    if (days <= b) {
      return lower === 1 && b === 0 ? 'current' : `${lower}-${b}`
    }
    lower = b + 1
  }
  return `>${buckets[buckets.length - 1]}`
}

/**
 * Reconstruct the state of each expectation as it was at `asOf` by replaying
 * `expectation.amended` and `expectation.cancelled` events up to that date.
 *
 * Returns a map from expectationId → Expectation (with historical terms), or
 * null for expectations that were cancelled at `asOf`.
 *
 * Throws `AgingHistoryPrunedError` when the event log has been pruned past the
 * point needed to reconstruct state for any of the given expectations.
 */
async function reconstructExpectationsAt(
  store: Store,
  tenantId: string,
  expectations: readonly Expectation[],
  asOf: Date,
): Promise<Map<string, Expectation | null>> {
  if (expectations.length === 0) return new Map()

  const expectationIds = new Set(expectations.map((e) => e.id))

  // Check whether the event log has been pruned past what we need.
  // We need events from before the first expectation's createdAt — if the log
  // was pruned past that point we cannot reliably replay.
  const prunedThrough = await store.getEventsPrunedThrough(tenantId)
  let prunedCutoff: Date | null = null

  if (prunedThrough > 0) {
    // Find the earliest expectation we need to reconstruct
    const earliestCreatedAt = expectations.reduce<Date>(
      (min, e) => (e.createdAt < min ? e.createdAt : min),
      expectations[0]!.createdAt,
    )

    // If events before this expectation's creation were pruned we cannot
    // reliably say "it had no amendments before asOf".
    // We check by fetching the first retained event and comparing. The first
    // retained event is the one after the pruned-through sequence.
    const firstRetained = await store.listEvents({ tenantId, afterSeq: prunedThrough, limit: 1 })
    prunedCutoff = firstRetained.length > 0 ? firstRetained[0]!.createdAt : null

    // The report only needs history when it reaches back before the retained
    // log starts; a report at or after that point can be rebuilt from the
    // retained events plus the current records.
    if (prunedCutoff !== null && asOf.getTime() < prunedCutoff.getTime() && prunedCutoff > earliestCreatedAt) {
      // Some amendments before prunedCutoff may be missing.
      throw new AgingHistoryPrunedError(tenantId, asOf, prunedThrough, prunedCutoff)
    }
  }

  // Collect the creation, amendment and cancellation events for these
  // expectations up to asOf. Creation events carry the terms the invoice was
  // recorded with, so a report before the first amendment sees those, not the
  // current record.
  const PAGE = 500
  const amendEvents = new Map<string, Array<{ createdAt: Date; payload: { expectation: ExpectationJson; previous: ExpectationJson } }>>()
  const createdEvents = new Map<string, { createdAt: Date; payload: ExpectationJson }>()
  const cancelledAt = new Map<string, Date>() // expectationId → cancelledAt

  let afterSeq: number | undefined
  for (;;) {
    const page = await store.listEvents({
      tenantId,
      ...(afterSeq !== undefined ? { afterSeq } : {}),
      limit: PAGE,
    })
    for (const ev of page) {
      if (!expectationIds.has(ev.subjectId)) continue
      if (ev.createdAt > asOf) continue

      if (ev.type === 'expectation.created') {
        const data = ev.payload as unknown as { expectation: ExpectationJson }
        const prior = createdEvents.get(ev.subjectId)
        if (prior === undefined || ev.createdAt < prior.createdAt) {
          createdEvents.set(ev.subjectId, { createdAt: ev.createdAt, payload: data.expectation })
        }
      } else if (ev.type === 'expectation.amended') {
        const data = ev.payload as unknown as { expectation: ExpectationJson; previous: ExpectationJson }
        const list = amendEvents.get(ev.subjectId) ?? []
        list.push({ createdAt: ev.createdAt, payload: data })
        amendEvents.set(ev.subjectId, list)
      } else if (ev.type === 'expectation.cancelled') {
        // Record earliest cancellation at or before asOf
        const existing = cancelledAt.get(ev.subjectId)
        if (existing === undefined || ev.createdAt < existing) {
          cancelledAt.set(ev.subjectId, ev.createdAt)
        }
      }
    }
    if (page.length < PAGE) break
    afterSeq = page[page.length - 1]!.seq
  }

  const result = new Map<string, Expectation | null>()

  for (const exp of expectations) {
    // If cancelled at or before asOf, exclude it
    if (cancelledAt.has(exp.id)) {
      result.set(exp.id, null)
      continue
    }

    const amendments = amendEvents.get(exp.id)
    if (amendments !== undefined && amendments.length > 0) {
      // The last amendment at or before asOf carries the state after it,
      // which is the state the invoice carried on that day.
      amendments.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      const lastAmendment = amendments[amendments.length - 1]!
      result.set(exp.id, expectationFromJson(lastAmendment.payload.expectation, tenantId))
      continue
    }

    // No amendment before asOf: the creation event holds the original terms.
    const created = createdEvents.get(exp.id)
    if (created !== undefined) {
      result.set(exp.id, expectationFromJson(created.payload, tenantId))
      continue
    }

    // No creation event either. The current record is only safe when nothing
    // touched it after asOf; otherwise the log was pruned and guessing is
    // exactly what this report must not do.
    if (exp.updatedAt.getTime() <= asOf.getTime()) {
      result.set(exp.id, exp)
      continue
    }
    throw new AgingHistoryPrunedError(tenantId, asOf, prunedThrough, prunedCutoff)
  }

  return result
}

export async function agingReport(options: AgingReportOptions): Promise<AgingReport> {
  const { store, tenantId, entityId } = options
  const asOf = options.asOf ?? new Date()
  const entityAccounts = entityId === undefined
    ? null
    : new Set((await store.listAccountEntities({ tenantId, entityId })).map((assignment) => assignment.account))
  const buckets = [...(options.buckets ?? DEFAULT_AGING_BUCKETS)].sort((a, b) => a - b)

  const PAGE = 500

  // 1. Scan expectations created at or before asOf
  const expectations: Expectation[] = []
  let afterSeqExp: number | undefined
  for (;;) {
    const page: Expectation[] = await store.listExpectations({
      tenantId,
      limit: PAGE,
      ...(afterSeqExp !== undefined ? { afterSeq: afterSeqExp } : {}),
    })
    for (const e of page) {
      if (entityAccounts !== null && !entityAccounts.has(e.account)) continue
      if (e.createdAt <= asOf) expectations.push(e)
    }
    if (page.length < PAGE) break
    afterSeqExp = page[page.length - 1]!.seq
  }

  // 2. Reconstruct historical terms for each expectation at asOf
  const historicalExpectations = await reconstructExpectationsAt(store, tenantId, expectations, asOf)

  // 3. Scan allocations
  const allocationsByExpectation = new Map<string, Allocation[]>()
  for (const exp of expectations) {
    const allocs = await store.listAllocations({ tenantId, expectationId: exp.id })
    allocationsByExpectation.set(
      exp.id,
      allocs.filter((a) => a.createdAt <= asOf),
    )
  }

  const receivableItems: ExpectationAgingItem[] = []
  const payableItems: ExpectationAgingItem[] = []

  for (const exp of expectations) {
    // Use the historically reconstructed version (null = cancelled before asOf)
    const historical = historicalExpectations.get(exp.id)
    if (historical === null || historical === undefined) continue

    // If status at asOf was cancelled (via current status and updatedAt), skip
    if (historical.status === 'cancelled' && historical.updatedAt <= asOf) {
      continue
    }

    const allocs = allocationsByExpectation.get(exp.id) ?? []
    let allocatedRaw = 0n
    for (const a of allocs) allocatedRaw += a.amount.raw
    const remainingRaw = historical.amount.raw - allocatedRaw
    if (remainingRaw <= 0n) continue

    const remainingAmount = Money.fromRaw(remainingRaw, historical.amount.asset, historical.amount.decimals)

    let daysPastDue: number | null = null
    let bName: string
    if (historical.dueAt === null) {
      bName = 'no_due_date'
    } else {
      daysPastDue = Math.floor((asOf.getTime() - historical.dueAt.getTime()) / MS_PER_DAY)
      bName = bucketNameForDays(daysPastDue, buckets)
    }

    const item: ExpectationAgingItem = Object.freeze({
      expectationId: exp.id,
      reference: historical.reference,
      account: historical.account,
      direction: historical.direction,
      asset: historical.amount.asset,
      originalAmount: historical.amount,
      remainingAmount,
      dueAt: historical.dueAt,
      daysPastDue,
      bucket: bName,
    })

    if (historical.direction === 'credit') {
      receivableItems.push(item)
    } else {
      payableItems.push(item)
    }
  }

  // 4. Scan unexplained money from journal entries effective on or before asOf
  let afterSeqJrn: number | undefined
  const entries: JournalEntry[] = []
  for (;;) {
    const page: JournalEntry[] = await store.listJournalEntries({
      tenantId,
      ...(entityId === undefined ? {} : { entityId }),
      limit: PAGE,
      effectiveBefore: new Date(asOf.getTime() + 1),
      ...(afterSeqJrn !== undefined ? { afterSeq: afterSeqJrn } : {}),
    })
    entries.push(...page)
    if (page.length < PAGE) break
    afterSeqJrn = page[page.length - 1]!.seq
  }

  // Group lines by movementId and role (unapplied, customer_credit, unexplained)
  type UnexplainedRole = 'unapplied' | 'customer_credit' | 'unexplained'
  const UNEXPLAINED_ROLES = new Set<string>(['unapplied', 'customer_credit', 'unexplained'])

  interface MovementRoleSlot {
    movementId: string
    role: UnexplainedRole
    asset: AssetId
    decimals: number
    netRaw: bigint
    exceptionId: string | null
  }

  const movementSlots = new Map<string, MovementRoleSlot>()

  for (const entry of entries) {
    if (entry.movementId === null) continue
    for (const line of entry.lines) {
      if (entityId !== undefined && line.entityId !== entityId) continue
      if (!UNEXPLAINED_ROLES.has(line.role)) continue
      const role = line.role as UnexplainedRole
      const key = `${entry.movementId}:${role}:${line.amount.asset}`
      let slot = movementSlots.get(key)
      if (slot === undefined) {
        slot = {
          movementId: entry.movementId,
          role,
          asset: line.amount.asset,
          decimals: line.amount.decimals,
          netRaw: 0n,
          exceptionId: null,
        }
        movementSlots.set(key, slot)
      }
      if (line.exceptionId !== null) slot.exceptionId = line.exceptionId

      // unapplied & customer_credit are credit-normal: credits add, debits subtract
      // unexplained is suspense asset (debit-normal): debits add, credits subtract
      const sign = role === 'unexplained' ? (line.side === 'debit' ? 1n : -1n) : line.side === 'credit' ? 1n : -1n
      slot.netRaw += sign * line.amount.raw
    }
  }

  const unexplainedItems: UnexplainedAgingItem[] = []
  for (const slot of movementSlots.values()) {
    if (slot.netRaw <= 0n) continue
    const movement = await store.getMovement(tenantId, slot.movementId)
    if (movement === null) continue

    const diffMs = asOf.getTime() - movement.occurredAt.getTime()
    const daysSince = Math.max(0, Math.floor(diffMs / MS_PER_DAY))
    const bucket = bucketNameForDays(daysSince, buckets)

    let exceptionCode: string | null = null
    if (slot.exceptionId !== null) {
      const x = await store.getException(tenantId, slot.exceptionId)
      if (x) exceptionCode = x.code
    }
    if (exceptionCode === null) {
      const openExceptions = await store.listExceptions({ tenantId, movementId: movement.id })
      if (openExceptions.length > 0) exceptionCode = openExceptions[0]!.code
    }

    unexplainedItems.push(
      Object.freeze({
        movementId: slot.movementId,
        occurredAt: movement.occurredAt,
        account: movement.account,
        role: slot.role,
        asset: slot.asset,
        amount: Money.fromRaw(slot.netRaw, slot.asset, slot.decimals),
        daysSinceMovement: daysSince,
        bucket,
        exceptionCode,
      }),
    )
  }

  // Summarize helpers
  function summarizeExpectations(items: readonly ExpectationAgingItem[]) {
    const assets = [...new Set(items.map((i) => i.asset))]
    return assets.map((asset) => {
      const forAsset = items.filter((i) => i.asset === asset)
      const decimals = forAsset[0]!.originalAmount.decimals
      let totalRaw = 0n
      for (const i of forAsset) totalRaw += i.remainingAmount.raw
      const totalRemaining = Money.fromRaw(totalRaw, asset, decimals)

      // Bucket summaries
      const bucketOrder = ['current', ...buckets.map((b, idx) => (idx === 0 ? `1-${b}` : `${buckets[idx - 1]! + 1}-${b}`)), `>${buckets[buckets.length - 1]}`, 'no_due_date']
      const bucketMap = new Map<string, { count: number; raw: bigint }>()
      for (const b of bucketOrder) bucketMap.set(b, { count: 0, raw: 0n })

      for (const i of forAsset) {
        const cur = bucketMap.get(i.bucket) ?? { count: 0, raw: 0n }
        cur.count++
        cur.raw += i.remainingAmount.raw
        bucketMap.set(i.bucket, cur)
      }

      const summaries: AgingBucketSummary[] = []
      for (const [b, data] of bucketMap) {
        if (data.count > 0 || bucketOrder.includes(b)) {
          summaries.push({
            bucket: b,
            count: data.count,
            total: Money.fromRaw(data.raw, asset, decimals),
          })
        }
      }

      return Object.freeze({
        asset,
        totalRemaining,
        buckets: Object.freeze(summaries),
      })
    })
  }

  function summarizeUnexplained(items: readonly UnexplainedAgingItem[]) {
    const pairs = [...new Set(items.map((i) => `${i.role}|${i.asset}`))]
    return pairs.map((pair) => {
      const [role, asset] = pair.split('|') as [UnexplainedRole, AssetId]
      const forGroup = items.filter((i) => i.role === role && i.asset === asset)
      const decimals = forGroup[0]!.amount.decimals
      let totalRaw = 0n
      for (const i of forGroup) totalRaw += i.amount.raw
      const total = Money.fromRaw(totalRaw, asset, decimals)

      const bucketOrder = ['current', ...buckets.map((b, idx) => (idx === 0 ? `1-${b}` : `${buckets[idx - 1]! + 1}-${b}`)), `>${buckets[buckets.length - 1]}`]
      const bucketMap = new Map<string, { count: number; raw: bigint }>()
      for (const b of bucketOrder) bucketMap.set(b, { count: 0, raw: 0n })

      for (const i of forGroup) {
        const cur = bucketMap.get(i.bucket) ?? { count: 0, raw: 0n }
        cur.count++
        cur.raw += i.amount.raw
        bucketMap.set(i.bucket, cur)
      }

      const summaries: AgingBucketSummary[] = []
      for (const [b, data] of bucketMap) {
        summaries.push({
          bucket: b,
          count: data.count,
          total: Money.fromRaw(data.raw, asset, decimals),
        })
      }

      return Object.freeze({
        role,
        asset,
        total,
        buckets: Object.freeze(summaries),
      })
    })
  }

  return {
    tenantId,
    asOf,
    buckets: Object.freeze(buckets),
    receivables: Object.freeze({
      items: Object.freeze(receivableItems),
      byAsset: Object.freeze(summarizeExpectations(receivableItems)),
    }),
    payables: Object.freeze({
      items: Object.freeze(payableItems),
      byAsset: Object.freeze(summarizeExpectations(payableItems)),
    }),
    unexplainedMoney: Object.freeze({
      items: Object.freeze(unexplainedItems),
      byRoleAndAsset: Object.freeze(summarizeUnexplained(unexplainedItems)),
    }),
  }
}
