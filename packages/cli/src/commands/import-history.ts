import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { resolve } from 'node:path'
import { HubbleHistoryRowError, importHistory } from '@nostro-labs/nostro'
import type { HubbleTransferRow } from '@nostro-labs/nostro'
import { isAccountId } from '@nostro-labs/nostro'
import { COMMON, NETWORK, CliError, UsageError, accounts, positionals, string, tenant, network } from '../args.js'
import type { Command } from '../command.js'
import { COMMON_HELP, NETWORK_HELP, withStore } from '../command.js'
import { json, write } from '../io.js'

export const importHistoryCommand: Command = {
  name: 'import-history',
  summary: 'Import pre-Horizon token transfers from a Hubble JSON Lines export',
  usage: '--account <G...> --file <export.jsonl> [options]',
  help: `Streams rows from Hubble's token_transfers export for one account. Run sync first so nostro can
find the account's first Horizon movement; rows at or after that ledger are counted and skipped.
Accounts with an opening balance are refused. Contract-token rows are skipped and counted.

Rows are inserted in batches of 500 in one transaction per batch. Re-running the same export is safe.
A malformed JSON line or row stops the import and names its line. --json prints import and skip counts.

Options:
  --file <path>       Hubble JSON Lines export (required)
${NETWORK_HELP}
${COMMON_HELP}`,
  options: { ...COMMON, ...NETWORK, file: { type: 'string' } },
  async run(args, io) {
    positionals(args, 0)
    const file = string(args, 'file')
    if (file === undefined || file === '') throw new UsageError('Give the Hubble export with --file <path>.')
    const selectedAccounts = accounts(args, io)
    if (selectedAccounts.length !== 1 || !isAccountId(selectedAccounts[0]!)) {
      throw new UsageError('import-history needs exactly one classic G... --account.')
    }
    const net = network(args, io)
    let currentLine = 0
    const readRows = async function* (): AsyncGenerator<HubbleTransferRow> {
      let line = 0
      const stream = createReadStream(resolve(io.cwd, file), { encoding: 'utf8' })
      const lines = createInterface({ input: stream, crlfDelay: Infinity })
      try {
        for await (const text of lines) {
          line += 1
          if (text.trim() === '') continue
          let value: unknown
          try { value = JSON.parse(text) } catch {
            throw new CliError(`Invalid JSON in ${file} on line ${line}.`)
          }
          currentLine = line
          yield value as HubbleTransferRow
        }
      } catch (error) {
        if (error instanceof CliError) throw error
        const code = (error as NodeJS.ErrnoException).code
        throw new CliError(`Cannot read ${file}${code === undefined ? '' : `: ${code}`}.`)
      } finally {
        lines.close()
        stream.destroy()
      }
    }

    let report
    try {
      report = await withStore(args, io, (store) => importHistory({
        store, tenantId: tenant(args, io), network: net.name, account: selectedAccounts[0]!, rows: readRows(),
        lineNumber: () => currentLine,
      }))
    } catch (error) {
      if (error instanceof HubbleHistoryRowError) {
        throw new CliError(`Invalid Hubble row in ${file} on line ${error.rowNumber}: ${error.message.replace(/^row \d+: /, '')}.`)
      }
      if (error instanceof CliError || error instanceof UsageError) throw error
      throw error
    }

    if (args.values.json === true) {
      await write(io.stdout, json(report))
    } else {
      await write(io.stdout,
        `Imported: ${report.imported}; already present: ${report.duplicates}; ` +
        `after Horizon seam: ${report.skippedAfterHorizon}; contract tokens: ${report.skippedContracts}; ` +
        `unrelated rows: ${report.skippedUnrelated}.\n` +
        `First Horizon movement: ${report.firstHorizonLedger === null ? 'none' : report.firstHorizonLedger}.\n`)
    }
    return 0
  },
}
