import type { AssetId, Direction, Disposition } from '@nostro-labs/nostro'
import { DISPOSITIONS, InvalidAssetError, Money, NATIVE, PrecisionError, movementJson, parseAsset } from '@nostro-labs/nostro'
import { COMMON, UsageError, flag, integer, positionals, string, tenant } from '../args.js'
import type { Command } from '../command.js'
import { COMMON_HELP, withStore } from '../command.js'
import { assetLabel, memoLabel, when } from '../format.js'
import { json, table, write } from '../io.js'

export const movements: Command = {
  name: 'movements',
  summary: 'List payments and other movements, newest ledger first',
  usage: '[options]',
  help: `Lists the movements nostro has ingested: each payment or fee on a watched account, with where it
stands (its disposition). Use "nostro show <id>" to see what happened to one.

Options:
  --disposition <d>   pending, allocated, partial, exception or ignored
  --account <G...>    Only this watched account
  --asset <id>        native or CODE:ISSUER or contract:C...
  --direction <d>     credit or debit
  --amount <n>        Exact amount (requires --asset)
  --min-amount <n>    Minimum amount, inclusive (requires --asset)
  --max-amount <n>    Maximum amount, inclusive (requires --asset)
  --decimals <n>      Decimals for contract: assets
  --order <dir>       asc (default) or desc
  --limit <n>         At most this many (default 100)
${COMMON_HELP}`,
  options: {
    ...COMMON,
    disposition: { type: 'string' },
    account: { type: 'string' },
    asset: { type: 'string' },
    direction: { type: 'string' },
    amount: { type: 'string' },
    'min-amount': { type: 'string' },
    'max-amount': { type: 'string' },
    decimals: { type: 'string' },
    order: { type: 'string' },
    limit: { type: 'string' },
  },
  async run(args, io) {
    positionals(args, 0)
    const tenantId = tenant(args, io)
    const limit = integer(args, 'limit', 100, 1, 10_000)
    const disposition = string(args, 'disposition')
    if (disposition !== undefined && !(DISPOSITIONS as readonly string[]).includes(disposition)) {
      throw new UsageError(`--disposition takes ${DISPOSITIONS.join(', ')}; not ${JSON.stringify(disposition)}.`)
    }
    const account = string(args, 'account')
    const direction = string(args, 'direction')
    if (direction !== undefined && direction !== 'credit' && direction !== 'debit') {
      throw new UsageError('--direction takes credit or debit.')
    }
    const order = string(args, 'order')
    if (order !== undefined && order !== 'asc' && order !== 'desc') {
      throw new UsageError('--order takes asc or desc.')
    }
    const assetRaw = string(args, 'asset')
    let asset: AssetId | undefined
    if (assetRaw !== undefined) {
      try {
        asset = assetRaw === 'native' ? NATIVE : parseAsset(assetRaw)
      } catch (err) {
        if (err instanceof InvalidAssetError) throw new UsageError(err.message)
        throw err
      }
    }
    const amountRaw = string(args, 'amount')
    const minRaw = string(args, 'min-amount')
    const maxRaw = string(args, 'max-amount')
    const decimalsArg = string(args, 'decimals') === undefined ? undefined : integer(args, 'decimals', 7, 0, 38)
    const hasAmount = amountRaw !== undefined || minRaw !== undefined || maxRaw !== undefined
    if (hasAmount && asset === undefined) throw new UsageError('--amount, --min-amount and --max-amount require --asset.')
    if (hasAmount && asset!.startsWith('contract:') && decimalsArg === undefined) {
      throw new UsageError('contract: assets require --decimals with amount filters.')
    }
    const parseMoney = (raw: string | undefined): Money | undefined => {
      if (raw === undefined) return undefined
      try {
        return Money.parse(raw, asset!, decimalsArg)
      } catch (err) {
        if (err instanceof PrecisionError) throw new UsageError(err.message)
        throw err
      }
    }
    const amount = parseMoney(amountRaw)
    const minAmount = parseMoney(minRaw)
    const maxAmount = parseMoney(maxRaw)

    const list = await withStore(args, io, (store) =>
      store.listMovements({
        tenantId,
        limit,
        ...(order === undefined ? {} : { order }),
        ...(disposition === undefined ? {} : { disposition: disposition as Disposition }),
        ...(account === undefined ? {} : { account }),
        ...(asset === undefined ? {} : { asset }),
        ...(direction === undefined ? {} : { direction: direction as Direction }),
        ...(amount === undefined ? {} : { amount }),
        ...(minAmount === undefined ? {} : { minAmount }),
        ...(maxAmount === undefined ? {} : { maxAmount }),
      }),
    )

    if (flag(args, 'json')) {
      await write(io.stdout, json(list.map(movementJson)))
      return 0
    }
    if (list.length === 0) {
      await write(io.stdout, 'No movements.\n')
      return 0
    }
    await write(
      io.stdout,
      table([
        ['OCCURRED (UTC)', 'DISPOSITION', 'DIRECTION', 'AMOUNT', 'COUNTERPARTY', 'MEMO', 'LEDGER', 'ID'],
        ...list.map((m) => [
          when(m.occurredAt),
          m.disposition,
          m.direction,
          `${m.amount.toString()} ${assetLabel(m.amount.asset)}`,
          m.counterparty ?? '',
          memoLabel(m.memo),
          String(m.ledger),
          m.id,
        ]),
      ]),
    )
    return 0
  },
}
