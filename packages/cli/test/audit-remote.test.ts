import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MemoryStore } from '@nostro-labs/nostro'
import { apiKeys, createServer } from '@nostro-labs/server'
import { main } from '../src/main.js'

const KEY = 'cli-audit-'.padEnd(40, '7')

describe('nostro audit --api filters (#253)', () => {
  it('passes every filter to the server and prints a table or an empty notice', async () => {
    const store = new MemoryStore()
    const server = createServer({ store, authenticate: apiKeys({ [KEY]: 'acme' }) })
    await server.listen({ port: 0, host: '127.0.0.1' })
    const apiUrl = `http://127.0.0.1:${(server.server.address() as { port: number }).port}`
    const dir = mkdtempSync(join(tmpdir(), 'nostro-cli-audit-'))
    const run = async (argv: string[]) => {
      let stdout = ''
      let stderr = ''
      const code = await main(argv, {
        cwd: dir,
        env: { NOSTRO_API_KEY: KEY },
        stdout: { write: (s: string) => { stdout += s; return true } },
        stderr: { write: (s: string) => { stderr += s; return true } },
      })
      return { code, stdout, stderr }
    }
    try {
      const empty = await run(['audit', '--api', apiUrl])
      expect(empty.code).toBe(0)
      expect(empty.stdout).toBe('No audit entries.\n')

      await server.inject({
        method: 'POST',
        url: '/v1/entities',
        headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
        payload: { id: 'us', name: 'US' },
      })

      const all = await run(['audit', '--api', apiUrl, '--json'])
      expect(all.code).toBe(0)
      const entries = JSON.parse(all.stdout) as { seq: number; operationId: string; keyId: string; subjectId: string | null }[]
      expect(entries.length).toBeGreaterThan(0)
      const first = entries.find((e) => e.operationId === 'createEntity')!
      expect(first).toBeDefined()

      const table = await run(['audit', '--api', apiUrl])
      expect(table.code).toBe(0)
      expect(table.stdout).toContain('OPERATION')
      expect(table.stdout).toContain('createEntity')

      const filtered = await run([
        'audit', '--api', apiUrl, '--json',
        '--key-id', first.keyId,
        '--subject-id', first.subjectId ?? 'us',
        '--operation-id', 'createEntity',
        '--from', '2000-01-01',
        '--to', '2999-01-01',
        '--after', '0',
        '--order', 'asc',
      ])
      expect(filtered.code).toBe(0)
      const rows = JSON.parse(filtered.stdout) as { operationId: string }[]
      expect(rows.length).toBeGreaterThan(0)
      expect(rows.every((r) => r.operationId === 'createEntity')).toBe(true)

      const none = await run(['audit', '--api', apiUrl, '--jsonl', '--operation-id', 'noSuchOperation'])
      expect(none.code).toBe(0)
      expect(none.stdout).toBe('')
    } finally {
      await server.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
