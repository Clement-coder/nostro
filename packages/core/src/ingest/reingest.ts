/** Compare or backfill one source/account over an inclusive ledger range. */
import type { Json, Movement, NewMovement } from '../model/index.js'
import type { Store, StoreTx } from '../store/index.js'
import type { MovementSource } from './source.js'

export interface ReingestOptions {
  readonly store: Store
  readonly source: MovementSource
  readonly tenantId: string
  readonly account: string
  readonly from: number
  readonly to: number
  readonly apply?: boolean
  readonly batchSize?: number
  readonly signal?: AbortSignal
}

export interface ReingestFieldDifference {
  readonly field: string
  readonly recorded: Json
  readonly horizon: Json
}

export type ReingestOutcome =
  | { readonly outcome: 'same'; readonly externalId: string; readonly ledger: number; readonly movementId: string; readonly source: string }
  | { readonly outcome: 'missing'; readonly externalId: string; readonly ledger: number; readonly movement: Json; readonly source: string }
  | { readonly outcome: 'different'; readonly externalId: string; readonly ledger: number; readonly movementId: string; readonly differences: readonly ReingestFieldDifference[]; readonly source: string }
  | { readonly outcome: 'extra'; readonly externalId: string; readonly ledger: number; readonly movementId: string; readonly movement: Json; readonly source: string }

export interface ReingestNotChecked {
  readonly from: number
  readonly to: number
  readonly reason: 'before_horizon_window' | 'after_horizon_latest'
}

export interface ReingestReport {
  readonly account: string
  readonly network: string
  readonly source: string
  readonly from: number
  readonly to: number
  readonly applied: boolean
  readonly outcomes: readonly ReingestOutcome[]
  readonly notChecked: readonly ReingestNotChecked[]
  /** Reading position only. It is never written to the sync cursor. */
  readonly cursor: string | null
  /** Ledger to use as `from` when resuming an interrupted range; overlaps are safe. */
  readonly nextFrom: number | null
  readonly aborted: boolean
}

export async function reingest(options: ReingestOptions): Promise<ReingestReport> {
  const { store, source, tenantId, account, from, to, signal } = options
  if (!Number.isSafeInteger(from) || from < 1 || !Number.isSafeInteger(to) || to < from) {
    throw new RangeError('from and to must be positive safe ledger numbers, with to >= from')
  }
  const limit = options.batchSize ?? 200
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new RangeError('batchSize must be between 1 and 200')

  const window = await source.historyWindow?.() ?? { elderLedger: from, latestLedger: to }
  const checkedFrom = Math.max(from, window.elderLedger)
  const checkedTo = Math.min(to, window.latestLedger)
  const notChecked: ReingestNotChecked[] = []
  if (from < window.elderLedger) notChecked.push({ from, to: Math.min(to, window.elderLedger - 1), reason: 'before_horizon_window' })
  if (to > window.latestLedger) notChecked.push({ from: Math.max(from, window.latestLedger + 1), to, reason: 'after_horizon_latest' })

  const storedRows = await store.listMovements({ tenantId, account })
  const storedByIdentity = new Map(storedRows
    .filter((m) => m.network === source.network && m.source === source.name)
    .map((m) => [m.externalId, m] as const))
  const horizonByIdentity = new Map<string, NewMovement>()
  const outcomes: ReingestOutcome[] = []
  let cursor: string | null = checkedFrom > checkedTo ? null : checkedFrom === 1 ? '0' : cursorAfterLedger(checkedFrom - 1)
  let aborted = false

  while (checkedFrom <= checkedTo && cursor !== null) {
    if (signalAborted(signal)) { aborted = true; break }
    const previousCursor = cursor
    const pulled = await source.pull({ tenantId, account, cursor, limit })
    const batch = pulled.movements.filter((m) => m.ledger >= checkedFrom && m.ledger <= checkedTo)
    for (const incoming of batch) {
      if (incoming.tenantId !== tenantId || incoming.account !== account || incoming.network !== source.network || incoming.source !== source.name) {
        throw new Error(`Source ${source.name} returned movement ${incoming.externalId} outside the requested account or network.`)
      }
      horizonByIdentity.set(incoming.externalId, incoming)
    }
    if (options.apply === true && batch.length > 0) {
      await applyBatch(store, tenantId, account, source.name, batch)
    }
    cursor = pulled.cursor
    if (signalAborted(signal)) { aborted = true; break }
    const pageLedger = cursorLedger(cursor)
    if (pulled.caughtUp || (pageLedger !== null && pageLedger > checkedTo) || cursor === null || cursor === previousCursor) break
  }

  // Compare in Horizon order, then report stored-only rows within the retained window.
  for (const incoming of horizonByIdentity.values()) {
    const existing = storedByIdentity.get(incoming.externalId)
    if (existing === undefined) {
      outcomes.push({ outcome: 'missing', externalId: incoming.externalId, ledger: incoming.ledger, movement: movementFacts(incoming), source: source.name })
    } else {
      const differences = factDifferences(existing, incoming)
      if (differences.length === 0) outcomes.push({ outcome: 'same', externalId: incoming.externalId, ledger: incoming.ledger, movementId: existing.id, source: source.name })
      else outcomes.push({ outcome: 'different', externalId: incoming.externalId, ledger: incoming.ledger, movementId: existing.id, differences, source: source.name })
    }
  }
  for (const existing of storedByIdentity.values()) {
    if (existing.ledger >= checkedFrom && existing.ledger <= checkedTo && !horizonByIdentity.has(existing.externalId)) {
      outcomes.push({ outcome: 'extra', externalId: existing.externalId, ledger: existing.ledger, movementId: existing.id, movement: movementFacts(existing), source: source.name })
    }
  }
  const nextFrom = aborted
    ? Math.max(from, cursorLedger(cursor) ?? from)
    : to < Number.MAX_SAFE_INTEGER ? to + 1 : null
  return { account, network: source.network, source: source.name, from, to, applied: options.apply === true, outcomes, notChecked, cursor, nextFrom, aborted }
}

async function applyBatch(
  store: Store,
  tenantId: string,
  account: string,
  source: string,
  batch: readonly NewMovement[],
): Promise<void> {
  await store.transaction(async (tx) => {
    const inserted = await tx.insertMovements(batch)
    for (const conflict of inserted.conflicts) {
      await openDifferenceException(tx, tenantId, account, source, conflict.existing, conflict.incoming)
    }
  })
}

async function openDifferenceException(
  tx: StoreTx,
  tenantId: string,
  account: string,
  source: string,
  recorded: Movement,
  horizon: NewMovement,
): Promise<void> {
  const evidence: Json = { recorded: movementFacts(recorded), horizon: movementFacts(horizon) }
  const existing = await tx.listExceptions({ tenantId, movementId: recorded.id, code: 'SOURCE_GAP_DETECTED' })
  if (existing.some((e) => stableJson(e.evidence) === stableJson(evidence))) return
  await tx.openException({
    tenantId,
    code: 'SOURCE_GAP_DETECTED',
    movementId: recorded.id,
    account,
    detail: `${source} reingest found different facts for ${recorded.externalId}; the recorded movement was left unchanged.`,
    evidence,
  })
}

function movementFacts(m: Movement | NewMovement): Json {
  return {
    account: m.account, direction: m.direction, kind: m.kind, amount: m.amount.toString(), asset: m.amount.asset,
    counterparty: m.counterparty ?? null, muxedId: m.muxedId == null ? null : m.muxedId.toString(),
    memo: m.memo == null ? null : { type: m.memo.type, value: String(m.memo.value) }, ledger: m.ledger,
    txHash: m.txHash ?? null, operationId: m.operationId ?? null, occurredAt: m.occurredAt.toISOString(), enrichment: m.enrichment ?? 'complete',
  }
}

function factDifferences(a: Movement, b: NewMovement): ReingestFieldDifference[] {
  const left = movementFacts(a) as Record<string, Json>
  const right = movementFacts(b) as Record<string, Json>
  return Object.keys(left).flatMap((field) => JSON.stringify(left[field]) === JSON.stringify(right[field])
    ? [] : [{ field, recorded: left[field]!, horizon: right[field]! }])
}

function cursorLedger(cursor: string | null): number | null {
  if (cursor === null) return null
  const token = cursor.split('-', 1)[0]!
  if (!/^\d+$/.test(token)) return null
  try { return Number(BigInt(token) >> 32n) } catch { return null }
}

function cursorAfterLedger(ledger: number): string {
  return ((BigInt(ledger) << 32n) | 0xffffffffn).toString()
}

function signalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

function stableJson(value: Json): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const object = value as { readonly [key: string]: Json }
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${stableJson(object[key]!)}`).join(',')}}`
  }
  return JSON.stringify(value)
}
