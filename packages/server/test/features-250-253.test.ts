import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  MemoryStore,
  Money,
  NATIVE,
  parseAsset,
} from '@nostro-labs/nostro'
import { apiKeys, buildOpenApi, createServer, firstOf, keyDigest, storedKeys } from '../src/index.js'

const OP_KEY = 'op-'.padEnd(40, '1')
const READ_KEY = 'rd-'.padEnd(40, '2')
const ACCT_KEY = 'ac-'.padEnd(40, '3')
const AUDIT_KEY = 'au-'.padEnd(40, '4')
const G1 = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'
const G2 = 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBJ5G'

describe('issues #250, #251, #252, #253', () => {
  it('#250: operator key creates tenant key, tenant creates entity & assigns wallet, revokes key', async () => {
    const store = new MemoryStore()
    const auth = firstOf(
      apiKeys({
        [OP_KEY]: { tenant: 'operator-tenant', scopes: ['operator'] },
        [READ_KEY]: { tenant: 'acme', scopes: ['read'] },
      }),
      storedKeys(store).authenticate,
    )
    const server = createServer({ store, authenticate: auth })

    // Non-operator key gets 403 on operator routes
    const denied = await server.inject({
      method: 'GET',
      url: '/v1/operator/keys',
      headers: { authorization: `Bearer ${READ_KEY}` },
    })
    expect(denied.statusCode).toBe(403)

    // Operator key cannot read tenant records
    for (const path of ['/v1/movements', '/v1/entities', '/v1/openings', '/v1/reports/trial-balance']) {
      const res = await server.inject({
        method: 'GET',
        url: path,
        headers: { authorization: `Bearer ${OP_KEY}` },
      })
      expect(res.statusCode).toBe(403)
    }

    // API refuses to create a key with operator scope (422)
    const badScope = await server.inject({
      method: 'POST',
      url: '/v1/operator/keys',
      headers: { authorization: `Bearer ${OP_KEY}` },
      payload: { tenant: 'acme', label: 'bad', scopes: ['operator'] },
    })
    expect(badScope.statusCode).toBe(422)

    // Operator creates a key for tenant acme
    const created = await server.inject({
      method: 'POST',
      url: '/v1/operator/keys',
      headers: { authorization: `Bearer ${OP_KEY}` },
      payload: { tenant: 'acme', label: 'acme-rw', scopes: ['read', 'accounts', 'audit'] },
    })
    expect(created.statusCode).toBe(201)
    expect(created.headers['cache-control']).toBe('no-store')
    const keyBody = created.json() as { id: string; key: string; tenant: string; scopes: string[] }
    expect(keyBody.key.startsWith('nstk_')).toBe(true)

    // List keys never exposes digest or plain key
    const listed = await server.inject({
      method: 'GET',
      url: '/v1/operator/keys?tenant=acme',
      headers: { authorization: `Bearer ${OP_KEY}` },
    })
    expect(listed.statusCode).toBe(200)
    expect(JSON.stringify(listed.json())).not.toContain(keyBody.key)
    expect(JSON.stringify(listed.json())).not.toContain(keyDigest(keyBody.key))

    // Tenant key creates entity, assigns wallet, checks 409 conflicts and 404
    const ent = await server.inject({
      method: 'POST',
      url: '/v1/entities',
      headers: { authorization: `Bearer ${keyBody.key}` },
      payload: { id: 'eu', name: 'EU Ops' },
    })
    expect(ent.statusCode).toBe(201)

    const dupEnt = await server.inject({
      method: 'POST',
      url: '/v1/entities',
      headers: { authorization: `Bearer ${keyBody.key}` },
      payload: { id: 'eu', name: 'Duplicate' },
    })
    expect(dupEnt.statusCode).toBe(409)
    expect(dupEnt.json().code).toBe('entity_exists')

    const assign = await server.inject({
      method: 'POST',
      url: '/v1/entities/eu/accounts',
      headers: { authorization: `Bearer ${keyBody.key}` },
      payload: { account: G1, network: 'testnet' },
    })
    expect(assign.statusCode).toBe(201)

    const dupAssign = await server.inject({
      method: 'POST',
      url: '/v1/entities/eu/accounts',
      headers: { authorization: `Bearer ${keyBody.key}` },
      payload: { account: G1, network: 'testnet' },
    })
    expect(dupAssign.statusCode).toBe(409)
    expect(dupAssign.json().code).toBe('account_assigned')

    const missingEnt = await server.inject({
      method: 'GET',
      url: '/v1/entities/missing/accounts',
      headers: { authorization: `Bearer ${keyBody.key}` },
    })
    expect(missingEnt.statusCode).toBe(404)

    const entAccounts = await server.inject({
      method: 'GET',
      url: '/v1/entities/eu/accounts',
      headers: { authorization: `Bearer ${keyBody.key}` },
    })
    expect(entAccounts.statusCode).toBe(200)
    expect(entAccounts.json().data).toHaveLength(1)

    const openings = await server.inject({
      method: 'GET',
      url: `/v1/openings?network=testnet&account=${G1}&limit=10`,
      headers: { authorization: `Bearer ${keyBody.key}` },
    })
    expect(openings.statusCode).toBe(200)

    // Revoke key -> refused on next request
    const revoked = await server.inject({
      method: 'DELETE',
      url: `/v1/operator/keys/${keyBody.id}`,
      headers: { authorization: `Bearer ${OP_KEY}` },
    })
    expect(revoked.statusCode).toBe(200)

    const afterRevoke = await server.inject({
      method: 'GET',
      url: '/v1/entities',
      headers: { authorization: `Bearer ${keyBody.key}` },
    })
    expect(afterRevoke.statusCode).toBe(401)

    const unknownRevoke = await server.inject({
      method: 'DELETE',
      url: '/v1/operator/keys/does-not-exist',
      headers: { authorization: `Bearer ${OP_KEY}` },
    })
    expect(unknownRevoke.statusCode).toBe(404)
  })

  it('#251: accounting exports and CSV streams validate maps and stream via client', async () => {
    const store = new MemoryStore()
    await store.transaction(async (tx) => {
      await tx.insertAccountOpening({
        tenantId: 'acme',
        network: 'testnet',
        account: G1,
        ledger: 100,
        occurredAt: new Date('2026-09-15T00:00:00Z'),
        balances: [{ amount: Money.parse('100', NATIVE), lastModifiedLedger: 100 }],
      })
      await tx.insertMovements([
        {
          tenantId: 'acme',
          network: 'testnet',
          source: 'horizon',
          externalId: 'm1',
          txHash: 'a'.repeat(64),
          ledger: 100,
          occurredAt: new Date('2026-10-01T10:00:00Z'),
          account: G1,
          counterparty: G2,
          direction: 'credit',
          kind: 'transfer',
          amount: Money.parse('25', NATIVE),
          memo: { type: 'text', value: 'secret-memo' },
        },
      ])
    })

    const server = createServer({
      store,
      authenticate: apiKeys({ [READ_KEY]: { tenant: 'acme', scopes: ['read'] } }),
    })

    // CSV without memo vs with memo
    const noMemo = await server.inject({
      method: 'GET',
      url: '/v1/movements.csv',
      headers: { authorization: `Bearer ${READ_KEY}` },
    })
    expect(noMemo.statusCode).toBe(200)
    expect(noMemo.body).not.toContain('secret-memo')

    const withMemo = await server.inject({
      method: 'GET',
      url: '/v1/movements.csv?includeMemo=true',
      headers: { authorization: `Bearer ${READ_KEY}` },
    })
    expect(withMemo.statusCode).toBe(200)
    expect(withMemo.body).toContain('secret-memo')

    // Unknown format -> 400
    const badFmt = await server.inject({
      method: 'POST',
      url: '/v1/exports/bogus',
      headers: { authorization: `Bearer ${READ_KEY}` },
      payload: {},
    })
    expect(badFmt.statusCode).toBe(400)

    // Missing accountMap -> 422
    const missingMap = await server.inject({
      method: 'POST',
      url: '/v1/exports/xero',
      headers: { authorization: `Bearer ${READ_KEY}` },
      payload: {},
    })
    expect(missingMap.statusCode).toBe(422)

    // OFX export
    const ofx = await server.inject({
      method: 'POST',
      url: '/v1/exports/ofx',
      headers: { authorization: `Bearer ${READ_KEY}` },
      payload: {
        account: G1,
        asset: 'native',
        currency: 'USD',
        from: '2026-09-01T00:00:00Z',
        to: '2026-11-01T00:00:00Z',
      },
    })
    expect(ofx.statusCode, ofx.body).toBe(200)
    expect(ofx.body).toContain('OFXHEADER')

    // Xero & QuickBooks & Beancount exports
    const xero = await server.inject({
      method: 'POST',
      url: '/v1/exports/xero',
      headers: { authorization: `Bearer ${READ_KEY}` },
      payload: { accountMap: {} },
    })
    expect(xero.statusCode, xero.body).toBe(200)

    const qbMissing = await server.inject({
      method: 'POST',
      url: '/v1/exports/quickbooks',
      headers: { authorization: `Bearer ${READ_KEY}` },
      payload: {},
    })
    expect(qbMissing.statusCode).toBe(422)

    const qb = await server.inject({
      method: 'POST',
      url: '/v1/exports/quickbooks',
      headers: { authorization: `Bearer ${READ_KEY}` },
      payload: { accountMap: {}, from: '2026-09-01T00:00:00Z', to: '2026-11-01T00:00:00Z' },
    })
    expect(qb.statusCode).toBe(200)

    const bcMissing = await server.inject({
      method: 'POST',
      url: '/v1/exports/beancount',
      headers: { authorization: `Bearer ${READ_KEY}` },
      payload: {},
    })
    expect(bcMissing.statusCode).toBe(422)

    const bc = await server.inject({
      method: 'POST',
      url: '/v1/exports/beancount',
      headers: { authorization: `Bearer ${READ_KEY}` },
      payload: { commodityMap: {}, entityId: 'eu' },
    })
    expect(bc.statusCode).toBe(200)

    const ofxMissingAcct = await server.inject({
      method: 'POST',
      url: '/v1/exports/ofx',
      headers: { authorization: `Bearer ${READ_KEY}` },
      payload: {},
    })
    expect(ofxMissingAcct.statusCode).toBe(422)

    // Other CSV streams with filters
    for (const url of [
      `/v1/movements.csv?disposition=pending&account=${G1}&txHash=${'a'.repeat(64)}&from=2026-09-01T00:00:00Z&to=2026-11-01T00:00:00Z&fromLedger=1&toLedger=1000&counterparty=${G2}&kind=transfer&direction=credit&asset=native`,
      `/v1/expectations.csv?status=open&account=${G1}&direction=credit&dueFrom=2019-01-01T00:00:00Z&dueTo=2035-01-01T00:00:00Z&overdue=true&referencePrefix=INV`,
      '/v1/exceptions.csv?status=open&movementId=m1&expectationId=e1',
      '/v1/allocations.csv?movementId=m1&expectationId=e1',
    ]) {
      const res = await server.inject({
        method: 'GET',
        url,
        headers: { authorization: `Bearer ${READ_KEY}` },
      })
      expect(res.statusCode).toBe(200)
    }
  })

  it('#252 & #253: amount/due/desc filters and /v1/audit', async () => {
    const store = new MemoryStore()
    const usdc = parseAsset(`USDC:${G2}`)
    await store.transaction(async (tx) => {
      await tx.insertMovements([
        {
          tenantId: 'acme',
          network: 'testnet',
          source: 'horizon',
          externalId: 'm-small',
          txHash: '1'.repeat(64),
          ledger: 10,
          occurredAt: new Date('2026-10-01T00:00:00Z'),
          account: G1,
          counterparty: G2,
          direction: 'credit',
          kind: 'transfer',
          amount: Money.parse('9', usdc),
          memo: null,
        },
        {
          tenantId: 'acme',
          network: 'testnet',
          source: 'horizon',
          externalId: 'm-big',
          txHash: '2'.repeat(64),
          ledger: 11,
          occurredAt: new Date('2026-10-02T00:00:00Z'),
          account: G1,
          counterparty: G2,
          direction: 'credit',
          kind: 'transfer',
          amount: Money.fromRaw(1844674407370955161600n, usdc, 7),
          memo: null,
        },
      ])
      await tx.insertExpectation({
        tenantId: 'acme',
        reference: 'INV%_100',
        account: G1,
        amount: Money.parse('50', usdc),
        dueAt: new Date('2020-01-01T00:00:00Z'),
      })
      await tx.insertExpectation({
        tenantId: 'acme',
        reference: 'OTHER_200',
        account: G1,
        amount: Money.parse('100', usdc),
        dueAt: new Date('2030-01-01T00:00:00Z'),
      })
    })

    const server = createServer({
      store,
      authenticate: apiKeys({
        [ACCT_KEY]: { tenant: 'acme', scopes: ['read', 'expectations', 'accounts'] },
        [AUDIT_KEY]: { tenant: 'acme', scopes: ['audit'] },
      }),
    })

    // Amount filter requires asset; contract: requires decimals; excess precision -> 422
    const noAsset = await server.inject({
      method: 'GET',
      url: '/v1/movements?minAmount=10',
      headers: { authorization: `Bearer ${ACCT_KEY}` },
    })
    expect(noAsset.statusCode).toBe(400)

    const badAsset = await server.inject({
      method: 'GET',
      url: '/v1/movements?asset=not-an-asset',
      headers: { authorization: `Bearer ${ACCT_KEY}` },
    })
    expect(badAsset.statusCode).toBe(400)

    const contractNoDecimals = await server.inject({
      method: 'GET',
      url: `/v1/movements?asset=${encodeURIComponent('contract:CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM')}&amount=1`,
      headers: { authorization: `Bearer ${ACCT_KEY}` },
    })
    expect(contractNoDecimals.statusCode).toBe(400)

    const badPrecision = await server.inject({
      method: 'GET',
      url: `/v1/movements?asset=${encodeURIComponent(usdc)}&amount=1.12345678`,
      headers: { authorization: `Bearer ${ACCT_KEY}` },
    })
    expect(badPrecision.statusCode).toBe(422)

    const maxFiltered = await server.inject({
      method: 'GET',
      url: `/v1/movements?asset=${encodeURIComponent(usdc)}&direction=credit&maxAmount=10`,
      headers: { authorization: `Bearer ${ACCT_KEY}` },
    })
    expect(maxFiltered.statusCode).toBe(200)
    expect(maxFiltered.json().data).toHaveLength(1)

    // > 2^64 and string-length comparison ("10" vs "9")
    const filteredMoves = await server.inject({
      method: 'GET',
      url: `/v1/movements?asset=${encodeURIComponent(usdc)}&minAmount=10&order=desc`,
      headers: { authorization: `Bearer ${ACCT_KEY}` },
    })
    expect(filteredMoves.statusCode).toBe(200)
    expect(filteredMoves.json().data).toHaveLength(1)
    expect(filteredMoves.json().data[0].externalId).toBe('m-big')

    // Overdue + literal %_ referencePrefix
    const exps = await server.inject({
      method: 'GET',
      url: `/v1/expectations?overdue=true&referencePrefix=${encodeURIComponent('INV%_')}`,
      headers: { authorization: `Bearer ${ACCT_KEY}` },
    })
    expect(exps.statusCode).toBe(200)
    expect(exps.json().data).toHaveLength(1)
    expect(exps.json().data[0].reference).toBe('INV%_100')

    // Audit: POST creates started+finished rows with bodySha256 and X-Request-Id
    const payload = { id: 'us', name: 'US Secret Body' }
    const postRes = await server.inject({
      method: 'POST',
      url: '/v1/entities',
      headers: { authorization: `Bearer ${ACCT_KEY}` },
      payload,
    })
    expect(postRes.statusCode).toBe(201)
    expect(postRes.headers['x-request-id']).toBeTruthy()

    // Refused write (409) is also logged
    const dupRes = await server.inject({
      method: 'POST',
      url: '/v1/entities',
      headers: { authorization: `Bearer ${ACCT_KEY}` },
      payload,
    })
    expect(dupRes.statusCode).toBe(409)

    // Audit scope required
    const noAuditScope = await server.inject({
      method: 'GET',
      url: '/v1/audit',
      headers: { authorization: `Bearer ${ACCT_KEY}` },
    })
    expect(noAuditScope.statusCode).toBe(403)

    const auditFiltered = await server.inject({
      method: 'GET',
      url: '/v1/audit?keyId=env:00000000&subjectId=us&operationId=createEntity&from=2020-01-01T00:00:00Z&to=2035-01-01T00:00:00Z',
      headers: { authorization: `Bearer ${AUDIT_KEY}` },
    })
    expect(auditFiltered.statusCode).toBe(200)

    const auditRes = await server.inject({
      method: 'GET',
      url: '/v1/audit?order=desc&operationId=createEntity',
      headers: { authorization: `Bearer ${AUDIT_KEY}` },
    })
    expect(auditRes.statusCode).toBe(200)
    const entries = auditRes.json().data as { statusCode: number; problemCode: string | null; bodySha256: string; keyId: string }[]
    expect(entries.length).toBeGreaterThanOrEqual(2)
    expect(entries[0]!.statusCode).toBe(409)
    expect(entries[0]!.problemCode).toBe('entity_exists')
    expect(entries[1]!.statusCode).toBe(201)
    expect(entries[1]!.keyId.startsWith('env:')).toBe(true)
    const expectedSha = createHash('sha256').update(JSON.stringify(payload)).digest('hex')
    expect(entries[1]!.bodySha256).toBe(expectedSha)
    expect(JSON.stringify(entries)).not.toContain('US Secret Body')
    expect(JSON.stringify(entries)).not.toContain(ACCT_KEY)

    // OpenAPI document includes all new routes
    const doc = buildOpenApi() as { paths: Record<string, unknown> }
    expect(doc.paths['/v1/audit']).toBeDefined()
    expect(doc.paths['/v1/operator/keys']).toBeDefined()
    expect(doc.paths['/v1/exports/{format}']).toBeDefined()
  })
})
