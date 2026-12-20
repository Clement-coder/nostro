import { join } from 'node:path'
import { SqliteStore } from '@nostro-labs/store-sqlite'
import { describe, expect, it } from 'vitest'
import { main } from '../src/main.js'
import { A, B, migrated, nostro } from './helpers.js'

async function runWithPrompt(cwd: string, argv: string[], answers: readonly string[], interactive = true) {
  let stdout = ''
  let stderr = ''
  const queue = [...answers]
  const code = await main(argv, {
    cwd,
    env: {},
    stdout: { write: (s) => ((stdout += s), true) },
    stderr: { write: (s) => ((stderr += s), true) },
    interactive,
    prompt: async () => queue.shift() ?? null,
  })
  return { code, stdout, stderr }
}

describe('nostro tenants', () => {
  it('lists no tenants on a fresh database and lists tenants with counts and --json', async () => {
    const cwd = await migrated()
    expect((await nostro(cwd, ['tenants'])).stdout).toBe('No tenants.\n')
    expect(JSON.parse((await nostro(cwd, ['tenants', '--json'])).stdout)).toEqual([])

    await nostro(cwd, ['expect', 'INV-1', '--account', A, '--amount', '10', '--tenant', 'acme'])
    await nostro(cwd, ['expect', 'INV-2', '--account', B, '--amount', '20', '--tenant', 'beta'])

    const text = await nostro(cwd, ['tenants'])
    expect(text.code).toBe(0)
    expect(text.stdout).toContain('TENANT')
    expect(text.stdout).toContain('acme')
    expect(text.stdout).toContain('beta')

    const parsed = JSON.parse((await nostro(cwd, ['tenants', '--json'])).stdout) as {
      tenantId: string
      movements: number
      journalEntries: number
      openExceptions: number
      firstActivity: string | null
      lastActivity: string | null
    }[]
    expect(parsed.map((t) => t.tenantId)).toEqual(['acme', 'beta'])
    expect(parsed[0]!.movements).toBe(0)
    expect(parsed[0]!.firstActivity).not.toBeNull()
  })

  it('refuses --api because tenant admin is local only', async () => {
    const cwd = await migrated()
    // With a key, so the refusal is about the command, not the missing key.
    const run = await nostro(cwd, ['tenants', '--api', 'http://127.0.0.1:9999'], { env: { NOSTRO_API_KEY: 'k'.repeat(32) } })
    expect(run.code).toBe(1)
    expect(run.stderr).toContain('tenants needs a local database')
  })

  it('previews removal with --dry-run without changing anything', async () => {
    const cwd = await migrated()
    await nostro(cwd, ['expect', 'INV-1', '--account', A, '--amount', '10', '--tenant', 'acme'])

    const dry = await nostro(cwd, ['tenants', 'remove', 'acme', '--dry-run', '--json'])
    expect(dry.code).toBe(0)
    const body = JSON.parse(dry.stdout) as { dryRun: boolean; tenantId: string; counts: Record<string, number>; totalRows: number }
    expect(body.dryRun).toBe(true)
    expect(body.tenantId).toBe('acme')
    expect(body.counts.expectations).toBe(1)
    expect(body.totalRows).toBeGreaterThanOrEqual(1)

    const listed = JSON.parse((await nostro(cwd, ['tenants', '--json'])).stdout) as { tenantId: string }[]
    expect(listed.map((t) => t.tenantId)).toEqual(['acme'])
  })

  it('refuses removal while watched accounts or unrevoked API keys remain and lists them', async () => {
    const cwd = await migrated()
    const madeKey = JSON.parse(
      (await nostro(cwd, ['keys', 'create', '--tenant', 'acme', '--label', 'erp', '--scopes', 'read', '--json'])).stdout,
    ) as { id: string }
    const store = new SqliteStore({ filename: join(cwd, 'nostro.db') })
    await store.transaction((tx) =>
      tx.addWatchedAccount({ tenantId: 'acme', account: A, source: 'api', addedAt: new Date('2026-10-01T00:00:00Z') }),
    )
    await store.close()

    const blocked = await nostro(cwd, ['tenants', 'remove', 'acme', '--yes'])
    expect(blocked.code).toBe(1)
    expect(blocked.stderr).toContain(A)
    expect(blocked.stderr).toContain(madeKey.id)
    expect(blocked.stderr).toContain('erp')
  })

  it('requires interactive confirmation or --yes, aborts on mismatch, and removes on match', async () => {
    const cwd = await migrated()
    await nostro(cwd, ['expect', 'INV-1', '--account', A, '--amount', '10', '--tenant', 'acme'])
    await nostro(cwd, ['expect', 'INV-2', '--account', B, '--amount', '20', '--tenant', 'beta'])

    // Non-interactive without --yes fails.
    const nonInteractive = await runWithPrompt(cwd, ['tenants', 'remove', 'acme'], ['acme'], false)
    expect(nonInteractive.code).toBe(1)
    expect(nonInteractive.stderr).toContain('--yes')

    // Wrong typed id aborts.
    const aborted = await runWithPrompt(cwd, ['tenants', 'remove', 'acme'], ['wrong-id'])
    expect(aborted.code).toBe(1)
    expect(aborted.stdout).toContain('Aborted')
    expect(JSON.parse((await nostro(cwd, ['tenants', '--json'])).stdout).map((t: { tenantId: string }) => t.tenantId)).toEqual(['acme', 'beta'])

    // Matching typed id removes acme only.
    const confirmed = await runWithPrompt(cwd, ['tenants', 'remove', 'acme', '--actor', 'alice', '--reason', 'churn'], ['acme'])
    expect(confirmed.code).toBe(0)
    expect(confirmed.stdout).toContain('Removed tenant acme')
    expect(JSON.parse((await nostro(cwd, ['tenants', '--json'])).stdout).map((t: { tenantId: string }) => t.tenantId)).toEqual(['beta'])
  })

  it('removes a tenant with --yes and outputs JSON', async () => {
    const cwd = await migrated()
    await nostro(cwd, ['expect', 'INV-1', '--account', A, '--amount', '10', '--tenant', 'acme'])
    await nostro(cwd, ['expect', 'INV-2', '--account', B, '--amount', '20', '--tenant', 'beta'])

    const run = await nostro(cwd, [
      'tenants', 'remove', 'acme', '--yes', '--actor', 'script', '--reason', 'contract ended', '--json',
    ])
    expect(run.code).toBe(0)
    const body = JSON.parse(run.stdout) as { removed: boolean; tenantId: string; actor: string; reason: string; counts: Record<string, number> }
    expect(body.removed).toBe(true)
    expect(body.tenantId).toBe('acme')
    expect(body.actor).toBe('script')
    expect(body.reason).toBe('contract ended')
    expect(body.counts.expectations).toBe(1)
  })

  it('refuses unknown subcommands, removal options without remove, and a missing or extra id', async () => {
    const cwd = await migrated()
    const unknown = await nostro(cwd, ['tenants', 'purge'])
    expect(unknown.code).toBe(2)
    expect(unknown.stderr).toContain('Unknown tenants subcommand purge')
    for (const option of [['--dry-run'], ['--yes'], ['--actor', 'a'], ['--reason', 'r']]) {
      const run = await nostro(cwd, ['tenants', ...option])
      expect(run.code).toBe(2)
      expect(run.stderr).toContain('only valid with "nostro tenants remove <id>"')
    }
    for (const ids of [[], [' ']]) {
      const run = await nostro(cwd, ['tenants', 'remove', ...ids])
      expect(run.code).toBe(2)
      expect(run.stderr).toContain('tenants remove takes exactly one tenant id')
    }
  })

  it('previews removal as text, with the blockers and for a tenant with no rows', async () => {
    const cwd = await migrated()
    const empty = await nostro(cwd, ['tenants', 'remove', 'nobody', '--dry-run'])
    expect(empty.code).toBe(0)
    expect(empty.stdout).toContain('Dry run for tenant nobody (0 row(s) would be deleted; nothing changed)')
    expect(empty.stdout).toContain('(no rows)')

    await nostro(cwd, ['expect', 'INV-1', '--account', A, '--amount', '10', '--tenant', 'acme'])
    const store = new SqliteStore({ filename: join(cwd, 'nostro.db') })
    await store.transaction((tx) =>
      tx.addWatchedAccount({ tenantId: 'acme', account: A, source: 'api', addedAt: new Date('2026-10-01T00:00:00Z') }),
    )
    await store.close()
    const dry = await nostro(cwd, ['tenants', 'remove', 'acme', '--dry-run'])
    expect(dry.code).toBe(0)
    expect(dry.stdout).toContain('TABLE')
    expect(dry.stdout).toContain('expectations')
    expect(dry.stdout).toContain('Cannot remove tenant acme while active resources remain')
    expect(dry.stdout).toContain(A)
  })

  it('answers an aborted confirmation in JSON and removes with --yes in text', async () => {
    const cwd = await migrated()
    await nostro(cwd, ['expect', 'INV-1', '--account', A, '--amount', '10', '--tenant', 'acme'])

    const aborted = await runWithPrompt(cwd, ['tenants', 'remove', 'acme', '--json'], [])
    expect(aborted.code).toBe(1)
    expect(JSON.parse(aborted.stdout)).toEqual({ removed: false, tenantId: 'acme' })

    const removed = await nostro(cwd, ['tenants', 'remove', 'acme', '--yes'])
    expect(removed.code).toBe(0)
    expect(removed.stdout).toMatch(/^Removed tenant acme \(\d+ row\(s\); audit id .+\)\.\n/)
    expect(removed.stdout).toContain('expectations')
    expect((await nostro(cwd, ['tenants'])).stdout).toBe('No tenants.\n')
  })
})
