import { checkPeriod, closePeriod, reopenPeriod } from '@nostro-labs/nostro'
import type { JournalPeriodAction } from '@nostro-labs/nostro'
import { COMMON, UsageError, date, flag, positionals, string, tenant } from '../args.js'
import type { Command } from '../command.js'
import { COMMON_HELP, withStore } from '../command.js'
import { json, write } from '../io.js'

const DATE_COL = 26

function padRight(s: string, n: number): string {
  return s.length >= n ? s : s + ' '.repeat(n - s.length)
}

function formatAction(action: JournalPeriodAction): string {
  const ts = action.at.toISOString()
  if (action.action === 'close') {
    const through = action.through!.toISOString()
    const note = action.note ? `  note: ${action.note}` : ''
    const accepted = action.acceptedOpen ? `  accepted-open: ${action.acceptedOpen}` : ''
    const counts = Object.keys(action.blockerCounts).length > 0
      ? `  blockers: ${Object.entries(action.blockerCounts).map(([k, v]) => `${k}=${v}`).join(', ')}`
      : ''
    return `${padRight(ts, DATE_COL)}  close    through ${through}${note}${accepted}${counts}`
  }
  return `${padRight(ts, DATE_COL)}  reopen   reason: ${action.reason ?? ''}`
}

export const period: Command = {
  name: 'period',
  summary: 'Check, close, reopen a tenant accounting period, or list its history',
  usage: '<check|close|reopen|list> [options]',
  help: `Manage accounting-period closes. The check runs before every close; blockers
(pending movements, open exceptions, unsynced accounts, unposted movements) must be
resolved or explicitly accepted.

Usage:
  nostro period check  --through <date> [options]
  nostro period close  --through <date> [--note <text>] [--accept-open <reason>] [options]
  nostro period reopen --reason <text> [options]
  nostro period list   [options]

Options:
  --through <date>       Inclusive close-through date or instant (check and close)
  --note <text>          Optional close note
  --accept-open <reason> Accept blockers and record why (close only). Required when
                         blockers exist. Exit 1 on warnings (unapplied/unexplained money)
                         is never affected by this flag.
  --reason <text>        Required explanation for reopening
${COMMON_HELP}`,
  options: {
    ...COMMON,
    through: { type: 'string' },
    note: { type: 'string' },
    reason: { type: 'string' },
    'accept-open': { type: 'string' },
  },
  async run(args, io) {
    const [action] = positionals(args, 1)
    if (action !== 'check' && action !== 'close' && action !== 'reopen' && action !== 'list') {
      throw new UsageError('Use "nostro period check", "close", "reopen" or "list".')
    }
    const tenantId = tenant(args, io)

    // ---- list -------------------------------------------------------
    if (action === 'list') {
      return withStore(args, io, async (store) => {
        const history = await store.listJournalPeriodHistory(tenantId)
        if (flag(args, 'json')) {
          await write(io.stdout, `${JSON.stringify(history.map(actionJson), null, 2)}\n`)
          return 0
        }
        if (history.length === 0) {
          await write(io.stdout, 'No period actions recorded.\n')
          return 0
        }
        await write(io.stdout, `${'at'.padEnd(DATE_COL)}  action   detail\n`)
        for (const a of history) await write(io.stdout, `${formatAction(a)}\n`)
        return 0
      })
    }

    // ---- check -------------------------------------------------------
    if (action === 'check') {
      const throughArg = string(args, 'through')
      if (throughArg === undefined) throw new UsageError('period check requires --through <date>.')
      const through = parseThroughDate(args, throughArg)
      return withStore(args, io, async (store) => {
        const report = await checkPeriod({ store, tenantId, through })
        if (flag(args, 'json')) {
          await write(io.stdout, `${JSON.stringify(reportJson(report), null, 2)}\n`)
          return report.ok ? 0 : 1
        }
        await write(io.stdout, formatReport(report))
        return report.ok ? 0 : 1
      })
    }

    // ---- close -------------------------------------------------------
    if (action === 'close') {
      const throughArg = string(args, 'through')
      if (throughArg === undefined) throw new UsageError('period close requires --through <date>.')
      if (string(args, 'reason') !== undefined) throw new UsageError('--reason only applies to period reopen.')
      const through = parseThroughDate(args, throughArg)
      const note = string(args, 'note')
      const acceptOpen = string(args, 'accept-open')
      return withStore(args, io, async (store) => {
        await closePeriod({ store, tenantId, through, ...(note ? { note } : {}), ...(acceptOpen ? { acceptOpen } : {}) })
        await write(
          io.stdout,
          flag(args, 'json')
            ? json({ action: 'closed', tenantId, through: through.toISOString(), note: note ?? null, acceptOpen: acceptOpen ?? null })
            : `Closed ${tenantId} through ${through.toISOString()}.\n`,
        )
        return 0
      })
    }

    // ---- reopen ------------------------------------------------------
    if (string(args, 'through') !== undefined || string(args, 'note') !== undefined || string(args, 'accept-open') !== undefined) {
      throw new UsageError('--through, --note and --accept-open only apply to period check/close.')
    }
    const reason = string(args, 'reason')
    if (reason === undefined) throw new UsageError('period reopen requires --reason <text>.')
    return withStore(args, io, async (store) => {
      await reopenPeriod({ store, tenantId, reason })
      await write(
        io.stdout,
        flag(args, 'json')
          ? json({ action: 'reopened', tenantId, reason })
          : `Reopened ${tenantId}: ${reason}\n`,
      )
      return 0
    })
  },
}

function parseThroughDate(args: Parameters<Command['run']>[0], raw: string): Date {
  const d = date(args, 'through')
  if (d === undefined) throw new UsageError('period close/check requires --through <date>.')
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) d.setUTCHours(23, 59, 59, 999)
  return d
}

function formatReport(report: Awaited<ReturnType<typeof checkPeriod>>): string {
  const lines: string[] = []
  const ok = (label: string) => `  ✓  ${label}`
  const bad = (label: string) => `  ✗  ${label}`
  const warn = (label: string) => `  ⚠  ${label}`

  lines.push(`Period check through ${report.through.toISOString()} for ${report.tenantId}:`)

  if (report.pendingMovements.count === 0) lines.push(ok('no pending movements'))
  else lines.push(bad(`${report.pendingMovements.count} pending movement(s): ${report.pendingMovements.ids.join(', ')}${report.pendingMovements.count > 20 ? ' …' : ''}`))

  if (report.openExceptions.count === 0) lines.push(ok('no open exceptions'))
  else lines.push(bad(`${report.openExceptions.count} open exception(s): ${report.openExceptions.ids.join(', ')}${report.openExceptions.count > 20 ? ' …' : ''}`))

  if (report.syncBehind.count === 0) lines.push(ok('all watched accounts synced through the period'))
  else {
    lines.push(bad(`${report.syncBehind.count} watched account(s) not synced through the period:`))
    for (const lag of report.syncBehind.accounts) lines.push(`       ${lag.account}  (${lag.reason})`)
  }

  if (report.unpostedMovements.count === 0) lines.push(ok('no decided movements without journal entries'))
  else lines.push(bad(`${report.unpostedMovements.count} decided movement(s) with no journal entry: ${report.unpostedMovements.ids.join(', ')}${report.unpostedMovements.count > 20 ? ' …' : ''}`))

  for (const m of report.openMoney) lines.push(warn(`${m.role}: ${m.amount} ${m.asset} not yet applied`))

  lines.push(report.ok ? '\nOK: safe to close.' : '\nBlocked: resolve the issues above, or use --accept-open <reason> to record why they were accepted.')
  return lines.join('\n') + '\n'
}

function reportJson(report: Awaited<ReturnType<typeof checkPeriod>>): unknown {
  return {
    tenantId: report.tenantId,
    through: report.through.toISOString(),
    ok: report.ok,
    pendingMovements: report.pendingMovements,
    openExceptions: report.openExceptions,
    syncBehind: { count: report.syncBehind.count, accounts: report.syncBehind.accounts },
    unpostedMovements: report.unpostedMovements,
    openMoney: report.openMoney,
  }
}

function actionJson(a: JournalPeriodAction): unknown {
  return {
    action: a.action,
    through: a.through?.toISOString() ?? null,
    note: a.note,
    reason: a.reason,
    acceptedOpen: a.acceptedOpen,
    blockerCounts: a.blockerCounts,
    at: a.at.toISOString(),
  }
}
