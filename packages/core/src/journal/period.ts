import { ValidationError, assertStorableText } from '../model/index.js'
import { ConstraintError } from '../store/index.js'
import type { Store } from '../store/index.js'

export interface ClosePeriodOptions {
  readonly store: Store
  readonly tenantId: string
  /** Inclusive upper bound; entries effective at this instant are closed. */
  readonly through: Date
  readonly note?: string
  /**
   * Why open blockers were accepted. When the pre-close check finds blockers
   * and this is absent, the close writes nothing and fails with
   * `journal_period_has_blockers`. When present, the reason and the blocker
   * counts are recorded with the close.
   */
  readonly acceptOpen?: string
}

export interface ReopenPeriodOptions {
  readonly store: Store
  readonly tenantId: string
  readonly reason: string
}

export interface CheckPeriodOptions {
  readonly store: Store
  readonly tenantId: string
  /** The inclusive close-through instant the check is run for. */
  readonly through: Date
}

/** How many ids of each kind the report names; the counts are always exact. */
const REPORTED_IDS = 20

/** Movements still awaiting a decision, ids first (capped) then exact count. */
export interface PeriodCheckPending {
  readonly count: number
  readonly ids: readonly string[]
}

/** Exceptions still open over money the period covers. */
export interface PeriodCheckExceptions {
  readonly count: number
  readonly ids: readonly string[]
}

/** A watched account whose sync state does not cover the period being closed. */
export interface PeriodCheckSyncLag {
  readonly account: string
  /** Why the account is behind: never synced, stale, or not caught up. */
  readonly reason: 'never_synced' | 'last_success_before' | 'not_caught_up'
}

/** Watched accounts whose ingestion does not cover the period. */
export interface PeriodCheckSync {
  readonly count: number
  readonly accounts: readonly PeriodCheckSyncLag[]
}

/** Decided movements with no journal entry, so the books miss money they hold. */
export interface PeriodCheckUnposted {
  readonly count: number
  readonly ids: readonly string[]
}

/** Money sitting in an account a business may legitimately leave open. */
export interface PeriodCheckOpenMoney {
  readonly role: 'unapplied' | 'unexplained'
  readonly asset: string
  readonly amount: string
}

export interface PeriodCheckReport {
  readonly tenantId: string
  readonly through: Date
  /** True when nothing blocks the close. */
  readonly ok: boolean
  readonly pendingMovements: PeriodCheckPending
  readonly openExceptions: PeriodCheckExceptions
  readonly syncBehind: PeriodCheckSync
  readonly unpostedMovements: PeriodCheckUnposted
  readonly openMoney: readonly PeriodCheckOpenMoney[]
}

const emptyPending: PeriodCheckPending = { count: 0, ids: [] }
const emptyExceptions: PeriodCheckExceptions = { count: 0, ids: [] }
const emptySync: PeriodCheckSync = { count: 0, accounts: [] }
const emptyUnposted: PeriodCheckUnposted = { count: 0, ids: [] }

function assertTenantId(tenantId: string): void {
  if (typeof tenantId !== 'string' || tenantId.trim() === '') {
    throw new ValidationError('tenantId', 'must be a non-empty string')
  }
  assertStorableText('tenantId', tenantId)
}

export async function closePeriod(options: ClosePeriodOptions): Promise<void> {
  const { store, tenantId, through } = options
  assertTenantId(tenantId)
  if (!(through instanceof Date) || Number.isNaN(through.getTime())) {
    throw new ValidationError('through', 'must be a valid date')
  }
  if (options.note !== undefined) {
    if (typeof options.note !== 'string' || options.note.trim() === '') {
      throw new ValidationError('note', 'must be a non-empty string when provided')
    }
    assertStorableText('note', options.note)
  }
  if (options.acceptOpen !== undefined) {
    if (typeof options.acceptOpen !== 'string' || options.acceptOpen.trim() === '') {
      throw new ValidationError('acceptOpen', 'must be a non-empty string when provided')
    }
    assertStorableText('acceptOpen', options.acceptOpen)
  }
  await store.transaction(async (tx) => {
    // A close at or before the active one is refused before anything else:
    // reopening (which demands a reason) is the audited way back, whatever
    // blockers happen to also be present.
    const current = await tx.lockJournalPeriod(tenantId)
    if (current !== null && through.getTime() <= current.through.getTime()) {
      throw new ConstraintError(
        'journal_period_backwards',
        `tenant ${tenantId} is already closed through ${current.through.toISOString()}; ` +
          `a close at ${through.toISOString()} would reopen later dates with no reason. Use reopen, which requires one.`,
      )
    }
    const report = await periodCheck(tx, tenantId, through)
    if (!report.ok && options.acceptOpen === undefined) {
      throw new ConstraintError(
        'journal_period_has_blockers',
        blockerMessage(report) + ' Close with --accept-open <reason> to record why these were accepted.',
      )
    }
    await tx.closeJournalPeriod(
      tenantId,
      through,
      options.note ?? null,
      options.acceptOpen ?? null,
      blockerCounts(report),
    )
  })
}

export async function reopenPeriod(options: ReopenPeriodOptions): Promise<void> {
  const { store, tenantId, reason } = options
  assertTenantId(tenantId)
  if (typeof reason !== 'string' || reason.trim() === '') {
    throw new ValidationError('reason', 'must be a non-empty string')
  }
  assertStorableText('reason', reason)
  await store.transaction((tx) => tx.reopenJournalPeriod(tenantId, reason))
}

/**
 * Run the pre-close check alone, in its own transaction under the period lock.
 * Exit-code semantics belong to callers; this reports and never writes.
 */
export async function checkPeriod(options: CheckPeriodOptions): Promise<PeriodCheckReport> {
  const { store, tenantId, through } = options
  assertTenantId(tenantId)
  if (!(through instanceof Date) || Number.isNaN(through.getTime())) {
    throw new ValidationError('through', 'must be a valid date')
  }
  return store.transaction((tx) => periodCheck(tx, tenantId, through))
}

/** The blocker counts recorded with an accepted close. */
export function blockerCounts(report: PeriodCheckReport): Readonly<Record<string, number>> {
  return {
    pendingMovements: report.pendingMovements.count,
    openExceptions: report.openExceptions.count,
    syncBehindAccounts: report.syncBehind.count,
    unpostedMovements: report.unpostedMovements.count,
  }
}

/** One line per blocker, for CLI output and error messages. */
export function blockerMessage(report: PeriodCheckReport): string {
  const parts: string[] = []
  if (report.pendingMovements.count > 0) parts.push(`${report.pendingMovements.count} pending movement(s)`)
  if (report.openExceptions.count > 0) parts.push(`${report.openExceptions.count} open exception(s)`)
  if (report.syncBehind.count > 0) parts.push(`${report.syncBehind.count} watched account(s) not synced through the close`)
  if (report.unpostedMovements.count > 0) parts.push(`${report.unpostedMovements.count} decided movement(s) with no journal entry`)
  return `Cannot close through ${report.through.toISOString()}: ${parts.join('; ')}.`
}

type CheckStore = Parameters<Parameters<Store['transaction']>[0]>[0]

/**
 * The check itself, already inside a transaction holding the period lock, so
 * a close that follows sees the same state it checked.
 */
async function periodCheck(tx: CheckStore, tenantId: string, through: Date): Promise<PeriodCheckReport> {
  // Holding the lock keeps a concurrent posting or sync from slipping between
  // the check and the close that follows it.
  await tx.lockJournalPeriod(tenantId)

  // --- Pending movements within the period -------------------------------
  let pendingIds: string[] = []
  let pendingAfter: number | undefined
  for (;;) {
    const page = await tx.listMovements({
      tenantId,
      disposition: 'pending',
      limit: 500,
      ...(pendingAfter === undefined ? {} : { afterSeq: pendingAfter }),
    })
    for (const m of page) {
      if (m.occurredAt.getTime() <= through.getTime()) pendingIds.push(m.id)
    }
    if (page.length < 500) break
    pendingAfter = page[page.length - 1]!.seq
  }

  // --- Open exceptions over the period's money ---------------------------
  let exceptionIds: string[] = []
  let exceptionAfter: number | undefined
  for (;;) {
    const page = await tx.listExceptions({
      tenantId,
      status: 'open',
      limit: 500,
      ...(exceptionAfter === undefined ? {} : { afterSeq: exceptionAfter }),
    })
    for (const e of page) {
      const movementCovered =
        e.movementId !== null &&
        (await coversMovement(tx, tenantId, e.movementId, through))
      const openedCovered = e.openedAt.getTime() <= through.getTime()
      if (movementCovered || openedCovered) exceptionIds.push(e.id)
    }
    if (page.length < 500) break
    exceptionAfter = page[page.length - 1]!.seq
  }

  // --- Watched accounts whose sync does not cover the period --------------
  const watched = await tx.listWatchedAccounts(tenantId)
  const syncRows = await tx.listSyncState(tenantId)
  const syncByAccount = new Map<string, typeof syncRows>()
  for (const row of syncRows) {
    syncByAccount.set(row.account, [...(syncByAccount.get(row.account) ?? []), row])
  }
  const lags: PeriodCheckSyncLag[] = []
  for (const w of watched) {
    if (w.tenantId !== tenantId) continue
    const rows = syncByAccount.get(w.account) ?? []
    if (rows.length === 0) {
      lags.push({ account: w.account, reason: 'never_synced' })
      continue
    }
    const latestSuccess = rows.reduce<Date | null>(
      (latest, row) => (row.lastSuccessAt !== null && (latest === null || row.lastSuccessAt > latest) ? row.lastSuccessAt : latest),
      null,
    )
    if (latestSuccess === null || latestSuccess.getTime() < through.getTime()) {
      lags.push({ account: w.account, reason: latestSuccess === null ? 'never_synced' : 'last_success_before' })
      continue
    }
    if (!rows.some((row) => row.caughtUp)) {
      lags.push({ account: w.account, reason: 'not_caught_up' })
    }
  }
  lags.sort((a, b) => (a.account < b.account ? -1 : a.account > b.account ? 1 : 0))

  // --- Decided movements with no journal entry ---------------------------
  const postedMovementIds = new Set<string>()
  let journalAfter: number | undefined
  for (;;) {
    const page = await tx.listJournalEntries({
      tenantId,
      limit: 500,
      ...(journalAfter === undefined ? {} : { afterSeq: journalAfter }),
    })
    for (const entry of page) {
      if (entry.movementId !== null) postedMovementIds.add(entry.movementId)
    }
    if (page.length < 500) break
    journalAfter = page[page.length - 1]!.seq
  }
  let unpostedIds: string[] = []
  let movementAfter: number | undefined
  for (;;) {
    const page = await tx.listMovements({
      tenantId,
      limit: 500,
      ...(movementAfter === undefined ? {} : { afterSeq: movementAfter }),
    })
    for (const m of page) {
      if (m.disposition === 'pending') continue
      if (m.occurredAt.getTime() > through.getTime()) continue
      if (!postedMovementIds.has(m.id)) unpostedIds.push(m.id)
    }
    if (page.length < 500) break
    movementAfter = page[page.length - 1]!.seq
  }

  // --- Money in unapplied and unexplained accounts (warning) --------------
  const until = new Date(through.getTime() + 1)
  const openMoney = new Map<string, PeriodCheckOpenMoney & { raw: bigint; decimals: number }>()
  let moneyAfter: number | undefined
  for (;;) {
    const page = await tx.listJournalEntries({
      tenantId,
      limit: 500,
      effectiveBefore: until,
      ...(moneyAfter === undefined ? {} : { afterSeq: moneyAfter }),
    })
    for (const entry of page) {
      for (const line of entry.lines) {
        if (line.role !== 'unapplied' && line.role !== 'unexplained') continue
        const key = `${line.role}\u0000${line.amount.asset}`
        const prior = openMoney.get(key)
        if (prior === undefined) {
          openMoney.set(key, { role: line.role, asset: line.amount.asset, amount: '', raw: line.amount.raw, decimals: line.amount.decimals })
        } else {
          openMoney.set(key, { ...prior, raw: prior.raw + line.amount.raw })
        }
      }
    }
    if (page.length < 500) break
    moneyAfter = page[page.length - 1]!.seq
  }
  const openMoneyList = [...openMoney.values()]
    .map(({ role, asset, raw, decimals }) => ({ role, asset, amount: decimalString(raw, decimals) }))
    .sort((a, b) => (a.asset < b.asset ? -1 : a.asset > b.asset ? 1 : a.role < b.role ? -1 : 1))

  const pending = { count: pendingIds.length, ids: pendingIds.slice(0, REPORTED_IDS) }
  const exceptions = { count: exceptionIds.length, ids: exceptionIds.slice(0, REPORTED_IDS) }
  const sync = { count: lags.length, accounts: lags.slice(0, REPORTED_IDS) }
  const unposted = { count: unpostedIds.length, ids: unpostedIds.slice(0, REPORTED_IDS) }

  return {
    tenantId,
    through,
    ok: pending.count === 0 && exceptions.count === 0 && sync.count === 0 && unposted.count === 0,
    pendingMovements: pending.count === 0 ? emptyPending : pending,
    openExceptions: exceptions.count === 0 ? emptyExceptions : exceptions,
    syncBehind: sync.count === 0 ? emptySync : sync,
    unpostedMovements: unposted.count === 0 ? emptyUnposted : unposted,
    openMoney: openMoneyList,
  }
}

/** True when the movement's own occurrence puts it inside the period. */
async function coversMovement(tx: CheckStore, tenantId: string, movementId: string, through: Date): Promise<boolean> {
  const movement = await tx.getMovement(tenantId, movementId)
  return movement !== null && movement.occurredAt.getTime() <= through.getTime()
}

/** Exact decimal text for a raw amount at a scale, without floats. */
function decimalString(raw: bigint, decimals: number): string {
  const digits = raw.toString().padStart(decimals + 1, '0')
  const whole = digits.slice(0, digits.length - decimals)
  const fraction = digits.slice(digits.length - decimals)
  return decimals === 0 ? whole : `${whole}.${fraction}`
}
