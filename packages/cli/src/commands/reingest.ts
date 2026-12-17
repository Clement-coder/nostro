import { reingest as runReingest } from '@nostro-labs/nostro'
import { COMMON, NETWORK, RATE_LIMIT, UsageError, accounts, flag, integer, network, positionals, rateLimit, tenant } from '../args.js'
import type { Command } from '../command.js'
import { COMMON_HELP, NETWORK_HELP, RATE_LIMIT_HELP, horizonClient, movementSources, withStore } from '../command.js'
import { clean, json, write } from '../io.js'

export const reingest: Command = {
  name: 'reingest',
  summary: 'Compare Horizon movements with stored records, or backfill differences in a ledger range',
  usage: '--account <G...> --from <ledger> --to <ledger> [--apply] [options]',
  help: `Reads both Horizon feeds for an inclusive ledger range and compares them with stored movements.
Without --apply it is read-only. With --apply, missing movements are inserted as pending, while changed
facts open SOURCE_GAP_DETECTED exceptions; extra stored movements are never deleted. The sync cursor
is not read or changed. Rerun a partial range by choosing a new --from ledger.

Differences exit 1, a clean comparison exits 0, and --json prints each outcome and any unchecked range.
Ledgers before Horizon's retained window and after its current latest ledger are reported as not checked.

Options:
  --from <ledger>     First ledger to inspect (inclusive)
  --to <ledger>       Last ledger to inspect (inclusive)
  --apply             Insert missing movements and open exceptions for changed facts
${NETWORK_HELP}
${RATE_LIMIT_HELP}
${COMMON_HELP}`,
  options: { ...COMMON, ...NETWORK, ...RATE_LIMIT, from: { type: 'string' }, to: { type: 'string' }, apply: { type: 'boolean' } },
  async run(args, io) {
    positionals(args, 0)
    const tenantId = tenant(args, io)
    const net = network(args, io)
    const selectedAccounts = accounts(args, io)
    if (selectedAccounts.length !== 1) throw new UsageError('reingest needs exactly one --account')
    const from = integer(args, 'from', 0, 1, Number.MAX_SAFE_INTEGER)
    const to = integer(args, 'to', 0, 1, Number.MAX_SAFE_INTEGER)
    if (from === 0 || to === 0) throw new UsageError('reingest needs --from and --to ledger numbers')
    if (to < from) throw new UsageError('--to must be greater than or equal to --from')

    const client = horizonClient(net, io, rateLimit(args))
    const apply = flag(args, 'apply')
    const reports = await withStore(args, io, async (store) => {
      const results = []
      for (const source of movementSources(client, net)) {
        results.push(await runReingest({ store, source, tenantId, account: selectedAccounts[0]!, from, to, apply,
          ...(io.signal === undefined ? {} : { signal: io.signal }) }))
        if (io.signal?.aborted === true) break
      }
      return results
    })
    const differences = reports.flatMap((r) => r.outcomes).filter((o) => o.outcome !== 'same')
    if (flag(args, 'json')) {
      await write(io.stdout, json({ account: selectedAccounts[0], network: net.name, from, to, apply, aborted: io.signal?.aborted === true, reports }))
      return io.signal?.aborted === true ? 130 : differences.length === 0 ? 0 : 1
    }
    if (differences.length === 0) await write(io.stdout, 'No differences found in the checked Horizon window.\n')
    for (const report of reports) {
      if (report.aborted) await write(io.stdout, `Stopped between pages at cursor ${clean(report.cursor ?? 'start')}. Resume with --from ${report.nextFrom ?? report.from}.\n`)
      for (const unchecked of report.notChecked) await write(io.stdout, `Not checked: ledgers ${unchecked.from}-${unchecked.to} (${unchecked.reason}).\n`)
      for (const outcome of report.outcomes) {
        if (outcome.outcome === 'same') continue
        const label = outcome.outcome.toUpperCase()
        const detail = outcome.outcome === 'different'
          ? outcome.differences.map((d) => `${d.field}: stored=${clean(JSON.stringify(d.recorded))} Horizon=${clean(JSON.stringify(d.horizon))}`).join('; ')
          : ''
        await write(io.stdout, `${label} ${clean(outcome.source)} ${clean(outcome.externalId)} ledger ${outcome.ledger}${detail === '' ? '' : ` — ${detail}`}\n`)
      }
    }
    return io.signal?.aborted === true ? 130 : differences.length === 0 ? 0 : 1
  },
}
