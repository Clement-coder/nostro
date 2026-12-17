import { allocationJson, reverseAllocation, ConstraintError, ValidationError, NotFoundError } from '@nostro-labs/nostro'
import { COMMON, CliError, UsageError, flag, positionals, string, tenant } from '../args.js'
import type { Command } from '../command.js'
import { COMMON_HELP, withStore } from '../command.js'
import { json, write } from '../io.js'

export const reverse: Command = {
  name: 'reverse',
  summary: 'Reverse an allocation and return the payment to review',
  usage: '<allocation-id> --reason <why> [options]',
  help: 'The reason is required and retained with the original allocation.\n' + COMMON_HELP,
  options: { ...COMMON, reason: { type: 'string' } },
  async run(args, io) {
    const [allocationId] = positionals(args, 1)
    const reason = string(args, 'reason')
    if (!allocationId || !reason?.trim()) throw new UsageError('Provide an allocation id and --reason.')
    const tenantId = tenant(args, io)
    try {
      const row = await withStore(args, io, store => reverseAllocation({ store, tenantId, allocationId, reason }))
      await write(io.stdout, flag(args, 'json') ? json(allocationJson(row)) : 'Reversed ' + row.id + '\n')
      return 0
    } catch (err) {
      if (err instanceof ConstraintError || err instanceof ValidationError || err instanceof NotFoundError) throw new CliError(err.message)
      throw err
    }
  },
}
