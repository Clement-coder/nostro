import { TenantRemovalBlockedError, isTenantAdminStore } from '@nostro-labs/nostro'
import type { TenantRemovalBlockers } from '@nostro-labs/nostro'
import { COMMON, CliError, UsageError, flag, positionals, string } from '../args.js'
import type { Command } from '../command.js'
import { COMMON_HELP, withStore } from '../command.js'
import { clean, json, table, write } from '../io.js'

const HELP = `Lists tenants stored in this database and removes a tenant that has left.

  nostro tenants
  nostro tenants remove <id> [--dry-run] [--yes] [--actor <who>] [--reason <text>]

Listing and removal are operator commands against the database directly; they are not exposed
over the HTTP API.

Removal deletes every row for the tenant in one transaction, keeping only one audit row (id,
time, actor, reason, and deleted row counts per table — no payment data) in tenant_removals.
It refuses while the tenant has any watched accounts or unrevoked API keys.

Accounting records often must be kept for years by law, and backups still hold removed data.
Checking retention obligations and backup policies is the operator's responsibility.

Options (for remove):
  --dry-run           Print the row counts (and any blockers) without deleting anything
  --yes               Skip the interactive confirmation prompt (for scripts; requires <id>)
  --actor <who>       Who requested or performed the removal (default: $USER or "operator")
  --reason <text>     Reason recorded in tenant_removals (default: "Tenant removal requested")
${COMMON_HELP}`

const when = (d: Date | null): string => (d === null ? '' : d.toISOString())

function totalRows(counts: Readonly<Record<string, number>>): number {
  let sum = 0
  for (const n of Object.values(counts)) sum += n
  return sum
}

function formatBlockers(tenantId: string, blockers: TenantRemovalBlockers): string {
  const lines = [`Cannot remove tenant ${clean(tenantId)} while active resources remain:`]
  if (blockers.watchedAccounts.length > 0) {
    lines.push('  Watched accounts:')
    for (const account of blockers.watchedAccounts) lines.push(`    - ${clean(account)}`)
  }
  if (blockers.activeApiKeys.length > 0) {
    lines.push('  Unrevoked API keys:')
    for (const key of blockers.activeApiKeys) lines.push(`    - ${clean(key.id)} (${clean(key.label)})`)
  }
  lines.push('Stop watching these accounts and revoke these API keys first.')
  return lines.join('\n')
}

function formatCounts(counts: Readonly<Record<string, number>>): string {
  const entries = Object.entries(counts).filter(([, n]) => n > 0)
  if (entries.length === 0) return '  (no rows)\n'
  return table([['TABLE', 'ROWS'], ...entries.map(([t, n]) => [t, String(n)])])
}

export const tenants: Command = {
  name: 'tenants',
  summary: 'List tenants in this database or remove one that has left',
  usage: '[remove <id>] [options]',
  help: HELP,
  options: {
    ...COMMON,
    'dry-run': { type: 'boolean' },
    yes: { type: 'boolean' },
    actor: { type: 'string' },
    reason: { type: 'string' },
  },
  async run(args, io) {
    const [action, ...rest] = positionals(args, 2)
    if (action !== undefined && action !== 'remove') {
      throw new UsageError(`Unknown tenants subcommand ${clean(action)}. Use "nostro tenants" or "nostro tenants remove <id>".`)
    }

    if (action === undefined) {
      if (flag(args, 'dry-run') || flag(args, 'yes') || string(args, 'actor') !== undefined || string(args, 'reason') !== undefined) {
        throw new UsageError('--dry-run, --yes, --actor and --reason are only valid with "nostro tenants remove <id>".')
      }
      const rows = await withStore(args, io, async (store) => {
        if (!isTenantAdminStore(store)) {
          throw new CliError('This store does not support listing tenants.')
        }
        return store.listTenants()
      })
      if (flag(args, 'json')) {
        await write(
          io.stdout,
          json(
            rows.map((r) => ({
              tenantId: r.tenantId,
              movements: r.movements,
              journalEntries: r.journalEntries,
              openExceptions: r.openExceptions,
              firstActivity: r.firstActivity === null ? null : r.firstActivity.toISOString(),
              lastActivity: r.lastActivity === null ? null : r.lastActivity.toISOString(),
            })),
          ),
        )
      } else if (rows.length === 0) {
        await write(io.stdout, 'No tenants.\n')
      } else {
        await write(
          io.stdout,
          table([
            ['TENANT', 'MOVEMENTS', 'JOURNAL ENTRIES', 'OPEN EXCEPTIONS', 'FIRST ACTIVITY', 'LAST ACTIVITY'],
            ...rows.map((r) => [
              r.tenantId,
              String(r.movements),
              String(r.journalEntries),
              String(r.openExceptions),
              when(r.firstActivity),
              when(r.lastActivity),
            ]),
          ]),
        )
      }
      return 0
    }

    // remove <id>
    if (rest.length !== 1 || rest[0]!.trim() === '') {
      throw new UsageError('tenants remove takes exactly one tenant id: nostro tenants remove <id>.')
    }
    const tenantId = rest[0]!
    const dryRun = flag(args, 'dry-run')
    const yes = flag(args, 'yes')
    const actor = (string(args, 'actor') ?? io.env.USER ?? io.env.USERNAME ?? 'operator').trim() || 'operator'
    const reason = (string(args, 'reason') ?? 'Tenant removal requested').trim() || 'Tenant removal requested'

    return withStore(args, io, async (store) => {
      if (!isTenantAdminStore(store)) {
        throw new CliError('This store does not support removing tenants.')
      }

      const preview = await store.removeTenant({ tenantId, actor, reason, dryRun: true })
      const blockers = preview.blockers ?? { watchedAccounts: [], activeApiKeys: [] }
      const total = totalRows(preview.counts)

      if (dryRun) {
        if (flag(args, 'json')) {
          await write(
            io.stdout,
            json({
              dryRun: true,
              tenantId,
              counts: preview.counts,
              totalRows: total,
              blockers,
            }),
          )
        } else {
          await write(io.stdout, `Dry run for tenant ${clean(tenantId)} (${total} row(s) would be deleted; nothing changed):\n`)
          await write(io.stdout, formatCounts(preview.counts))
          if (blockers.watchedAccounts.length > 0 || blockers.activeApiKeys.length > 0) {
            await write(io.stdout, `\n${formatBlockers(tenantId, blockers)}\n`)
          }
        }
        return 0
      }

      if (blockers.watchedAccounts.length > 0 || blockers.activeApiKeys.length > 0) {
        throw new CliError(formatBlockers(tenantId, blockers))
      }

      if (!yes) {
        if (io.interactive !== true || io.prompt === undefined) {
          throw new CliError('Removing a tenant requires an interactive terminal or --yes <id>.')
        }
        const answer = await io.prompt(
          `This permanently deletes ${total} row(s) for tenant ${clean(tenantId)}. Type "${clean(tenantId)}" to confirm: `,
        )
        if (answer === null || answer.trim() !== tenantId) {
          if (flag(args, 'json')) {
            await write(io.stdout, json({ removed: false, tenantId }))
          } else {
            await write(io.stdout, 'Aborted; nothing was removed.\n')
          }
          return 1
        }
      }

      let record
      try {
        record = await store.removeTenant({ tenantId, actor, reason })
      } catch (err) {
        if (err instanceof TenantRemovalBlockedError) {
          throw new CliError(formatBlockers(err.tenantId, err))
        }
        throw err
      }

      const removedTotal = totalRows(record.counts)
      if (flag(args, 'json')) {
        await write(
          io.stdout,
          json({
            removed: true,
            id: record.id,
            tenantId: record.tenantId,
            removedAt: record.removedAt.toISOString(),
            actor: record.actor,
            reason: record.reason,
            counts: record.counts,
            totalRows: removedTotal,
          }),
        )
      } else {
        await write(
          io.stdout,
          `Removed tenant ${clean(record.tenantId)} (${removedTotal} row(s); audit id ${record.id}).\n`,
        )
        await write(io.stdout, formatCounts(record.counts))
      }
      return 0
    })
  },
}
