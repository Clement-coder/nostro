/**
 * What a key may do. Each route needs exactly one scope, declared here and
 * nowhere else: the server checks it, and the OpenAPI document lists it.
 *
 * - `read`: every GET except events and webhooks.
 * - `events`: `GET /v1/events`, the full event stream.
 * - `webhooks`: webhook consumer status, attempts and replay.
 * - `expectations`: create, cancel and amend expectations.
 * - `exceptions`: resolve exceptions.
 * - `journal`: post manual journal entries, close and reopen periods, and move account balances.
 * - `accounts`: start and stop watching an account, create entities, and assign accounts. Reading needs `read`.
 * - `audit`: read the API write audit log (`GET /v1/audit`).
 * - `operator`: manage API keys across tenants (`/v1/operator/keys`). Never granted implicitly.
 */
export const SCOPES = ['read', 'events', 'webhooks', 'expectations', 'exceptions', 'journal', 'accounts', 'audit'] as const
export const ALL_SCOPES = [...SCOPES, 'operator'] as const
export type Scope = (typeof ALL_SCOPES)[number]

/** `METHOD /v1/path` (Fastify's route path, `:param` form) to the scope it needs. Unlisted routes are refused. */
export const ROUTE_SCOPES: Readonly<Record<string, Scope>> = {
  'GET /v1/movements': 'read',
  'GET /v1/movements.csv': 'read',
  'GET /v1/movements/:id': 'read',
  'GET /v1/movements/:id/source-records': 'read',
  'GET /v1/movements/:id/explain': 'read',
  'GET /v1/decisions/replay': 'read',
  'GET /v1/schedules': 'expectations',
  'POST /v1/schedules': 'expectations',
  'GET /v1/schedules/:id': 'expectations',
  'POST /v1/schedules/:id/end': 'expectations',
  'GET /v1/expectations': 'read',
  'GET /v1/expectations.csv': 'read',
  'GET /v1/expectations/by-reference': 'read',
  'GET /v1/expectations/:id': 'read',
  'POST /v1/expectations': 'expectations',
  'POST /v1/expectations/batch': 'expectations',
  'POST /v1/allocations/:id/reverse': 'exceptions',
  'POST /v1/expectations/:id/cancel': 'expectations',
  'POST /v1/expectations/:id/amend': 'expectations',
  'GET /v1/exceptions': 'read',
  'GET /v1/exceptions.csv': 'read',
  'GET /v1/exceptions/:id': 'read',
  'POST /v1/exceptions/:id/resolve': 'exceptions',
  'POST /v1/exceptions/resolve': 'exceptions',
  'GET /v1/allocations.csv': 'read',
  'GET /v1/events': 'events',
  'GET /v1/webhooks': 'webhooks',
  'GET /v1/webhooks/:consumer/status': 'webhooks',
  'GET /v1/webhooks/:consumer/attempts': 'webhooks',
  'POST /v1/webhooks/:consumer/replay': 'webhooks',
  'GET /v1/journal': 'read',
  'POST /v1/journal': 'journal',
  'GET /v1/journal.csv': 'read',
  'GET /v1/periods': 'read',
  'GET /v1/periods/check': 'read',
  'POST /v1/periods/close': 'journal',
  'POST /v1/periods/reopen': 'journal',
  'POST /v1/exports/:format': 'read',
  'GET /v1/reports/trial-balance': 'read',
  'GET /v1/reports/ledger': 'read',
  'GET /v1/reports/balance-sheet': 'read',
  'GET /v1/reports/intercompany': 'read',
  'GET /v1/reports/income': 'read',
  'GET /v1/reports/aging': 'read',
  'GET /v1/reports/changes': 'read',
  'POST /v1/chart/move': 'journal',
  'GET /v1/accounts': 'read',
  'POST /v1/accounts': 'accounts',
  'POST /v1/rounds': 'accounts',
  'GET /v1/rounds/:id': 'read',
  'DELETE /v1/accounts/:account': 'accounts',
  'GET /v1/entities': 'read',
  'POST /v1/entities': 'accounts',
  'GET /v1/entities/:id/accounts': 'read',
  'POST /v1/entities/:id/accounts': 'accounts',
  'GET /v1/openings': 'read',
  'GET /v1/audit': 'audit',
  'GET /v1/operator/keys': 'operator',
  'POST /v1/operator/keys': 'operator',
  'DELETE /v1/operator/keys/:id': 'operator',
}
