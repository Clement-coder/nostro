/**
 * A `Store` on SQLite, for single-node deployments and local development.
 *
 * Every rule comes from `nostro`'s shared store rules. Concurrency is simple
 * by construction: transactions in this process run one at a time, and each
 * begins with `BEGIN IMMEDIATE`, which takes SQLite's write lock up front, so
 * transactions from other processes wait their turn too. That makes every
 * transaction serializable, which satisfies the contract's locking rules
 * (including the cursor read) without row locks.
 *
 * Reads outside a transaction go through a second, read-only connection. In
 * WAL mode it sees only committed data, which is why the store needs a file
 * rather than `:memory:` (use `MemoryStore` for that).
 */
import { randomUUID } from 'node:crypto'
import Database from 'better-sqlite3'
import { EventHistoryPrunedError } from '@nostro-labs/nostro'
import type {
  ExportBatch,
  NewExportBatch,
  AccountOpening,
  AccountOpeningQuery,
  ApiKeyRow,
  ApiWriteAuditEntry,
  ApiWriteQuery,
  ApiWriteRow,
  NewApiKeyRow,
  NewApiWriteRow,
  SyncStateRow,
  WatchedAccountRow,
  Allocation,
  AllocationQuery,
  SumAllocationsQuery,
  AccountEntity,
  AccountEntityQuery,
  CursorKey,
  DecisionQuery,
  DecisionRecord,
  DecisionSnapshot,
  NewSchedule,
  Schedule,
  ScheduleQuery,
  Entity,
  EntityQuery,
  DeliveryAttempt,
  DeliveryAttemptQuery,
  Disposition,
  Direction,
  EventQuery,
  ExceptionQuery,
  ExceptionRecord,
  Expectation,
  ExpectationChanges,
  ExpectationQuery,
  InsertMovementsResult,
  InternalTransferLink,
  InternalTransferQuery,
  JournalEntry,
  JournalPeriod,
  JournalPeriodAction,
  JournalQuery,
  Json,
  Memo,
  MigratableStore,
  Movement,
  MovementConflict,
  MovementQuery,
  NewAccountEntity,
  NewAccountOpening,
  NewAllocation,
  NewDecisionSnapshot,
  NewEntity,
  NewInternalTransferLink,
  NewException,
  NewExpectation,
  NewJournalEntry,
  NewMovement,
  NewDeliveryAttempt,
  NewOutboxEvent,
  OutboxEvent,
  Rewind,
  RewindInput,
  RewindQuery,
  PruneEventsResult,
  RefundLink,
  RefundQuery,
  Resolution,
  SchemaVersion,
  StoreReader,
  StoreTx,
  AssetId,
  MovementValuation,
  NewMovementValuation,
  SourceRecord,
  MovementSourceRecord,
  OpeningBalance,
  ValuationQuery,
  RemoveTenantInput,
  TenantAdminStore,
  TenantRemovalRecord,
  TenantSummary,
} from '@nostro-labs/nostro'
import {
  TENANT_DELETE_ORDER,
  assertNoRemovalBlockers,
  validateRemoveTenantInput,
} from '@nostro-labs/nostro'
import {
  refundParts,
  refundCoverage,
  refundLinkFromRow,
  postAccrual,
  ConstraintError,
  Money,
  NotFoundError,
  TransactionClosedError,
  ValidationError,
  assertValidNewAccountEntity,
  assertValidNewAccountOpening,
  assertValidNewAllocation,
  assertValidNewEntity,
  assertValidNewInternalTransferLink,
  assertValidNewException,
  assertValidNewExpectation,
  assertValidNewJournalEntry,
  assertValidNewMovement,
  DELIVERY_ATTEMPT_LIMIT,
  DELIVERY_ATTEMPT_TTL_MS,
  eventCursorKey,
  amendExpectationRecord,
  checkAllocation,
  allocationReversed, reversalInputs,
  checkCancel,
  closeExpiry,
  checkCursorValue,
  checkDisposition,
  checkJournalEntry,
  checkJournalPeriodClose,
  checkJournalPeriodReopen,
  checkResolution,
  exceptionChanged,
  issueMuxedId,
  expectationAmended,
  expectationChanged,
  expectationCreated,
  expectationReferenceKeys,
  journalPosted,
  movementDecided,
  movementRecorded,
  parseAsset,
  sameFacts,
  SchemaCheckResult,
  SchemaChecksumError,
  SchemaManifest,
  SchemaTableManifest,
  SchemaVersionError,
  compareSchemaManifest,
  verifyLoadedMovements,
  eventSeqMapper,
  isOutboxCursor,
  oldestFirst,
} from '@nostro-labs/nostro'
import type { DumpRecord, LoadableStore } from '@nostro-labs/nostro'
import { MIGRATIONS, MIGRATION_CHECKSUMS, isAcceptedMigrationChecksum } from './schema.js'

export interface SqliteStoreOptions {
  /** Path to the database file. Created if missing. */
  readonly filename: string
  /** How long to wait for another process's write lock, in ms. Default 5000. */
  readonly busyTimeoutMs?: number
  /** Id generator. Defaults to `crypto.randomUUID()`. */
  readonly ids?: () => string
  /** Clock for `createdAt` and friends. Defaults to `new Date()`. */
  readonly now?: () => Date
}

type Row = Record<string, unknown>

/**
 * Prepared statements, per connection. Compiling the same SQL on every call
 * was a sixth of the time spent reconciling a large backlog.
 */
const statements = new WeakMap<Database.Database, Map<string, Database.Statement>>()

function statement(db: Database.Database, sql: string): Database.Statement {
  let cache = statements.get(db)
  if (cache === undefined) {
    cache = new Map()
    statements.set(db, cache)
  }
  let stmt = cache.get(sql)
  if (stmt === undefined) {
    stmt = db.prepare(sql)
    cache.set(sql, stmt)
  }
  return stmt
}
type Param = string | number | bigint | Buffer | null

interface SumState {
  net: bigint
}

type AggregateStep = (total: SumState, next: SumState) => void

const SIGNED_SUM = 'nostro_signed_sum'
const CASH_SUM = 'nostro_cash_sum'

const addSigned = (state: SumState, side: unknown, amount: unknown): void => {
  const raw = BigInt(amount as string)
  state.net += side === 'debit' ? raw : -raw
}

export function registerJournalFunctions(db: Database.Database): void {
  db.aggregate(SIGNED_SUM, {
    deterministic: true,
    start: (): SumState => ({ net: 0n }),
    step: addSigned as unknown as AggregateStep,
    result: (state: SumState): string => state.net.toString(),
  })
  db.aggregate(CASH_SUM, {
    deterministic: true,
    start: (): SumState => ({ net: 0n }),
    step: ((state: SumState, role: unknown, side: unknown, amount: unknown): void => {
      if (role === 'cash' || role === 'issued') addSigned(state, side, amount)
    }) as unknown as AggregateStep,
    result: (state: SumState): string => state.net.toString(),
  })
  db.aggregate('nostro_raw_sum', {
    deterministic: true,
    start: (): SumState => ({ net: 0n }),
    step: ((state: SumState, amount: unknown): void => {
      state.net += BigInt(amount as string)
    }) as unknown as AggregateStep,
    result: (state: SumState): string => state.net.toString(),
  })
  // The append-only delete triggers ask these whether a prune or a tenant removal is under way.
  // Any other connection that opens the file is doing neither, so it answers no and the triggers
  // refuse the delete. SqliteStore replaces both with its own on its connections.
  db.function('nostro_event_prune_allowed', () => 0)
  db.function('nostro_tenant_removal_allowed', (_tenantId: unknown) => 0)
}

const money = (amount: unknown, asset: unknown, decimals: unknown): Money =>
  Money.fromRaw(BigInt(amount as string), parseAsset(asset as string), decimals as number)
const date = (ms: unknown): Date | null => (ms === null ? null : new Date(ms as number))
const ms = (d: Date | null | undefined): number | null => (d == null ? null : d.getTime())

function memoColumns(memo: Memo | null | undefined): [string | null, string | null, Buffer | null] {
  if (memo == null) return [null, null, null]
  if (memo.type === 'text') return ['text', null, Buffer.from(memo.value, 'utf8')]
  return [memo.type, String(memo.value), null]
}

/** One index row per normalised reference/memo key, for the text-memo lookup. */
function referenceIndexRows(id: string, tenantId: string, reference: string, memo: Memo | null): [string, string, string][] {
  return expectationReferenceKeys(reference, memo).map((normalized) => [tenantId, normalized, id])
}

function memoOf(r: Row): Memo | null {
  switch (r.memo_type) {
    case null:
      return null
    case 'text':
      return Object.freeze({ type: 'text', value: ((r.memo_text as Buffer | null) ?? Buffer.alloc(0)).toString('utf8') })
    case 'id':
      return Object.freeze({ type: 'id', value: BigInt(r.memo_value as string) })
    default:
      return Object.freeze({ type: r.memo_type as 'hash' | 'return', value: r.memo_value as string })
  }
}

const toMovement = (r: Row): Movement =>
  Object.freeze({
    id: r.id as string,
    tenantId: r.tenant_id as string,
    seq: r.seq as number,
    network: r.network as string,
    source: r.source as string,
    externalId: r.external_id as string,
    revision: r.revision as number,
    account: r.account as string,
    entityId: (r.entity_id as string | null) ?? null,
    direction: r.direction as Movement['direction'],
    kind: r.kind as Movement['kind'],
    amount: money(r.amount, r.asset, r.decimals),
    counterparty: r.counterparty as string | null,
    muxedId: r.muxed_id === null ? null : BigInt(r.muxed_id as string),
    memo: memoOf(r),
    ledger: r.ledger as number,
    txHash: r.tx_hash as string | null,
    operationId: r.operation_id as string | null,
    occurredAt: date(r.occurred_at)!,
    enrichment: r.enrichment as Movement['enrichment'],
    disposition: r.disposition as Movement['disposition'],
    ignoredReason: r.ignored_reason as string | null,
    createdAt: date(r.created_at)!,
  })

interface StoredOpeningBalance {
  readonly raw: string
  readonly asset: string
  readonly decimals: number
  readonly lastModifiedLedger: number | null
}

const storedOpeningBalance = (b: OpeningBalance): StoredOpeningBalance => ({
  ...b.amount.toJSON(),
  lastModifiedLedger: b.lastModifiedLedger,
})

const toAccountOpening = (r: Row): AccountOpening => {
  const balances = JSON.parse(r.balances_json as string) as StoredOpeningBalance[]
  return Object.freeze({
    id: r.id as string,
    tenantId: r.tenant_id as string,
    network: r.network as string,
    account: r.account as string,
    ledger: r.ledger as number,
    occurredAt: new Date(r.occurred_at as number),
    balances: Object.freeze(balances.map((b) => Object.freeze({
      amount: Money.fromRaw(BigInt(b.raw), parseAsset(b.asset), b.decimals),
      lastModifiedLedger: b.lastModifiedLedger,
    }))),
    note: r.note as string | null,
    createdAt: new Date(r.created_at as number),
  })
}

const toEntity = (r: Row): Entity =>
  Object.freeze({
    id: r.id as string,
    tenantId: r.tenant_id as string,
    name: r.name as string,
    createdAt: date(r.created_at)!,
  })

const toAccountEntity = (r: Row): AccountEntity =>
  Object.freeze({
    tenantId: r.tenant_id as string,
    network: r.network as string,
    account: r.account as string,
    entityId: r.entity_id as string,
    createdAt: date(r.created_at)!,
  })

const toInternalTransferLink = (r: Row): InternalTransferLink =>
  Object.freeze({
    id: r.id as string,
    tenantId: r.tenant_id as string,
    network: r.network as string,
    txHash: r.tx_hash as string,
    movementIds: Object.freeze([r.movement_a as string, r.movement_b as string]) as readonly [string, string],
    sameEntity: (r.same_entity as number) === 1,
    createdAt: date(r.created_at)!,
  })

const toExpectation = (r: Row): Expectation =>
  Object.freeze({
    id: r.id as string,
    tenantId: r.tenant_id as string,
    seq: r.seq as number,
    reference: r.reference as string,
    account: r.account as string,
    direction: r.direction as Expectation['direction'],
    amount: money(r.amount, r.asset, r.decimals),
    muxedId: r.muxed_id === null ? null : BigInt(r.muxed_id as string),
    memo: memoOf(r),
    payers: Object.freeze(JSON.parse(r.payers as string) as string[]),
    dueAt: date(r.due_at),
    expiresAt: date(r.expires_at),
    status: r.status as Expectation['status'],
    cancelReason: r.cancel_reason as string | null,
    scheduleId: r.schedule_id as string | null,
    schedulePeriod: r.schedule_period as string | null,
    metadata: Object.freeze(JSON.parse(r.metadata as string) as Record<string, string>),
    fingerprintSuffix: r.fingerprint_suffix == null ? null : BigInt(r.fingerprint_suffix as string),
    createdAt: date(r.created_at)!,
    updatedAt: date(r.updated_at)!,
  })

const toAllocation = (r: Row): Allocation =>
  Object.freeze({
    id: r.id as string,
    tenantId: r.tenant_id as string,
    movementId: r.movement_id as string,
    expectationId: r.expectation_id as string,
    amount: money(r.amount, r.asset, r.decimals),
    ...(r.reversed_at == null ? {} : { reversedAt: date(r.reversed_at), reversalReason: r.reversal_reason as string }),
    strategy: r.strategy as string,
    score: r.score as number | null,
    decision: r.decision == null ? null : (JSON.parse(r.decision as string) as DecisionSnapshot),
    createdAt: date(r.created_at)!,
  })

const toDecisionRecord = (r: Row): DecisionRecord =>
  Object.freeze({
    tenantId: r.tenant_id as string,
    movementId: r.movement_id as string,
    seq: r.seq as number,
    decidedAt: new Date(r.decided_at as number),
    snapshot: JSON.parse(r.snapshot as string) as DecisionSnapshot,
  })

const toSchedule = (r: Row): Schedule =>
  Object.freeze({
    id: r.id as string,
    tenantId: r.tenant_id as string,
    dueAfterDays: r.due_after_days as number,
    expiresAfterDays: r.expires_after_days as number | null,
    generatedThrough: date(r.generated_through),
    referencePattern: r.reference_pattern as string,
    account: r.account as string,
    direction: r.direction as Direction,
    amount: money(r.amount, r.asset, r.decimals),
    memo: memoOf(r),
    payers: Object.freeze(JSON.parse(r.payers as string) as string[]),
    cadence: JSON.parse(r.cadence as string),
    startAt: date(r.start_at)!,
    endAt: date(r.end_at),
    endedAt: date(r.ended_at),
    createdAt: date(r.created_at)!,
    updatedAt: date(r.updated_at)!,
  })

const toException = (r: Row): ExceptionRecord =>
  Object.freeze({
    id: r.id as string,
    tenantId: r.tenant_id as string,
    seq: r.seq as number,
    code: r.code as ExceptionRecord['code'],
    status: r.status as ExceptionRecord['status'],
    movementId: r.movement_id as string | null,
    expectationId: r.expectation_id as string | null,
    account: r.account as string | null,
    amount: r.amount === null ? null : money(r.amount, r.asset, r.decimals),
    detail: r.detail as string,
    evidence: JSON.parse(r.evidence as string) as Json,
    openedAt: date(r.opened_at)!,
    resolvedAt: date(r.resolved_at),
    resolutionNote: r.resolution_note as string | null,
  })

const toEvent = (r: Row): OutboxEvent =>
  Object.freeze({
    id: r.id as string,
    tenantId: r.tenant_id as string,
    seq: r.seq as number,
    type: r.type as OutboxEvent['type'],
    subjectId: r.subject_id as string,
    payload: JSON.parse(r.payload as string) as Json,
    createdAt: date(r.created_at)!,
  })

const toDeliveryAttempt = (r: Row): DeliveryAttempt =>
  Object.freeze({
    id: r.id as string,
    seq: r.seq as number,
    tenantId: r.tenant_id as string,
    consumer: r.consumer as string,
    eventId: r.event_id as string,
    eventSeq: r.event_seq as number,
    at: date(r.attempt_at)!,
    httpStatus: r.http_status as number | null,
    error: r.error as string | null,
    durationMs: r.duration_ms as number,
    outcome: r.outcome as DeliveryAttempt['outcome'],
  })

const toRewind = (r: Row): Rewind =>
  Object.freeze({
    id: r.id as string,
    seq: r.seq as number,
    tenantId: r.tenant_id as string,
    consumer: r.consumer as string,
    fromSeq: r.from_seq as number,
    toSeq: r.to_seq as number,
    actor: r.actor as string,
    at: date(r.at)!,
  })

const toJournalEntry = (r: Row, lines: readonly Row[]): JournalEntry =>
  Object.freeze({
    id: r.id as string,
    tenantId: r.tenant_id as string,
    seq: r.seq as number,
    movementId: r.movement_id as string | null,
    postingNo: r.posting_no as number | null,
    kind: r.kind as JournalEntry['kind'],
    effectiveAt: date(r.effective_at)!,
    postedAt: date(r.posted_at)!,
    description: r.description as string,
    lines: Object.freeze(
      lines.map((l) =>
        Object.freeze({
          account: l.account as string,
          entityId: (l.entity_id as string | null) ?? null,
          role: l.role as JournalEntry['lines'][number]['role'],
          side: l.side as JournalEntry['lines'][number]['side'],
          amount: money(l.amount, l.asset, l.decimals),
          expectationId: l.expectation_id as string | null,
          exceptionId: l.exception_id as string | null,
        }),
      ),
    ),
  })

/** Builds `WHERE` clauses with positional parameters. */
class Where {
  readonly params: Param[] = []
  private readonly clauses: string[] = []

  add(sql: string, ...values: (Param | undefined)[]): this {
    if (values.every((value) => value !== undefined)) {
      this.params.push(...(values as Param[]))
      this.clauses.push(sql)
    }
    return this
  }

  raw(sql: string): this { this.clauses.push(sql); return this }

  in(column: string, values: readonly string[] | undefined): this {
    if (values !== undefined) {
      this.params.push(...values)
      this.clauses.push(values.length === 0 ? '0' : `${column} IN (${values.map(() => '?').join(', ')})`)
    }
    return this
  }

  limit(n: number | undefined): string {
    if (n === undefined) return ''
    this.params.push(n)
    return ' LIMIT ?'
  }

  toString(): string {
    return this.clauses.length === 0 ? '' : ` WHERE ${this.clauses.join(' AND ')}`
  }
}

const toApiKey = (row: Row): ApiKeyRow => ({
  id: row.id as string,
  tenantId: row.tenant_id as string,
  label: row.label as string,
  digest: row.digest as string,
  scopes: JSON.parse(row.scopes as string) as string[],
  createdAt: new Date(row.created_at as number),
  revokedAt: row.revoked_at === null ? null : new Date(row.revoked_at as number),
  lastUsedAt: row.last_used_at === null ? null : new Date(row.last_used_at as number),
})

const toWatched = (row: Row): WatchedAccountRow => ({
  tenantId: row.tenant_id as string,
  account: row.account as string,
  source: row.source as 'config' | 'api',
  addedAt: new Date(row.added_at as number),
})

const toSyncState = (row: Row): SyncStateRow => ({
  tenantId: row.tenant_id as string,
  network: row.network as string,
  source: row.source as string,
  account: row.account as string,
  cursor: row.cursor as string | null,
  lastAttemptAt: new Date(row.last_attempt_at as number),
  lastSuccessAt: row.last_success_at === null ? null : new Date(row.last_success_at as number),
  caughtUp: row.caught_up === 1,
  lastError: row.last_error as string | null,
  lastErrorAt: row.last_error_at === null ? null : new Date(row.last_error_at as number),
})

/** One row of the append-only period history, with parsed blocker counts. */
const periodActionFromRow = (row: Row): JournalPeriodAction => ({
  tenantId: row.tenant_id as string,
  action: row.action as 'close' | 'reopen',
  through: row.closed_through === null ? null : new Date(row.closed_through as number),
  note: row.note as string | null,
  reason: row.reason as string | null,
  acceptedOpen: row.accepted_open as string | null,
  blockerCounts: parseBlockerCounts(row.blocker_counts),
  at: new Date(row.created_at as number),
})

/** Blocker counts are stored as a JSON object of non-negative integers. */
function parseBlockerCounts(raw: unknown): Readonly<Record<string, number>> {
  if (typeof raw !== 'string' || raw.trim() === '') return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const out: Record<string, number> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isInteger(value) && value >= 0) out[key] = value
    }
    return out
  } catch {
    return {}
  }
}

class SqliteReader implements StoreReader {
  constructor(private readonly connection: () => Database.Database) {}

  protected all(sql: string, params: readonly Param[] = []): Row[] {
    return statement(this.connection(), sql).all(...params) as Row[]
  }

  protected one(sql: string, params: readonly Param[] = []): Row | undefined {
    return statement(this.connection(), sql).get(...params) as Row | undefined
  }

  async getMovement(tenantId: string, id: string): Promise<Movement | null> {
    const row = this.one('SELECT * FROM movements WHERE tenant_id = ? AND id = ?', [tenantId, id])
    return row === undefined ? null : toMovement(row)
  }

  async listMovementSourceRecords(tenantId: string, movementId: string): Promise<SourceRecord[]> {
    return this.all(`SELECT sr.* FROM source_records sr JOIN movement_source_records msr ON msr.source_record_id=sr.id
      JOIN movements m ON m.id=msr.movement_id WHERE m.tenant_id=? AND m.id=? ORDER BY sr.id`, [tenantId, movementId])
      .map((r) => ({ tenantId: String(r.tenant_id), network: String(r.network), kind: r.kind as SourceRecord['kind'],
        id: String(r.horizon_id), digest: String(r.digest), json: JSON.parse(String(r.json)) as Json,
        firstSeenAt: new Date(Number(r.first_seen_at)) }))
  }

  async listMovements(q: MovementQuery): Promise<Movement[]> {
    const desc = q.order === 'desc'
    const w = new Where()
      .add('tenant_id = ?', q.tenantId)
      .in('id', q.ids)
      .add('disposition = ?', q.disposition)
      .add('account = ?', q.account)
      .add('entity_id = ?', q.entityId)
      .add('tx_hash = ?', q.txHash)
      .add('counterparty = ?', q.counterparty)
      .add('kind = ?', q.kind)
      .add('asset = ?', q.asset)
      .add('direction = ?', q.direction)
      .add('ledger >= ?', q.fromLedger)
      .add('ledger < ?', q.toLedger)
      .add('occurred_at >= ?', ms(q.occurredFrom) ?? undefined)
      .add('occurred_at < ?', ms(q.occurredBefore) ?? undefined)
      .add(desc ? 'seq < ?' : 'seq > ?', q.afterSeq)
    addAmountFilters(w, q)
    return this.all(`SELECT * FROM movements${w} ORDER BY seq${desc ? ' DESC' : ''}${w.limit(q.limit)}`, w.params).map(toMovement)
  }

  async getExpectation(tenantId: string, id: string): Promise<Expectation | null> {
    const row = this.one('SELECT * FROM expectations WHERE tenant_id = ? AND id = ?', [tenantId, id])
    return row === undefined ? null : toExpectation(row)
  }

  async getExpectationByReference(tenantId: string, reference: string): Promise<Expectation | null> {
    const row = this.one('SELECT * FROM expectations WHERE tenant_id = ? AND reference = ?', [tenantId, reference])
    return row === undefined ? null : toExpectation(row)
  }

  async getSchedule(tenantId: string, id: string): Promise<Schedule | null> {
    const row = this.one('SELECT * FROM schedules WHERE tenant_id = ? AND id = ?', [tenantId, id])
    return row === undefined ? null : toSchedule(row)
  }

  async listSchedules(query: ScheduleQuery): Promise<Schedule[]> {
    const w = new Where()
w.add('tenant_id = ?', query.tenantId)
    if (query.activeOnly) w.add('ended_at IS NULL')
    return this.all(`SELECT * FROM schedules${w} ORDER BY start_at, id${w.limit(query.limit ?? 100)}`, w.params).map(toSchedule)
  }

  async getExpectationsByNormalizedReference(tenantId: string, normalized: string): Promise<Expectation[]> {
    if (normalized === '') return []
    return this.all(
      `SELECT e.* FROM expectation_reference_index k
         JOIN expectations e ON e.id = k.expectation_id
        WHERE k.tenant_id = ? AND k.normalized = ?
        ORDER BY e.seq`,
      [tenantId, normalized],
    ).map(toExpectation)
  }

  async listExpectations(q: ExpectationQuery): Promise<Expectation[]> {
    const desc = q.order === 'desc'
    const w = new Where()
      .add('tenant_id = ?', q.tenantId)
      .in('id', q.ids)
      .add('account = ?', q.account)
      .add('asset = ?', q.asset)
      .add('direction = ?', q.direction)
      .add('due_at >= ?', ms(q.dueFrom) ?? undefined)
      .add('due_at < ?', ms(q.dueTo) ?? undefined)
      .in('status', q.status)
      .add('expires_at <= ?', q.expiresBefore?.getTime())
      .add('muxed_id = ?', q.muxedId === undefined ? undefined : q.muxedId.toString())
      .add(desc ? 'seq < ?' : 'seq > ?', q.afterSeq)
    addAmountFilters(w, q)
    if (q.overdueBefore !== undefined) {
      w.add("status IN ('open', 'partially_paid') AND due_at IS NOT NULL AND due_at < ?", q.overdueBefore.getTime())
    }
    if (q.referencePrefix !== undefined) {
      w.add('instr(reference, ?) = 1', q.referencePrefix)
    }
    return this.all(`SELECT * FROM expectations${w} ORDER BY seq${desc ? ' DESC' : ''}${w.limit(q.limit)}`, w.params).map(toExpectation)
  }

  async listAllocations(q: AllocationQuery): Promise<Allocation[]> {
    const w = new Where()
      .add('tenant_id = ?', q.tenantId)
      .add('id = ?', q.id)
      .add('movement_id = ?', q.movementId)
      .in('movement_id', q.movementIds)
      .add('expectation_id = ?', q.expectationId)
      .in('expectation_id', q.expectationIds)
    return this.all(`SELECT * FROM allocations${w}${q.includeReversed ? '' : ' AND reversed_at IS NULL'} ORDER BY seq`, w.params).map(toAllocation)
  }

  async sumAllocations(q: SumAllocationsQuery): Promise<Map<string, bigint>> {
    const totals = new Map<string, bigint>()
    if (q.expectationIds.length === 0) return totals
    for (let i = 0; i < q.expectationIds.length; i += 500) {
      const chunk = q.expectationIds.slice(i, i + 500)
      const placeholders = chunk.map(() => '?').join(', ')
      const rows = this.all(
        `SELECT expectation_id, nostro_raw_sum(amount) AS total
           FROM allocations
          WHERE tenant_id = ? AND expectation_id IN (${placeholders})
          GROUP BY expectation_id`,
        [q.tenantId, ...chunk],
      ) as { expectation_id: string; total: string }[]
      for (const r of rows) {
        totals.set(r.expectation_id, BigInt(r.total))
      }
    }
    return totals
  }

  async getDecision(tenantId: string, movementId: string): Promise<DecisionRecord | null> {
    const row = this.one('SELECT * FROM decisions WHERE tenant_id = ? AND movement_id = ?', [tenantId, movementId])
    return row === undefined ? null : toDecisionRecord(row)
  }

  async listDecisions(q: DecisionQuery): Promise<DecisionRecord[]> {
    const w = new Where()
      .add('tenant_id = ?', q.tenantId)
      .add('movement_id = ?', q.movementId)
      .add('decided_at >= ?', q.from === undefined ? undefined : q.from.getTime())
      .add('decided_at < ?', q.to === undefined ? undefined : q.to.getTime())
    const rows = this.all(`SELECT * FROM decisions${w} ORDER BY seq${w.limit(q.limit)}`, w.params)
    return rows.map(toDecisionRecord)
  }

  async getException(tenantId: string, id: string): Promise<ExceptionRecord | null> {
    const row = this.one('SELECT * FROM exceptions WHERE tenant_id = ? AND id = ?', [tenantId, id])
    return row === undefined ? null : toException(row)
  }

  async listExceptions(q: ExceptionQuery): Promise<ExceptionRecord[]> {
    const desc = q.order === 'desc'
    const w = new Where()
      .add('tenant_id = ?', q.tenantId)
      .in('id', q.ids)
      .add('status = ?', q.status)
      .add('code = ?', q.code)
      .add('movement_id = ?', q.movementId)
      .in('movement_id', q.movementIds)
      .add('expectation_id = ?', q.expectationId)
      .in('expectation_id', q.expectationIds)
      .add(desc ? 'seq < ?' : 'seq > ?', q.afterSeq)
    return this.all(`SELECT * FROM exceptions${w} ORDER BY seq${desc ? ' DESC' : ''}${w.limit(q.limit)}`, w.params).map(toException)
  }

  async listEvents(q: EventQuery): Promise<OutboxEvent[]> {
    const prunedThrough = await this.getEventsPrunedThrough(q.tenantId)
    if (q.afterSeq !== undefined && q.afterSeq < prunedThrough) {
      throw new EventHistoryPrunedError(q.tenantId, q.afterSeq, prunedThrough)
    }
    const w = new Where().add('tenant_id = ?', q.tenantId).add('seq > ?', q.afterSeq)
    return this.all(`SELECT * FROM events${w} ORDER BY seq${w.limit(q.limit)}`, w.params).map(toEvent)
  }

  async getEventsPrunedThrough(tenantId: string): Promise<number> {
    const row = this.one('SELECT pruned_through FROM event_prune_state WHERE tenant_id = ?', [tenantId])
    return Number(row?.pruned_through ?? 0)
  }

  async getLatestEventSeq(tenantId: string): Promise<number> {
    const row = this.one('SELECT max(seq) AS seq FROM events WHERE tenant_id = ?', [tenantId])
    return Number(row?.seq ?? 0)
  }

  async listDeliveryAttempts(q: DeliveryAttemptQuery): Promise<DeliveryAttempt[]> {
    const w = new Where()
      .add('tenant_id = ?', q.tenantId)
      .add('consumer = ?', q.consumer)
      .add('outcome = ?', q.outcome)
      .add('seq < ?', q.beforeSeq)
    return this.all(`SELECT * FROM webhook_delivery_attempts${w} ORDER BY seq DESC${w.limit(q.limit)}`, w.params).map(toDeliveryAttempt)
  }

  async listDeliveryConsumers(tenantId: string): Promise<string[]> {
    const rows = this.all(
      `SELECT account FROM cursors
         WHERE tenant_id = ? AND network = 'nostro' AND source = 'outbox' AND value IS NOT NULL
       UNION
       SELECT DISTINCT consumer AS account FROM webhook_delivery_attempts WHERE tenant_id = ?
       UNION
       SELECT DISTINCT consumer AS account FROM webhook_rewinds WHERE tenant_id = ?
       ORDER BY account`,
      [tenantId, tenantId, tenantId],
    )
    return rows.map((r) => r.account as string)
  }

  async listRewinds(q: RewindQuery): Promise<Rewind[]> {
    const w = new Where().add('tenant_id = ?', q.tenantId).add('consumer = ?', q.consumer)
    return this.all(`SELECT * FROM webhook_rewinds${w} ORDER BY seq DESC${w.limit(q.limit ?? DELIVERY_ATTEMPT_LIMIT)}`, w.params).map(toRewind)
  }

  async getEntity(tenantId: string, id: string): Promise<Entity | null> {
    const row = this.one('SELECT * FROM entities WHERE tenant_id = ? AND id = ?', [tenantId, id])
    return row === undefined ? null : toEntity(row)
  }

  async listEntities(q: EntityQuery): Promise<Entity[]> {
    const w = new Where().add('tenant_id = ?', q.tenantId)
    return this.all(`SELECT * FROM entities${w} ORDER BY id${w.limit(q.limit)}`, w.params).map(toEntity)
  }

  async getAccountEntity(tenantId: string, network: string, account: string): Promise<AccountEntity | null> {
    const row = this.one(
      'SELECT * FROM account_entities WHERE tenant_id = ? AND network = ? AND account = ?',
      [tenantId, network, account],
    )
    return row === undefined ? null : toAccountEntity(row)
  }

  async listAccountEntities(q: AccountEntityQuery): Promise<AccountEntity[]> {
    const w = new Where()
      .add('tenant_id = ?', q.tenantId)
      .add('network = ?', q.network)
      .add('account = ?', q.account)
      .add('entity_id = ?', q.entityId)
    return this.all(`SELECT * FROM account_entities${w} ORDER BY account, network${w.limit(q.limit)}`, w.params)
      .map(toAccountEntity)
  }

  async getInternalTransferLink(tenantId: string, id: string): Promise<InternalTransferLink | null> {
    const row = this.one('SELECT * FROM internal_transfer_links WHERE tenant_id = ? AND id = ?', [tenantId, id])
    return row === undefined ? null : toInternalTransferLink(row)
  }

  async listInternalTransferLinks(q: InternalTransferQuery): Promise<InternalTransferLink[]> {
    if (q.movementIds?.length === 0) return []
    const w = new Where()
      .add('tenant_id = ?', q.tenantId)
      .add('network = ?', q.network)
      .add('tx_hash = ?', q.txHash)
    if (q.movementIds !== undefined) {
      const markers = q.movementIds.map(() => '?').join(', ')
      w.add(`(movement_a IN (${markers}) OR movement_b IN (${markers}))`, ...q.movementIds, ...q.movementIds)
    }
    return this.all(`SELECT * FROM internal_transfer_links${w} ORDER BY created_at, id${w.limit(q.limit)}`, w.params)
      .map(toInternalTransferLink)
  }

  async getAccountOpening(tenantId: string, network: string, account: string): Promise<AccountOpening | null> {
    const row = this.one(
      'SELECT * FROM account_openings WHERE tenant_id = ? AND network = ? AND account = ?',
      [tenantId, network, account],
    )
    return row === undefined ? null : toAccountOpening(row)
  }

  async listAccountOpenings(q: AccountOpeningQuery): Promise<AccountOpening[]> {
    const w = new Where()
      .add('tenant_id = ?', q.tenantId)
      .add('network = ?', q.network)
      .add('account = ?', q.account)
    return this.all(`SELECT * FROM account_openings${w} ORDER BY ledger, id${w.limit(q.limit)}`, w.params)
      .map(toAccountOpening)
  }

  async listJournalEntries(q: JournalQuery): Promise<JournalEntry[]> {
    const desc = q.order === 'desc'
    const w = new Where()
      .add('tenant_id = ?', q.tenantId)
      .add('movement_id = ?', q.movementId)
      .in('movement_id', q.movementIds)
      .add(desc ? 'seq < ?' : 'seq > ?', q.afterSeq)
      .add('effective_at >= ?', q.effectiveFrom?.getTime())
      .add('effective_at < ?', q.effectiveBefore?.getTime())
      .add('posted_at < ?', q.postedBefore?.getTime())
      .add(
        'EXISTS (SELECT 1 FROM journal_lines l WHERE l.entry_id = journal_entries.id AND l.account = ?)',
        q.account,
      )
      .add(
        'EXISTS (SELECT 1 FROM journal_lines l WHERE l.entry_id = journal_entries.id AND l.entity_id = ?)',
        q.entityId,
      )
    const selected = `SELECT * FROM journal_entries${w} ORDER BY seq${desc ? ' DESC' : ''}${w.limit(q.limit)}`
    const entries = this.all(selected, w.params)
    if (entries.length === 0) return []
    const lines = this.all(
      `SELECT * FROM journal_lines WHERE entry_id IN (SELECT id FROM (${selected})) ORDER BY entry_id, line_no`,
      w.params,
    )
    const byEntry = new Map<string, Row[]>()
    for (const l of lines) byEntry.set(l.entry_id as string, [...(byEntry.get(l.entry_id as string) ?? []), l])
    return entries.map((e) => toJournalEntry(e, byEntry.get(e.id as string) ?? []))
  }

  async rematchWindow(k: CursorKey) {
    const sql = `SELECT
      (SELECT value FROM cursors WHERE tenant_id = ? AND network = ? AND source = ? AND account = ?) AS saved,
      (SELECT MAX(seq) FROM events WHERE tenant_id = ? AND type IN ('expectation.created','expectation.amended')) AS latest,
      (SELECT pruned_through FROM event_prune_state WHERE tenant_id = ?) AS pruned`
    const args = [k.tenantId, k.network, k.source, k.account, k.tenantId, k.tenantId]
    const row = this.one(sql, args)!
    const pruned = Number(row!.pruned ?? 0)
    return { position: row!.saved == null ? null : Number(row!.saved), latest: Math.max(pruned, Number(row!.latest ?? 0)), pruned }
  }

  async getCursor(k: CursorKey): Promise<string | null> {
    const row = this.one(
      'SELECT value FROM cursors WHERE tenant_id = ? AND network = ? AND source = ? AND account = ?',
      [k.tenantId, k.network, k.source, k.account],
    )
    return row === undefined ? null : (row.value as string)
  }

  async findApiKeyByDigest(digest: string): Promise<ApiKeyRow | null> {
    const row = this.one('SELECT * FROM api_keys WHERE digest = ?', [digest])
    return row === undefined ? null : toApiKey(row)
  }

  async listApiKeys(tenantId?: string): Promise<ApiKeyRow[]> {
    const rows = tenantId === undefined
      ? this.all('SELECT * FROM api_keys ORDER BY created_at, id')
      : this.all('SELECT * FROM api_keys WHERE tenant_id = ? ORDER BY created_at, id', [tenantId])
    return rows.map(toApiKey)
  }

  async listWatchedAccounts(tenantId: string): Promise<WatchedAccountRow[]> {
    return this.all('SELECT * FROM watched_accounts WHERE tenant_id = ? ORDER BY added_at, account', [tenantId]).map(toWatched)
  }

  async listSyncState(tenantId: string): Promise<SyncStateRow[]> {
    return this.all('SELECT * FROM sync_state WHERE tenant_id = ? ORDER BY account, source, network', [tenantId]).map(toSyncState)
  }

  async getJournalPeriod(tenantId: string): Promise<JournalPeriod | null> {
    const row = this.one(
      'SELECT action, closed_through, note, created_at FROM journal_period_actions WHERE tenant_id = ? ORDER BY seq DESC LIMIT 1',
      [tenantId],
    )
    if (row === undefined || row.action !== 'close') return null
    return Object.freeze({
      tenantId,
      through: new Date(row.closed_through as number),
      note: row.note as string | null,
      closedAt: new Date(row.created_at as number),
    })
  }

  async listJournalPeriodHistory(tenantId: string): Promise<JournalPeriodAction[]> {
    return this.all(
      'SELECT action, closed_through, note, reason, accepted_open, blocker_counts, created_at FROM journal_period_actions WHERE tenant_id = ? ORDER BY seq',
      [tenantId],
    ).map(periodActionFromRow)
  }

  async listRefundLinks(q: RefundQuery): Promise<RefundLink[]> {
    if (q.movementIds?.length === 0) return []
    const params: Param[] = [q.tenantId]
    let sql = 'SELECT * FROM refund_links WHERE tenant_id = ?'
    if (q.creditMovementId !== undefined) {sql += ' AND credit_movement_id = ?'; params.push(q.creditMovementId)}
    if (q.refundMovementId !== undefined) {sql += ' AND refund_movement_id = ?'; params.push(q.refundMovementId)}
    if (q.movementIds !== undefined) {
      const slots=q.movementIds.map(()=>'?').join(',')
      sql += ` AND (credit_movement_id IN (${slots}) OR refund_movement_id IN (${slots}))`
      params.push(...q.movementIds,...q.movementIds)
    }
    return this.all(sql+' ORDER BY seq',params).map(refundLinkFromRow)
  }

  async accrualGetMode(tenantId: string): Promise<boolean> {
    const row = this.one('SELECT active FROM accrual_modes WHERE tenant_id = ?', [tenantId])
    return row !== undefined ? row.active === 1 : false
  }

  getValuation(tenantId: string, movementId: string): Promise<MovementValuation | null> {
    const row = this.one('SELECT * FROM movement_valuations WHERE tenant_id = ? AND movement_id = ?', [tenantId, movementId])
    return Promise.resolve(row === undefined ? null : toValuation(row))
  }

  listValuations(q: ValuationQuery): Promise<MovementValuation[]> {
    let sql = 'SELECT * FROM movement_valuations WHERE tenant_id = ?'
    const params: Param[] = [q.tenantId]
    if (q.movementId !== undefined) {
      sql += ' AND movement_id = ?'
      params.push(q.movementId)
    }
    if (q.reportingAsset !== undefined) {
      sql += ' AND reporting_asset = ?'
      params.push(q.reportingAsset)
    }
    sql += ' ORDER BY price_timestamp ASC'
    const rows = this.all(sql, params)
    return Promise.resolve(rows.map(toValuation))
  }

  async listApiWrites(q: ApiWriteQuery): Promise<ApiWriteAuditEntry[]> {
    const desc = q.order === 'desc'
    const w = new Where()
      .add('s.tenant_id = ?', q.tenantId)
      .add("s.phase = 'started'")
      .add('s.key_id = ?', q.keyId)
      .add('COALESCE(f.subject_id, s.subject_id) = ?', q.subjectId)
      .add('s.operation_id = ?', q.operationId)
      .add('s.occurred_at >= ?', ms(q.from) ?? undefined)
      .add('s.occurred_at < ?', ms(q.to) ?? undefined)
      .add(desc ? 's.seq < ?' : 's.seq > ?', q.afterSeq)
    const rows = this.all(
      `SELECT s.seq AS seq, s.request_id AS request_id, s.tenant_id AS tenant_id,
              s.occurred_at AS started_at, f.occurred_at AS finished_at,
              s.key_id AS key_id, s.key_label AS key_label, s.method AS method,
              s.operation_id AS operation_id, COALESCE(f.subject_id, s.subject_id) AS subject_id,
              s.body_sha256 AS body_sha256, f.status_code AS status_code, f.problem_code AS problem_code
         FROM api_writes s
         LEFT JOIN api_writes f
           ON f.tenant_id = s.tenant_id AND f.request_id = s.request_id AND f.phase = 'finished'
        ${w}
        ORDER BY s.seq${desc ? ' DESC' : ''}${w.limit(q.limit)}`,
      w.params,
    )
    return rows.map((row) =>
      Object.freeze({
        seq: Number(row.seq),
        requestId: row.request_id as string,
        tenantId: row.tenant_id as string,
        startedAt: new Date(row.started_at as number),
        finishedAt: row.finished_at === null ? null : new Date(row.finished_at as number),
        keyId: row.key_id as string,
        keyLabel: row.key_label as string | null,
        method: row.method as 'POST' | 'DELETE',
        operationId: row.operation_id as string,
        subjectId: row.subject_id as string | null,
        bodySha256: row.body_sha256 as string | null,
        statusCode: row.status_code === null ? null : Number(row.status_code),
        problemCode: row.problem_code as string | null,
      }),
    )
  }
}

function addAmountFilters(
  w: Where,
  q: { readonly amount?: Money; readonly minAmount?: Money; readonly maxAmount?: Money },
): void {
  if (q.amount !== undefined) {
    w.add('asset = ?', q.amount.asset)
    w.add('decimals = ?', q.amount.decimals)
    w.add('amount = ?', q.amount.raw.toString())
  }
  if (q.minAmount !== undefined) {
    const raw = q.minAmount.raw.toString()
    w.add('asset = ?', q.minAmount.asset)
    w.add('decimals = ?', q.minAmount.decimals)
    w.add('(length(amount) > length(?) OR (length(amount) = length(?) AND amount >= ?))', raw, raw, raw)
  }
  if (q.maxAmount !== undefined) {
    const raw = q.maxAmount.raw.toString()
    w.add('asset = ?', q.maxAmount.asset)
    w.add('decimals = ?', q.maxAmount.decimals)
    w.add('(length(amount) < length(?) OR (length(amount) = length(?) AND amount <= ?))', raw, raw, raw)
  }
}

function toValuation(row: Row): MovementValuation {
  return Object.freeze({
    movementId: row.movement_id as string,
    tenantId: row.tenant_id as string,
    reportingAsset: row.reporting_asset as AssetId,
    priceNumerator: BigInt(row.price_n as string),
    priceDenominator: BigInt(row.price_d as string),
    priceSource: row.price_source as string,
    priceTimestamp: new Date(row.price_timestamp as number),
    value: Money.fromRaw(BigInt(row.value as string), row.reporting_asset as AssetId, row.decimals as number),
    valuedAt: new Date(row.valued_at as number),
  })
}

class SqliteTx extends SqliteReader implements StoreTx {
  private open = true

  constructor(
    private readonly db: Database.Database,
    private readonly ids: () => string,
    private readonly now: () => Date,
    private readonly authorizeEventPrune: (allowed: boolean) => void,
  ) {
    super(() => {
      if (!this.open) throw new TransactionClosedError()
      return db
    })
  }

  close(): void {
    this.open = false
  }

  async lockJournalPeriod(tenantId: string): Promise<JournalPeriod | null> {
    return this.getJournalPeriod(tenantId)
  }

  async closeJournalPeriod(
    tenantId: string,
    through: Date,
    note: string | null,
    acceptedOpen?: string | null,
    blockerCounts?: Readonly<Record<string, number>>,
  ): Promise<void> {
    const current = await this.lockJournalPeriod(tenantId)
    checkJournalPeriodClose(tenantId, through, note, current?.through ?? null, acceptedOpen ?? null)
    this.exec(
      `INSERT INTO journal_period_actions (tenant_id, action, closed_through, note, reason, accepted_open, blocker_counts, created_at)
       VALUES (?, 'close', ?, ?, NULL, ?, ?, ?)`,
      [
        tenantId,
        through.getTime(),
        note,
        acceptedOpen ?? null,
        JSON.stringify(blockerCounts ?? {}),
        this.now().getTime(),
      ],
    )
  }

  async reopenJournalPeriod(tenantId: string, reason: string): Promise<void> {
    const period = await this.lockJournalPeriod(tenantId)
    checkJournalPeriodReopen(tenantId, reason, period !== null)
    this.exec(
      `INSERT INTO journal_period_actions (tenant_id, action, closed_through, note, reason, accepted_open, blocker_counts, created_at)
       VALUES (?, 'reopen', NULL, NULL, ?, NULL, '{}', ?)`,
      [tenantId, reason, this.now().getTime()],
    )
  }

  private exec(sql: string, params: readonly Param[]): void {
    if (!this.open) throw new TransactionClosedError()
    statement(this.db, sql).run(...params)
  }

  /** Append to the event log, in this transaction. */
  private emit(event: NewOutboxEvent | null): void {
    if (event === null) return
    this.exec('INSERT INTO events (id, tenant_id, type, subject_id, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)', [
      this.ids(),
      event.tenantId,
      event.type,
      event.subjectId,
      JSON.stringify(event.payload),
      this.now().getTime(),
    ])
  }

  private movement(tenantId: string, id: string): Movement {
    const row = this.one('SELECT * FROM movements WHERE tenant_id = ? AND id = ?', [tenantId, id])
    if (row === undefined) throw new NotFoundError('movement', id)
    return toMovement(row)
  }

  private expectation(tenantId: string, id: string): Expectation {
    const row = this.one('SELECT * FROM expectations WHERE tenant_id = ? AND id = ?', [tenantId, id])
    if (row === undefined) throw new NotFoundError('expectation', id)
    return toExpectation(row)
  }

  async setCursor(k: CursorKey, value: string): Promise<void> {
    checkCursorValue(value)
    this.exec(
      `INSERT INTO cursors (tenant_id, network, source, account, value) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id, network, source, account) DO UPDATE SET value = excluded.value`,
      [k.tenantId, k.network, k.source, k.account, value],
    )
  }

  async insertApiKey(input: NewApiKeyRow): Promise<ApiKeyRow> {
    if (this.one('SELECT 1 FROM api_keys WHERE digest = ?', [input.digest]) !== undefined) {
      throw new ConstraintError('api_key_digest_unique', 'that key is already stored')
    }
    this.exec(
      'INSERT INTO api_keys (id, tenant_id, label, digest, scopes, created_at, revoked_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)',
      [input.id, input.tenantId, input.label, input.digest, JSON.stringify([...input.scopes]), input.createdAt.getTime()],
    )
    return toApiKey(this.one('SELECT * FROM api_keys WHERE id = ?', [input.id])!)
  }

  async revokeApiKey(id: string, at: Date): Promise<ApiKeyRow> {
    const row = this.one('SELECT * FROM api_keys WHERE id = ?', [id])
    if (row === undefined) throw new NotFoundError('api_key', id)
    if (row.revoked_at === null) {
      this.exec('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', [at.getTime(), id])
    }
    return toApiKey(this.one('SELECT * FROM api_keys WHERE id = ?', [id])!)
  }

  async recordApiKeyUse(uses: readonly { readonly id: string; readonly at: Date }[]): Promise<void> {
    for (const { id, at } of uses) {
      this.exec('UPDATE api_keys SET last_used_at = MAX(COALESCE(last_used_at, 0), ?) WHERE id = ?', [at.getTime(), id])
    }
  }

  async insertApiWrite(input: NewApiWriteRow): Promise<ApiWriteRow> {
    const info = this.db
      .prepare(
        `INSERT INTO api_writes (
           request_id, phase, tenant_id, occurred_at, key_id, key_label,
           method, operation_id, subject_id, body_sha256, status_code, problem_code
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.requestId,
        input.phase,
        input.tenantId,
        input.occurredAt.getTime(),
        input.keyId,
        input.keyLabel,
        input.method,
        input.operationId,
        input.subjectId,
        input.bodySha256,
        input.statusCode,
        input.problemCode,
      )
    return Object.freeze({
      ...input,
      seq: Number(info.lastInsertRowid),
      occurredAt: new Date(input.occurredAt.getTime()),
    })
  }

  async addWatchedAccount(row: WatchedAccountRow): Promise<WatchedAccountRow> {
    const existing = this.one('SELECT * FROM watched_accounts WHERE tenant_id = ? AND account = ?', [row.tenantId, row.account])
    if (existing !== undefined) return toWatched(existing)
    this.exec('INSERT INTO watched_accounts (tenant_id, account, source, added_at) VALUES (?, ?, ?, ?)', [
      row.tenantId,
      row.account,
      row.source,
      row.addedAt.getTime(),
    ])
    return toWatched(this.one('SELECT * FROM watched_accounts WHERE tenant_id = ? AND account = ?', [row.tenantId, row.account])!)
  }

  async removeWatchedAccount(tenantId: string, account: string): Promise<boolean> {
    const existing = this.one('SELECT 1 FROM watched_accounts WHERE tenant_id = ? AND account = ?', [tenantId, account])
    if (existing === undefined) return false
    this.exec('DELETE FROM watched_accounts WHERE tenant_id = ? AND account = ?', [tenantId, account])
    return true
  }

  async recordSyncState(state: SyncStateRow): Promise<void> {
    this.exec(
      `INSERT INTO sync_state (tenant_id, network, source, account, cursor, last_attempt_at, last_success_at, caught_up, last_error, last_error_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id, network, source, account) DO UPDATE SET
         cursor = excluded.cursor, last_attempt_at = excluded.last_attempt_at, last_success_at = excluded.last_success_at,
         caught_up = excluded.caught_up, last_error = excluded.last_error, last_error_at = excluded.last_error_at`,
      [
        state.tenantId,
        state.network,
        state.source,
        state.account,
        state.cursor,
        state.lastAttemptAt.getTime(),
        state.lastSuccessAt?.getTime() ?? null,
        state.caughtUp ? 1 : 0,
        state.lastError,
        state.lastErrorAt?.getTime() ?? null,
      ],
    )
  }

  async recordDeliveryAttempt(attempt: NewDeliveryAttempt): Promise<DeliveryAttempt> {
    const id = this.ids()
    this.exec(
      `INSERT INTO webhook_delivery_attempts
         (id, tenant_id, consumer, event_id, event_seq, attempt_at, http_status, error, duration_ms, outcome)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, attempt.tenantId, attempt.consumer, attempt.eventId, attempt.eventSeq, attempt.at.getTime(), attempt.httpStatus, attempt.error, attempt.durationMs, attempt.outcome],
    )
    this.exec(
      `DELETE FROM webhook_delivery_attempts
         WHERE tenant_id = ? AND consumer = ? AND (
           seq < (SELECT seq FROM webhook_delivery_attempts
                  WHERE tenant_id = ? AND consumer = ?
                  ORDER BY seq DESC LIMIT 1 OFFSET ?)
           OR attempt_at < ?
         )`,
      [attempt.tenantId, attempt.consumer, attempt.tenantId, attempt.consumer, DELIVERY_ATTEMPT_LIMIT - 1, attempt.at.getTime() - DELIVERY_ATTEMPT_TTL_MS],
    )
    return toDeliveryAttempt(this.one('SELECT * FROM webhook_delivery_attempts WHERE id = ?', [id])!)
  }

  async rewindConsumer(input: RewindInput): Promise<Rewind | null> {
    const key = eventCursorKey(input.tenantId, input.consumer)
    const current = await this.getCursor(key)
    if ((current === null ? 0 : Number(current)) !== input.expectedSeq) return null
    await this.setCursor(key, String(input.toSeq))
    const id = this.ids()
    this.exec(
      `INSERT INTO webhook_rewinds (id, tenant_id, consumer, from_seq, to_seq, actor, at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [id, input.tenantId, input.consumer, input.expectedSeq, input.toSeq, input.actor, input.at.getTime()],
    )
    return toRewind(this.one('SELECT * FROM webhook_rewinds WHERE id = ?', [id])!)
  }

  async pruneEventsBefore(tenantId: string, olderThan: Date): Promise<PruneEventsResult> {
    if (!Number.isFinite(olderThan.getTime())) throw new Error('olderThan must be a valid date')
    const bounds = this.one(
      `SELECT
         coalesce(
           (SELECT min(seq) - 1 FROM events WHERE tenant_id = ? AND created_at > ?),
           (SELECT max(seq) FROM events WHERE tenant_id = ?),
           0
         ) AS prefix_through,
         (SELECT min(CAST(value AS INTEGER)) FROM cursors
           WHERE tenant_id = ? AND network = 'nostro' AND source = 'outbox') AS consumer_through`,
      [tenantId, olderThan.getTime(), tenantId, tenantId],
    )
    const prefixThrough = Number(bounds?.prefix_through ?? 0)
    const safeThrough = Math.min(
      prefixThrough,
      bounds?.consumer_through == null ? prefixThrough : Number(bounds.consumer_through),
    )
    this.authorizeEventPrune(true)
    let removed: Row[] = []
    try {
      removed = this.all(
        'DELETE FROM events WHERE tenant_id = ? AND seq <= ? AND created_at <= ? RETURNING seq',
        [tenantId, safeThrough, olderThan.getTime()],
      )
    } finally {
      this.authorizeEventPrune(false)
    }
    const lastRemoved = removed.reduce((max, row) => Math.max(max, Number(row.seq)), 0)
    if (lastRemoved > 0) {
      this.exec(
        `INSERT INTO event_prune_state (tenant_id, pruned_through) VALUES (?, ?)
         ON CONFLICT (tenant_id) DO UPDATE SET pruned_through = max(pruned_through, excluded.pruned_through)`,
        [tenantId, lastRemoved],
      )
    }
    return { deleted: removed.length, prunedThrough: Math.max(await this.getEventsPrunedThrough(tenantId), lastRemoved) }
  }

  async insertEntity(n: NewEntity): Promise<Entity> {
    assertValidNewEntity(n)
    if (await this.getEntity(n.tenantId, n.id) !== null) {
      throw new ConstraintError('entity_duplicate', `entity ${n.id} already exists in this tenant`)
    }
    const record: Entity = Object.freeze({ ...n, createdAt: this.now() })
    this.exec(
      'INSERT INTO entities (id, tenant_id, name, created_at) VALUES (?, ?, ?, ?)',
      [record.id, record.tenantId, record.name, record.createdAt.getTime()],
    )
    return record
  }

  async assignAccountEntity(n: NewAccountEntity): Promise<AccountEntity> {
    assertValidNewAccountEntity(n)
    if (await this.getEntity(n.tenantId, n.entityId) === null) {
      throw new ConstraintError('entity_unknown', `entity ${n.entityId} does not exist in this tenant`)
    }
    const record: AccountEntity = Object.freeze({ ...n, createdAt: this.now() })
    this.exec(
      `INSERT INTO account_entities (tenant_id, network, account, entity_id, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (tenant_id, network, account)
       DO UPDATE SET entity_id = excluded.entity_id, created_at = excluded.created_at`,
      [record.tenantId, record.network, record.account, record.entityId, record.createdAt.getTime()],
    )
    return record
  }

  async linkInternalTransfer(n: NewInternalTransferLink): Promise<InternalTransferLink> {
    assertValidNewInternalTransferLink(n)
    const [a, b] = await Promise.all(n.movementIds.map((id) => this.movement(n.tenantId, id))) as [Movement, Movement]
    if (a.network !== n.network || b.network !== n.network) {
      throw new ConstraintError('internal_transfer_invalid', 'both movements must be on the transfer network')
    }
    const sameEntity = a.entityId === b.entityId
    if (sameEntity !== n.sameEntity) {
      throw new ConstraintError('internal_transfer_invalid', 'sameEntity disagrees with the linked movements')
    }
    const existingLinks = await this.listInternalTransferLinks({ tenantId: n.tenantId, movementIds: n.movementIds })
    if (existingLinks.length > 0) {
      throw new ConstraintError('internal_transfer_duplicate', 'a movement is already part of another internal transfer')
    }
    const [movementA, movementB] = [...n.movementIds].sort() as [string, string]
    const record: InternalTransferLink = Object.freeze({
      ...n,
      id: this.ids(),
      movementIds: Object.freeze([movementA, movementB]) as readonly [string, string],
      sameEntity,
      createdAt: this.now(),
    })
    try {
      this.exec(
        `INSERT INTO internal_transfer_links
           (id, tenant_id, network, tx_hash, movement_a, movement_b, same_entity, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          record.id,
          record.tenantId,
          record.network,
          record.txHash,
          movementA,
          movementB,
          sameEntity ? 1 : 0,
          record.createdAt.getTime(),
        ],
      )
    } catch (err) {
      if (err instanceof Error && err.message.includes('internal transfer')) {
        throw new ConstraintError('internal_transfer_duplicate', err.message)
      }
      throw err
    }
    return record
  }

  async insertAccountOpening(opening: NewAccountOpening): Promise<AccountOpening> {
    assertValidNewAccountOpening(opening)
    if (await this.getAccountOpening(opening.tenantId, opening.network, opening.account) !== null) {
      throw new ConstraintError('account_opening_duplicate', `${opening.network}:${opening.account} already has an opening`)
    }
    const movement = this.one(
      'SELECT 1 FROM movements WHERE tenant_id = ? AND network = ? AND account = ? LIMIT 1',
      [opening.tenantId, opening.network, opening.account],
    )
    if (movement !== undefined) {
      throw new ConstraintError('account_opening_has_movements', `${opening.network}:${opening.account} already has movements`)
    }
    const record: AccountOpening = Object.freeze({
      ...opening,
      id: this.ids(),
      occurredAt: opening.occurredAt ?? this.now(),
      balances: opening.balances,
      note: opening.note ?? null,
      createdAt: this.now(),
    })
    this.exec(
      `INSERT INTO account_openings
         (id, tenant_id, network, account, ledger, occurred_at, balances_json, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        record.id,
        record.tenantId,
        record.network,
        record.account,
        record.ledger,
        record.occurredAt.getTime(),
        JSON.stringify(record.balances.map(storedOpeningBalance)),
        record.note,
        record.createdAt.getTime(),
      ],
    )
    return record
  }

  async insertMovementSourceRecords(records: readonly MovementSourceRecord[]): Promise<void> {
    for (const r of records) {
      const movement = await this.getMovement(r.tenantId, r.movementId)
      if (movement === null || movement.network !== r.network) throw new Error('source record movement is missing or outside its tenant/network')
      this.exec(`INSERT INTO source_records (tenant_id,network,kind,horizon_id,digest,json,first_seen_at)
        VALUES (?,?,?,?,?,?,?) ON CONFLICT (tenant_id,network,kind,horizon_id,digest) DO NOTHING`,
      [r.tenantId,r.network,r.kind,r.id,r.digest,JSON.stringify(r.json),r.firstSeenAt.getTime()])
      const row = this.one(`SELECT id FROM source_records WHERE tenant_id=? AND network=? AND kind=? AND horizon_id=? AND digest=?`,
        [r.tenantId,r.network,r.kind,r.id,r.digest])!
      this.exec(`INSERT INTO movement_source_records (tenant_id,movement_id,source_record_id) VALUES (?,?,?) ON CONFLICT DO NOTHING`, [r.tenantId,r.movementId,row.id as number | bigint])
    }
  }

  async insertMovements(batch: readonly NewMovement[]): Promise<InsertMovementsResult> {
    batch.forEach(assertValidNewMovement)
    const inserted: Movement[] = []
    const duplicates: Movement[] = []
    const conflicts: MovementConflict[] = []
    for (const n of batch) {
      const assignment = await this.getAccountEntity(n.tenantId, n.network, n.account)
      const entityId = n.entityId ?? assignment?.entityId ?? null
      if (entityId !== null && await this.getEntity(n.tenantId, entityId) === null) {
        throw new ConstraintError('entity_unknown', `entity ${entityId} does not exist in this tenant`)
      }
      const [memoType, memoValue, memoText] = memoColumns(n.memo)
      const row = this.one(
        `INSERT INTO movements (
           id, tenant_id, network, source, external_id, revision, account, entity_id, direction, kind,
           asset, decimals, amount, counterparty, muxed_id, memo_type, memo_value, memo_text,
           ledger, tx_hash, operation_id, occurred_at, enrichment, disposition, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
         ON CONFLICT (tenant_id, network, source, external_id) DO NOTHING
         RETURNING *`,
        [
          this.ids(),
          n.tenantId,
          n.network,
          n.source,
          n.externalId,
           n.revision ?? 1,
           n.account,
           entityId,
           n.direction,
          n.kind,
          n.amount.asset,
          n.amount.decimals,
          n.amount.raw.toString(),
          n.counterparty ?? null,
          n.muxedId == null ? null : n.muxedId.toString(),
          memoType,
          memoValue,
          memoText,
          n.ledger,
          n.txHash ?? null,
          n.operationId ?? null,
          n.occurredAt.getTime(),
          n.enrichment ?? 'complete',
          this.now().getTime(),
        ],
      )
      if (row !== undefined) {
        const m = toMovement(row)
        inserted.push(m)
        this.emit(movementRecorded(m))
        continue
      }
      const existing = toMovement(
        this.one(
          'SELECT * FROM movements WHERE tenant_id = ? AND network = ? AND source = ? AND external_id = ?',
          [n.tenantId, n.network, n.source, n.externalId],
        )!,
      )
      if (sameFacts(existing, n)) duplicates.push(existing)
      else conflicts.push({ existing, incoming: n })
    }
    return { inserted, duplicates, conflicts }
  }

  async setDisposition(
    tenantId: string,
    movementId: string,
    disposition: Disposition,
    reason?: string,
  ): Promise<Movement> {
    const m = this.movement(tenantId, movementId)
    checkDisposition(
      m,
      await this.listAllocations({ tenantId, movementId }),
      await this.listExceptions({ tenantId, movementId }),
      disposition,
      reason,
      refundCoverage(m,await this.listRefundLinks({tenantId,movementIds:[m.id]})),
    )
    const next = toMovement(
      this.one('UPDATE movements SET disposition = ?, ignored_reason = ? WHERE id = ? RETURNING *', [
        disposition,
        disposition === 'ignored' ? reason! : null,
        m.id,
      ])!,
    )
    if (m.disposition !== disposition) {
      this.emit(movementDecided(next, m.disposition, await this.listAllocations({ tenantId, movementId })))
    }
    return next
  }

  async insertSchedule(n: NewSchedule): Promise<Schedule> {
    const [memoType, memoValue, memoText] = memoColumns(n.memo ?? null)
    const now = this.now().getTime()
    const id = this.ids()
    const row = this.one(
      `INSERT INTO schedules (
         id, tenant_id, reference_pattern, account, direction, asset, decimals, amount,
         memo_type, memo_value, memo_text, payers, cadence, start_at, end_at, ended_at, created_at, updated_at, due_after_days, expires_after_days
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING *`,
      [id, n.tenantId, n.referencePattern, n.account, n.direction ?? 'credit', n.amount.asset, n.amount.decimals, n.amount.raw.toString(), memoType, memoValue, memoText, JSON.stringify(n.payers ?? []), JSON.stringify(n.cadence), n.startAt.getTime(), ms(n.endAt), null, now, now, n.dueAfterDays ?? 0, n.expiresAfterDays ?? null],
    ) as Row
    return toSchedule(row)
  }

  async advanceSchedule(tenantId: string, id: string, through: Date): Promise<boolean> {
    const result = this.db.prepare(`UPDATE schedules SET generated_through = ?
      WHERE tenant_id = ? AND id = ? AND ended_at IS NULL
      AND (generated_through IS NULL OR generated_through < ?)`).run(through.getTime(), tenantId, id, through.getTime())
    return result.changes === 1
  }

  async endSchedule(tenantId: string, id: string, endedAt: Date): Promise<Schedule> {
    const row = this.one(`UPDATE schedules SET ended_at = ?, updated_at = ? WHERE tenant_id = ? AND id = ? RETURNING *`, [endedAt.getTime(), this.now().getTime(), tenantId, id]) as Row | undefined
    if (row === undefined) throw new NotFoundError('expectation', id)
    return toSchedule(row)
  }

  async insertExpectations(batch: readonly NewExpectation[]): Promise<Expectation[]> {
    for (let i = 0; i < batch.length; i++) {
      try {
        assertValidNewExpectation(batch[i]!)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (err instanceof ValidationError) throw new ValidationError(`expectation at index ${i}`, msg)
        throw new Error(`expectation at index ${i}: ${msg}`)
      }
    }
    const out: Expectation[] = []
    for (let i = 0; i < batch.length; i++) {
      try {
        out.push(await this.insertExpectationSingle(batch[i]!))
      } catch (err) {
        if (err instanceof ConstraintError) {
          throw new ConstraintError(err.constraint, `expectation at index ${i}: ${err.message}`)
        }
        throw err
      }
    }
    return out
  }

  async insertExpectation(n: NewExpectation): Promise<Expectation> {
    const [created] = await this.insertExpectations([n])
    return created!
  }

  private async insertExpectationSingle(n: NewExpectation): Promise<Expectation> {
    assertValidNewExpectation(n)
    if ((await this.getExpectationByReference(n.tenantId, n.reference)) !== null) {
      throw new ConstraintError(
        'expectation_reference_unique',
        `reference ${JSON.stringify(n.reference)} already exists in this tenant`,
      )
    }
    let muxedId: bigint | null
    if (n.muxedId === 'issue') {
      const rows = this.all('SELECT muxed_id FROM expectations WHERE tenant_id = ? AND account = ? AND muxed_id IS NOT NULL', [n.tenantId, n.account]) as Row[]
      let max = 0n
      for (const r of rows) {
        const v = BigInt(r.muxed_id as string)
        if (v > max) max = v
      }
      muxedId = issueMuxedId(max)
    } else {
      muxedId = n.muxedId ?? null
    }
    if (muxedId !== null) {
      const taken = this.one('SELECT id FROM expectations WHERE tenant_id = ? AND account = ? AND muxed_id = ?', [n.tenantId, n.account, muxedId.toString()])
      if (taken !== undefined) {
        throw new ConstraintError('expectation_muxed_id_unique', `muxed id ${muxedId.toString()} is already used on account ${n.account}`)
      }
    }
    // Resolve fingerprintSuffix: 'allocate' picks the lowest free value.
    let fingerprintSuffix: bigint | null = null
    if (n.fingerprintSuffix === 'allocate') {
      const rows = this.all(
        "SELECT fingerprint_suffix FROM expectations WHERE tenant_id = ? AND account = ? AND asset = ? AND status = 'open' AND fingerprint_suffix IS NOT NULL ORDER BY CAST(fingerprint_suffix AS INTEGER)",
        [n.tenantId, n.account, n.amount.asset],
      ) as Row[]
      const taken = new Set(rows.map((r) => BigInt(r.fingerprint_suffix as string)))
      let candidate = 1n
      while (taken.has(candidate)) candidate++
      fingerprintSuffix = candidate
    } else if (n.fingerprintSuffix != null) {
      fingerprintSuffix = n.fingerprintSuffix
    }
    const [memoType, memoValue, memoText] = memoColumns(n.memo)
    const now = this.now().getTime()
    const id = this.ids()
    const row = this.one(
      `INSERT INTO expectations (
         id, tenant_id, reference, account, direction, asset, decimals, amount, muxed_id,
         memo_type, memo_value, memo_text, payers, due_at, expires_at, status, metadata, schedule_id, schedule_period,
         fingerprint_suffix, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?)
       RETURNING *`,
      [
        id,
        n.tenantId,
        n.reference,
        n.account,
        n.direction ?? 'credit',
        n.amount.asset,
        n.amount.decimals,
        n.amount.raw.toString(),
        muxedId == null ? null : muxedId.toString(),
        memoType,
        memoValue,
        memoText,
        JSON.stringify(n.payers ?? []),
        ms(n.dueAt),
        ms(n.expiresAt),
        JSON.stringify(n.metadata ?? {}),
          n.scheduleId ?? null, n.schedulePeriod ?? null,
        fingerprintSuffix == null ? null : fingerprintSuffix.toString(),
        now,
        now,
      ],
    )!
    const index = this.db.prepare(
      'INSERT OR IGNORE INTO expectation_reference_index (tenant_id, normalized, expectation_id) VALUES (?, ?, ?)',
    )
    for (const values of referenceIndexRows(id, n.tenantId, n.reference, n.memo ?? null)) index.run(...values)
    const exp = toExpectation(row)
    this.emit(expectationCreated(exp))
    return exp
  }

  async cancelExpectation(tenantId: string, id: string, reason: string): Promise<Expectation> {
    const e = this.expectation(tenantId, id)
    checkCancel(e, reason)
    const next = toExpectation(
      this.one(
        "UPDATE expectations SET status = 'cancelled', cancel_reason = ?, updated_at = ? WHERE id = ? RETURNING *",
        [reason, this.now().getTime(), e.id],
      )!,
    )
    this.emit(expectationChanged(next, null))
    await closeExpiry(this, e, next.status)
    return next
  }

  async amendExpectation(tenantId: string, id: string, changes: ExpectationChanges, reason: string): Promise<Expectation> {
    const e = this.expectation(tenantId, id)
    const allocations = await this.listAllocations({ tenantId, expectationId: id })
    let muxedIdTaken = false
    if (changes.muxedId !== undefined && changes.muxedId !== e.muxedId && changes.muxedId !== null) {
      const taken = this.one('SELECT id FROM expectations WHERE tenant_id = ? AND account = ? AND muxed_id = ? AND id != ?', [tenantId, e.account, changes.muxedId.toString(), id])
      muxedIdTaken = taken !== undefined
    }
    const next = amendExpectationRecord(e, allocations, changes, reason, this.now(), muxedIdTaken)
    const [memoType, memoValue, memoText] = memoColumns(next.memo)
    const saved = toExpectation(
      this.one(
        `UPDATE expectations SET amount = ?, decimals = ?, asset = ?, muxed_id = ?, memo_type = ?, memo_value = ?, memo_text = ?,
           payers = ?, due_at = ?, expires_at = ?, status = ?, metadata = ?, updated_at = ?
         WHERE id = ? RETURNING *`,
        [
          next.amount.raw.toString(),
          next.amount.decimals,
          next.amount.asset,
          next.muxedId == null ? null : next.muxedId.toString(),
          memoType,
          memoValue,
          memoText,
          JSON.stringify([...next.payers]),
          ms(next.dueAt),
          ms(next.expiresAt),
          next.status,
          JSON.stringify({ ...next.metadata }),
          next.updatedAt.getTime(),
          e.id,
        ],
      )!,
    )
    this.db.prepare('DELETE FROM expectation_reference_index WHERE expectation_id = ?').run(e.id)
    const index = this.db.prepare(
      'INSERT OR IGNORE INTO expectation_reference_index (tenant_id, normalized, expectation_id) VALUES (?, ?, ?)',
    )
    for (const values of referenceIndexRows(saved.id, saved.tenantId, saved.reference, saved.memo)) index.run(...values)
    this.emit(expectationAmended(saved, e, reason))
    await closeExpiry(this, e, saved.status, saved.expiresAt)
    return saved
  }

  async reverseAllocation(tenantId: string, id: string, reason: string): Promise<Allocation> {
    const { movement, allocation } = await reversalInputs(this, tenantId, id, reason)
    const e = this.expectation(tenantId, allocation.expectationId)
    const now = this.now()
    this.db.prepare(`UPDATE allocations SET reversed_at = ?, reversal_reason = ? WHERE tenant_id = ? AND id = ? AND reversed_at IS NULL`).run(now.getTime(), reason, tenantId, id)
    const remaining = await this.listAllocations({ tenantId, expectationId: e.id })
    const status = remaining.length ? 'partially_paid' : 'open'
    this.db.prepare(`UPDATE expectations SET status = ?, updated_at = ? WHERE tenant_id = ? AND id = ?`).run(status, now.getTime(), tenantId, e.id)
    const reversed = { ...allocation, reversedAt: now, reversalReason: reason }
    this.emit(allocationReversed(reversed, { ...e, status, updatedAt: now }, movement))
    return reversed
  }

  async allocate(n: NewAllocation): Promise<Allocation> {
    assertValidNewAllocation(n)
    const m = this.movement(n.tenantId, n.movementId)
    const e = this.expectation(n.tenantId, n.expectationId)
    const status = checkAllocation(
      n,
      m,
      e,
      await this.listAllocations({ tenantId: n.tenantId, movementId: m.id }),
      await this.listAllocations({ tenantId: n.tenantId, expectationId: e.id }),
      refundCoverage(m,await this.listRefundLinks({tenantId:n.tenantId,movementIds:[m.id]})),
    )
    const now = this.now().getTime()
    const row = this.one(
       `INSERT INTO allocations (
          id, tenant_id, movement_id, expectation_id, asset, decimals, amount, strategy, score, decision, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      [
        this.ids(),
        n.tenantId,
        m.id,
        e.id,
        n.amount.asset,
        n.amount.decimals,
        n.amount.raw.toString(),
        n.strategy,
        n.score ?? null,
        n.decision == null ? null : JSON.stringify(n.decision),
        now,
      ],
    )!

    const updated = this.one('UPDATE expectations SET status = ?, updated_at = ? WHERE id = ? RETURNING *', [status, now, e.id])!
    const allocation = toAllocation(row)
    if (status !== e.status) this.emit(expectationChanged(toExpectation(updated), allocation))
    await closeExpiry(this, e, status)
    return allocation
  }

  async recordDecision(n: NewDecisionSnapshot): Promise<DecisionRecord> {
    const row = this.one(
      `INSERT INTO decisions (tenant_id, movement_id, decided_at, snapshot)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (tenant_id, movement_id) DO UPDATE SET decided_at = excluded.decided_at, snapshot = excluded.snapshot
       RETURNING *`,
      [n.tenantId, n.movementId, n.decidedAt.getTime(), JSON.stringify(n.snapshot)],
    )!
    return toDecisionRecord(row)
  }

  async postJournalEntry(n: NewJournalEntry): Promise<JournalEntry> {
    assertValidNewJournalEntry(n)
    const period = await this.lockJournalPeriod(n.tenantId)
    // Transactions are serialised, so no other poster can append between this read and the insert.
    const movement = n.movementId == null ? null : this.movement(n.tenantId, n.movementId)
    const existing = movement === null ? [] : await this.listJournalEntries({ tenantId: n.tenantId, movementId: movement.id })
    const now = this.now()
    const entryToPost = { ...n, effectiveAt: n.effectiveAt ?? now }
    checkJournalEntry(entryToPost, movement, existing, period?.through ?? null)
    for (const line of n.lines) {
      if (line.expectationId != null) this.expectation(n.tenantId, line.expectationId)
      if (line.exceptionId != null && (await this.getException(n.tenantId, line.exceptionId)) === null) {
        throw new NotFoundError('exception', line.exceptionId)
      }
    }
    const nowMs = now.getTime()
    const entryId = this.ids()
    const lines = n.lines.map(
      (l, i) =>
        this.one(
          `INSERT INTO journal_lines (
             entry_id, line_no, tenant_id, account, entity_id, role, side, asset, decimals, amount, expectation_id, exception_id
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
          [
            entryId,
            i + 1,
             n.tenantId,
             l.account,
             l.entityId ?? movement?.entityId ?? null,
             l.role,
            l.side,
            l.amount.asset,
            l.amount.decimals,
            l.amount.raw.toString(),
            l.expectationId ?? null,
            l.exceptionId ?? null,
          ],
        )!,
    )
    const entry = this.one(
      `INSERT INTO journal_entries (id, tenant_id, movement_id, posting_no, kind, effective_at, posted_at, description)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      [entryId, n.tenantId, movement?.id ?? null, n.postingNo ?? null, n.kind, entryToPost.effectiveAt.getTime(), nowMs, n.description],
    )!
    const created = toJournalEntry(entry, lines)
    this.emit(journalPosted(created))
    return created
  }

  async openException(n: NewException): Promise<ExceptionRecord> {
    assertValidNewException(n)
    if (n.movementId != null) this.movement(n.tenantId, n.movementId)
    if (n.expectationId != null) this.expectation(n.tenantId, n.expectationId)
    const record = toException(
      this.one(
        `INSERT INTO exceptions (
           id, tenant_id, code, status, movement_id, expectation_id, account, asset, decimals, amount,
           detail, evidence, opened_at
         ) VALUES (?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
        [
          this.ids(),
          n.tenantId,
          n.code,
          n.movementId ?? null,
          n.expectationId ?? null,
          n.account ?? null,
          n.amount?.asset ?? null,
          n.amount?.decimals ?? null,
          n.amount == null ? null : n.amount.raw.toString(),
          n.detail,
          JSON.stringify(n.evidence ?? null),
          this.now().getTime(),
        ],
      )!,
    )
    this.emit(exceptionChanged(record))
    return record
  }

  async resolveException(tenantId: string, id: string, resolution: Resolution): Promise<ExceptionRecord> {
    const current = this.one('SELECT * FROM exceptions WHERE tenant_id = ? AND id = ?', [tenantId, id])
    if (current === undefined) throw new NotFoundError('exception', id)
    checkResolution(toException(current), resolution)
    const next = toException(
      this.one('UPDATE exceptions SET status = ?, resolved_at = ?, resolution_note = ? WHERE id = ? RETURNING *', [
        resolution.status,
        this.now().getTime(),
        resolution.note,
        id,
      ])!,
    )
    this.emit(exceptionChanged(next))
    return next
  }

  async postAccrualExpectation(expectationId: string, tenantId: string, direction: Direction, amount: Money, reference: string): Promise<void> {
    await postAccrual(this, expectationId, tenantId, direction, amount, reference)
  }

  async linkRefund(tenantId: string, creditMovementId: string, refundMovementId: string): Promise<RefundLink> {
    const [existing]=await this.listRefundLinks({tenantId,refundMovementId})
    if (existing) {
      if (existing.creditMovementId !== creditMovementId) throw new ConstraintError('refund_invalid','refund already linked to another credit')
      return existing
    }
    const parts=await refundParts(this,tenantId,creditMovementId,refundMovementId)
    const row=this.one(`INSERT INTO refund_links(id,tenant_id,credit_movement_id,refund_movement_id,asset,decimals,amount,residual_amount,created_at)
      VALUES(?,?,?,?,?,?,?,?,?) RETURNING *`,[this.ids(),tenantId,creditMovementId,refundMovementId,parts.amount.asset,parts.amount.decimals,parts.amount.raw.toString(),parts.residualAmount.raw.toString(),this.now().getTime()])!
    return refundLinkFromRow(row)
  }

  async insertValuations(batch: readonly NewMovementValuation[]): Promise<void> {
    const now = this.now()
    for (const n of batch) {
      this.movement(n.tenantId, n.movementId)
      this.exec(
        `INSERT OR IGNORE INTO movement_valuations (
           tenant_id, movement_id, reporting_asset, price_n, price_d, price_source, price_timestamp, decimals, value, valued_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          n.tenantId,
          n.movementId,
          n.reportingAsset,
          n.priceNumerator.toString(),
          n.priceDenominator.toString(),
          n.priceSource,
          n.priceTimestamp.getTime(),
          n.value.decimals,
          n.value.raw.toString(),
          n.valuedAt ? n.valuedAt.getTime() : now.getTime(),
        ],
      )
    }
  }
}

/** The migration that enforces the journal rules in the database. */
const JOURNAL_RULES_MIGRATION = 20

export class SqliteStore extends SqliteReader implements MigratableStore, LoadableStore, TenantAdminStore {
  private eventPruneAuthorized = false
  private tenantRemovalId: string | null = null


  private batchRow(r: Row): ExportBatch {
    return {
      destination: String(r.destination), number: Number(r.number), format: String(r.format),
      firstSeq: Number(r.first_seq), lastSeq: Number(r.last_seq), entityId: r.entity_id === null ? null : String(r.entity_id),
      lineCount: Number(r.line_count), totals: JSON.parse(String(r.totals)) as Record<string, string>,
      checksum: String(r.checksum), createdAt: new Date(Number(r.created_at)),
    }
  }

  async exportGetMark(tenantId: string, destination: string): Promise<string | null> {
    const row = this.one(
      'SELECT last_seq FROM export_batches WHERE tenant_id = ? AND destination = ? ORDER BY number DESC LIMIT 1',
      [tenantId, destination],
    )
    return row === undefined ? null : String(row.last_seq)
  }

  async exportSetMark(tenantId: string, destination: string, lastSeq: number): Promise<void> {
    const last = (await this.exportListBatches(tenantId, destination)).at(-1)
    await this.exportClaimBatch({
      tenantId, destination, number: last === undefined ? 1 : last.number + 1, format: '',
      firstSeq: (last?.lastSeq ?? 0) + 1, lastSeq, entityId: null, lineCount: 0, totals: {}, checksum: '',
    })
  }

  async exportClaimBatch(batch: NewExportBatch): Promise<ExportBatch | null> {
    const now = this.now().getTime()
    const changes = await this.serial(async () =>
      this.writer.prepare(`INSERT INTO export_batches
        (tenant_id, destination, number, format, first_seq, last_seq, entity_id, line_count, totals, checksum, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (tenant_id, destination, number) DO NOTHING`)
        .run(batch.tenantId, batch.destination, batch.number, batch.format, batch.firstSeq, batch.lastSeq,
          batch.entityId, batch.lineCount, JSON.stringify(batch.totals), batch.checksum, now).changes,
    )
    if (changes === 0) return null
    const { tenantId: _tenant, ...rest } = batch
    return { ...rest, totals: { ...batch.totals }, createdAt: new Date(now) }
  }

  async exportListBatches(tenantId: string, destination?: string): Promise<readonly ExportBatch[]> {
    const rows = destination === undefined
      ? this.all('SELECT * FROM export_batches WHERE tenant_id = ? ORDER BY destination, number', [tenantId])
      : this.all('SELECT * FROM export_batches WHERE tenant_id = ? AND destination = ? ORDER BY number', [tenantId, destination])
    return rows.map((r) => this.batchRow(r))
  }

  async postAccrualExpectation(expectationId: string, tenantId: string, direction: Direction, amount: Money, reference: string): Promise<void> {
    await this.transaction(tx => tx.postAccrualExpectation(expectationId, tenantId, direction, amount, reference))
  }

  private readonly writer: Database.Database
  private readonly reader: Database.Database
  private tail: Promise<unknown> = Promise.resolve()
  private readonly ids: () => string
  private readonly now: () => Date
  private versionChecked = false

  constructor(options: SqliteStoreOptions) {
    const { filename } = options
    if (filename === '' || filename === ':memory:' || filename.startsWith('file::memory:')) {
      throw new Error('SqliteStore needs a database file; use MemoryStore for an in-memory store.')
    }
    const busy = options.busyTimeoutMs ?? 5_000
    const writer = new Database(filename, { timeout: busy })
    writer.pragma('journal_mode = WAL')
    // Durability over speed: this is a ledger.
    writer.pragma('synchronous = FULL')
    writer.pragma('foreign_keys = ON')
    registerJournalFunctions(writer)
    writer.function('nostro_event_prune_allowed', () => Number(this.eventPruneAuthorized))
    writer.function('nostro_tenant_removal_allowed', (t: unknown) =>
      Number(typeof t === 'string' && this.tenantRemovalId !== null && t === this.tenantRemovalId),
    )
    const reader = new Database(filename, { readonly: true, timeout: busy })
    super(() => reader)
    // Reads such as sumAllocations() aggregate with the journal functions too.
    registerJournalFunctions(reader)
    // Pruning deletes through the reader connection, so the append-only
    // trigger needs the same authorisation function registered there.
    reader.function('nostro_event_prune_allowed', () => Number(this.eventPruneAuthorized))
    reader.function('nostro_tenant_removal_allowed', (t: unknown) =>
      Number(typeof t === 'string' && this.tenantRemovalId !== null && t === this.tenantRemovalId),
    )
    this.writer = writer
    this.reader = reader
    this.ids = options.ids ?? randomUUID
    this.now = options.now ?? (() => new Date())
  }

  /** Run `fn` inside `BEGIN IMMEDIATE`, one at a time in this process. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(async () => {
      this.writer.exec('BEGIN IMMEDIATE')
      try {
        const result = await fn()
        this.writer.exec('COMMIT')
        return result
      } catch (err) {
        if (this.writer.inTransaction) this.writer.exec('ROLLBACK')
        throw err
      }
    })
    // The next transaction waits for this one whether it commits or not.
    this.tail = run.catch(() => undefined)
    return run
  }

  /**
   * Fill the text-memo index for expectations written before migration 6.
   * Runs inside `migrate()`'s transaction, and is idempotent so a database
   * rolled back to version 1 and re-migrated does not double-index anything.
   */
  private backfillReferenceIndex(): void {
    const rows = this.writer
      .prepare('SELECT id, tenant_id, reference, memo_type, memo_text FROM expectations')
      .all() as { id: string; tenant_id: string; reference: string; memo_type: string | null; memo_text: Buffer | null }[]
    const insert = this.writer.prepare(
      'INSERT OR IGNORE INTO expectation_reference_index (tenant_id, normalized, expectation_id) VALUES (?, ?, ?)',
    )
    for (const row of rows) {
      const memo: Memo | null =
        row.memo_type === 'text' ? { type: 'text', value: (row.memo_text ?? Buffer.alloc(0)).toString('utf8') } : null
      for (const normalized of expectationReferenceKeys(row.reference, memo)) {
        insert.run(row.tenant_id, normalized, row.id)
      }
    }
  }

  private verifyJournalRules(): void {
    const offenders = new Set<string>()
    const collect = (sql: string) => {
      for (const row of this.writer.prepare(sql).all() as { entry_id: string }[]) offenders.add(row.entry_id)
    }
    collect(`SELECT l.entry_id AS entry_id
               FROM journal_lines l
              GROUP BY l.entry_id, l.asset, l.decimals
             HAVING coalesce(nostro_signed_sum(l.side, l.amount), '') <> '0'`)
    collect(`SELECT e.id AS entry_id
               FROM journal_entries e
              WHERE (SELECT count(*) FROM journal_lines l WHERE l.entry_id = e.id) < 2`)
    collect(`SELECT e.id AS entry_id
               FROM journal_entries e
              WHERE e.movement_id IS NULL
                AND e.kind <> 'opening'
                AND EXISTS (SELECT 1 FROM journal_lines l WHERE l.entry_id = e.id AND l.role IN ('cash', 'issued'))`)
    collect(`SELECT DISTINCT e.id AS entry_id
               FROM journal_lines l
               JOIN journal_entries e ON e.id = l.entry_id
               JOIN movements m ON m.id = e.movement_id
              WHERE l.role IN ('cash', 'issued')
                AND (l.asset <> m.asset OR l.decimals <> m.decimals)`)
    collect(`SELECT e.id AS entry_id
               FROM journal_entries e
               JOIN movements m ON m.id = e.movement_id
              WHERE EXISTS (
                SELECT 1 FROM (
                  SELECT em.movement_id AS movement_id, nostro_cash_sum(l.role, l.side, l.amount) AS net
                  FROM journal_lines l
                  JOIN journal_entries em ON em.id = l.entry_id
                  WHERE em.movement_id IS NOT NULL
                  GROUP BY em.movement_id
                ) cash
                WHERE cash.movement_id = e.movement_id
                  AND coalesce(cash.net, '') NOT IN (
                    '0',
                    CASE m.direction WHEN 'credit' THEN m.amount ELSE '-' || m.amount END
                  )
              )`)
    if (offenders.size > 0) {
      throw new Error(`journal rules migration refused for entries: ${[...offenders].sort().join(', ')}`)
    }
  }

  /** Apply any pending migrations. Safe to call from several processes at once. */
  migrate(): Promise<void> {
    return this.serial(async () => {
      const version = this.writer.pragma('user_version', { simple: true }) as number
      if (version > MIGRATIONS.length) {
        throw new SchemaVersionError(version, MIGRATIONS.length)
      }
      const hasMigrationsTable = (): boolean =>
        this.writer.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'migrations'").get() !== undefined

      if (hasMigrationsTable()) {
        const applied = this.writer.prepare('SELECT version, checksum FROM migrations ORDER BY version').all() as { version: number; checksum: string }[]
        for (const row of applied) {
          if (row.version > MIGRATIONS.length) {
            throw new SchemaVersionError(row.version, MIGRATIONS.length)
          }
          if (!isAcceptedMigrationChecksum(row.version, row.checksum)) {
            throw new SchemaChecksumError(row.version, MIGRATION_CHECKSUMS[row.version - 1] ?? 'unknown', row.checksum)
          }
        }
        const recorded = new Set(applied.map((r) => r.version))
        const now = this.now().getTime()
        const insert = this.writer.prepare('INSERT OR IGNORE INTO migrations (version, checksum, applied_at) VALUES (?, ?, ?)')
        for (let v = 1; v <= version; v++) {
          if (!recorded.has(v)) {
            insert.run(v, MIGRATION_CHECKSUMS[v - 1]!, now)
          }
        }
      }

      for (let v = version + 1; v <= MIGRATIONS.length; v++) {
        // Existing entries are checked before the triggers that assume them.
        if (v === JOURNAL_RULES_MIGRATION && version >= 2) this.verifyJournalRules()
        this.writer.exec(MIGRATIONS[v - 1]!)
        this.writer.pragma(`user_version = ${v}`)
        if (hasMigrationsTable()) {
          const now = this.now().getTime()
          const insert = this.writer.prepare('INSERT OR IGNORE INTO migrations (version, checksum, applied_at) VALUES (?, ?, ?)')
          for (let prev = 1; prev <= v; prev++) {
            insert.run(prev, MIGRATION_CHECKSUMS[prev - 1]!, now)
          }
        }
      }
      if (version < 6) this.backfillReferenceIndex()
      this.versionChecked = true
    })
  }

  /** The database's `user_version`, and the version `migrate()` brings it to. */
  schemaVersion(): Promise<SchemaVersion> {
    const current = this.reader.pragma('user_version', { simple: true }) as number
    return Promise.resolve({ current, latest: MIGRATIONS.length })
  }

  /** Introspect the live SQLite schema and compare against a fresh migration manifest. */
  checkSchema(): Promise<SchemaCheckResult> {
    const actual = introspectSqliteSchema(this.reader, MIGRATIONS.length)
    const fresh = new Database(':memory:')
    try {
      fresh.pragma('foreign_keys = ON')
      registerJournalFunctions(fresh)
      fresh.function('nostro_event_prune_allowed', () => 0)
      fresh.function('nostro_tenant_removal_allowed', () => 0)
      for (let v = 1; v <= MIGRATIONS.length; v++) {
        fresh.exec(MIGRATIONS[v - 1]!)
        fresh.pragma(`user_version = ${v}`)
      }
      const expected = introspectSqliteSchema(fresh, MIGRATIONS.length)
      return Promise.resolve(compareSchemaManifest(expected, actual))
    } finally {
      fresh.close()
    }
  }

  transaction<T>(fn: (tx: StoreTx) => Promise<T>): Promise<T> {
    return this.serial(async () => {
      if (!this.versionChecked) {
        const current = this.writer.pragma('user_version', { simple: true }) as number
        if (current > MIGRATIONS.length) {
          throw new SchemaVersionError(current, MIGRATIONS.length)
        }
        if (current === MIGRATIONS.length) {
          this.versionChecked = true
        }
      }
      const tx = new SqliteTx(this.writer, this.ids, this.now, (allowed) => {
        this.eventPruneAuthorized = allowed
      })
      try {
        return await fn(tx)
      } finally {
        tx.close()
      }
    })
  }

  async loadRecords(
    tenantId: string,
    records: AsyncIterable<DumpRecord> | Iterable<DumpRecord>,
  ): Promise<Record<string, number>> {
    return this.transaction(async (tx) => {
      const db = this.writer
      for (const tbl of ['movements', 'expectations', 'exceptions', 'events', 'journal_entries', 'entities', 'watched_accounts', 'cursors']) {
        const hit = db.prepare(`SELECT 1 FROM ${tbl} WHERE tenant_id = ? LIMIT 1`).get(tenantId)
        if (hit !== undefined) {
          throw new Error(`Tenant ${tenantId} already exists and has records; load refuses non-empty tenants.`)
        }
      }

      const counts: Record<string, number> = {}
      const eventSeqMap = new Map<number, number>()
      const journalSeqMap = new Map<number, number>()
      const deferredCursors: { network: string; source: string; account: string; value: string }[] = []
      const deferredAttempts: Extract<DumpRecord, { kind: 'delivery_attempt' }>['data'][] = []
      const deferredRewinds: Extract<DumpRecord, { kind: 'rewind' }>['data'][] = []
      const deferredBatches: Extract<DumpRecord, { kind: 'export_batch' }>['data'][] = []
      let deferredPruneThrough: number | null = null

      for await (const rec of records) {
        counts[rec.kind] = (counts[rec.kind] ?? 0) + 1
        switch (rec.kind) {
          case 'entity':
            db.prepare('INSERT INTO entities (id, tenant_id, name, created_at) VALUES (?, ?, ?, ?)').run(
              rec.data.id, tenantId, rec.data.name, rec.data.createdAt.getTime(),
            )
            break
          case 'account_entity':
            db.prepare('INSERT INTO account_entities (tenant_id, network, account, entity_id, created_at) VALUES (?, ?, ?, ?, ?)').run(
              tenantId, rec.data.network, rec.data.account, rec.data.entityId, rec.data.createdAt.getTime(),
            )
            break
          case 'account_opening':
            db.prepare('INSERT INTO account_openings (id, tenant_id, network, account, ledger, occurred_at, balances_json, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
              rec.data.id, tenantId, rec.data.network, rec.data.account, rec.data.ledger, rec.data.occurredAt.getTime(), JSON.stringify(rec.data.balances.map(storedOpeningBalance)), rec.data.note, rec.data.createdAt.getTime(),
            )
            break
          case 'watched_account':
            db.prepare('INSERT INTO watched_accounts (tenant_id, account, source, added_at) VALUES (?, ?, ?, ?)').run(
              tenantId, rec.data.account, rec.data.source, rec.data.addedAt.getTime(),
            )
            break
          case 'sync_state':
            db.prepare('INSERT INTO sync_state (tenant_id, network, source, account, cursor, last_attempt_at, last_success_at, caught_up, last_error, last_error_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
              tenantId, rec.data.network, rec.data.source, rec.data.account, rec.data.cursor, rec.data.lastAttemptAt.getTime(), ms(rec.data.lastSuccessAt), rec.data.caughtUp ? 1 : 0, rec.data.lastError, ms(rec.data.lastErrorAt),
            )
            break
          case 'schedule': {
            const [mt, mv, mb] = memoColumns(rec.data.memo)
            db.prepare('INSERT INTO schedules (id, tenant_id, reference_pattern, account, direction, asset, decimals, amount, memo_type, memo_value, memo_text, payers, cadence, start_at, end_at, ended_at, created_at, updated_at, due_after_days, expires_after_days, generated_through) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
              rec.data.id, tenantId, rec.data.referencePattern, rec.data.account, rec.data.direction, rec.data.amount.asset, rec.data.amount.decimals, rec.data.amount.raw.toString(), mt, mv, mb, JSON.stringify(rec.data.payers), JSON.stringify(rec.data.cadence), rec.data.startAt.getTime(), ms(rec.data.endAt), ms(rec.data.endedAt), rec.data.createdAt.getTime(), rec.data.updatedAt.getTime(), rec.data.dueAfterDays, rec.data.expiresAfterDays, ms(rec.data.generatedThrough),
            )
            break
          }
          case 'expectation': {
            const [mt, mv, mb] = memoColumns(rec.data.memo)
            db.prepare('INSERT INTO expectations (id, tenant_id, reference, account, direction, asset, decimals, amount, muxed_id, memo_type, memo_value, memo_text, payers, due_at, expires_at, status, cancel_reason, metadata, fingerprint_suffix, created_at, updated_at, schedule_id, schedule_period) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
              rec.data.id, tenantId, rec.data.reference, rec.data.account, rec.data.direction, rec.data.amount.asset, rec.data.amount.decimals, rec.data.amount.raw.toString(), rec.data.muxedId == null ? null : rec.data.muxedId.toString(), mt, mv, mb, JSON.stringify(rec.data.payers), ms(rec.data.dueAt), ms(rec.data.expiresAt), rec.data.status, rec.data.cancelReason, JSON.stringify(rec.data.metadata), rec.data.fingerprintSuffix == null ? null : rec.data.fingerprintSuffix.toString(), rec.data.createdAt.getTime(), rec.data.updatedAt.getTime(), rec.data.scheduleId ?? null, rec.data.schedulePeriod ?? null,
            )
            for (const normalized of expectationReferenceKeys(rec.data.reference, rec.data.memo)) {
              db.prepare('INSERT OR IGNORE INTO expectation_reference_index (tenant_id, normalized, expectation_id) VALUES (?, ?, ?)').run(tenantId, normalized, rec.data.id)
            }
            break
          }
          case 'movement': {
            const [mt, mv, mb] = memoColumns(rec.data.memo)
            db.prepare('INSERT INTO movements (id, tenant_id, network, source, external_id, revision, account, entity_id, direction, kind, asset, decimals, amount, counterparty, muxed_id, memo_type, memo_value, memo_text, ledger, tx_hash, operation_id, occurred_at, enrichment, disposition, ignored_reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
              rec.data.id, tenantId, rec.data.network, rec.data.source, rec.data.externalId, rec.data.revision, rec.data.account, rec.data.entityId, rec.data.direction, rec.data.kind, rec.data.amount.asset, rec.data.amount.decimals, rec.data.amount.raw.toString(), rec.data.counterparty, rec.data.muxedId == null ? null : rec.data.muxedId.toString(), mt, mv, mb, rec.data.ledger, rec.data.txHash, rec.data.operationId, rec.data.occurredAt.getTime(), rec.data.enrichment, rec.data.disposition, rec.data.ignoredReason, rec.data.createdAt.getTime(),
            )
            break
          }
          case 'allocation':
            db.prepare('INSERT INTO allocations (id, tenant_id, movement_id, expectation_id, asset, decimals, amount, strategy, score, decision, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
              rec.data.id, tenantId, rec.data.movementId, rec.data.expectationId, rec.data.amount.asset, rec.data.amount.decimals, rec.data.amount.raw.toString(), rec.data.strategy, rec.data.score, rec.data.decision == null ? null : JSON.stringify(rec.data.decision), rec.data.createdAt.getTime(),
            )
            break
          case 'exception':
            db.prepare('INSERT INTO exceptions (id, tenant_id, code, status, movement_id, expectation_id, account, asset, decimals, amount, detail, evidence, opened_at, resolved_at, resolution_note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
              rec.data.id, tenantId, rec.data.code, rec.data.status, rec.data.movementId, rec.data.expectationId, rec.data.account, rec.data.amount?.asset ?? null, rec.data.amount?.decimals ?? null, rec.data.amount?.raw.toString() ?? null, rec.data.detail, JSON.stringify(rec.data.evidence), rec.data.openedAt.getTime(), ms(rec.data.resolvedAt), rec.data.resolutionNote,
            )
            break
          case 'decision':
            db.prepare('INSERT INTO decisions (tenant_id, movement_id, decided_at, snapshot) VALUES (?, ?, ?, ?)').run(
              tenantId, rec.data.movementId, rec.data.decidedAt.getTime(), JSON.stringify(rec.data.snapshot),
            )
            break
          case 'internal_transfer_link':
            db.prepare('INSERT INTO internal_transfer_links (id, tenant_id, network, tx_hash, movement_a, movement_b, same_entity, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
              rec.data.id, tenantId, rec.data.network, rec.data.txHash, rec.data.movementIds[0], rec.data.movementIds[1], rec.data.sameEntity ? 1 : 0, rec.data.createdAt.getTime(),
            )
            break
          case 'movement_source_record':
            await tx.insertMovementSourceRecords([{ ...rec.data, tenantId }])
            break
          case 'refund_link':
            db.prepare('INSERT INTO refund_links (id, tenant_id, credit_movement_id, refund_movement_id, asset, decimals, amount, residual_amount, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
              rec.data.id, tenantId, rec.data.creditMovementId, rec.data.refundMovementId, rec.data.amount.asset, rec.data.amount.decimals, rec.data.amount.raw.toString(), rec.data.residualAmount.raw.toString(), rec.data.createdAt.getTime(),
            )
            break
          case 'movement_valuation':
            db.prepare('INSERT INTO movement_valuations (tenant_id, movement_id, reporting_asset, price_n, price_d, price_source, price_timestamp, decimals, value, valued_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
              tenantId, rec.data.movementId, rec.data.reportingAsset, rec.data.priceNumerator.toString(), rec.data.priceDenominator.toString(), rec.data.priceSource, rec.data.priceTimestamp.getTime(), rec.data.value.decimals, rec.data.value.raw.toString(), rec.data.valuedAt.getTime(),
            )
            break
          case 'journal_period':
            db.prepare('INSERT INTO journal_period_actions (tenant_id, action, closed_through, note, reason, created_at) VALUES (?, ?, ?, ?, NULL, ?)').run(
              tenantId, 'close', rec.data.through.getTime(), rec.data.note, rec.data.closedAt.getTime(),
            )
            break
          case 'journal_entry': {
            rec.data.lines.forEach((line, idx) => {
              db.prepare('INSERT INTO journal_lines (entry_id, line_no, tenant_id, account, entity_id, role, side, asset, decimals, amount, expectation_id, exception_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
                rec.data.id, idx + 1, tenantId, line.account, line.entityId ?? null, line.role, line.side, line.amount.asset, line.amount.decimals, line.amount.raw.toString(), line.expectationId, line.exceptionId,
              )
            })
            const row = db.prepare('INSERT INTO journal_entries (id, tenant_id, movement_id, posting_no, kind, effective_at, posted_at, description) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq').get(
              rec.data.id, tenantId, rec.data.movementId, rec.data.postingNo, rec.data.kind, rec.data.effectiveAt.getTime(), rec.data.postedAt.getTime(), rec.data.description,
            ) as { seq: number }
            journalSeqMap.set(rec.data.seq, row.seq)
            break
          }
          case 'export_batch':
            deferredBatches.push(rec.data)
            break
          case 'accrual_mode':
            db.prepare('INSERT OR REPLACE INTO accrual_modes (tenant_id, active) VALUES (?, ?)').run(tenantId, rec.data.enabled ? 1 : 0)
            break
          case 'event': {
            const row = db.prepare('INSERT INTO events (id, tenant_id, type, subject_id, payload, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING seq').get(
              rec.data.id, tenantId, rec.data.type, rec.data.subjectId, JSON.stringify(rec.data.payload), rec.data.createdAt.getTime(),
            ) as { seq: number }
            eventSeqMap.set(rec.data.seq, row.seq)
            break
          }
          case 'event_prune_state':
            deferredPruneThrough = rec.data.prunedThrough
            break
          case 'cursor':
            deferredCursors.push(rec.data)
            break
          case 'delivery_attempt':
            deferredAttempts.push(rec.data)
            break
          case 'rewind':
            deferredRewinds.push(rec.data)
            break
        }
      }

      const mapEventSeq = eventSeqMapper(eventSeqMap)

      if (deferredPruneThrough !== null) {
        db.prepare('INSERT OR REPLACE INTO event_prune_state (tenant_id, pruned_through) VALUES (?, ?)').run(
          tenantId, mapEventSeq(deferredPruneThrough),
        )
      }
      for (const c of deferredCursors) {
        const val = isOutboxCursor(c) ? String(mapEventSeq(Number(c.value))) : c.value
        db.prepare('INSERT OR REPLACE INTO cursors (tenant_id, network, source, account, value) VALUES (?, ?, ?, ?, ?)').run(
          tenantId, c.network, c.source, c.account, val,
        )
      }
      for (const a of oldestFirst(deferredAttempts)) {
        db.prepare('INSERT INTO webhook_delivery_attempts (id, tenant_id, consumer, event_id, event_seq, attempt_at, http_status, error, duration_ms, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
          a.id, tenantId, a.consumer, a.eventId, mapEventSeq(a.eventSeq), a.at.getTime(), a.httpStatus, a.error, a.durationMs, a.outcome,
        )
      }
      for (const r of oldestFirst(deferredRewinds)) {
        db.prepare('INSERT INTO webhook_rewinds (id, tenant_id, consumer, from_seq, to_seq, actor, at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          r.id, tenantId, r.consumer, mapEventSeq(r.fromSeq), mapEventSeq(r.toSeq), r.actor, r.at.getTime(),
        )
      }
      for (const b of deferredBatches) {
        db.prepare('INSERT INTO export_batches (tenant_id, destination, number, format, first_seq, last_seq, entity_id, line_count, totals, checksum, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
          tenantId, b.destination, b.number, b.format, journalSeqMap.get(b.firstSeq) ?? b.firstSeq, journalSeqMap.get(b.lastSeq) ?? b.lastSeq, b.entityId, b.lineCount, JSON.stringify(b.totals), b.checksum, b.createdAt.getTime(),
        )
      }

      await verifyLoadedMovements(tx, tenantId)
      return counts
    })
  }

  async listTenants(): Promise<TenantSummary[]> {
    const rows = this.reader.prepare(`
      SELECT
        tenant_id,
        SUM(movements) AS movements,
        SUM(journal_entries) AS journal_entries,
        SUM(open_exceptions) AS open_exceptions,
        MIN(first_at) AS first_at,
        MAX(last_at) AS last_at
      FROM (
        SELECT tenant_id, COUNT(*) AS movements, 0 AS journal_entries, 0 AS open_exceptions, MIN(created_at) AS first_at, MAX(created_at) AS last_at FROM movements GROUP BY tenant_id
        UNION ALL SELECT tenant_id, 0, COUNT(*), 0, MIN(posted_at), MAX(posted_at) FROM journal_entries GROUP BY tenant_id
        UNION ALL SELECT tenant_id, 0, 0, SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END), MIN(opened_at), MAX(COALESCE(resolved_at, opened_at)) FROM exceptions GROUP BY tenant_id
        UNION ALL SELECT tenant_id, 0, 0, 0, MIN(created_at), MAX(updated_at) FROM expectations GROUP BY tenant_id
        UNION ALL SELECT tenant_id, 0, 0, 0, MIN(created_at), MAX(created_at) FROM allocations GROUP BY tenant_id
        UNION ALL SELECT tenant_id, 0, 0, 0, MIN(decided_at), MAX(decided_at) FROM decisions GROUP BY tenant_id
        UNION ALL SELECT tenant_id, 0, 0, 0, MIN(created_at), MAX(created_at) FROM events GROUP BY tenant_id
        UNION ALL SELECT tenant_id, 0, 0, 0, MIN(created_at), MAX(updated_at) FROM schedules GROUP BY tenant_id
        UNION ALL SELECT tenant_id, 0, 0, 0, MIN(created_at), MAX(created_at) FROM journal_period_actions GROUP BY tenant_id
        UNION ALL SELECT tenant_id, 0, 0, 0, MIN(created_at), MAX(created_at) FROM refund_links GROUP BY tenant_id
        UNION ALL SELECT tenant_id, 0, 0, 0, MIN(created_at), MAX(created_at) FROM internal_transfer_links GROUP BY tenant_id
        UNION ALL SELECT tenant_id, 0, 0, 0, MIN(valued_at), MAX(valued_at) FROM movement_valuations GROUP BY tenant_id
        UNION ALL SELECT tenant_id, 0, 0, 0, MIN(created_at), MAX(created_at) FROM account_openings GROUP BY tenant_id
        UNION ALL SELECT tenant_id, 0, 0, 0, MIN(created_at), MAX(created_at) FROM entities GROUP BY tenant_id
        UNION ALL SELECT tenant_id, 0, 0, 0, MIN(created_at), MAX(created_at) FROM account_entities GROUP BY tenant_id
        UNION ALL SELECT tenant_id, 0, 0, 0, MIN(created_at), MAX(created_at) FROM api_keys GROUP BY tenant_id
        UNION ALL SELECT tenant_id, 0, 0, 0, MIN(added_at), MAX(added_at) FROM watched_accounts GROUP BY tenant_id
        UNION ALL SELECT tenant_id, 0, 0, 0, MIN(last_attempt_at), MAX(last_attempt_at) FROM sync_state GROUP BY tenant_id
        UNION ALL SELECT tenant_id, 0, 0, 0, MIN(attempt_at), MAX(attempt_at) FROM webhook_delivery_attempts GROUP BY tenant_id
        UNION ALL SELECT tenant_id, 0, 0, 0, MIN(at), MAX(at) FROM webhook_rewinds GROUP BY tenant_id
        UNION ALL SELECT tenant_id, 0, 0, 0, MIN(created_at), MAX(created_at) FROM export_batches GROUP BY tenant_id
        UNION ALL SELECT tenant_id, 0, 0, 0, MIN(CASE WHEN last_exported_at < 100000000000 THEN last_exported_at * 1000 ELSE last_exported_at END), MAX(CASE WHEN last_exported_at < 100000000000 THEN last_exported_at * 1000 ELSE last_exported_at END) FROM exports GROUP BY tenant_id
        UNION ALL SELECT DISTINCT tenant_id, 0, 0, 0, NULL, NULL FROM cursors
        UNION ALL SELECT DISTINCT tenant_id, 0, 0, 0, NULL, NULL FROM expectation_reference_index
        UNION ALL SELECT DISTINCT tenant_id, 0, 0, 0, NULL, NULL FROM accrual_modes
        UNION ALL SELECT DISTINCT tenant_id, 0, 0, 0, NULL, NULL FROM event_prune_state
      )
      GROUP BY tenant_id
      ORDER BY tenant_id
    `).all() as { tenant_id: string; movements: number; journal_entries: number; open_exceptions: number; first_at: number | null; last_at: number | null }[]

    return rows.map((r) => ({
      tenantId: r.tenant_id,
      movements: Number(r.movements),
      journalEntries: Number(r.journal_entries),
      openExceptions: Number(r.open_exceptions),
      firstActivity: r.first_at === null ? null : new Date(Number(r.first_at)),
      lastActivity: r.last_at === null ? null : new Date(Number(r.last_at)),
    }))
  }

  async removeTenant(input: RemoveTenantInput): Promise<TenantRemovalRecord> {
    validateRemoveTenantInput(input)
    const { tenantId, actor, reason, dryRun } = input
    if (dryRun) {
      const watchedAccounts = (
        this.reader.prepare('SELECT account FROM watched_accounts WHERE tenant_id = ? ORDER BY account').all(tenantId) as { account: string }[]
      ).map((r) => r.account)
      const activeApiKeys = this.reader
        .prepare('SELECT id, label FROM api_keys WHERE tenant_id = ? AND revoked_at IS NULL ORDER BY id')
        .all(tenantId) as { id: string; label: string }[]
      const counts: Record<string, number> = {}
      for (const table of TENANT_DELETE_ORDER) {
        const row = this.reader.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE tenant_id = ?`).get(tenantId) as { n: number }
        counts[table] = Number(row.n)
      }
      return {
        id: this.ids(),
        tenantId,
        removedAt: this.now(),
        actor,
        reason,
        counts,
        blockers: { watchedAccounts, activeApiKeys },
      }
    }

    return this.serial(async () => {
      const watchedAccounts = (
        this.writer.prepare('SELECT account FROM watched_accounts WHERE tenant_id = ? ORDER BY account').all(tenantId) as { account: string }[]
      ).map((r) => r.account)
      const activeApiKeys = this.writer
        .prepare('SELECT id, label FROM api_keys WHERE tenant_id = ? AND revoked_at IS NULL ORDER BY id')
        .all(tenantId) as { id: string; label: string }[]
      assertNoRemovalBlockers(tenantId, { watchedAccounts, activeApiKeys })

      const counts: Record<string, number> = {}
      this.tenantRemovalId = tenantId
      try {
        for (const table of TENANT_DELETE_ORDER) {
          const info = this.writer.prepare(`DELETE FROM ${table} WHERE tenant_id = ?`).run(tenantId)
          counts[table] = Number(info.changes)
        }
      } finally {
        this.tenantRemovalId = null
      }

      const id = this.ids()
      const removedAt = this.now()
      this.writer
        .prepare(
          `INSERT INTO tenant_removals (id, removed_tenant_id, removed_at, actor, reason, row_counts)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(id, tenantId, removedAt.getTime(), actor, reason, JSON.stringify(counts))
      return { id, tenantId, removedAt, actor, reason, counts }
    })
  }

  async close(): Promise<void> {
    // Let queued transactions finish before the connections go away.
    await this.tail
    this.reader.close()
    this.writer.close()
  }
}

const normalizeSql = (sql: string | null): string =>
  (sql ?? '').replace(/\s+/g, ' ').trim()

/** Introspect a SQLite database into a canonical SchemaManifest. */
export function introspectSqliteSchema(db: Database.Database, version = MIGRATIONS.length): SchemaManifest {
  const tableRows = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as { name: string; sql: string | null }[]

  const tables: Record<string, SchemaTableManifest> = {}
  for (const t of tableRows) {
    const colRows = db.pragma(`table_info("${t.name}")`) as {
      name: string
      type: string
      notnull: number
      pk: number
    }[]
    const columns: Record<string, { type: string; nullable: boolean }> = {}
    for (const c of colRows) {
      columns[c.name] = { type: c.type.toUpperCase(), nullable: c.notnull === 0 && c.pk === 0 }
    }

    const indexRows = db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all(t.name) as { name: string; sql: string | null }[]
    const indexes: Record<string, string> = {}
    for (const idx of indexRows) {
      indexes[idx.name] = normalizeSql(idx.sql)
    }

    const triggerRows = db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? ORDER BY name")
      .all(t.name) as { name: string; sql: string | null }[]
    const triggers: Record<string, string> = {}
    for (const trg of triggerRows) {
      triggers[trg.name] = normalizeSql(trg.sql)
    }

    const constraints: Record<string, string> = {}
    const tableSql = normalizeSql(t.sql)
    if (tableSql !== '') {
      constraints['__ddl__'] = tableSql
    }

    tables[t.name] = { columns, indexes, constraints, triggers }
  }

  return { version, tables }
}
