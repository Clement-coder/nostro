/**
 * Fake Stellar RPC client for tests (issue #165).
 *
 * Holds a list of real (recorded) `getEvents` events and replays them with
 * cursor/limit/ledger/contract filtering. It deliberately does not decode XDR:
 * that is exercised in the core source against the same fixtures.
 */

import type {
  GetEventsParams,
  GetEventsResult,
  GetHealthResult,
  RpcEvent,
  StellarRpcLike,
} from '@nostro-labs/nostro'

export interface FakeRpcOptions {
  readonly events?: readonly RpcEvent[]
  /** Tip ledger reported by getHealth and in getEvents results. */
  readonly latestLedger?: number
  readonly oldestLedger?: number
  readonly ledgerRetentionWindow?: number
  readonly delayMs?: number
}

export class FakeRpc implements StellarRpcLike {
  private readonly events: readonly RpcEvent[]
  private readonly latestLedger: number
  private readonly oldestLedger: number
  private readonly ledgerRetentionWindow: number
  private readonly delayMs: number | undefined

  constructor(opts: FakeRpcOptions = {}) {
    this.events = [...(opts.events ?? [])].sort((a, b) => a.id.localeCompare(b.id))
    this.ledgerRetentionWindow = opts.ledgerRetentionWindow ?? 120_960
    this.latestLedger = opts.latestLedger ?? this.events.at(-1)?.ledger ?? 1_000_000
    this.oldestLedger = opts.oldestLedger ?? Math.max(1, this.latestLedger - this.ledgerRetentionWindow)
    this.delayMs = opts.delayMs
  }

  /** Build a fake from one raw JSON-RPC `getEvents` response. */
  static fromGetEvents(response: {
    readonly result: GetEventsResult
  }): FakeRpc {
    return new FakeRpc({
      events: response.result.events,
      ...(response.result.latestLedger === undefined ? {} : { latestLedger: response.result.latestLedger }),
      ...(response.result.oldestLedger === undefined ? {} : { oldestLedger: response.result.oldestLedger }),
    })
  }

  async getHealth(): Promise<GetHealthResult> {
    await this.wait()
    return {
      status: 'healthy',
      latestLedger: this.latestLedger,
      oldestLedger: this.oldestLedger,
      ledgerRetentionWindow: this.ledgerRetentionWindow,
    }
  }

  async getEvents(params: GetEventsParams): Promise<GetEventsResult> {
    await this.wait()
    const { startLedger, endLedger, filters, xdrFormat } = params
    if (xdrFormat !== undefined && xdrFormat !== 'base64') {
      throw new Error('FakeRpc only has base64 XDR fixtures')
    }
    const cursor = params.pagination?.cursor
    const limit = params.pagination?.limit ?? (this.events.length || 1)
    const contracts = new Set(filters?.flatMap((f) => f.contractIds ?? []) ?? [])

    let filtered = this.events.filter((event) => {
      if (contracts.size > 0 && !contracts.has(event.contractId)) return false
      if (startLedger !== undefined && event.ledger < startLedger) return false
      if (endLedger !== undefined && event.ledger > endLedger) return false
      if (cursor !== undefined && event.id <= cursor) return false
      return true
    })

    const events = filtered.slice(0, limit)
    const next = filtered.length > limit ? events.at(-1)?.id ?? null : events.at(-1)?.id ?? cursor ?? null
    return {
      events,
      cursor: next,
      latestLedger: this.latestLedger,
      oldestLedger: this.oldestLedger,
    }
  }

  private async wait(): Promise<void> {
    if (this.delayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, this.delayMs))
  }
}
