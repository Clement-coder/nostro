import { COMMON, database, flag, positionals } from '../args.js'
import type { Command } from '../command.js'
import { COMMON_HELP } from '../command.js'
import { json, write } from '../io.js'
import { openStore } from '../store.js'

export const migrate: Command = {
  name: 'migrate',
  summary: 'Create the database, or bring its schema up to date',
  usage: '[options]',
  help: `Creates the database if it does not exist and applies any migrations it is missing. Safe to
run again, and from several processes at once. No other command changes the schema.

Options:
  --check              Compare the live schema against a fresh migration without modifying anything
${COMMON_HELP}`,
  options: { ...COMMON, check: { type: 'boolean' } },
  async run(args, io) {
    positionals(args, 0)
    const checkOnly = flag(args, 'check')
    const opened = await openStore(database(args, io), io, { create: !checkOnly }, args)
    try {
      const before = await opened.store.schemaVersion()
      if (before.current > before.latest) {
        await write(
          io.stderr,
          `${opened.label} is at schema version ${before.current}, newer than this nostro understands ` +
            `(${before.latest}). Upgrade @nostro-labs/cli; nothing was changed.\n`,
        )
        return 1
      }
      if (checkOnly) {
        if (before.current !== before.latest) {
          await write(
            io.stderr,
            `${opened.label} is at schema version ${before.current}; expected ${before.latest}. Run "nostro migrate".\n`,
          )
          return 1
        }
        const result = await opened.store.checkSchema()
        if (flag(args, 'json')) {
          await write(io.stdout, json({ database: opened.label, version: before.current, ...result }))
        } else if (result.ok) {
          await write(io.stdout, `${opened.label} schema is intact (version ${before.current}).\n`)
        } else {
          await write(io.stderr, `${opened.label} schema differs from fresh migration (${result.differences.length} difference(s)):\n`)
          for (const d of result.differences) {
            const detail =
              d.status === 'different'
                ? ` (expected ${d.expected}, got ${d.actual})`
                : d.expected !== undefined
                  ? ` (expected ${d.expected})`
                  : d.actual !== undefined
                    ? ` (actual ${d.actual})`
                    : ''
            await write(io.stderr, `  [${d.status}] ${d.kind} ${d.name}${detail}\n`)
          }
        }
        return result.ok ? 0 : 1
      }
      await opened.store.migrate()
      const after = await opened.store.schemaVersion()
      if (flag(args, 'json')) {
        await write(io.stdout, json({ database: opened.label, from: before.current, to: after.current }))
      } else if (before.current === after.current) {
        await write(io.stdout, `${opened.label} is up to date (schema version ${after.current}).\n`)
      } else {
        await write(io.stdout, `Migrated ${opened.label} from schema version ${before.current} to ${after.current}.\n`)
      }
      return 0
    } finally {
      await opened.store.close()
    }
  },
}
