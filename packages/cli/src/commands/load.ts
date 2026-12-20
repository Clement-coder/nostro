import { createReadStream } from 'node:fs'
import { resolve } from 'node:path'
import { loadTenant } from '@nostro-labs/nostro'
import { COMMON, database, flag, positionals } from '../args.js'
import type { Command } from '../command.js'
import { COMMON_HELP } from '../command.js'
import { json, write } from '../io.js'
import { assertCurrent, openStore } from '../store.js'

export const loadCommand: Command = {
  name: 'load',
  summary: 'Load a tenant\'s NDJSON dump into an empty tenant on a target store',
  usage: '<file> [options]',
  help: `Loads a tenant's NDJSON dump into the target database in one transaction.
Refuses a non-empty tenant, a truncated or tampered file, or a newer format version.
Runs checkMovement() on every loaded movement before committing.

Options:
${COMMON_HELP}`,
  options: COMMON,
  async run(args, io) {
    const [file] = positionals(args, 1)
    const opened = await openStore(database(args, io), io, { create: false }, args)
    try {
      await assertCurrent(opened)
      const stream = createReadStream(resolve(io.cwd, file!), { encoding: 'utf8' })
      const summary = await loadTenant({ store: opened.store, source: stream })
      if (flag(args, 'json')) {
        await write(io.stdout, json(summary))
      } else {
        const total = Object.values(summary.counts).reduce((a, b) => a + b, 0)
        await write(io.stdout, `Loaded tenant ${summary.tenantId} (${total} record(s)) into ${opened.label}.\n`)
        if (summary.omittedApiKeys > 0) {
          await write(
            io.stdout,
            `Left out ${summary.omittedApiKeys} API key(s); create new keys on the target with "nostro keys create".\n`,
          )
        }
      }
      return 0
    } finally {
      await opened.store.close()
    }
  },
}
