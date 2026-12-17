import { describe, expect, it } from 'vitest'
import { FakeHorizon } from 'nostro-testkit'
import { A, B, migrated, nostro } from './helpers.js'

describe('nostro reingest', () => {
  it('documents JSON output, leaves a dry run alone, and backfills idempotently', async () => {
    const cwd = await migrated()
    const horizon = new FakeHorizon()
    horizon.payment(10, A, B, '5')
    const args = ['reingest', '--account', A, '--from', '10', '--to', '10', '--json']
    const dry = await nostro(cwd, args, { fetch: horizon.fetch })
    expect(dry.code).toBe(1)
    const report = JSON.parse(dry.stdout)
    expect(report.reports).toHaveLength(2)
    expect(report.reports.flatMap((r: { outcomes: { outcome: string }[] }) => r.outcomes.map(o => o.outcome))).toEqual(['missing', 'missing'])
    expect(JSON.parse((await nostro(cwd, ['movements', '--json'])).stdout)).toHaveLength(0)

    const applied = await nostro(cwd, [...args.slice(0, -1), '--apply', '--json'], { fetch: horizon.fetch })
    expect(applied.code).toBe(1)
    expect(JSON.parse((await nostro(cwd, ['movements', '--json'])).stdout)).toHaveLength(2)
    const repeated = await nostro(cwd, [...args.slice(0, -1), '--apply', '--json'], { fetch: horizon.fetch })
    expect(repeated.code).toBe(0)
    expect(JSON.parse(repeated.stdout).reports.flatMap((r: { outcomes: { outcome: string }[] }) => r.outcomes.map(o => o.outcome))).toEqual(['same', 'same'])
    const help = await nostro(cwd, ['reingest', '--help'])
    expect(help.stdout).toContain('--json prints each outcome')
  })
})
