import { createWriteStream } from 'node:fs'
import { resolve } from 'node:path'
import { dumpTenant } from '@nostro-labs/nostro'
import { COMMON, database, positionals, string, tenant } from '../args.js'
import type { Command } from '../command.js'
import { COMMON_HELP } from '../command.js'
import { write } from '../io.js'
import { assertCurrent, openStore } from '../store.js'

export const dumpCommand: Command = {
  name: 'dump',
  summary: 'Dump a tenant\'s books to streaming NDJSON',
  usage: '--tenant <id> [--output <file>] [options]',
  help: `Writes one tenant's records as NDJSON (header, one record per line, footer with SHA-256).
Stop all writers before dumping; fails if the tenant's event log changes mid-dump.
API keys are never dumped.

Options:
  --output <file>      Write NDJSON to this file instead of stdout
${COMMON_HELP}`,
  options: { ...COMMON, output: { type: 'string' } },
  async run(args, io) {
    positionals(args, 0)
    const tenantId = tenant(args, io)
    const output = string(args, 'output')
    const opened = await openStore(database(args, io), io, { create: false }, args)
    try {
      await assertCurrent(opened)
      const stream = output === undefined ? null : createWriteStream(resolve(io.cwd, output), 'utf8')
      try {
        for await (const line of dumpTenant({ store: opened.store, tenantId })) {
          if (stream !== null) {
            if (!stream.write(line)) {
              await new Promise<void>((r) => stream.once('drain', r))
            }
          } else {
            await write(io.stdout, line)
          }
        }
        if (stream !== null) {
          await new Promise<void>((resolveEnd, rejectEnd) => {
            stream.end(() => resolveEnd())
            stream.on('error', rejectEnd)
          })
        }
      } catch (err) {
        stream?.destroy()
        throw err
      }
      return 0
    } finally {
      await opened.store.close()
    }
  },
}
