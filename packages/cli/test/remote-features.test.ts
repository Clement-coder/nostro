import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MemoryStore, Money, NATIVE } from '@nostro-labs/nostro'
import { SqliteStore } from '@nostro-labs/store-sqlite'
import { apiKeys, createServer } from '@nostro-labs/server'
import { main } from '../src/main.js'

const KEY = 'cli-remote-'.padEnd(40, '9')
const G1 = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'
const G2 = 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBJ5G'

describe('CLI remote features (#251, #252, #253)', () => {
  it('nostro export --api, expectations --api, and audit --api work against a real server', async () => {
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
          occurredAt: new Date('2026-10-01T00:00:00Z'),
          account: G1,
          counterparty: G2,
          direction: 'credit',
          kind: 'transfer',
          amount: Money.parse('25', NATIVE),
          memo: null,
        },
      ])
      await tx.insertExpectation({
        tenantId: 'acme',
        reference: 'INV-OVERDUE',
        account: G1,
        amount: Money.parse('25', NATIVE),
        dueAt: new Date('2020-01-01T00:00:00Z'),
      })
    })

    const server = createServer({
      store,
      authenticate: apiKeys({ [KEY]: 'acme' }),
    })
    await server.listen({ port: 0, host: '127.0.0.1' })
    const addr = server.server.address() as { port: number }
    const apiUrl = `http://127.0.0.1:${addr.port}`
    const dir = mkdtempSync(join(tmpdir(), 'nostro-cli-'))

    const capture = () => {
      let stdout = ''
      let stderr = ''
      return {
        io: {
          cwd: dir,
          env: { NOSTRO_API_KEY: KEY },
          stdout: { write: (s: string) => { stdout += s; return true } },
          stderr: { write: (s: string) => { stderr += s; return true } },
        },
        get stdout() { return stdout },
        get stderr() { return stderr },
      }
    }

    try {
      // Export movements.csv via --api to file
      const outCsv = join(dir, 'movements.csv')
      const c1 = capture()
      const code1 = await main(['export', 'movements', '--api', apiUrl, '--output', outCsv], c1.io)
      expect(code1).toBe(0)
      expect(readFileSync(outCsv, 'utf8')).toContain('25.0000000')

      // Expectations --api --overdue --order desc --json
      const c2 = capture()
      const code2 = await main(['expectations', '--api', apiUrl, '--overdue', '--order', 'desc', '--json'], c2.io)
      expect(code2).toBe(0)
      const exps = JSON.parse(c2.stdout) as { reference: string }[]
      expect(exps.map((e) => e.reference)).toEqual(['INV-OVERDUE'])

      // POST an expectation via --api, then read it back via nostro audit --api
      const c3 = capture()
      const code3 = await main(['expect', 'INV-NEW', '--api', apiUrl, '--account', G1, '--amount', '10'], c3.io)
      expect(code3).toBe(0)

      const c4 = capture()
      const code4 = await main(['audit', '--api', apiUrl, '--order', 'desc', '--json'], c4.io)
      expect(code4).toBe(0)
      const audits = JSON.parse(c4.stdout) as { operationId: string; statusCode: number }[]
      expect(audits[0]!.operationId).toBe('createExpectation')
      expect(audits[0]!.statusCode).toBe(201)

      // Additional remote export kinds and formats
      const csvOut = join(dir, 'journal.csv')
      for (const argv of [
        ['export', 'movements', '--api', apiUrl, '--include-memo', '--from', '2026-09-01', '--to', '2026-11-01'],
        ['export', 'expectations', '--api', apiUrl],
        ['export', 'exceptions', '--api', apiUrl],
        ['export', 'allocations', '--api', apiUrl],
        ['export', '--api', apiUrl, '--format', 'csv'],
        ['export', '--api', apiUrl, '--format', 'csv', '--output', csvOut],
        ['export', '--api', apiUrl, '--format', 'ofx', '--account', G1, '--asset', 'native', '--currency', 'USD', '--from', '2026-09-01', '--to', '2026-11-01'],
      ]) {
        const cx = capture()
        expect(await main(argv, cx.io)).toBe(0)
      }

      const mapFile = join(dir, 'xero-map.json')
      writeFileSync(mapFile, JSON.stringify({}))
      const cxero = capture()
      expect(await main(['export', '--api', apiUrl, '--format', 'xero', '--account-map', mapFile], cxero.io)).toBe(0)

      // Local store mode coverage for audit, movements, expectations filters
      const dbPath = join(dir, 'local.db')
      const localStore = new SqliteStore({ filename: dbPath })
      await localStore.migrate()
      await localStore.transaction(async (tx) => {
        await tx.insertMovements([
          {
            tenantId: 'default',
            network: 'testnet',
            source: 'horizon',
            externalId: 'm1',
            txHash: '1'.repeat(64),
            ledger: 1,
            occurredAt: new Date('2026-10-01T00:00:00Z'),
            account: G1,
            counterparty: G2,
            direction: 'credit',
            kind: 'transfer',
            amount: Money.parse('25', NATIVE),
            memo: null,
          },
        ])
        await tx.insertExpectation({
          tenantId: 'default',
          reference: 'INV-LOCAL',
          account: G1,
          amount: Money.parse('25', NATIVE),
          dueAt: new Date('2020-01-01T00:00:00Z'),
        })
        await tx.insertApiWrite({
          requestId: 'r1',
          phase: 'started',
          tenantId: 'default',
          occurredAt: new Date('2026-10-01T00:00:00Z'),
          keyId: 'k1',
          keyLabel: 'ci',
          method: 'POST',
          operationId: 'createEntity',
          subjectId: 'eu',
          bodySha256: 'a'.repeat(64),
          statusCode: null,
          problemCode: null,
        })
      })
      await localStore.close()

      for (const argv of [
        ['audit', '--db', dbPath],
        ['audit', '--db', dbPath, '--jsonl'],
        ['audit', '--db', dbPath, '--tenant', 'other'],
        ['audit', '--db', dbPath, '--key-id', 'k1', '--subject-id', 'eu', '--operation-id', 'createEntity', '--from', '2026-09-01', '--to', '2026-11-01', '--after', '0'],
        ['movements', '--db', dbPath, '--asset', 'native', '--min-amount', '10', '--max-amount', '50', '--direction', 'credit', '--order', 'desc'],
        ['movements', '--db', dbPath, '--asset', 'native', '--amount', '25'],
        ['expectations', '--db', dbPath, '--asset', 'native', '--min-amount', '10', '--max-amount', '50', '--direction', 'credit', '--due-from', '2019-01-01', '--due-to', '2030-01-01', '--reference-prefix', 'INV', '--order', 'desc'],
        ['expectations', '--db', dbPath, '--asset', 'native', '--amount', '25'],
      ]) {
        const cl = capture()
        expect(await main(argv, cl.io)).toBe(0)
      }

      for (const badArgv of [
        ['audit', '--db', dbPath, '--order', 'bogus'],
        ['movements', '--db', dbPath, '--min-amount', '10'],
        ['movements', '--db', dbPath, '--asset', 'bad-asset'],
        ['movements', '--db', dbPath, '--asset', 'contract:CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM', '--amount', '1'],
        ['movements', '--db', dbPath, '--asset', 'native', '--amount', '1.12345678'],
        ['movements', '--db', dbPath, '--direction', 'bogus'],
        ['movements', '--db', dbPath, '--order', 'bogus'],
        ['expectations', '--db', dbPath, '--min-amount', '10'],
        ['expectations', '--db', dbPath, '--asset', 'bad-asset'],
        ['expectations', '--db', dbPath, '--asset', 'contract:CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM', '--amount', '1'],
        ['expectations', '--db', dbPath, '--asset', 'native', '--amount', '1.12345678'],
        ['expectations', '--db', dbPath, '--direction', 'bogus'],
        ['expectations', '--db', dbPath, '--order', 'bogus'],
      ]) {
        const cb = capture()
        expect(await main(badArgv, cb.io)).toBe(2)
      }
    } finally {
      await server.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
