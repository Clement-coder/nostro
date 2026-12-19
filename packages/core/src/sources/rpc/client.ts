/**
 * Minimal Stellar RPC JSON-RPC client (#24, #165).
 *
 * Covers only the methods nostro needs: `getEvents` and `getHealth`. `getEvents`
 * follows RPC 30's named-parameter shape: `cursor` and `limit` live inside
 * `pagination`, and events are requested as base64 XDR for decoding in core.
 *
 * Retry and Retry-After logic mirrors HorizonClient: up to `maxRetries`
 * attempts with a back-off, honouring a `Retry-After` header.
 */

export class StellarRpcError extends Error {
  public readonly code = 'RPC_ERROR'
  constructor(
    public readonly rpcCode: number,
    message: string,
  ) {
    super(`Stellar RPC error ${rpcCode}: ${message}`)
    this.name = 'StellarRpcError'
  }
}

export interface GetEventsFilter {
  /** `contract` or `system`. Events for tokens are always contract events. */
  type?: 'contract' | 'system'
  /** Up to 5 contract ids per filter. */
  contractIds?: string[]
  /**
   * Topic segments. Each inner array is one filter segment; wildcards are `*`;
   * a trailing `**` matches the rest. Up to 5 filters, 1–4 segments each.
   * Segments are base64-encoded ScVals, as returned by RPC.
   */
  topics?: string[][]
}

export interface RpcEvent {
  /** `<toid>-<event index>`; the toid contains the ledger sequence. */
  id: string
  type: 'contract' | 'system'
  ledger: number
  ledgerClosedAt: string
  contractId: string
  txHash: string
  transactionIndex: number
  operationIndex: number
  /** Base64 XDR ScVals. */
  topic: string[]
  /** Base64 XDR ScVal carrying the event data. */
  value: string
}

export interface GetEventsResult {
  /** Tip observed by the responding server. A paginated response can still have unread events. */
  latestLedger?: number
  /** Oldest ledger the server keeps events for. */
  oldestLedger?: number
  events: RpcEvent[]
  /** Cursor to pass as `pagination.cursor` in the next request. */
  cursor: string | null
}

export interface GetHealthResult {
  status: string
  latestLedger: number
  oldestLedger: number
  ledgerRetentionWindow: number
}

export interface StellarRpcClientOptions {
  /** JSON-RPC endpoint URL. */
  url: string
  /** Request timeout in milliseconds. Default: 30 000. */
  timeoutMs?: number
  /** Maximum retry attempts on 429 / 5xx. Default: 3. */
  maxRetries?: number
  /** Inject a fetch implementation (testkits and custom transports). */
  fetch?: typeof globalThis.fetch
}

/** The surface the token source needs; lets testkits provide a fake client. */
export interface StellarRpcLike {
  getHealth(): Promise<GetHealthResult>
  getEvents(params: GetEventsParams): Promise<GetEventsResult>
}

export interface GetEventsParams {
  startLedger?: number
  endLedger?: number
  filters?: GetEventsFilter[]
  xdrFormat?: 'base64' | 'json'
  pagination?: { cursor?: string; limit?: number }
}

export class StellarRpcClient implements StellarRpcLike {
  private readonly url: string
  private readonly timeoutMs: number
  private readonly maxRetries: number
  private readonly fetch: typeof globalThis.fetch

  constructor(opts: StellarRpcClientOptions) {
    this.url = opts.url
    this.timeoutMs = opts.timeoutMs ?? 30_000
    this.maxRetries = opts.maxRetries ?? 3
    this.fetch = opts.fetch ?? globalThis.fetch.bind(globalThis)
  }

  async getHealth(): Promise<GetHealthResult> {
    return this.call<GetHealthResult>('getHealth', {})
  }

  async getEvents(params: GetEventsParams): Promise<GetEventsResult> {
    const { startLedger, endLedger, filters, pagination } = params
    if (pagination?.cursor !== undefined && (startLedger !== undefined || endLedger !== undefined)) {
      throw new StellarRpcError(-32602, 'cursor cannot be combined with startLedger or endLedger')
    }
    if (pagination?.limit !== undefined && (!Number.isInteger(pagination.limit) || pagination.limit < 1 || pagination.limit > 10_000)) {
      throw new StellarRpcError(-32602, 'pagination.limit must be an integer from 1 to 10000')
    }
    if (filters !== undefined && filters.length > 5) {
      throw new StellarRpcError(-32602, 'at most 5 event filters are allowed per request')
    }
    for (const filter of filters ?? []) {
      if ((filter.contractIds?.length ?? 0) > 5) {
        throw new StellarRpcError(-32602, 'at most 5 contract ids are allowed per filter')
      }
      if ((filter.topics?.length ?? 0) > 5) {
        throw new StellarRpcError(-32602, 'at most 5 topic filters are allowed per event filter')
      }
    }

    const result = await this.call<GetEventsResult>('getEvents', {
      ...(startLedger === undefined ? {} : { startLedger }),
      ...(endLedger === undefined ? {} : { endLedger }),
      ...(filters === undefined ? {} : { filters }),
      xdrFormat: params.xdrFormat ?? 'base64',
      ...(pagination === undefined ? {} : { pagination }),
    })
    const tip = result.latestLedger
    const elder = result.oldestLedger
    return {
      ...(isLedger(tip) ? { latestLedger: tip } : {}),
      ...(isLedger(elder) ? { oldestLedger: elder } : {}),
      events: result.events ?? [],
      cursor: result.cursor ?? null,
    }
  }

  private async call<T>(method: string, params: unknown): Promise<T> {
    let attempt = 0
    while (true) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), this.timeoutMs)
      let res: Response
      try {
        res = await this.fetch(this.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
          signal: controller.signal,
        })
      } finally {
        clearTimeout(timer)
      }

      // Honour Retry-After on 429 / 5xx
      if ((res.status === 429 || res.status >= 500) && attempt < this.maxRetries) {
        const retryAfter = Number(res.headers.get('Retry-After') ?? 1)
        await sleep(retryAfter * 1000)
        attempt++
        continue
      }
      if (!res.ok) throw new StellarRpcError(res.status, `HTTP ${res.status}`)

      const body = (await res.json()) as { result?: T; error?: { code: number; message: string } }
      if (body.error) throw new StellarRpcError(body.error.code, body.error.message)
      return body.result as T
    }
  }
}

function isLedger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 0xffffffff
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
