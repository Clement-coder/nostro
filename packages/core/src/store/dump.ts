/**
 * Tenant dump and load in streaming NDJSON format.
 *
 * Line 1: header (`{ kind: 'header', version: 1, tenantId, omittedApiKeys }`)
 * Lines 2..N-1: one record per line (`{ kind: <type>, data: ... }`)
 * Line N: footer (`{ kind: 'footer', counts: Record<string, number>, sha256: string }`)
 *
 * Reads page-by-page so memory does not grow with the tenant. Fails if the
 * tenant's event tail changes during the dump, or if the file is truncated,
 * tampered with, or targets an already-populated tenant.
 */
import { createHash } from 'node:crypto'
import type {
  AccountEntity,
  AccountOpening,
  Allocation,
  DecisionRecord,
  Entity,
  ExceptionRecord,
  Expectation,
  InternalTransferLink,
  JournalEntry,
  Movement,
  MovementValuation,
  Schedule,
} from '../model/index.js'
import {
  allocationFromJson,
  allocationJson,
  exceptionFromJson,
  exceptionJson,
  expectationFromJson,
  expectationJson,
  journalEntryFromJson,
  journalEntryJson,
  movementFromJson,
  movementJson,
  scheduleFromJson,
  scheduleJson,
} from '../model/json.js'
import { Money } from '../money/index.js'
import type { AssetId } from '../money/index.js'
import { checkMovement } from '../invariants/movement.js'
import type { DeliveryAttempt, Rewind } from './delivery.js'
import type { OutboxEvent } from './events.js'
import { eventCursorKey } from './events.js'
import type {
  ExportBatch,
  JournalPeriod,
  MovementSourceRecord,
  RefundLink,
  Store,
  StoreReader,
  SyncStateRow,
  WatchedAccountRow,
} from './store.js'

export const DUMP_FORMAT_VERSION = 1

export const DUMP_RECORD_TYPES = [
  'entity',
  'account_entity',
  'account_opening',
  'watched_account',
  'sync_state',
  'schedule',
  'expectation',
  'movement',
  'allocation',
  'movement_source_record',
  'exception',
  'decision',
  'internal_transfer_link',
  'refund_link',
  'movement_valuation',
  'journal_period',
  'journal_entry',
  'export_batch',
  'accrual_mode',
  'event',
  'event_prune_state',
  'cursor',
  'delivery_attempt',
  'rewind',
] as const

export type DumpRecordType = (typeof DUMP_RECORD_TYPES)[number]

export type DumpRecord =
  | { readonly kind: 'entity'; readonly data: Entity }
  | { readonly kind: 'account_entity'; readonly data: AccountEntity }
  | { readonly kind: 'account_opening'; readonly data: AccountOpening }
  | { readonly kind: 'watched_account'; readonly data: WatchedAccountRow }
  | { readonly kind: 'sync_state'; readonly data: SyncStateRow }
  | { readonly kind: 'schedule'; readonly data: Schedule }
  | { readonly kind: 'expectation'; readonly data: Expectation }
  | { readonly kind: 'movement'; readonly data: Movement }
  | { readonly kind: 'allocation'; readonly data: Allocation }
  | { readonly kind: 'movement_source_record'; readonly data: Omit<MovementSourceRecord, 'tenantId'> & { readonly tenantId?: string } }
  | { readonly kind: 'exception'; readonly data: ExceptionRecord }
  | { readonly kind: 'decision'; readonly data: DecisionRecord }
  | { readonly kind: 'internal_transfer_link'; readonly data: InternalTransferLink }
  | { readonly kind: 'refund_link'; readonly data: RefundLink }
  | { readonly kind: 'movement_valuation'; readonly data: MovementValuation }
  | { readonly kind: 'journal_period'; readonly data: JournalPeriod }
  | { readonly kind: 'journal_entry'; readonly data: JournalEntry }
  | { readonly kind: 'export_batch'; readonly data: ExportBatch }
  | { readonly kind: 'accrual_mode'; readonly data: { readonly enabled: boolean } }
  | { readonly kind: 'event'; readonly data: OutboxEvent }
  | { readonly kind: 'event_prune_state'; readonly data: { readonly prunedThrough: number } }
  | { readonly kind: 'cursor'; readonly data: { readonly network: string; readonly source: string; readonly account: string; readonly value: string } }
  | { readonly kind: 'delivery_attempt'; readonly data: DeliveryAttempt }
  | { readonly kind: 'rewind'; readonly data: Rewind }

export interface LoadSummary {
  readonly tenantId: string
  readonly counts: Readonly<Record<string, number>>
  readonly omittedApiKeys: number
}

export interface LoadableStore extends Store {
  loadRecords(tenantId: string, records: AsyncIterable<DumpRecord> | Iterable<DumpRecord>): Promise<Record<string, number>>
}

export function isLoadableStore(store: Store): store is LoadableStore {
  return 'loadRecords' in store && typeof (store as LoadableStore).loadRecords === 'function'
}

export interface DumpTenantOptions {
  readonly store: Store
  readonly tenantId: string
  readonly pageSize?: number
}

export interface LoadTenantOptions {
  readonly store: Store
  readonly source: AsyncIterable<string> | Iterable<string>
}

function serializeRecord(record: DumpRecord): unknown {
  switch (record.kind) {
    case 'entity':
      return { id: record.data.id, name: record.data.name, createdAt: record.data.createdAt.toISOString() }
    case 'account_entity':
      return { network: record.data.network, account: record.data.account, entityId: record.data.entityId, createdAt: record.data.createdAt.toISOString() }
    case 'account_opening':
      return {
        id: record.data.id,
        network: record.data.network,
        account: record.data.account,
        ledger: record.data.ledger,
        occurredAt: record.data.occurredAt.toISOString(),
        balances: record.data.balances.map((b) => ({
          amount: b.amount.toString(),
          asset: b.amount.asset,
          decimals: b.amount.decimals,
          lastModifiedLedger: b.lastModifiedLedger,
        })),
        note: record.data.note,
        createdAt: record.data.createdAt.toISOString(),
      }
    case 'watched_account':
      return { account: record.data.account, source: record.data.source, addedAt: record.data.addedAt.toISOString() }
    case 'sync_state':
      return {
        network: record.data.network,
        source: record.data.source,
        account: record.data.account,
        cursor: record.data.cursor,
        lastAttemptAt: record.data.lastAttemptAt.toISOString(),
        lastSuccessAt: record.data.lastSuccessAt?.toISOString() ?? null,
        caughtUp: record.data.caughtUp,
        lastError: record.data.lastError,
        lastErrorAt: record.data.lastErrorAt?.toISOString() ?? null,
      }
    case 'schedule':
      return { ...scheduleJson(record.data), generatedThrough: record.data.generatedThrough?.toISOString() ?? null }
    case 'expectation':
      return { ...expectationJson(record.data), fingerprintSuffix: record.data.fingerprintSuffix?.toString() ?? null }
    case 'movement':
      return movementJson(record.data)
    case 'allocation':
      return allocationJson(record.data)
    case 'movement_source_record':
      return {
        movementId: record.data.movementId,
        network: record.data.network,
        kind: record.data.kind,
        id: record.data.id,
        digest: record.data.digest,
        json: record.data.json,
        firstSeenAt: record.data.firstSeenAt.toISOString(),
      }
    case 'exception':
      return exceptionJson(record.data)
    case 'decision':
      return { movementId: record.data.movementId, seq: record.data.seq, decidedAt: record.data.decidedAt.toISOString(), snapshot: record.data.snapshot }
    case 'internal_transfer_link':
      return {
        id: record.data.id,
        network: record.data.network,
        txHash: record.data.txHash,
        movementIds: [...record.data.movementIds],
        sameEntity: record.data.sameEntity,
        createdAt: record.data.createdAt.toISOString(),
      }
    case 'refund_link':
      return {
        id: record.data.id,
        creditMovementId: record.data.creditMovementId,
        refundMovementId: record.data.refundMovementId,
        amount: record.data.amount.toString(),
        asset: record.data.amount.asset,
        decimals: record.data.amount.decimals,
        residualAmount: record.data.residualAmount.toString(),
        createdAt: record.data.createdAt.toISOString(),
      }
    case 'movement_valuation':
      return {
        movementId: record.data.movementId,
        reportingAsset: record.data.reportingAsset,
        priceNumerator: record.data.priceNumerator.toString(),
        priceDenominator: record.data.priceDenominator.toString(),
        priceSource: record.data.priceSource,
        priceTimestamp: record.data.priceTimestamp.toISOString(),
        value: record.data.value.toString(),
        valueAsset: record.data.value.asset,
        valueDecimals: record.data.value.decimals,
        valuedAt: record.data.valuedAt.toISOString(),
      }
    case 'journal_period':
      return { through: record.data.through.toISOString(), closedAt: record.data.closedAt.toISOString(), note: record.data.note }
    case 'journal_entry':
      return journalEntryJson(record.data)
    case 'export_batch':
      return {
        destination: record.data.destination,
        number: record.data.number,
        format: record.data.format,
        firstSeq: record.data.firstSeq,
        lastSeq: record.data.lastSeq,
        entityId: record.data.entityId,
        lineCount: record.data.lineCount,
        totals: record.data.totals,
        checksum: record.data.checksum,
        createdAt: record.data.createdAt.toISOString(),
      }
    case 'accrual_mode':
    case 'event_prune_state':
    case 'cursor':
      return record.data
    case 'event':
      return {
        id: record.data.id,
        seq: record.data.seq,
        type: record.data.type,
        subjectId: record.data.subjectId,
        payload: record.data.payload,
        createdAt: record.data.createdAt.toISOString(),
      }
    case 'delivery_attempt':
      return {
        id: record.data.id,
        seq: record.data.seq,
        consumer: record.data.consumer,
        eventId: record.data.eventId,
        eventSeq: record.data.eventSeq,
        at: record.data.at.toISOString(),
        httpStatus: record.data.httpStatus,
        error: record.data.error,
        durationMs: record.data.durationMs,
        outcome: record.data.outcome,
      }
    case 'rewind':
      return {
        id: record.data.id,
        seq: record.data.seq,
        consumer: record.data.consumer,
        fromSeq: record.data.fromSeq,
        toSeq: record.data.toSeq,
        actor: record.data.actor,
        at: record.data.at.toISOString(),
      }
  }
}

function deserializeRecord(kind: DumpRecordType, raw: any, tenantId: string): DumpRecord {
  switch (kind) {
    case 'entity':
      return { kind, data: { id: raw.id, tenantId, name: raw.name, createdAt: new Date(raw.createdAt) } }
    case 'account_entity':
      return { kind, data: { tenantId, network: raw.network, account: raw.account, entityId: raw.entityId, createdAt: new Date(raw.createdAt) } }
    case 'account_opening':
      return {
        kind,
        data: {
          id: raw.id,
          tenantId,
          network: raw.network,
          account: raw.account,
          ledger: raw.ledger,
          occurredAt: new Date(raw.occurredAt),
          balances: (raw.balances as { amount: string; asset: AssetId; decimals: number; lastModifiedLedger: number | null }[]).map((b) => ({
            amount: Money.parse(b.amount, b.asset, b.decimals),
            lastModifiedLedger: b.lastModifiedLedger ?? null,
          })),
          note: raw.note ?? null,
          createdAt: new Date(raw.createdAt),
        },
      }
    case 'watched_account':
      return { kind, data: { tenantId, account: raw.account, source: raw.source, addedAt: new Date(raw.addedAt) } }
    case 'sync_state':
      return {
        kind,
        data: {
          tenantId,
          network: raw.network,
          source: raw.source,
          account: raw.account,
          cursor: raw.cursor ?? null,
          lastAttemptAt: new Date(raw.lastAttemptAt),
          lastSuccessAt: raw.lastSuccessAt == null ? null : new Date(raw.lastSuccessAt),
          caughtUp: Boolean(raw.caughtUp),
          lastError: raw.lastError ?? null,
          lastErrorAt: raw.lastErrorAt == null ? null : new Date(raw.lastErrorAt),
        },
      }
    case 'schedule':
      return { kind, data: { ...scheduleFromJson(raw, tenantId), generatedThrough: raw.generatedThrough ? new Date(raw.generatedThrough) : null } }
    case 'expectation': {
      const exp = expectationFromJson(raw, tenantId)
      return {
        kind,
        data: {
          ...exp,
          fingerprintSuffix: raw.fingerprintSuffix == null ? null : BigInt(raw.fingerprintSuffix),
        },
      }
    }
    case 'movement':
      return { kind, data: movementFromJson(raw, tenantId) }
    case 'allocation':
      return { kind, data: allocationFromJson(raw, tenantId) }
    case 'movement_source_record':
      return {
        kind,
        data: {
          tenantId,
          movementId: raw.movementId,
          network: raw.network,
          kind: raw.kind,
          id: raw.id,
          digest: raw.digest,
          json: raw.json,
          firstSeenAt: new Date(raw.firstSeenAt),
        },
      }
    case 'exception':
      return { kind, data: exceptionFromJson(raw, tenantId) }
    case 'decision':
      return { kind, data: { tenantId, movementId: raw.movementId, seq: raw.seq, decidedAt: new Date(raw.decidedAt), snapshot: raw.snapshot } }
    case 'internal_transfer_link':
      return {
        kind,
        data: {
          id: raw.id,
          tenantId,
          network: raw.network,
          txHash: raw.txHash,
          movementIds: raw.movementIds,
          sameEntity: Boolean(raw.sameEntity),
          createdAt: new Date(raw.createdAt),
        },
      }
    case 'refund_link':
      return {
        kind,
        data: {
          id: raw.id,
          tenantId,
          creditMovementId: raw.creditMovementId,
          refundMovementId: raw.refundMovementId,
          amount: Money.parse(raw.amount, raw.asset, raw.decimals),
          residualAmount: Money.parse(raw.residualAmount, raw.asset, raw.decimals),
          createdAt: new Date(raw.createdAt),
        },
      }
    case 'movement_valuation':
      return {
        kind,
        data: {
          movementId: raw.movementId,
          tenantId,
          reportingAsset: raw.reportingAsset,
          priceNumerator: BigInt(raw.priceNumerator),
          priceDenominator: BigInt(raw.priceDenominator),
          priceSource: raw.priceSource,
          priceTimestamp: new Date(raw.priceTimestamp),
          value: Money.parse(raw.value, raw.valueAsset, raw.valueDecimals),
          valuedAt: new Date(raw.valuedAt),
        },
      }
    case 'journal_period':
      return { kind, data: { tenantId, through: new Date(raw.through), closedAt: new Date(raw.closedAt), note: raw.note ?? null } }
    case 'journal_entry':
      return { kind, data: journalEntryFromJson(raw, tenantId) }
    case 'export_batch':
      return {
        kind,
        data: {
          destination: raw.destination,
          number: raw.number,
          format: raw.format,
          firstSeq: raw.firstSeq,
          lastSeq: raw.lastSeq,
          entityId: raw.entityId ?? null,
          lineCount: raw.lineCount,
          totals: raw.totals,
          checksum: raw.checksum,
          createdAt: new Date(raw.createdAt),
        },
      }
    case 'accrual_mode':
      return { kind, data: { enabled: Boolean(raw.enabled) } }
    case 'event':
      return {
        kind,
        data: {
          id: raw.id,
          seq: raw.seq,
          tenantId,
          type: raw.type,
          subjectId: raw.subjectId,
          payload: raw.payload,
          createdAt: new Date(raw.createdAt),
        },
      }
    case 'event_prune_state':
      return { kind, data: { prunedThrough: Number(raw.prunedThrough) } }
    case 'cursor':
      return { kind, data: { network: raw.network, source: raw.source, account: raw.account, value: String(raw.value) } }
    case 'delivery_attempt':
      return {
        kind,
        data: {
          id: raw.id,
          seq: raw.seq,
          tenantId,
          consumer: raw.consumer,
          eventId: raw.eventId,
          eventSeq: raw.eventSeq,
          at: new Date(raw.at),
          httpStatus: raw.httpStatus ?? null,
          error: raw.error ?? null,
          durationMs: raw.durationMs,
          outcome: raw.outcome,
        },
      }
    case 'rewind':
      return {
        kind,
        data: {
          id: raw.id,
          seq: raw.seq,
          tenantId,
          consumer: raw.consumer,
          fromSeq: raw.fromSeq,
          toSeq: raw.toSeq,
          actor: raw.actor,
          at: new Date(raw.at),
        },
      }
  }
}

/**
 * Stream a tenant's complete books as NDJSON lines, reading page by page.
 * Fails if the tenant's event log changes while dumping.
 */
export async function* dumpTenant(options: DumpTenantOptions): AsyncIterable<string> {
  const { store, tenantId } = options
  const pageSize = options.pageSize ?? 500
  const startSeq = await store.getLatestEventSeq(tenantId)
  const omittedApiKeys = (await store.listApiKeys(tenantId)).length

  const hash = createHash('sha256')
  const counts: Record<string, number> = {}

  const emitLine = (obj: unknown): string => {
    const line = JSON.stringify(obj) + '\n'
    hash.update(line, 'utf8')
    return line
  }
  const emitRecord = (record: DumpRecord): string => {
    counts[record.kind] = (counts[record.kind] ?? 0) + 1
    return emitLine({ kind: record.kind, data: serializeRecord(record) })
  }

  yield emitLine({ kind: 'header', version: DUMP_FORMAT_VERSION, tenantId, omittedApiKeys })

  for (const data of await store.listEntities({ tenantId })) yield emitRecord({ kind: 'entity', data })
  for (const data of await store.listAccountEntities({ tenantId })) yield emitRecord({ kind: 'account_entity', data })
  for (const data of await store.listAccountOpenings({ tenantId })) yield emitRecord({ kind: 'account_opening', data })
  for (const data of await store.listWatchedAccounts(tenantId)) yield emitRecord({ kind: 'watched_account', data })

  const syncStates = await store.listSyncState(tenantId)
  const cursorSeen = new Set<string>()
  for (const data of syncStates) {
    yield emitRecord({ kind: 'sync_state', data })
    const cVal = await store.getCursor({ tenantId, network: data.network, source: data.source, account: data.account })
    if (cVal !== null) {
      const ck = `${data.network}\0${data.source}\0${data.account}`
      if (!cursorSeen.has(ck)) {
        cursorSeen.add(ck)
        yield emitRecord({ kind: 'cursor', data: { network: data.network, source: data.source, account: data.account, value: cVal } })
      }
    }
  }

  for (const data of await store.listSchedules({ tenantId })) yield emitRecord({ kind: 'schedule', data })

  // Expectations (paged by seq)
  for (let afterSeq: number | undefined; ;) {
    const page = await store.listExpectations({ tenantId, limit: pageSize, ...(afterSeq === undefined ? {} : { afterSeq }) })
    for (const data of page) yield emitRecord({ kind: 'expectation', data })
    if (page.length < pageSize) break
    afterSeq = page[page.length - 1]!.seq
  }

  // Movements + their allocations (paged by movement seq)
  for (let afterSeq: number | undefined; ;) {
    const page = await store.listMovements({ tenantId, limit: pageSize, ...(afterSeq === undefined ? {} : { afterSeq }) })
    if (page.length > 0) {
      for (const data of page) yield emitRecord({ kind: 'movement', data })
      const allocs = await store.listAllocations({ tenantId, movementIds: page.map((m) => m.id) })
      for (const data of allocs) yield emitRecord({ kind: 'allocation', data })
      // Retained Horizon source records, with the movement each one is linked to (issue #176).
      for (const m of page) {
        for (const r of await store.listMovementSourceRecords(tenantId, m.id)) {
          yield emitRecord({ kind: 'movement_source_record', data: { ...r, movementId: m.id } })
        }
      }
    }
    if (page.length < pageSize) break
    afterSeq = page[page.length - 1]!.seq
  }

  // Exceptions (paged by seq)
  for (let afterSeq: number | undefined; ;) {
    const page = await store.listExceptions({ tenantId, limit: pageSize, ...(afterSeq === undefined ? {} : { afterSeq }) })
    for (const data of page) yield emitRecord({ kind: 'exception', data })
    if (page.length < pageSize) break
    afterSeq = page[page.length - 1]!.seq
  }

  for (const data of await store.listDecisions({ tenantId })) yield emitRecord({ kind: 'decision', data })
  for (const data of await store.listInternalTransferLinks({ tenantId })) yield emitRecord({ kind: 'internal_transfer_link', data })
  for (const data of await store.listRefundLinks({ tenantId })) yield emitRecord({ kind: 'refund_link', data })
  for (const data of await store.listValuations({ tenantId })) yield emitRecord({ kind: 'movement_valuation', data })

  const period = await store.getJournalPeriod(tenantId)
  if (period !== null) yield emitRecord({ kind: 'journal_period', data: period })

  // Journal entries (paged by seq)
  for (let afterSeq: number | undefined; ;) {
    const page = await store.listJournalEntries({ tenantId, limit: pageSize, ...(afterSeq === undefined ? {} : { afterSeq }) })
    for (const data of page) yield emitRecord({ kind: 'journal_entry', data })
    if (page.length < pageSize) break
    afterSeq = page[page.length - 1]!.seq
  }

  for (const data of await store.exportListBatches(tenantId)) yield emitRecord({ kind: 'export_batch', data })
  if (await store.accrualGetMode(tenantId)) yield emitRecord({ kind: 'accrual_mode', data: { enabled: true } })

  // Events (paged by seq)
  for (let afterSeq: number | undefined; ;) {
    const page = await store.listEvents({ tenantId, limit: pageSize, ...(afterSeq === undefined ? {} : { afterSeq }) })
    for (const data of page) yield emitRecord({ kind: 'event', data })
    if (page.length < pageSize) break
    afterSeq = page[page.length - 1]!.seq
  }

  const prunedThrough = await store.getEventsPrunedThrough(tenantId)
  if (prunedThrough > 0) yield emitRecord({ kind: 'event_prune_state', data: { prunedThrough } })

  // Delivery consumers, cursors, attempts, rewinds
  for (const consumer of await store.listDeliveryConsumers(tenantId)) {
    const key = eventCursorKey(tenantId, consumer)
    const cVal = await store.getCursor(key)
    if (cVal !== null) {
      yield emitRecord({ kind: 'cursor', data: { network: key.network, source: key.source, account: key.account, value: cVal } })
    }
    // Attempts come newest first, so page backwards with beforeSeq.
    for (let beforeSeq: number | undefined; ;) {
      const page = await store.listDeliveryAttempts({ tenantId, consumer, limit: pageSize, ...(beforeSeq === undefined ? {} : { beforeSeq }) })
      for (const data of page) yield emitRecord({ kind: 'delivery_attempt', data })
      if (page.length < pageSize) break
      beforeSeq = page[page.length - 1]!.seq
    }
    for (const data of await store.listRewinds({ tenantId, consumer })) yield emitRecord({ kind: 'rewind', data })
  }

  const endSeq = await store.getLatestEventSeq(tenantId)
  if (endSeq !== startSeq) {
    throw new Error(`Tenant ${tenantId} was modified during dump (event seq changed from ${startSeq} to ${endSeq}). Stop writers before dumping.`)
  }

  yield JSON.stringify({ kind: 'footer', counts, sha256: hash.digest('hex') }) + '\n'
}

async function* splitLines(source: AsyncIterable<string> | Iterable<string>): AsyncIterable<string> {
  let buffer = ''
  for await (const chunk of source) {
    buffer += chunk
    let idx: number
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 1)
      if (line.trim() !== '') yield line
    }
  }
  if (buffer.trim() !== '') yield buffer
}

/**
 * Load a tenant's NDJSON dump into a LoadableStore in a single transaction,
 * verifying format version, SHA-256 checksum, record counts, and movement invariants.
 */
export async function loadTenant(options: LoadTenantOptions): Promise<LoadSummary> {
  const { store, source } = options
  if (!isLoadableStore(store)) {
    throw new Error('Target store does not support loadRecords().')
  }

  const iter = splitLines(source)[Symbol.asyncIterator]()
  const first = await iter.next()
  if (first.done) throw new Error('Dump is empty: missing header line.')
  const headerLine = first.value + '\n'
  const header = JSON.parse(first.value) as { kind?: string; version?: number; tenantId?: string; omittedApiKeys?: number }
  if (header.kind !== 'header' || typeof header.version !== 'number' || typeof header.tenantId !== 'string') {
    throw new Error('Invalid dump: first line must be a header.')
  }
  if (header.version > DUMP_FORMAT_VERSION) {
    throw new Error(`Dump format version ${header.version} is newer than this nostro supports (${DUMP_FORMAT_VERSION}).`)
  }

  const tenantId = header.tenantId
  const omittedApiKeys = header.omittedApiKeys ?? 0
  const hash = createHash('sha256')
  hash.update(headerLine, 'utf8')
  const counts: Record<string, number> = {}
  let footer: { kind: 'footer'; counts: Record<string, number>; sha256: string } | null = null

  async function* recordStream(): AsyncIterable<DumpRecord> {
    for (;;) {
      const next = await iter.next()
      if (next.done) break
      const rawLine = next.value
      const parsed = JSON.parse(rawLine) as { kind?: string; data?: unknown; counts?: Record<string, number>; sha256?: string }
      if (parsed.kind === 'footer') {
        footer = parsed as { kind: 'footer'; counts: Record<string, number>; sha256: string }
        break
      }
      hash.update(rawLine + '\n', 'utf8')
      const kind = parsed.kind as DumpRecordType
      if (!DUMP_RECORD_TYPES.includes(kind)) {
        throw new Error(`Unknown dump record kind: ${String(parsed.kind)}`)
      }
      counts[kind] = (counts[kind] ?? 0) + 1
      yield deserializeRecord(kind, parsed.data, tenantId)
    }
    if (footer === null) {
      throw new Error('Dump is incomplete: missing footer line.')
    }
    const extra = await iter.next()
    if (!extra.done) {
      throw new Error('Invalid dump: unexpected content after footer line.')
    }
    const actualHash = hash.digest('hex')
    if (footer.sha256 !== actualHash) {
      throw new Error(`Dump checksum mismatch: expected ${footer.sha256}, got ${actualHash}.`)
    }
    for (const key of new Set([...Object.keys(counts), ...Object.keys(footer.counts ?? {})])) {
      if ((counts[key] ?? 0) !== (footer.counts?.[key] ?? 0)) {
        throw new Error(`Dump count mismatch for ${key}: expected ${footer.counts?.[key] ?? 0}, got ${counts[key] ?? 0}.`)
      }
    }
  }

  const loadedCounts = await store.loadRecords(tenantId, recordStream())
  return { tenantId, counts: loadedCounts, omittedApiKeys }
}

/** True for an outbox consumer's cursor, whose value is an event seq that a load renumbers. */
export function isOutboxCursor(cursor: { readonly network: string; readonly source: string }): boolean {
  const outbox = eventCursorKey('', '')
  return cursor.network === outbox.network && cursor.source === outbox.source
}

/**
 * Map an event seq from the dumped store to the loaded one. A position whose
 * event was pruned maps to the latest loaded event at or before it, or 0.
 */
export function eventSeqMapper(loaded: ReadonlyMap<number, number>): (oldSeq: number) => number {
  return (oldSeq) => {
    if (oldSeq === 0) return 0
    const mapped = loaded.get(oldSeq)
    if (mapped !== undefined) return mapped
    let best = 0
    for (const [o, n] of loaded) {
      if (o <= oldSeq && n > best) best = n
    }
    return best
  }
}

/** Delivery attempts and rewinds are dumped newest first; load them oldest first so their seqs keep that order. */
export function oldestFirst<T extends { readonly seq: number }>(records: readonly T[]): T[] {
  return [...records].sort((a, b) => a.seq - b.seq)
}

/**
 * Verify every loaded movement with `checkMovement()` inside the load transaction
 * (paged in batches of 500 so memory stays bounded). Throws if any finding is found.
 */
export async function verifyLoadedMovements(reader: StoreReader, tenantId: string): Promise<void> {
  const pageSize = 500
  for (let afterSeq: number | undefined; ;) {
    const movements = await reader.listMovements({ tenantId, limit: pageSize, ...(afterSeq === undefined ? {} : { afterSeq }) })
    if (movements.length === 0) break
    const movementIds = movements.map((m) => m.id)
    const allocations = await reader.listAllocations({ tenantId, movementIds })
    const exceptions = await reader.listExceptions({ tenantId })
    const entries = await reader.listJournalEntries({ tenantId, movementIds })
    const refunds = await reader.listRefundLinks({ tenantId, movementIds })
    const transfers = await reader.listInternalTransferLinks({ tenantId, movementIds })

    for (const movement of movements) {
      const findings = checkMovement({
        movement,
        allocations: allocations.filter((a) => a.movementId === movement.id),
        exceptions: exceptions.filter((e) => e.movementId === movement.id),
        entries: entries.filter((j) => j.movementId === movement.id),
        refunds: refunds.filter((r) => r.creditMovementId === movement.id || r.refundMovementId === movement.id),
        transfers: transfers.filter((t) => t.movementIds[0] === movement.id || t.movementIds[1] === movement.id),
      })
      if (findings.length > 0) {
        throw new Error(`Loaded movement ${movement.id} failed invariant check (${findings[0]!.code}): ${findings[0]!.detail}`)
      }
    }
    if (movements.length < pageSize) break
    afterSeq = movements[movements.length - 1]!.seq
  }
}
