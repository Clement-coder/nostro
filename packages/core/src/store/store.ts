/**
 * The storage contract every backend implements.
 *
 * Writes exist only on `StoreTx`, which is only reachable inside
 * `store.transaction()`. That is deliberate: ADR 0005 requires the ingest
 * cursor to advance in the same transaction as the movements it covers, and
 * the cleanest way to make that impossible to get wrong is to offer no way to
 * write outside a transaction at all.
 *
 * The constraints below are part of the contract, not suggestions. Every store
 * must enforce them itself — Postgres with constraints and row locks, the
 * memory store in code — and the shared conformance suite checks that they do.
 */
import type {
  AccountEntity,
  AccountEntityQuery,
  AccountOpening,
  Allocation,
  CursorKey,
  DecisionQuery,
  DecisionRecord,
  Direction,
  Disposition,
  Entity,
  EntityQuery,
  ExceptionCode,
  ExceptionRecord,
  ExceptionStatus,
  Expectation,
  ExpectationStatus,
  InternalTransferLink,
  InternalTransferQuery,
  JournalEntry,
  Movement,
  MovementKind,
  NewAllocation,
  NewDecisionSnapshot,
  NewException,
  ExpectationChanges,
  NewExpectation,
  NewSchedule,
  NewJournalEntry,
  NewMovement,
  MovementValuation,
  NewAccountEntity,
  NewAccountOpening,
  NewEntity,
  NewInternalTransferLink,
  NewMovementValuation,
  ValuationQuery,
} from '../model/index.js'
import type { Money } from '../money/index.js'
import type { AssetId } from '../money/index.js'
import type { EventQuery, OutboxEvent, PruneEventsResult } from './events.js'
import type { SchemaCheckResult } from './schema-manifest.js'
import type { Schedule, ScheduleQuery } from '../model/index.js'
export type { DecisionQuery, NewDecisionSnapshot }
import type {
  DeliveryAttempt,
  DeliveryAttemptQuery,
  NewDeliveryAttempt,
  Rewind,
  RewindInput,
  RewindQuery,
} from './delivery.js'

export const STORE_CONTRACT_VERSION = '1.0.0'

export interface MovementQuery {
  readonly tenantId: string
  /** Restrict to these ids; an empty list matches no movements. */
  readonly ids?: readonly string[]
  readonly txHash?: string
  readonly disposition?: Disposition
  readonly account?: string
  readonly entityId?: string
  readonly counterparty?: string
  readonly kind?: MovementKind
  readonly asset?: AssetId
  readonly direction?: Direction
  readonly amount?: Money
  readonly minAmount?: Money
  readonly maxAmount?: Money
  /** Inclusive lower bound for ledger. */
  readonly fromLedger?: number
  /** Exclusive upper bound for ledger. */
  readonly toLedger?: number
  /** Occurred on or after this instant. */
  readonly occurredFrom?: Date
  /** Occurred strictly before this instant. */
  readonly occurredBefore?: Date
  /** Return movements with `seq` greater than this (or less than this when `order` is `'desc'`). */
  readonly afterSeq?: number
  readonly order?: 'asc' | 'desc'
  readonly limit?: number
}

export interface AccountOpeningQuery {
  readonly tenantId: string
  readonly network?: string
  readonly account?: string
  readonly limit?: number
}

export interface ExpectationQuery {
  /** Inclusive upper bound. Excludes expectations without an expiry. */
  readonly expiresBefore?: Date
  readonly tenantId: string
  /** Restrict to these ids; an empty list matches no expectations. */
  readonly ids?: readonly string[]
  readonly account?: string
  readonly asset?: AssetId
  readonly direction?: Direction
  readonly amount?: Money
  readonly minAmount?: Money
  readonly maxAmount?: Money
  readonly dueFrom?: Date
  readonly dueTo?: Date
  /** When set, return only open or partially_paid expectations with `dueAt < overdueBefore`. */
  readonly overdueBefore?: Date
  readonly referencePrefix?: string
  readonly status?: readonly ExpectationStatus[]
  readonly muxedId?: bigint
  /** Return expectations with `seq` greater than this (or less than this when `order` is `'desc'`). */
  readonly afterSeq?: number
  readonly order?: 'asc' | 'desc'
  readonly limit?: number
}

export interface AllocationQuery {
  readonly id?: string
  readonly includeReversed?: boolean
  readonly tenantId: string
  readonly movementId?: string
  readonly movementIds?: readonly string[]
  readonly expectationId?: string
  readonly expectationIds?: readonly string[]
}

export interface SumAllocationsQuery {
  readonly tenantId: string
  readonly expectationIds: readonly string[]
}

export interface ExceptionQuery {
  readonly tenantId: string
  /** Restrict to these ids; an empty list matches no exceptions. */
  readonly ids?: readonly string[]
  readonly status?: ExceptionStatus
  readonly code?: ExceptionCode
  readonly movementId?: string
  readonly movementIds?: readonly string[]
  readonly expectationId?: string
  readonly expectationIds?: readonly string[]
  /** Return exceptions with `seq` greater than this (or less than this when `order` is `'desc'`). */
  readonly afterSeq?: number
  readonly order?: 'asc' | 'desc'
  readonly limit?: number
}

/** A re-delivered movement whose facts differ from what was first recorded. */
export interface MovementConflict {
  readonly existing: Movement
  readonly incoming: NewMovement
}

export interface SourceRecord {
  readonly tenantId: string
  readonly network: string
  readonly kind: 'effect' | 'operation' | 'transaction'
  readonly id: string
  readonly digest: string
  readonly json: import('../model/index.js').Json
  readonly firstSeenAt: Date
}

export interface MovementSourceRecord extends SourceRecord { readonly movementId: string }

export interface InsertMovementsResult {
  /** Newly recorded movements, in ingest order. */
  readonly inserted: readonly Movement[]
  /** Re-deliveries identical to what is already recorded. Safe to ignore. */
  readonly duplicates: readonly Movement[]
  /**
   * Re-deliveries that disagree with the recorded facts. The recorded row is
   * left untouched; the caller decides whether to record a
   * `SOURCE_GAP_DETECTED` exception. Reingest reports changed facts but does
   * not rewrite movements or their journal entries.
   */
  readonly conflicts: readonly MovementConflict[]
}

export interface Resolution {
  readonly status: Exclude<ExceptionStatus, 'open'>
  readonly note: string
}

/** The current accounting-period close for one tenant, or no close. */
export interface JournalPeriod {
  readonly tenantId: string
  /** Inclusive upper bound for effective dates. */
  readonly through: Date
  readonly note: string | null
  readonly closedAt: Date
}

/**
 * One action from the append-only period history: a close or a reopen, as it
 * was recorded. Closes may carry a note and, when blockers were accepted, the
 * acceptance reason and the blocker counts the close ran with.
 */
export interface JournalPeriodAction {
  readonly tenantId: string
  readonly action: 'close' | 'reopen'
  /** The close's inclusive upper bound; `null` for a reopen. */
  readonly through: Date | null
  /** A free-text close note; `null` when absent. */
  readonly note: string | null
  /** A reopen's reason; `null` for closes. */
  readonly reason: string | null
  /** Why blockers were accepted at close time; `null` when the close ran clean or pre-dates this field. */
  readonly acceptedOpen: string | null
  /** Blocker counts recorded with the close; empty for clean closes and reopens. */
  readonly blockerCounts: Readonly<Record<string, number>>
  readonly at: Date
}

/** An immutable return of money to its original credit, in that credit's asset. */
export interface RefundLink {
  readonly id: string
  readonly tenantId: string
  readonly creditMovementId: string
  readonly refundMovementId: string
  readonly amount: Money
  /** Part returning previously unallocated money; the remainder is a sales return expense. */
  readonly residualAmount: Money
  readonly createdAt: Date
}
export interface RefundQuery {
  readonly tenantId: string
  readonly creditMovementId?: string
  readonly refundMovementId?: string
  readonly movementIds?: readonly string[]
}

/**
 * An API key as the store keeps it. The plain key is never here: only its
 * SHA-256 digest, as lowercase hex. Scopes are opaque to the store; the
 * server defines what they mean.
 */
export interface ApiKeyRow {
  readonly id: string
  readonly tenantId: string
  readonly label: string
  readonly digest: string
  readonly scopes: readonly string[]
  readonly createdAt: Date
  readonly revokedAt: Date | null
  readonly lastUsedAt: Date | null
}

export interface NewApiKeyRow {
  readonly id: string
  readonly tenantId: string
  readonly label: string
  readonly digest: string
  readonly scopes: readonly string[]
  readonly createdAt: Date
}

export type ApiWritePhase = 'started' | 'finished'

export interface NewApiWriteRow {
  readonly requestId: string
  readonly phase: ApiWritePhase
  readonly tenantId: string
  readonly occurredAt: Date
  readonly keyId: string
  readonly keyLabel: string | null
  readonly method: 'POST' | 'DELETE'
  readonly operationId: string
  readonly subjectId: string | null
  readonly bodySha256: string | null
  readonly statusCode: number | null
  readonly problemCode: string | null
}

export interface ApiWriteRow extends NewApiWriteRow {
  readonly seq: number
}

export interface ApiWriteAuditEntry {
  readonly seq: number
  readonly requestId: string
  readonly tenantId: string
  readonly startedAt: Date
  readonly finishedAt: Date | null
  readonly keyId: string
  readonly keyLabel: string | null
  readonly method: 'POST' | 'DELETE'
  readonly operationId: string
  readonly subjectId: string | null
  readonly bodySha256: string | null
  readonly statusCode: number | null
  readonly problemCode: string | null
}

export interface ApiWriteQuery {
  readonly tenantId: string
  readonly keyId?: string
  readonly subjectId?: string
  readonly operationId?: string
  readonly from?: Date
  readonly to?: Date
  readonly afterSeq?: number
  readonly order?: 'asc' | 'desc'
  readonly limit?: number
}

/** An account the tenant's worker syncs: from the config file (`config`) or added through the API. */
export interface WatchedAccountRow {
  readonly tenantId: string
  readonly account: string
  readonly source: 'config' | 'api'
  readonly addedAt: Date
}

/**
 * Where sync stands for one (tenant, network, source, account). Written by
 * the worker after each pull, so it works across processes. `caughtUp` means
 * the last pull returned everything there was, without an error.
 */
export interface SyncStateRow {
  readonly tenantId: string
  readonly network: string
  readonly source: string
  readonly account: string
  readonly cursor: string | null
  readonly lastAttemptAt: Date
  readonly lastSuccessAt: Date | null
  readonly caughtUp: boolean
  readonly lastError: string | null
  readonly lastErrorAt: Date | null
}

/** Read access. Every lookup is scoped by tenant; ids from another tenant read as absent. */
export interface StoreReader extends JournalReader {
  listMovementSourceRecords(tenantId: string, movementId: string): Promise<SourceRecord[]>
  /** Read the private rematch position and latest invoice event in one round trip. */
  rematchWindow(key: CursorKey): Promise<{ position: number | null; latest: number; pruned: number }>
  getEntity(tenantId: string, id: string): Promise<Entity | null>
  listEntities(query: EntityQuery): Promise<Entity[]>
  getAccountEntity(tenantId: string, network: string, account: string): Promise<AccountEntity | null>
  listAccountEntities(query: AccountEntityQuery): Promise<AccountEntity[]>
  getInternalTransferLink(tenantId: string, id: string): Promise<InternalTransferLink | null>
  listInternalTransferLinks(query: InternalTransferQuery): Promise<InternalTransferLink[]>
  getAccountOpening(tenantId: string, network: string, account: string): Promise<AccountOpening | null>
  listAccountOpenings(query: AccountOpeningQuery): Promise<AccountOpening[]>
  /** The key with this digest, revoked or not, or null. Used by the server's authentication. */
  findApiKeyByDigest(digest: string): Promise<ApiKeyRow | null>
  /** Every key, or only one tenant's, oldest first. Never returns a plain key. */
  listApiKeys(tenantId?: string): Promise<ApiKeyRow[]>
  listWatchedAccounts(tenantId: string): Promise<WatchedAccountRow[]>
  listSyncState(tenantId: string): Promise<SyncStateRow[]>
  listRefundLinks(query: RefundQuery): Promise<RefundLink[]>
  accrualGetMode(tenantId: string): Promise<boolean>
  getMovement(tenantId: string, id: string): Promise<Movement | null>
  listMovements(query: MovementQuery): Promise<Movement[]>
  getExpectation(tenantId: string, id: string): Promise<Expectation | null>
  getExpectationByReference(tenantId: string, reference: string): Promise<Expectation | null>
  /**
   * Find expectations indexed under a normalised reference key: the key is
   * compared with both the normalised `reference` and the normalised requested
   * text memo. Several expectations can share a key, so this returns a list.
   * Settled and cancelled expectations are included; the caller decides what
   * a match means. An empty key matches nothing.
   */
  getExpectationsByNormalizedReference(tenantId: string, key: string): Promise<Expectation[]>
  listExpectations(query: ExpectationQuery): Promise<Expectation[]>
  getSchedule(tenantId: string, id: string): Promise<Schedule | null>
  listSchedules(query: ScheduleQuery): Promise<Schedule[]>
  listAllocations(query: AllocationQuery): Promise<Allocation[]>
  /** Sum allocated raw amounts per expectation id, computed by the store. */
  sumAllocations(query: SumAllocationsQuery): Promise<Map<string, bigint>>
  /** The recorded decision for a movement, including exceptions and ignores. */
  getDecision(tenantId: string, movementId: string): Promise<DecisionRecord | null>
  /** Decisions in decision order, bounded by an optional time range and limit. */
  listDecisions(query: DecisionQuery): Promise<DecisionRecord[]>
  getException(tenantId: string, id: string): Promise<ExceptionRecord | null>
  listExceptions(query: ExceptionQuery): Promise<ExceptionRecord[]>
  getJournalPeriod(tenantId: string): Promise<JournalPeriod | null>
  /** Every close and reopen this tenant has recorded, oldest first, from the append-only history. */
  listJournalPeriodHistory(tenantId: string): Promise<JournalPeriodAction[]>
  getCursor(key: CursorKey): Promise<string | null>
  /** The event log, in `seq` order. Events are written by the store itself; see `events.ts`. */
  listEvents(query: EventQuery): Promise<OutboxEvent[]>
  getValuation(tenantId: string, movementId: string): Promise<MovementValuation | null>
  listValuations(query: ValuationQuery): Promise<MovementValuation[]>
  /** Highest event sequence intentionally removed for this tenant, or zero. */
  getEventsPrunedThrough(tenantId: string): Promise<number>
  /** Highest event sequence written for this tenant, or zero. */
  getLatestEventSeq(tenantId: string): Promise<number>
  /** Delivery attempts, newest first. A separate, prunable table; the event log is untouched. */
  listDeliveryAttempts(query: DeliveryAttemptQuery): Promise<DeliveryAttempt[]>
  /** Every consumer with an outbox cursor, attempt or rewind in this tenant. */
  listDeliveryConsumers(tenantId: string): Promise<string[]>
  /** Rewind audit records, newest first. */
  listRewinds(query: RewindQuery): Promise<Rewind[]>
  /** API write audit entries, joining started and finished rows per request. */
  listApiWrites(query: ApiWriteQuery): Promise<ApiWriteAuditEntry[]>
}

/**
 * Read and write access within a single transaction.
 *
 * `getCursor` and `getMovement` here are locking reads: once a transaction
 * has read a cursor or a movement, no other transaction can read or write it
 * until the first ends. That is what makes the compare-and-set in `sync()`
 * hold when two workers race, and what lets two reconcilers skip a movement
 * the other has just handled instead of colliding on it. A SQL store must
 * lock the row (creating a cursor row if absent) rather than rely on its
 * default isolation level.
 */
export interface StoreTx extends StoreReader, JournalTx {
  insertMovementSourceRecords(records: readonly MovementSourceRecord[]): Promise<void>
  /** Lock the invoice before checking its state for a write. */
  getExpectation(tenantId: string, id: string, lock?: boolean): Promise<Expectation | null>
  /** Lock the movement and invoice, mark the live allocation reversed and recompute invoice status. */
  reverseAllocation(tenantId: string, allocationId: string, reason: string): Promise<Allocation>
  insertEntity(entity: NewEntity): Promise<Entity>
  assignAccountEntity(assignment: NewAccountEntity): Promise<AccountEntity>
  linkInternalTransfer(link: NewInternalTransferLink): Promise<InternalTransferLink>
  insertAccountOpening(opening: NewAccountOpening): Promise<AccountOpening>
  linkRefund(tenantId: string, creditMovementId: string, refundMovementId: string): Promise<RefundLink>
  postAccrualExpectation(expectationId: string, tenantId: string, direction: Direction, amount: Money, reference: string): Promise<void>
  /** Lock the tenant's close state until this transaction ends, then return it. */
  lockJournalPeriod(tenantId: string): Promise<JournalPeriod | null>
  /**
   * Append a close action. The implementation acquires the tenant period lock.
   * Refuses `journal_period_backwards` when a close is already active at or
   * past `through`: reopen, which asks for a reason, is the way back.
   * `acceptedOpen` records why blockers were accepted, with their counts in
   * `blockerCounts`.
   */
  closeJournalPeriod(
    tenantId: string,
    through: Date,
    note: string | null,
    acceptedOpen?: string | null,
    blockerCounts?: Readonly<Record<string, number>>,
  ): Promise<void>
  /** Append a reopen action. The implementation acquires the tenant period lock. */
  reopenJournalPeriod(tenantId: string, reason: string): Promise<void>

  /**
   * Record movements, deduplicated on `(tenantId, network, source, externalId)`.
   * Never overwrites: a re-delivery is reported as a duplicate or a conflict.
   */
  insertMovements(batch: readonly NewMovement[]): Promise<InsertMovementsResult>

  /**
   * Move a movement to a new disposition, writing a `movement.decided` event
   * if it changed. The store refuses a disposition the
   * movement's allocations and exceptions do not support:
   * - `allocated` needs allocations summing to the full amount
   * - `partial` needs some allocation and an open exception on the movement
   * - `exception` needs at least one exception on the movement
   * - `ignored` needs a reason
   */
  setDisposition(
    tenantId: string,
    movementId: string,
    disposition: Disposition,
    reason?: string,
  ): Promise<Movement>

  setCursor(key: CursorKey, value: string): Promise<void>

  /** Fails with `api_key_digest_unique` if the digest is already stored. */
  insertApiKey(key: NewApiKeyRow): Promise<ApiKeyRow>
  /**
   * Revoke a key. Revoking one already revoked keeps its first time. Fails
   * with `NotFoundError` for an unknown id.
   */
  revokeApiKey(id: string, at: Date): Promise<ApiKeyRow>
  /** Record that each key was used at its time, keeping the latest per key. Unknown ids are ignored. */
  recordApiKeyUse(uses: readonly { readonly id: string; readonly at: Date }[]): Promise<void>
  /** Append one API write audit row (`started` or `finished`). */
  insertApiWrite(row: NewApiWriteRow): Promise<ApiWriteRow>

  /** Add a watched account. Idempotent: an account already watched keeps its original row. */
  addWatchedAccount(row: WatchedAccountRow): Promise<WatchedAccountRow>
  /** Stop watching an account. Returns false if it was not watched. Its movements and cursor stay. */
  removeWatchedAccount(tenantId: string, account: string): Promise<boolean>
  /** Insert or replace the sync state for one (tenant, network, source, account). */
  recordSyncState(state: SyncStateRow): Promise<void>

  /** Append one delivery attempt, then enforce the per-consumer retention bound. */
  recordDeliveryAttempt(attempt: NewDeliveryAttempt): Promise<DeliveryAttempt>

  /**
   * Compare-and-set the consumer's position, recording the rewind in the same
   * transaction. Returns null when the observed position differs from
   * `expectedSeq`; the caller must retry with the current position.
   */
  rewindConsumer(input: RewindInput): Promise<Rewind | null>

  /** Prune an eligible old prefix and record its high-water mark atomically. */
  pruneEventsBefore(tenantId: string, olderThan: Date): Promise<PruneEventsResult>

  /** Fails with `expectation_reference_unique` if the reference is taken in this tenant. */
  insertExpectation(expectation: NewExpectation): Promise<Expectation>
  /** Insert multiple expectations atomically. One invalid item fails the whole batch and names its index. */
  insertExpectations(batch: readonly NewExpectation[]): Promise<Expectation[]>
  insertSchedule(schedule: NewSchedule): Promise<Schedule>
  advanceSchedule(tenantId: string, id: string, through: Date): Promise<boolean>
  endSchedule(tenantId: string, id: string, endedAt: Date): Promise<Schedule>

  /**
   * Fails with `expectation_has_allocations` once anything has been allocated
   * to it. Writes an `expectation.cancelled` event.
   */
  cancelExpectation(tenantId: string, id: string, reason: string): Promise<Expectation>

  amendExpectation(tenantId: string, id: string, changes: ExpectationChanges, reason: string): Promise<Expectation>

  /**
   * Allocate part of a movement to an expectation, and update the
   * expectation's status. Refuses (see `ConstraintName`) a cross-asset,
   * cross-direction or cross-account allocation, a second allocation for the same pair, a
   * cancelled expectation, or anything that would over-allocate either side.
   * The over-allocation checks see every committed allocation, so two
   * concurrent transactions cannot both spend the same remaining amount.
   * Writes an `expectation.partially_paid` or `expectation.settled` event
   * when the status changes.
   */
  allocate(allocation: NewAllocation): Promise<Allocation>

  /** Record the engine decision behind this movement's disposition. One row per movement. */
  recordDecision(decision: NewDecisionSnapshot): Promise<DecisionRecord>

  /** Writes an `exception.opened` event. */
  openException(exception: NewException): Promise<ExceptionRecord>
  /** Writes an `exception.resolved` or `exception.dismissed` event. */
  resolveException(tenantId: string, id: string, resolution: Resolution): Promise<ExceptionRecord>
  insertValuations(batch: readonly NewMovementValuation[]): Promise<void>
}

export interface JournalQuery {
  readonly tenantId: string
  readonly movementId?: string
  /** Restrict to entries attached to any of these movements. */
  readonly movementIds?: readonly string[]
  /** Filter lines to this account code (matches any entry that has at least one line on this account). */
  readonly account?: string
  /** Filter entries with at least one line on this entity. */
  readonly entityId?: string
  /** Entries with `seq` greater than this (or less than this when `order` is `'desc'`). */
  readonly afterSeq?: number
  readonly order?: 'asc' | 'desc'
  /** Effective on or after this instant. */
  readonly effectiveFrom?: Date
  /** Effective strictly before this instant. */
  readonly effectiveBefore?: Date
  /**
   * Posted strictly before this instant (filters by `postedAt`).
   * Use this to reproduce a report as it was first seen: pass `knownAt + 1ms`
   * so that only entries the system had already written at `knownAt` are
   * included, regardless of when their effective date falls.
   */
  readonly postedBefore?: Date
  readonly limit?: number
}

/** Read access to the journal. Entries come back in posting (`seq`) order. */
export interface JournalReader {
  listJournalEntries(query: JournalQuery): Promise<JournalEntry[]>
}

/** Posting to the journal, inside a transaction. */
export interface JournalTx extends JournalReader {
  /**
   * Append a balanced entry. Entries are never edited or deleted. For an
   * entry tied to a movement, the store locks the movement, then applies
   * `checkJournalEntry` against the movement's earlier entries, so two
   * concurrent posters cannot both append the same posting number.
   * Expectations and exceptions named on lines must exist in the tenant.
   */
  postJournalEntry(entry: NewJournalEntry): Promise<JournalEntry>
}

export interface Store extends StoreReader {
  /**
   * Run `fn` in a transaction. Commits if it resolves, rolls back everything
   * it wrote if it throws, and rethrows. The `tx` handle is dead once `fn`
   * settles. Do not nest transactions. A SQL store may rerun `fn` after a
   * deadlock, so callbacks must not perform irreversible external effects.
   */
  transaction<T>(fn: (tx: StoreTx) => Promise<T>): Promise<T>
  close(): Promise<void>
  /** The last journal seq exported to this destination: the newest batch's `lastSeq`, or null. */
  exportGetMark(tenantId: string, destination: string): Promise<string | null>
  /**
   * Record a batch through `lastSeq` without its contents. Prefer `exportClaimBatch`;
   * this one is kept for callers that only track a mark.
   */
  exportSetMark(tenantId: string, destination: string, lastSeq: number): Promise<void>
  /**
   * Claim the next batch for a destination, in one statement: it succeeds only
   * if no batch with this number exists, so of two exports that read the same
   * last batch, exactly one claims the next. Returns null for the loser.
   */
  exportClaimBatch(batch: NewExportBatch): Promise<ExportBatch | null>
  /** Batches oldest first, by destination then number. */
  exportListBatches(tenantId: string, destination?: string): Promise<readonly ExportBatch[]>
  accrualGetMode(tenantId: string): Promise<boolean>
  postAccrualExpectation(expectationId: string, tenantId: string, direction: Direction, amount: Money, reference: string): Promise<void>
}

/** One numbered export to a destination: the journal entries `firstSeq`..`lastSeq`. */
export interface ExportBatch {
  readonly destination: string
  /** 0 for a mark carried over from before batches; then 1, 2, ... */
  readonly number: number
  /** csv, quickbooks, xero or beancount; '' for batch 0 and marks without a file. */
  readonly format: string
  readonly firstSeq: number
  readonly lastSeq: number
  readonly entityId: string | null
  readonly lineCount: number
  /** Debit totals per asset id, as exact decimal strings. */
  readonly totals: Readonly<Record<string, string>>
  /** SHA-256 (hex) of the file as written; '' when there was no file. */
  readonly checksum: string
  readonly createdAt: Date
}

export interface NewExportBatch extends Omit<ExportBatch, 'createdAt'> {
  readonly tenantId: string
}

/** Where a database's schema is, against where this store would take it. */
export interface SchemaVersion {
  /** The version the database is at; 0 for one never migrated. */
  readonly current: number
  /** The version `migrate()` brings it to. */
  readonly latest: number
}

/**
 * A store backed by a database with a schema of its own. Opening one never
 * changes the schema; only `migrate()` does, so upgrading nostro cannot alter
 * a production database behind anyone's back.
 */
export interface MigratableStore extends Store {
  /** Apply any pending migrations. */
  migrate(): Promise<void>
  schemaVersion(): Promise<SchemaVersion>
  /** Compare the live database schema against the expected manifest. */
  checkSchema(): Promise<SchemaCheckResult>
}

export type ConstraintName =
  | 'allocation_reversal'
  | 'allocation_unique'
  | 'allocation_asset'
  | 'allocation_direction'
  | 'allocation_account'
  | 'allocation_over_movement'
  | 'allocation_over_expectation'
  | 'allocation_expectation_cancelled'
  | 'expectation_reference_unique'
  | 'expectation_muxed_id_unique'
  | 'expectation_fingerprint_unique'
  | 'expectation_has_allocations'
  | 'expectation_not_open'
  | 'expectation_not_amendable'
  | 'amendment_below_allocated'
  | 'disposition_unsupported'
  | 'movement_not_open'
  | 'exception_not_open'
  | 'refund_invalid'
  | 'refund_over_credit'
  | 'account_opening_duplicate'
  | 'account_opening_has_movements'
  | 'account_opening_asset_duplicate'
  | 'entity_duplicate'
  | 'entity_unknown'
  | 'account_entity_duplicate'
  | 'internal_transfer_invalid'
  | 'internal_transfer_duplicate'
  | 'journal_manual_slot'
  | 'journal_unbalanced'
  | 'journal_posting_conflict'
  | 'journal_cash_mismatch'
  | 'journal_asset'
  | 'journal_period_closed'
  | 'journal_period_not_closed'
  | 'journal_period_backwards'
  | 'journal_period_has_blockers'
  | 'journal_cash_without_movement'
  | 'api_key_digest_unique'
  | 'source_record_movement'

export class StoreError extends Error {
  constructor(
    public readonly code: 'NOT_FOUND' | 'CONSTRAINT' | 'TX_CLOSED',
    message: string,
  ) {
    super(message)
    this.name = 'StoreError'
  }
}

export class NotFoundError extends StoreError {
  constructor(
    public readonly entity: 'allocation' | 'movement' | 'expectation' | 'exception' | 'account_opening' | 'entity' | 'account_entity' | 'internal_transfer_link' | 'api_key',
    public readonly id: string,
  ) {
    super('NOT_FOUND', `${entity} ${id} not found`)
    this.name = 'NotFoundError'
  }
}

export class ConstraintError extends StoreError {
  constructor(
    public readonly constraint: ConstraintName,
    message: string,
  ) {
    super('CONSTRAINT', `${constraint}: ${message}`)
    this.name = 'ConstraintError'
  }
}

export class TransactionClosedError extends StoreError {
  constructor() {
    super('TX_CLOSED', 'This transaction has already committed or rolled back.')
    this.name = 'TransactionClosedError'
  }
}

export class SchemaVersionError extends Error {
  constructor(
    public readonly current: number,
    public readonly latest: number,
    message = `Database schema version ${current} is newer than this version of nostro supports (${latest}). Upgrade nostro; nothing was changed.`,
  ) {
    super(message)
    this.name = 'SchemaVersionError'
  }
}

export class SchemaChecksumError extends Error {
  constructor(
    public readonly migration: number,
    public readonly expected: string,
    public readonly actual: string,
    message = `Migration ${migration} checksum mismatch (expected ${expected}, got ${actual}). The migration may have been edited after it was applied.`,
  ) {
    super(message)
    this.name = 'SchemaChecksumError'
  }
}
