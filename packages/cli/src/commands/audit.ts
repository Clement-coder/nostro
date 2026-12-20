import { COMMON, UsageError, afterSeq, date, flag, integer, machineFormat, positionals, string, tenant } from '../args.js'
import { remote } from '../backend.js'
import { createClient } from '@nostro-labs/client'
import type { Command } from '../command.js'
import { COMMON_HELP, withStore } from '../command.js'
import { json, table, write } from '../io.js'

export const audit: Command = {
  name: 'audit',
  summary: 'List API write audit entries',
  usage: '[options]',
  help: `Lists API write audit entries (POST and DELETE requests recorded by serve).

Options:
  --key-id <id>       Filter by API key id (or env:<8hex>)
  --subject-id <id>   Filter by affected record id
  --operation-id <id> Filter by OpenAPI operationId
  --from <date>       Started on or after this instant
  --to <date>         Started strictly before this instant
  --order <dir>       asc (default) or desc
  --limit <n>         At most this many (default 100)
  --after <seq>       Only records after this seq
  --jsonl             One JSON record per line
${COMMON_HELP}`,
  options: {
    ...COMMON,
    'key-id': { type: 'string' },
    'subject-id': { type: 'string' },
    'operation-id': { type: 'string' },
    from: { type: 'string' },
    to: { type: 'string' },
    order: { type: 'string' },
    limit: { type: 'string' },
    after: { type: 'string' },
    jsonl: { type: 'boolean' },
  },
  async run(args, io) {
    positionals(args, 0)
    const tenantId = tenant(args, io)
    const limit = integer(args, 'limit', 100, 1, 500)
    const after = afterSeq(args)
    const format = machineFormat(args)
    const keyId = string(args, 'key-id')
    const subjectId = string(args, 'subject-id')
    const operationId = string(args, 'operation-id')
    const from = date(args, 'from')
    const to = date(args, 'to')
    const order = string(args, 'order')
    if (order !== undefined && order !== 'asc' && order !== 'desc') {
      throw new UsageError('--order takes asc or desc.')
    }

    const remoteConfig = remote(args, io)
    const entries =
      remoteConfig !== undefined
        ? await (async () => {
            const client = createClient({ baseUrl: remoteConfig.url, apiKey: remoteConfig.key })
            const page = await client
              .listAuditWrites({
                limit,
                ...(after === undefined ? {} : { after }),
                ...(order === undefined ? {} : { order }),
                ...(keyId === undefined ? {} : { keyId }),
                ...(subjectId === undefined ? {} : { subjectId }),
                ...(operationId === undefined ? {} : { operationId }),
                ...(from === undefined ? {} : { from: from.toISOString() }),
                ...(to === undefined ? {} : { to: to.toISOString() }),
              })
              .page()
            return page.data
          })()
        : (
            await withStore(args, io, (store) =>
              store.listApiWrites({
                tenantId,
                limit,
                ...(after === undefined ? {} : { afterSeq: after }),
                ...(order === undefined ? {} : { order }),
                ...(keyId === undefined ? {} : { keyId }),
                ...(subjectId === undefined ? {} : { subjectId }),
                ...(operationId === undefined ? {} : { operationId }),
                ...(from === undefined ? {} : { from }),
                ...(to === undefined ? {} : { to }),
              }),
            )
          ).map((w) => ({
            seq: w.seq,
            requestId: w.requestId,
            tenantId: w.tenantId,
            startedAt: w.startedAt.toISOString(),
            finishedAt: w.finishedAt === null ? null : w.finishedAt.toISOString(),
            keyId: w.keyId,
            keyLabel: w.keyLabel,
            method: w.method,
            operationId: w.operationId,
            subjectId: w.subjectId,
            bodySha256: w.bodySha256,
            statusCode: w.statusCode,
            problemCode: w.problemCode,
          }))

    if (format === 'jsonl') {
      await write(io.stdout, entries.map((e) => `${JSON.stringify(e)}\n`).join(''))
      return 0
    }
    if (format === 'json' || flag(args, 'json')) {
      await write(io.stdout, json(entries))
      return 0
    }
    if (entries.length === 0) {
      await write(io.stdout, 'No audit entries.\n')
      return 0
    }
    await write(
      io.stdout,
      table([
        ['SEQ', 'STARTED (UTC)', 'KEY', 'METHOD', 'OPERATION', 'SUBJECT', 'STATUS', 'PROBLEM'],
        ...entries.map((e) => [
          String(e.seq),
          e.startedAt,
          e.keyId,
          e.method,
          e.operationId,
          e.subjectId ?? '',
          e.statusCode === null ? '' : String(e.statusCode),
          e.problemCode ?? '',
        ]),
      ]),
    )
    return 0
  },
}
