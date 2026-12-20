import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import type {
  GetEventsParams,
  GetEventsResult,
  GetHealthResult,
  RpcEvent,
  StellarRpcLike,
} from '../src/sources/rpc/client.js'
import { decodeAmount, decodeTopics } from '../src/sources/rpc/scval.js'
import { RpcTokenEventsSource, type TokenConfig } from '../src/sources/rpc/token-events-source.js'

function event(name: string): RpcEvent {
  const body = JSON.parse(readFileSync(new URL(`../../../fixtures/rpc/${name}.json`, import.meta.url), 'utf8')) as {
    result: GetEventsResult
  }
  return body.result.events[0]!
}

class FakeRpc implements StellarRpcLike {
  constructor(
    private readonly events: readonly RpcEvent[],
    private readonly health: Partial<GetHealthResult> = {},
  ) {}

  async getHealth(): Promise<GetHealthResult> {
    return {
      status: 'healthy',
      latestLedger: this.health.latestLedger ?? this.events.at(-1)?.ledger ?? 1_000_000,
      oldestLedger: this.health.oldestLedger ?? 1,
      ledgerRetentionWindow: this.health.ledgerRetentionWindow ?? 120_960,
    }
  }

  async getEvents(params: GetEventsParams): Promise<GetEventsResult> {
    const cursor = params.pagination?.cursor
    const events = this.events.filter((e) => cursor === undefined || e.id > cursor).slice(0, params.pagination?.limit ?? 100)
    return {
      events,
      cursor: events.at(-1)?.id ?? cursor ?? null,
      ...(this.health.latestLedger === undefined ? {} : { latestLedger: this.health.latestLedger }),
      ...(this.health.oldestLedger === undefined ? {} : { oldestLedger: this.health.oldestLedger }),
    }
  }
}

function token(e: RpcEvent): TokenConfig {
  return { id: e.contractId, decimals: 7 }
}

async function pull(e: RpcEvent, account: string, onWarning?: (message: string) => void) {
  const source = new RpcTokenEventsSource({
    client: new FakeRpc([e], { latestLedger: e.ledger }),
    network: 'testnet',
    tokens: [token(e)],
    ...(onWarning === undefined ? {} : { onWarning }),
  })
  return source.pull({ tenantId: 't1', account, cursor: null, limit: 10 })
}

it('normalises a real two-topic mint event for the receiving account', async () => {
  const e = event('get-events-mint')
  const to = decodeTopics(e.topic)[1]!
  const result = await pull(e, to)
  expect(result.movements).toHaveLength(1)
  expect(result.movements[0]).toMatchObject({
    tenantId: 't1',
    network: 'testnet',
    source: 'rpc',
    direction: 'credit',
    kind: 'mint',
    account: to,
    externalId: `${e.id}:credit`,
    ledger: e.ledger,
    txHash: e.txHash,
  })
  expect(result.movements[0]?.amount.toJSON()).toEqual({
    raw: decodeAmount(e.value).amount.toString(),
    asset: `contract:${e.contractId}`,
    decimals: 7,
  })
  expect(result.caughtUp).toBe(true)
})

it('emits both sides of a real transfer and keeps its muxed id', async () => {
  const e = event('get-events-map')
  const [from, to] = decodeTopics(e.topic).slice(1)
  const muxedId = decodeAmount(e.value).toMuxedId
  expect(muxedId).not.toBeNull()

  const credit = await pull(e, to!)
  expect(credit.movements).toHaveLength(1)
  expect(credit.movements[0]).toMatchObject({ direction: 'credit', kind: 'transfer', muxedId })

  const debit = await pull(e, from!)
  expect(debit.movements).toHaveLength(1)
  expect(debit.movements[0]).toMatchObject({ direction: 'debit', kind: 'transfer', muxedId: null })
})

it('skips a SAC event with a trailing asset topic and warns once per token', async () => {
  const e = event('get-events-sac-skip')
  const to = decodeTopics(e.topic)[2]!
  const warnings: string[] = []
  const result = await pull(e, to, (message) => { warnings.push(message) })
  expect(result.movements).toEqual([])
  expect(warnings).toHaveLength(1)
  expect(warnings[0]).toContain('SEP-11 asset topic')
})

it('opens a stale-cursor gap instead of silently starting at the RPC window', async () => {
  const e = event('get-events-mint')
  const source = new RpcTokenEventsSource({
    client: new FakeRpc([e], { latestLedger: e.ledger, oldestLedger: e.ledger + 1 }),
    network: 'testnet',
    tokens: [token(e)],
  })
  const result = await source.pull({
    tenantId: 't1',
    account: decodeTopics(e.topic)[1]!,
    cursor: e.id,
    limit: 10,
  })
  expect(result.movements).toEqual([])
  expect(result.gap).toMatchObject({ reason: 'stale_cursor', cursorLedger: e.ledger })
})

it('fails closed when a known event has an unreadable value', async () => {
  const e = event('get-events-transfer')
  const broken = { ...e, value: 'AAAAAQ==' }
  await expect(pull(broken, decodeTopics(e.topic)[2]!)).rejects.toThrow(/i128 or a map/)
})

it('refuses more than 25 watched tokens', () => {
  const tokens = Array.from({ length: 26 }, (_, i) => ({
    id: `C${'A'.repeat(54)}${(i % 26).toString(36).toUpperCase()}`,
    decimals: 7,
  }))
  expect(() => new RpcTokenEventsSource({
    client: new FakeRpc([]),
    network: 'testnet',
    tokens,
  })).toThrow(/too many tokens/)
})
