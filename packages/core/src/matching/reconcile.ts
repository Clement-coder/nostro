/**
 * Reconcile pending movements against expectations.
 *
 * `reconcile()` is the step after `sync()`: it takes movements still marked
 * `pending`, decides each with the pure engine, and records the outcome:
 * an allocation, an exception for a person, or an explicit ignore. Every
 * movement it touches leaves `pending` with a disposition that satisfies
 * invariant I1 (the store refuses one that does not).
 *
 * The journal is posted in the same transaction as each decision, so the
 * books never lag the decisions (see `postMovement`).
 *
 * Each movement is handled in its own transaction, and the movement is
 * re-read there with a locking read, so two reconcilers running at once skip
 * what the other has done instead of colliding. Bounded like `sync()`: call
 * it again for the next batch.
 *
 * Candidates are the account's open and part-paid expectations in the same
 * direction, plus any expectation (whatever its status, except cancelled)
 * whose muxed id the movement carries in its address or its memo id, and any
 * expectation whose normalised reference or requested text memo equals the
 * movement's normalised text memo. The last two find settled invoices too, so
 * a second payment is caught as DUPLICATE_PAYMENT whether the payer used the
 * muxed address or quoted the reference again. Settled candidates have nothing
 * owing, which the engine already refuses; no engine change is needed.
 */
import { recogniseRefund } from './refunds.js'
import type { PostOptions } from '../journal/index.js'
import { postMovement } from '../journal/index.js'
import type { Direction, ExceptionCode, Expectation, Movement } from '../model/index.js'
import { Money } from '../money/index.js'
import type { Store, StoreTx } from '../store/index.js'
import { ConstraintError } from '../store/index.js'
import type { DecideOptions } from './engine.js'
import { decide } from './engine.js'
import { snapshotDecision } from './decisions.js'
import type { Candidate } from './types.js'
import { normalizeReference } from './reference.js'
import { isPoolAsset } from '../money/index.js'

export interface ReconcileOptions extends DecideOptions, PostOptions {
  readonly store: Store
  readonly tenantId: string
  /** Pending movements to take per call. Default 100. */
  readonly limit?: number
}

export interface ReconcileReport {
  /** Movements this call decided. */
  readonly processed: number
  /** Fully allocated. */
  readonly allocated: number
  /** Allocated, with an overpayment exception for the rest. */
  readonly partial: number
  /** Exceptions raised, by code. */
  readonly exceptions: Readonly<Partial<Record<ExceptionCode, number>>>
  readonly ignored: number
  /** Journal entries posted for the movements decided. */
  readonly journalEntries: number
  /** Already handled by another reconciler by the time this one got to it. */
  readonly skipped: number
  readonly errors: readonly { readonly movementId: string; readonly error: Error }[]
}

const EXPECTATION_EVENTS = new Set([
  'expectation.created',
  'expectation.amended',
  'expectation.partially_paid',
  'expectation.settled',
  'expectation.cancelled',
])

const RETRYABLE_ALLOCATION_CONSTRAINTS = new Set([
  'allocation_over_expectation',
  'allocation_expectation_cancelled',
  'expectation_not_open',
])

function remainingOf(expectation: Expectation, allocatedRaw: bigint | undefined): Money {
  const paid = allocatedRaw ?? 0n
  const left = expectation.amount.raw - paid
  return Money.fromRaw(left < 0n ? 0n : left, expectation.amount.asset, expectation.amount.decimals)
}

/**
 * Per-reconcile() view of open and partially paid expectations, keyed by
 * (account, direction). Synced at the start of each movement's transaction via
 * the event log so only expectations that changed are reloaded.
 */
class ExpectationCache {
  private readonly buckets = new Map<string, Map<string, Candidate>>()
  private readonly loaded = new Set<string>()
  private lastEventSeq: number | null = null

  constructor(private readonly tenantId: string) {}

  invalidate(): void {
    this.buckets.clear()
    this.loaded.clear()
    this.lastEventSeq = null
  }

  async sync(tx: StoreTx): Promise<void> {
    if (this.lastEventSeq === null) {
      this.lastEventSeq = await tx.getLatestEventSeq(this.tenantId)
      return
    }
    if (this.loaded.size === 0) {
      this.lastEventSeq = await tx.getLatestEventSeq(this.tenantId)
      return
    }
    const prunedThrough = await tx.getEventsPrunedThrough(this.tenantId)
    if (this.lastEventSeq < prunedThrough) {
      this.buckets.clear()
      this.loaded.clear()
      this.lastEventSeq = await tx.getLatestEventSeq(this.tenantId)
      return
    }
    const changedIds = new Set<string>()
    for (;;) {
      const events = await tx.listEvents({ tenantId: this.tenantId, afterSeq: this.lastEventSeq, limit: 500 })
      for (const ev of events) {
        this.lastEventSeq = ev.seq
        if (EXPECTATION_EVENTS.has(ev.type)) {
          changedIds.add(ev.subjectId)
        }
      }
      if (events.length < 500) break
    }
    if (changedIds.size === 0) return

    const ids = [...changedIds]
    const reloaded = await tx.listExpectations({ tenantId: this.tenantId, ids })
    const sums = reloaded.length === 0 ? new Map<string, bigint>() : await tx.sumAllocations({ tenantId: this.tenantId, expectationIds: reloaded.map((e) => e.id) })
    const byId = new Map(reloaded.map((e) => [e.id, e]))

    for (const id of ids) {
      for (const bucket of this.buckets.values()) {
        bucket.delete(id)
      }
      const exp = byId.get(id)
      if (exp !== undefined && (exp.status === 'open' || exp.status === 'partially_paid')) {
        const key = `${exp.account}\0${exp.direction}`
        if (this.loaded.has(key)) {
          let bucket = this.buckets.get(key)
          if (!bucket) {
            bucket = new Map()
            this.buckets.set(key, bucket)
          }
          bucket.set(exp.id, { expectation: exp, remaining: remainingOf(exp, sums.get(exp.id)) })
        }
      }
    }
  }

  async openFor(tx: StoreTx, account: string, direction: Direction): Promise<Map<string, Candidate>> {
    const key = `${account}\0${direction}`
    if (!this.loaded.has(key)) {
      const exps = await tx.listExpectations({
        tenantId: this.tenantId,
        account,
        direction,
        status: ['open', 'partially_paid'],
      })
      const sums = exps.length === 0
        ? new Map<string, bigint>()
        : await tx.sumAllocations({ tenantId: this.tenantId, expectationIds: exps.map((e) => e.id) })
      const bucket = new Map<string, Candidate>()
      for (const e of exps) {
        bucket.set(e.id, { expectation: e, remaining: remainingOf(e, sums.get(e.id)) })
      }
      this.buckets.set(key, bucket)
      this.loaded.add(key)
    }
    return this.buckets.get(key)!
  }
}

async function candidatesFor(tx: StoreTx, movement: Movement, cache?: ExpectationCache): Promise<Candidate[]> {
  const { tenantId, account, direction } = movement
  const candidatesById = new Map<string, Candidate>()
  const extraById = new Map<string, Expectation>()

  if (cache !== undefined) {
    const open = await cache.openFor(tx, account, direction)
    for (const [id, c] of open) candidatesById.set(id, c)
  } else {
    const open = await tx.listExpectations({ tenantId, account, direction, status: ['open', 'partially_paid'] })
    for (const e of open) extraById.set(e.id, e)
  }

  const addExtra = (list: readonly Expectation[]) => {
    for (const e of list) {
      // A muxed id only means something on its own base account.
      if (e.status !== 'cancelled' && e.account === account && e.direction === direction && !candidatesById.has(e.id)) {
        extraById.set(e.id, e)
      }
    }
  }
  if (movement.muxedId !== null) addExtra(await tx.listExpectations({ tenantId, muxedId: movement.muxedId }))
  if (movement.memo?.type === 'id') addExtra(await tx.listExpectations({ tenantId, muxedId: movement.memo.value }))
  if (movement.memo?.type === 'text') {
    const normalized = normalizeReference(movement.memo.value)
    if (normalized !== '') addExtra(await tx.getExpectationsByNormalizedReference(tenantId, normalized))
  }

  if (extraById.size > 0) {
    const sums = await tx.sumAllocations({ tenantId, expectationIds: [...extraById.keys()] })
    for (const e of extraById.values()) {
      candidatesById.set(e.id, { expectation: e, remaining: remainingOf(e, sums.get(e.id)) })
    }
  }
  return [...candidatesById.values()]
}

type Outcome = 'allocated' | 'partial' | 'ignored' | 'skipped' | ExceptionCode

const INTERNAL_TRANSFER_REASON = 'internal transfer between watched accounts'
const POOL_REASON = 'liquidity pool'

/**
 * A pool deposit, withdrawal or revocation (issue #174): when any movement of
 * the operation is in pool shares, every movement of it is ignored with the
 * reason `liquidity pool` and posted against the conversion role. None of them
 * reaches matching or opens an exception. Returns the ids it decided, or null.
 */
async function recognisePoolOperation(
  tx: StoreTx,
  movement: Movement,
  options: ReconcileOptions,
): Promise<{ ids: string[]; posted: number } | null> {
  const tenantId = movement.tenantId
  const group = movement.operationId === null
    ? [movement]
    : (await tx.listMovements({ tenantId, account: movement.account })).filter(
        (m) => m.network === movement.network && m.operationId === movement.operationId,
      )
  if (!group.some((m) => isPoolAsset(m.amount.asset))) return null
  const ids: string[] = []
  let posted = 0
  for (const m of group) {
    if (m.disposition !== 'pending') continue
    await tx.setDisposition(tenantId, m.id, 'ignored', POOL_REASON)
    ids.push(m.id)
    if ((await postMovement(tx, tenantId, m.id, options)) !== null) posted++
  }
  return { ids, posted }
}

async function recogniseInternalTransfer(
  tx: StoreTx,
  movement: Movement,
  options: ReconcileOptions,
  cache?: ExpectationCache,
): Promise<number | null> {
  if (movement.txHash === null || movement.kind !== 'transfer') return null
  const tenantId = movement.tenantId
  if ((await candidatesFor(tx, movement, cache)).length > 0) return null
  if ((await tx.listAllocations({ tenantId, movementId: movement.id })).length > 0) return null
  if ((await tx.listInternalTransferLinks({ tenantId, movementIds: [movement.id] })).length > 0) return null
  const partners = (await tx.listMovements({ tenantId, txHash: movement.txHash })).filter(
    (m) =>
      m.id !== movement.id &&
      m.kind === 'transfer' &&
      (m.disposition === 'pending' || m.disposition === 'ignored' || m.disposition === 'exception') &&
      m.network === movement.network &&
      m.account === movement.counterparty &&
      m.counterparty === movement.account &&
      m.direction !== movement.direction &&
      m.amount.asset === movement.amount.asset &&
      m.amount.decimals === movement.amount.decimals &&
      m.amount.equals(movement.amount),
  )
  if (partners.length !== 1) return null
  const partner = partners[0]!
  if ((await candidatesFor(tx, partner, cache)).length > 0) return null
  if ((await tx.listAllocations({ tenantId, movementId: partner.id })).length > 0) return null
  if ((await tx.listInternalTransferLinks({ tenantId, movementIds: [partner.id] })).length > 0) return null

  await tx.linkInternalTransfer({
    tenantId,
    network: movement.network,
    txHash: movement.txHash,
    movementIds: [movement.id, partner.id],
    sameEntity: movement.entityId === partner.entityId,
  })
  await tx.setDisposition(tenantId, movement.id, 'ignored', INTERNAL_TRANSFER_REASON)
  await tx.setDisposition(tenantId, partner.id, 'ignored', INTERNAL_TRANSFER_REASON)
  for (const id of [movement.id, partner.id]) {
    const open = (await tx.listExceptions({ tenantId, movementId: id })).filter((e) => e.status === 'open')
    for (const exception of open) {
      await tx.resolveException(tenantId, exception.id, { status: 'dismissed', note: INTERNAL_TRANSFER_REASON })
    }
  }
  let posted = 0
  if ((await postMovement(tx, tenantId, movement.id, options)) !== null) posted++
  if ((await postMovement(tx, tenantId, partner.id, options)) !== null) posted++
  return posted
}

async function reconcileOne(
  tx: StoreTx,
  tenantId: string,
  id: string,
  options: ReconcileOptions,
  cache?: ExpectationCache,
): Promise<{ outcome: Outcome; posted: number; group?: readonly string[] }> {
  await cache?.sync(tx)
  const movement = await tx.getMovement(tenantId, id)
  if (movement === null || movement.disposition !== 'pending') return { outcome: 'skipped', posted: 0 }
  const pool = await recognisePoolOperation(tx, movement, options)
  if (pool !== null) return { outcome: 'ignored', posted: pool.posted, group: pool.ids }
  const internal = await recogniseInternalTransfer(tx, movement, options, cache)
  if (internal !== null) return { outcome: 'ignored', posted: internal }

  let extraPostings = 0
  const outcome = await decideOne(tx, tenantId, id, options, () => {
    extraPostings++
  }, cache)
  if (outcome === 'skipped') return { outcome, posted: 0 }
  return { outcome, posted: extraPostings + Number((await postMovement(tx, tenantId, id, options)) !== null) }
}

async function decideOne(
  tx: StoreTx,
  tenantId: string,
  id: string,
  options: ReconcileOptions,
  onPost: () => void = () => {},
  cache?: ExpectationCache,
): Promise<Outcome> {
  const movement = await tx.getMovement(tenantId, id)
  if (movement === null || movement.disposition !== 'pending') return 'skipped'

  if (movement.direction === 'debit' && movement.kind === 'transfer' && movement.memo?.type === 'return') {
    return recogniseRefund(
      tx,
      movement,
      options,
      async (creditId) => {
        await decideOne(tx, tenantId, creditId, options, onPost, cache)
        if (await postMovement(tx, tenantId, creditId, options)) onPost()
      },
      onPost,
    )
  }

  const candidates = await candidatesFor(tx, movement, cache)
  const decision = decide(movement, candidates, options)
  const decidedAt = new Date()
  const snapshot = snapshotDecision(movement, candidates, decision, options, decidedAt)
  await tx.recordDecision({ tenantId, movementId: id, decidedAt, snapshot })
  switch (decision.outcome) {
    case 'ignore':
      await tx.setDisposition(tenantId, id, 'ignored', decision.reason)
      return 'ignored'
    case 'exception':
      await tx.openException({
        tenantId,
        code: decision.code,
        movementId: id,
        expectationId: decision.expectationId,
        account: movement.account,
        amount: decision.amount,
        detail: decision.detail,
        evidence: decision.evidence,
      })
      await tx.setDisposition(tenantId, id, 'exception')
      return decision.code
    case 'allocate': {
      return allocateDecision(tx, movement, decision, snapshot)
    }
  }
}

export async function reconcile(options: ReconcileOptions): Promise<ReconcileReport> {
  const { store, tenantId } = options
  const pending = await store.listMovements({ tenantId, disposition: 'pending', limit: options.limit ?? 100 })
  const counts = { allocated: 0, partial: 0, ignored: 0, skipped: 0 }
  let journalEntries = 0
  const exceptions: Partial<Record<ExceptionCode, number>> = {}
  const errors: { movementId: string; error: Error }[] = []
  const handledByGroup = new Set<string>()

  const cache = new ExpectationCache(tenantId)

  for (const { id } of pending) {
    if (handledByGroup.has(id)) continue
    try {
      let result: { outcome: Outcome; posted: number; group?: readonly string[] }
      try {
        result = await store.transaction((tx) => reconcileOne(tx, tenantId, id, options, cache))
      } catch (err) {
        if (err instanceof ConstraintError && RETRYABLE_ALLOCATION_CONSTRAINTS.has(err.constraint)) {
          cache.invalidate()
          result = await store.transaction((tx) => reconcileOne(tx, tenantId, id, options, cache))
        } else {
          throw err
        }
      }
      journalEntries += result.posted
      if (result.group !== undefined) {
        // A pool operation decides its other movements too; count each once.
        for (const other of result.group) if (other !== id) handledByGroup.add(other)
        counts.ignored += result.group.filter((other) => other !== id).length
      }
      if (result.outcome in counts) counts[result.outcome as keyof typeof counts] += 1
      else exceptions[result.outcome as ExceptionCode] = (exceptions[result.outcome as ExceptionCode] ?? 0) + 1
    } catch (err) {
      errors.push({ movementId: id, error: err instanceof Error ? err : new Error(String(err)) })
    }
  }

  return {
    processed: pending.length - counts.skipped - errors.length,
    ...counts,
    journalEntries,
    exceptions,
    errors,
  }
}

async function allocateDecision(
  tx: StoreTx, movement: Movement, decision: Extract<ReturnType<typeof decide>, { outcome: 'allocate' }>,
  snapshot: ReturnType<typeof snapshotDecision>,
): Promise<'allocated' | 'partial'> {
  const { tenantId, id } = movement
  const allocations = decision.allocations ?? [{ expectationId: decision.expectationId, amount: decision.amount }]
  for (const a of allocations) {
    await tx.allocate({
      tenantId,
      movementId: id,
      expectationId: a.expectationId,
      amount: a.amount,
      strategy: decision.strategy,
      score: decision.score,
      decision: snapshot,
    })
  }
  if (decision.residual === null) {
    await tx.setDisposition(tenantId, id, 'allocated')
    return 'allocated'
  }
  await tx.openException({
    tenantId,
    code: 'OVERPAYMENT',
    movementId: id,
    expectationId: allocations[allocations.length - 1]?.expectationId ?? decision.expectationId,
    account: movement.account,
    amount: decision.residual,
    detail:
      `Paid ${movement.amount.toString()}; allocated ${allocations.map((a) => a.amount.toString()).join(' + ')}; ` +
      `${decision.residual.toString()} is left over.`,
    evidence: decision.evidence,
  })
  await tx.setDisposition(tenantId, id, 'partial')
  return 'partial'
}

const retryable = new Set<ExceptionCode>([
  'UNMATCHED_NO_CANDIDATE', 'UNEXPECTED_CREDIT', 'UNEXPECTED_DEBIT', 'MEMO_MISSING', 'AMBIGUOUS_MATCH',
])

/** Revisit only unallocated exceptions explained by a new or amended invoice. */
export async function rematch(options: ReconcileOptions & { all?: boolean }) {
  const { store, tenantId, limit = 100 } = options
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('limit must be positive')
  const key = { tenantId, network: 'nostro', source: 'rematch', account: 'invoices' }
  const { position, latest, pruned } = await store.rematchWindow(key)
  const report = { scanned: 0, allocated: 0, partial: 0 }
  if (!options.all && position !== null && position >= latest) return report

  // A private cursor never pins webhook retention. Recover a pruned gap with a full pass.
  const full = options.all || (position !== null && position < pruned)
  const changed = new Set<string>()
  if (!full && position !== null) {
    let seq = position
    while (seq < latest) {
      const events = await store.listEvents({ tenantId, afterSeq: seq, limit })
      if (!events.length) break
      for (const event of events) {
        seq = event.seq
        if (seq <= latest && (event.type === 'expectation.created' || event.type === 'expectation.amended')) {
          changed.add(event.subjectId)
        }
      }
    }
  }
  let afterSeq = 0
  while (full || changed.size) {
    const page = await store.listExceptions({ tenantId, status: 'open', afterSeq, limit })
    for (const x of page) {
      afterSeq = x.seq
      const id = x.movementId
      if (!id || !retryable.has(x.code)) continue
      report.scanned++
      const outcome = await store.transaction(async tx => {
        const m = await tx.getMovement(tenantId, id)
        if (!m || m.disposition !== 'exception') return
        if ((await tx.listAllocations({ tenantId, movementId: id })).length) return
        const open = await tx.listExceptions({ tenantId, movementId: id, status: 'open' })
        if (open.length !== 1 || open[0]!.id !== x.id) return
        const candidates = await candidatesFor(tx, m)
        const decision = decide(m, candidates, options)
        if (decision.outcome !== 'allocate' || !decision.identifier) return
        if (!full && !changed.has(decision.expectationId)) return
        const decidedAt = new Date()
        const snapshot = snapshotDecision(m, candidates, decision, options, decidedAt)
        await tx.recordDecision({ tenantId, movementId: id, decidedAt, snapshot })
        await tx.resolveException(tenantId, x.id, { status: 'resolved', note: 'Rematched by ' + decision.strategy })
        const result = await allocateDecision(tx, m, decision, snapshot)
        await postMovement(tx, tenantId, id, options)
        return result
      })
      if (outcome) report[outcome]++
    }
    if (page.length < limit) break
  }
  // Advance only after the complete pass. A retry sees already settled movements as ineligible.
  await store.transaction(async tx => {
    const current = await tx.getCursor(key)
    if (current === null || Number(current) < latest) await tx.setCursor(key, String(latest))
  })
  return report
}
