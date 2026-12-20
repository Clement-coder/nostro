import { describe, expect, it } from 'vitest'
import { MemoryStore } from '@nostro-labs/nostro'
import { apiKeys, createServer } from '../src/index.js'
import { checkSchema } from '../src/validate.js'
import { expectationBody } from '../src/schemas.js'

const A = `G${'A'.repeat(55)}`
const KEY = 'a'.repeat(64)
const headers = { authorization: `Bearer ${KEY}` }
const good = (reference: string, extra: object = {}) => ({ reference, account: A, amount: '1', ...extra })

const app = (store = new MemoryStore()) => ({ store, server: createServer({ store, authenticate: apiKeys({ [KEY]: 'acme' }) }) })
const post = (server: ReturnType<typeof app>['server'], payload: unknown) =>
  server.inject({ method: 'POST', url: '/v1/expectations/batch', headers: { ...headers, 'content-type': 'application/json' }, payload: JSON.stringify(payload) })

describe('POST /v1/expectations/batch', () => {
  // Every body that the single route refuses, as one item among good ones.
  const badItems: [string, unknown][] = [
    ['a muxed id that is not a number', good('bad', { muxedId: 'abc' })],
    ['payers as a string', good('bad', { payers: 'GAAA' })],
    ['a memo type the route does not know', good('bad', { memo: { type: 'return', value: 'x' } })],
    ['a JSON number for the amount', good('bad', { amount: 5 })],
    ['an unknown field', good('bad', { surprise: true })],
    ['an empty reference', good('', {})],
    ['a bad account', { reference: 'bad', account: 'nope', amount: '1' }],
    ['a text memo that is too long', good('bad', { memo: { type: 'text', value: 'x'.repeat(40) } })],
    ['a string instead of an object', 'just a string'],
    ['null', null],
    ['an array', []],
  ]

  it.each(badItems)('reports %s as invalid with a full problem and still creates the good items', async (_name, bad) => {
    const { server, store } = app()
    const res = await post(server, [good('first'), bad, good('last')])
    expect(res.statusCode).toBe(207)
    const data = res.json().data
    expect(data.map((r: { status: string }) => r.status)).toEqual(['created', 'invalid', 'created'])
    expect(data[1].problem).toMatchObject({ type: 'about:blank', status: expect.any(Number), code: expect.any(String), detail: expect.any(String) })
    expect((await store.getExpectationByReference('acme', 'first'))?.reference).toBe('first')
    expect((await store.getExpectationByReference('acme', 'last'))?.reference).toBe('last')
  })

  it('reports a taken muxed id as a conflict with its code and goes on to the next item', async () => {
    const { server } = app()
    const res = await post(server, [good('a', { muxedId: '5' }), good('b', { muxedId: '5' }), good('c')])
    expect(res.statusCode).toBe(207)
    const data = res.json().data
    expect(data.map((r: { status: string }) => r.status)).toEqual(['created', 'conflict', 'created'])
    expect(data[1].problem.code).toBe('muxed_id_taken')
  })

  it('sending 1,000 items twice creates nothing the second time', async () => {
    const { server, store } = app()
    const items = Array.from({ length: 1000 }, (_, i) => good(`R${i}`))
    const first = await post(server, items)
    expect(first.statusCode).toBe(200)
    expect(first.json().data.every((r: { status: string }) => r.status === 'created')).toBe(true)
    const second = await post(server, items)
    expect(second.statusCode).toBe(200)
    expect(second.json().data.every((r: { status: string }) => r.status === 'unchanged')).toBe(true)
    expect((await store.getExpectationByReference('acme', 'R999'))?.reference).toBe('R999')
  })

  it('refuses 1,001 items, an empty batch and a JSON number in an item', async () => {
    const { server } = app()
    expect((await post(server, Array.from({ length: 1001 }, (_, i) => good(`R${i}`)))).statusCode).toBe(400)
    expect((await post(server, [])).statusCode).toBe(400)
    const res = await post(server, [good('ok'), good('n', { amount: 1 })])
    expect(res.json().data[1]).toMatchObject({ status: 'invalid', problem: { code: 'invalid_request' } })
  })

  it('when the store fails on item 3, that item is an error and the rest are not attempted', async () => {
    const { server, store } = app()
    const original = store.transaction.bind(store)
    let calls = 0
    store.transaction = (async (fn: Parameters<typeof original>[0]) => {
      calls += 1
      if (calls === 3) throw new Error('connection lost')
      return original(fn)
    }) as typeof store.transaction
    const res = await post(server, [good('one'), good('two'), good('three'), good('four'), good('five')])
    expect(res.statusCode).toBe(207)
    expect(res.json().data.map((r: { status: string }) => r.status)).toEqual(['created', 'created', 'error', 'not_attempted', 'not_attempted'])
    expect(JSON.stringify(res.json())).not.toContain('connection lost')
  })
})

describe('checkSchema', () => {
  it('holds an item to the schema of POST /v1/expectations', () => {
    expect(checkSchema(expectationBody, good('x'))).toBeNull()
    expect(checkSchema(expectationBody, good('x', { memo: { type: 'text', value: 'hello' }, dueAt: '2026-12-01T00:00:00Z', metadata: { a: 'b' } }))).toBeNull()
    expect(checkSchema(expectationBody, good('x', { dueAt: 'tomorrow' }))).toMatch(/date-time/)
    expect(checkSchema(expectationBody, good('x', { direction: 'sideways' }))).toMatch(/one of/)
    expect(checkSchema(expectationBody, { reference: 'x' })).toMatch(/account is required/)
    expect(checkSchema(expectationBody, good('x', { metadata: { a: 1 } }))).toMatch(/string/)
  })
})

describe('API contract fixes', () => {
  it('answers 404 for explaining an unknown movement and 400 for an unknown strategy', async () => {
    const { server } = app()
    const explain = await server.inject({ url: '/v1/movements/nope/explain', headers })
    expect(explain.statusCode).toBe(404)
    expect(explain.json().code).toBe('not_found')
    const replay = await server.inject({ url: '/v1/decisions/replay?strategy=nope', headers })
    expect(replay.statusCode).toBe(400)
    expect(replay.json().code).toBe('invalid_request')
  })

  it('answers 413 body_too_large for an oversized body and 415 for a wrong content type', async () => {
    const { server } = app()
    const big = await server.inject({ method: 'POST', url: '/v1/expectations', headers: { ...headers, 'content-type': 'application/json' }, payload: JSON.stringify({ reference: 'x'.repeat(100_000) }) })
    expect(big.statusCode).toBe(413)
    expect(big.json().code).toBe('body_too_large')
    const text = await server.inject({ method: 'POST', url: '/v1/expectations', headers: { ...headers, 'content-type': 'text/plain' }, payload: 'x' })
    expect(text.statusCode).toBe(415)
    expect(text.json().code).toBe('unsupported_media_type')
  })

  it('refuses movementId on a manual journal entry as an unknown field, and documents required query parameters', async () => {
    const { server } = app()
    const res = await server.inject({ method: 'POST', url: '/v1/journal', headers: { ...headers, 'content-type': 'application/json' }, payload: JSON.stringify({ description: 'd', reason: 'r', movementId: 'm', lines: [] }) })
    expect(res.statusCode).toBe(400)
    const doc = (await server.inject({ url: '/v1/openapi.json' })).json()
    const parameter = doc.paths['/v1/expectations/by-reference'].get.parameters.find((p: { name: string }) => p.name === 'reference')
    expect(parameter.required).toBe(true)
  })
})
