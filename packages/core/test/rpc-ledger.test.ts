import { afterEach, expect, it, vi } from 'vitest'
import { StellarRpcError, StellarRpcClient } from '../src/sources/rpc/client.js'

afterEach(() => {
  vi.unstubAllGlobals()
})

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers })
}

it('retains the responding server tip alongside a page with an older event', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => json({
    result: { events: [{ ledger: 20 }], cursor: 'page-2', latestLedger: 50 },
  })))
  const client = new StellarRpcClient({ url: 'https://rpc.test' })
  expect(await client.getEvents({ pagination: { limit: 1 } })).toMatchObject({
    events: [{ ledger: 20 }], cursor: 'page-2', latestLedger: 50,
  })
  expect(vi.mocked(fetch)).toHaveBeenCalledWith('https://rpc.test', expect.objectContaining({
    method: 'POST',
    body: expect.stringContaining('"xdrFormat":"base64"'),
  }))
})

it('leaves the tip unknown when the server omits it', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => json({ result: { events: [], cursor: null } })))
  const client = new StellarRpcClient({ url: 'https://rpc.test' })
  expect(await client.getEvents({})).toEqual({ events: [], cursor: null })
})

it('refuses to combine a cursor with a ledger range', async () => {
  const client = new StellarRpcClient({ url: 'https://rpc.test' })
  await expect(client.getEvents({ startLedger: 1, pagination: { cursor: 'abc' } }))
    .rejects.toBeInstanceOf(StellarRpcError)
})

it('retries 429 while honouring Retry-After', async () => {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(json({ error: { code: 429, message: 'rate limited' } }, 429, { 'Retry-After': '0' }))
    .mockResolvedValueOnce(json({ result: { status: 'healthy' } }))
  vi.stubGlobal('fetch', fetchMock)
  const client = new StellarRpcClient({ url: 'https://rpc.test' })
  expect(await client.getHealth()).toEqual({ status: 'healthy' })
  expect(fetchMock).toHaveBeenCalledTimes(2)
})
