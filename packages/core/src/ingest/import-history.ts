import { createHash } from 'node:crypto'
import type { Memo, MovementKind, NewMovement } from '../model/index.js'
import { Money, NATIVE, asset } from '../money/index.js'
import type { AssetId } from '../money/index.js'
import type { Store } from '../store/index.js'

export interface HubbleTransferRow {
  readonly transaction_hash: unknown
  readonly transaction_id?: unknown
  readonly operation_id: unknown
  readonly event_topic: unknown
  readonly from: unknown
  readonly to: unknown
  readonly to_muxed?: unknown
  readonly to_muxed_id?: unknown
  readonly asset_type: unknown
  readonly asset_code?: unknown
  readonly asset_issuer?: unknown
  readonly amount_raw: unknown
  /** Deprecated Hubble display amount; deliberately ignored. */
  readonly amount?: unknown
  readonly ledger_sequence: unknown
  readonly closed_at: unknown
  readonly memo_type?: unknown
  readonly memo?: unknown
  readonly contract_id?: unknown
}

export interface ImportHistoryOptions {
  readonly store: Store
  readonly tenantId: string
  readonly network: string
  readonly account: string
  readonly rows: AsyncIterable<HubbleTransferRow>
  /** Map the 1-based non-header row index to a source file line, when available. */
  readonly lineNumber?: (rowNumber: number) => number
}

export interface ImportHistoryReport {
  readonly imported: number
  readonly duplicates: number
  readonly skippedAfterHorizon: number
  readonly skippedContracts: number
  readonly skippedUnrelated: number
  readonly firstHorizonLedger: number | null
}

/** A malformed Hubble row. `rowNumber` is the provided file line or iterable row index. */
export class HubbleHistoryRowError extends Error {
  constructor(public readonly rowNumber: number, message: string) {
    super(`row ${rowNumber}: ${message}`)
    this.name = 'HubbleHistoryRowError'
  }
}

interface ParsedRow {
  readonly txHash: string
  readonly operationId: string | null
  readonly topic: string
  readonly from: string | null
  readonly to: string | null
  readonly toMuxed: string | null
  readonly toMuxedId: bigint | null
  readonly amountRaw: bigint
  readonly assetId: AssetId | null
  readonly kind: MovementKind
  readonly ledger: number
  readonly occurredAt: Date
  readonly memo: Memo | null
}

interface FeeGroup {
  raw: bigint
  readonly ledger: number
  readonly occurredAt: Date
  readonly memo: Memo | null
}

/** Import Hubble's token_transfers JSONL rows, keeping each 500 movement batch atomic. */
export async function importHistory(options: ImportHistoryOptions): Promise<ImportHistoryReport> {
  const { store, tenantId, network, account } = options
  const opening = await store.getAccountOpening(tenantId, network, account)
  if (opening !== null) throw new Error(`Cannot import Hubble history for ${account}: an opening balance exists.`)

  const firstHorizonLedger = await earliestHorizonLedger(store, tenantId, account, network)
  const counters = new Map<string, number>()
  const fees = new Map<string, FeeGroup>()
  const batch: NewMovement[] = []
  let imported = 0
  let duplicates = 0
  let skippedAfterHorizon = 0
  let skippedContracts = 0
  let skippedUnrelated = 0
  let rowNumber = 0

  const flush = async (): Promise<void> => {
    if (batch.length === 0) return
    const rows = batch.splice(0, batch.length)
    const result = await store.transaction((tx) => tx.insertMovements(rows))
    imported += result.inserted.length
    duplicates += result.duplicates.length
  }

  for await (const raw of options.rows) {
    rowNumber += 1
    let parsed: ParsedRow
    try {
      parsed = parseRow(raw)
    } catch (error) {
      throw new HubbleHistoryRowError(options.lineNumber?.(rowNumber) ?? rowNumber, error instanceof Error ? error.message : String(error))
    }

    const isFrom = parsed.from === account
    const isTo = parsed.to === account
    if (!isFrom && !isTo) {
      skippedUnrelated += 1
      continue
    }
    if (isContractRow(raw)) {
      skippedContracts += 1
      continue
    }
    if (firstHorizonLedger !== null && parsed.ledger >= firstHorizonLedger) {
      skippedAfterHorizon += 1
      continue
    }

    if (parsed.topic === 'fee') {
      if (!isFrom) {
        skippedUnrelated += 1
        continue
      }
      const prior = fees.get(parsed.txHash)
      if (prior === undefined) {
        fees.set(parsed.txHash, { raw: parsed.amountRaw, ledger: parsed.ledger, occurredAt: parsed.occurredAt, memo: parsed.memo })
      } else {
        if (prior.ledger !== parsed.ledger || prior.occurredAt.getTime() !== parsed.occurredAt.getTime()) {
          throw new HubbleHistoryRowError(options.lineNumber?.(rowNumber) ?? rowNumber, `fee rows for transaction ${parsed.txHash} disagree on ledger or close time`)
        }
        prior.raw += parsed.amountRaw
      }
      continue
    }

    // `to_muxed` is the recipient identity when the base `to` address is shared.
    // Keeping it in the tuple makes assigning duplicate counters independent of row order.
    const idKey = JSON.stringify([
      account, parsed.txHash, parsed.operationId, parsed.topic, parsed.from, parsed.to, parsed.toMuxed,
      parsed.toMuxedId?.toString() ?? null, parsed.assetId, parsed.amountRaw.toString(),
    ])
    const nextId = (): string => {
      const count = (counters.get(idKey) ?? 0) + 1
      counters.set(idKey, count)
      const digest = createHash('sha256').update(idKey).digest('hex')
      return `hubble:${digest}:${count}`
    }
    if (parsed.amountRaw === 0n) continue
    const amount = Money.fromRaw(parsed.amountRaw, parsed.assetId!)
    const add = (direction: 'credit' | 'debit', counterparty: string | null, muxedId: bigint | null): void => {
      batch.push({
        tenantId, network, source: 'hubble', externalId: nextId(), account, direction, kind: parsed.kind,
        amount, counterparty, muxedId, memo: parsed.memo, ledger: parsed.ledger, txHash: parsed.txHash,
        operationId: parsed.operationId, occurredAt: parsed.occurredAt,
      })
    }
    if (isFrom) add('debit', validCounterparty(parsed.to), null)
    if (isTo) add('credit', validCounterparty(parsed.from), parsed.toMuxedId)
    if (batch.length >= 500) await flush()
  }

  for (const [txHash, fee] of fees) {
    if (fee.raw === 0n) continue
    batch.push({
      tenantId, network, source: 'hubble', externalId: `hubble:fee:${txHash}`, account,
      direction: fee.raw < 0n ? 'credit' : 'debit', kind: 'fee', amount: Money.fromRaw(fee.raw < 0n ? -fee.raw : fee.raw, NATIVE),
      counterparty: null, memo: fee.memo, ledger: fee.ledger, txHash, operationId: null, occurredAt: fee.occurredAt,
    })
    if (batch.length >= 500) await flush()
  }
  await flush()
  return { imported, duplicates, skippedAfterHorizon, skippedContracts, skippedUnrelated, firstHorizonLedger }
}

async function earliestHorizonLedger(store: Store, tenantId: string, account: string, network: string): Promise<number | null> {
  const movements = await store.listMovements({ tenantId, account })
  let earliest: number | null = null
  for (const movement of movements) {
    if (movement.network !== network || (movement.source !== 'horizon' && movement.source !== 'horizon-fees')) continue
    if (earliest === null || movement.ledger < earliest) earliest = movement.ledger
  }
  return earliest
}

function parseRow(row: HubbleTransferRow): ParsedRow {
  if (typeof row !== 'object' || row === null || Array.isArray(row)) throw new Error('expected a JSON object')
  const txHash = requiredString(row.transaction_hash, 'transaction_hash').toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(txHash)) throw new Error('transaction_hash must be 64 hexadecimal characters')
  const operationId = row.operation_id === null || row.operation_id === undefined || row.operation_id === '' ? null : String(row.operation_id)
  if (operationId !== null && !/^\d+$/.test(operationId)) throw new Error('operation_id must be an integer or null')
  const topic = requiredString(row.event_topic, 'event_topic').toLowerCase()
  if (!['transfer', 'mint', 'burn', 'clawback', 'fee'].includes(topic)) throw new Error(`unsupported event_topic ${JSON.stringify(topic)}`)
  const from = nullableString(row.from, 'from')
  const to = nullableString(row.to, 'to')
  const assetType = requiredString(row.asset_type, 'asset_type').toLowerCase()
  const amountText = requiredString(row.amount_raw, 'amount_raw')
  if (!/^-?\d+$/.test(amountText)) throw new Error('amount_raw must be an exact integer string')
  const amountRaw = BigInt(amountText)
  if (topic !== 'fee' && amountRaw < 0n) throw new Error('amount_raw may be negative only for fee refunds')
  const ledger = integer(row.ledger_sequence, 'ledger_sequence')
  const occurredAt = date(row.closed_at, 'closed_at')
  const memo = memoFromRow(row.memo_type, row.memo)
  const kind: MovementKind = topic === 'fee' ? 'fee' : topic as MovementKind
  let assetId: AssetId | null
  if (topic === 'fee') assetId = NATIVE
  else if (assetType === 'native') assetId = NATIVE
  else if (assetType === 'credit_alphanum4' || assetType === 'credit_alphanum12') {
    assetId = asset(requiredString(row.asset_code, 'asset_code'), requiredString(row.asset_issuer, 'asset_issuer'))
  } else if (assetType === 'contract' || assetType === 'soroban') {
    assetId = null
  } else {
    throw new Error(`unsupported asset_type ${JSON.stringify(assetType)}`)
  }
  const toMuxed = nullableString(row.to_muxed, 'to_muxed')
  const muxedText = row.to_muxed_id === null || row.to_muxed_id === undefined || row.to_muxed_id === '' ? null : String(row.to_muxed_id)
  if (muxedText !== null && !/^\d+$/.test(muxedText)) throw new Error('to_muxed_id must be an unsigned integer or null')
  return {
    txHash, operationId, topic, from, to, toMuxed,
    toMuxedId: muxedText === null ? null : BigInt(muxedText), amountRaw, assetId, kind, ledger, occurredAt, memo,
  }
}

function isContractRow(row: HubbleTransferRow): boolean {
  const type = typeof row.asset_type === 'string' ? row.asset_type.toLowerCase() : ''
  return type === 'contract' || type === 'soroban'
}

function validCounterparty(value: string | null): string | null {
  return value !== null && /^(G[A-Z2-7]{55}|M[A-Z2-7]{68}|C[A-Z2-7]{55})$/.test(value) ? value : null
}

function memoFromRow(typeValue: unknown, memoValue: unknown): Memo | null {
  if (typeValue === null || typeValue === undefined || typeValue === '' || typeValue === 'MemoTypeMemoNone' || typeValue === 'none') return null
  const type = String(typeValue).replace(/^MemoTypeMemo/, '').toLowerCase()
  const memo = requiredString(memoValue, 'memo')
  if (type === 'text') return { type: 'text', value: memo }
  if (type === 'id') {
    if (!/^\d+$/.test(memo)) throw new Error('memo must be an unsigned integer for MemoTypeMemoId')
    return { type: 'id', value: BigInt(memo) }
  }
  if (type === 'hash' || type === 'return') {
    if (/^[0-9a-fA-F]{64}$/.test(memo)) return { type, value: memo.toLowerCase() }
    const bytes = atob(memo)
    if (bytes.length !== 32) throw new Error(`memo must be 32 bytes for MemoTypeMemo${type}`)
    return { type, value: Array.from(bytes, (c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('') }
  }
  throw new Error(`unsupported memo_type ${JSON.stringify(typeValue)}`)
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value === '') throw new Error(`${field} must be a non-empty string`)
  return value
}

function nullableString(value: unknown, field: string): string | null {
  if (value === null || value === undefined || value === '') return null
  if (typeof value !== 'string') throw new Error(`${field} must be a string or null`)
  return value
}

function integer(value: unknown, field: string): number {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : typeof value === 'string' ? value : ''
  if (!/^\d+$/.test(text)) throw new Error(`${field} must be a positive integer`)
  const parsed = Number(text)
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`${field} must be a positive safe integer`)
  return parsed
}

function date(value: unknown, field: string): Date {
  if (typeof value !== 'string') throw new Error(`${field} must be a timestamp string`)
  const normalized = value.replace(/ UTC$/, 'Z').replace(' ', 'T')
  const parsed = new Date(normalized)
  if (!Number.isFinite(parsed.getTime())) throw new Error(`${field} must be a valid timestamp`)
  return parsed
}
