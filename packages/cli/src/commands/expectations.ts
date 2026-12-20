import type { ExpectationStatus } from '@nostro-labs/nostro'
import { InvalidAssetError, Money, NATIVE, PrecisionError, isAccountId, isValidAccountId, muxedAddress, parseAsset, sumAmounts } from '@nostro-labs/nostro'
import { COMMON, UsageError, afterSeq, date, flag, integer, machineFormat, positionals, string, tenant } from '../args.js'
import { withBackend } from '../backend.js'
import type { Command } from '../command.js'
import { COMMON_HELP } from '../command.js'
import { assetLabel, expectationWithPaid, when } from '../format.js'
import { json, table, write } from '../io.js'

const STATUSES: readonly ExpectationStatus[] = ['open', 'partially_paid', 'settled', 'cancelled']

export const expectations: Command = {
  name: 'expectations',
  summary: 'List what you are owed, and how much of it has been paid',
  usage: '[options]',
  help: `Lists expectations, oldest first, with what has been allocated to each so far.

Options:
  --status <s,...>    open, partially_paid, settled and/or cancelled (default: all)
  --account <G...>    Only this account's
  --asset <id>        native or CODE:ISSUER or contract:C...
  --direction <d>     credit or debit
  --amount <n>        Exact amount (requires --asset)
  --min-amount <n>    Minimum amount, inclusive (requires --asset)
  --max-amount <n>    Maximum amount, inclusive (requires --asset)
  --decimals <n>      Decimals for contract: assets
  --due-from <date>   Due on or after this date
  --due-to <date>     Due strictly before this date
  --overdue           Only open or partially_paid expectations past due
  --reference-prefix <p> Reference starting with this literal prefix
  --order <dir>       asc (default) or desc
  --limit <n>         At most this many (default 100)
  --after <seq>       Only records after this seq: pass the last seq of the previous page
  --jsonl             One JSON record per line, for streaming; --json prints one array
${COMMON_HELP}`,
  options: {
    ...COMMON,
    status: { type: 'string' },
    account: { type: 'string' },
    asset: { type: 'string' },
    direction: { type: 'string' },
    amount: { type: 'string' },
    'min-amount': { type: 'string' },
    'max-amount': { type: 'string' },
    decimals: { type: 'string' },
    'due-from': { type: 'string' },
    'due-to': { type: 'string' },
    overdue: { type: 'boolean' },
    'reference-prefix': { type: 'string' },
    order: { type: 'string' },
    limit: { type: 'string' },
    after: { type: 'string' },
    jsonl: { type: 'boolean' },
  },
  async run(args, io) {
    positionals(args, 0)
    const tenantId = tenant(args, io)
    const limit = integer(args, 'limit', 100, 1, 10_000)
    const after = afterSeq(args)
    const format = machineFormat(args)
    const status = string(args, 'status')?.split(',') as ExpectationStatus[] | undefined
    for (const s of status ?? []) {
      if (!STATUSES.includes(s)) throw new UsageError(`--status takes ${STATUSES.join(', ')}; not ${JSON.stringify(s)}.`)
    }
    const account = string(args, 'account')
    if (account !== undefined && !isAccountId(account)) throw new UsageError('--account must be a G... account id.')
    if (account !== undefined && !isValidAccountId(account)) throw new UsageError('--account has an invalid checksum; check the account id.')
    const direction = string(args, 'direction')
    if (direction !== undefined && direction !== 'credit' && direction !== 'debit') {
      throw new UsageError('--direction takes credit or debit.')
    }
    const order = string(args, 'order')
    if (order !== undefined && order !== 'asc' && order !== 'desc') {
      throw new UsageError('--order takes asc or desc.')
    }
    const assetRaw = string(args, 'asset')
    if (assetRaw !== undefined && assetRaw !== 'native') {
      try {
        parseAsset(assetRaw)
      } catch (err) {
        if (err instanceof InvalidAssetError) throw new UsageError(err.message)
        throw err
      }
    }
    const amount = string(args, 'amount')
    const minAmount = string(args, 'min-amount')
    const maxAmount = string(args, 'max-amount')
    const decimals = string(args, 'decimals') === undefined ? undefined : integer(args, 'decimals', 7, 0, 38)
    const hasAmount = amount !== undefined || minAmount !== undefined || maxAmount !== undefined
    if (hasAmount && assetRaw === undefined) throw new UsageError('--amount, --min-amount and --max-amount require --asset.')
    if (hasAmount && assetRaw!.startsWith('contract:') && decimals === undefined) {
      throw new UsageError('contract: assets require --decimals with amount filters.')
    }
    if (hasAmount) {
      const parsedAsset = assetRaw === 'native' ? NATIVE : parseAsset(assetRaw!)
      for (const v of [amount, minAmount, maxAmount]) {
        if (v === undefined) continue
        try {
          Money.parse(v, parsedAsset, decimals)
        } catch (err) {
          if (err instanceof PrecisionError) throw new UsageError(err.message)
          throw err
        }
      }
    }
    const dueFrom = date(args, 'due-from')
    const dueTo = date(args, 'due-to')
    const overdue = flag(args, 'overdue')
    const referencePrefix = string(args, 'reference-prefix')

    const rows = await withBackend(args, io, async (backend) => {
      const list = await backend.listExpectations({
        tenantId,
        limit,
        ...(after === undefined ? {} : { afterSeq: after }),
        ...(order === undefined ? {} : { order }),
        ...(status === undefined ? {} : { status }),
        ...(account === undefined ? {} : { account }),
        ...(assetRaw === undefined ? {} : { asset: assetRaw }),
        ...(direction === undefined ? {} : { direction }),
        ...(amount === undefined ? {} : { amount }),
        ...(minAmount === undefined ? {} : { minAmount }),
        ...(maxAmount === undefined ? {} : { maxAmount }),
        ...(decimals === undefined ? {} : { decimals }),
        ...(dueFrom === undefined ? {} : { dueFrom }),
        ...(dueTo === undefined ? {} : { dueTo }),
        ...(overdue ? { overdue: true } : {}),
        ...(referencePrefix === undefined ? {} : { referencePrefix }),
      })
      const out = []
      for (const e of list) {
        const allocations = await backend.listAllocations(tenantId, e.id)
        out.push({ e, paid: sumAmounts(allocations.map((a) => a.amount), e.amount) })
      }
      return out
    })

    if (format === 'jsonl') {
      await write(io.stdout, rows.map(({ e, paid }) => `${JSON.stringify(expectationWithPaid(e, paid))}\n`).join(''))
      return 0
    }
    if (format === 'json') {
      await write(io.stdout, json(rows.map(({ e, paid }) => expectationWithPaid(e, paid))))
      return 0
    }
    if (rows.length === 0) {
      await write(io.stdout, 'No expectations.\n')
      return 0
    }
    await write(
      io.stdout,
      table([
        ['REFERENCE', 'STATUS', 'AMOUNT', 'PAID', 'ASSET', 'DUE', 'ACCOUNT', 'M ADDRESS'],
        ...rows.map(({ e, paid }) => [
          e.reference,
          e.direction === 'debit' ? `${e.status} (debit)` : e.status,
          e.amount.toString(),
          paid.toString(),
          assetLabel(e.amount.asset),
          when(e.dueAt).slice(0, 10),
          e.account,
          e.muxedId === null ? '' : muxedAddress(e.account, e.muxedId),
        ]),
      ]),
    )
    return 0
  },
}
