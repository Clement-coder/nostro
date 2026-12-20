/**
 * Operator-level tenant inspection and removal.
 *
 * Kept off `StoreReader` and the HTTP server on purpose: listing every tenant
 * or deleting a tenant's entire history is an operator action performed
 * directly against the database.
 */
import type { Store } from './store.js'

/** Per-tenant summary returned by `TenantAdminStore.listTenants()`. */
export interface TenantSummary {
  readonly tenantId: string
  readonly movements: number
  readonly journalEntries: number
  readonly openExceptions: number
  readonly firstActivity: Date | null
  readonly lastActivity: Date | null
}

/** Active resources that must be removed or revoked before a tenant can be deleted. */
export interface TenantRemovalBlockers {
  readonly watchedAccounts: readonly string[]
  readonly activeApiKeys: readonly { readonly id: string; readonly label: string }[]
}

export interface RemoveTenantInput {
  readonly tenantId: string
  readonly actor: string
  readonly reason: string
  /** When true, return counts and blockers without deleting anything or recording a removal row. */
  readonly dryRun?: boolean
}

/** Audit row written to `tenant_removals` when a tenant is removed. Contains no payment data. */
export interface TenantRemovalRecord {
  readonly id: string
  readonly tenantId: string
  readonly removedAt: Date
  readonly actor: string
  readonly reason: string
  /** Number of rows deleted (or that would be deleted for `dryRun`) per table. */
  readonly counts: Readonly<Record<string, number>>
  /** Present on `dryRun` results so operators can see what would block removal. */
  readonly blockers?: TenantRemovalBlockers
}

/** Raised by `removeTenant()` while the tenant still has watched accounts or unrevoked API keys. */
export class TenantRemovalBlockedError extends Error {
  readonly tenantId: string
  readonly watchedAccounts: readonly string[]
  readonly activeApiKeys: readonly { readonly id: string; readonly label: string }[]

  constructor(tenantId: string, blockers: TenantRemovalBlockers) {
    const parts: string[] = []
    if (blockers.watchedAccounts.length > 0) {
      parts.push(`${blockers.watchedAccounts.length} watched account(s)`)
    }
    if (blockers.activeApiKeys.length > 0) {
      parts.push(`${blockers.activeApiKeys.length} unrevoked API key(s)`)
    }
    super(`Cannot remove tenant ${tenantId}: ${parts.join(' and ')} still active.`)
    this.name = 'TenantRemovalBlockedError'
    this.tenantId = tenantId
    this.watchedAccounts = blockers.watchedAccounts
    this.activeApiKeys = blockers.activeApiKeys
  }
}

/** Optional operator interface implemented by stores that support listing and removing tenants. */
export interface TenantAdminStore extends Store {
  /** Every tenant present in the store, sorted by `tenantId`. */
  listTenants(): Promise<TenantSummary[]>
  /**
   * Delete every row belonging to one tenant in a single transaction, leaving
   * one audit row (with no payment data) in `tenant_removals`.
   *
   * Refuses with `TenantRemovalBlockedError` while the tenant has any watched
   * accounts or unrevoked API keys (unless `dryRun` is true).
   */
  removeTenant(input: RemoveTenantInput): Promise<TenantRemovalRecord>
}

export function isTenantAdminStore(store: Store): store is TenantAdminStore {
  return (
    'listTenants' in store &&
    typeof (store as TenantAdminStore).listTenants === 'function' &&
    'removeTenant' in store &&
    typeof (store as TenantAdminStore).removeTenant === 'function'
  )
}

/**
 * Every table with a `tenant_id` column, in FK-safe deletion order (children
 * before parents). `tenant_removals` uses `removed_tenant_id` and is kept.
 */
export const TENANT_DELETE_ORDER = [
  'journal_lines',
  'journal_entries',
  'journal_period_actions',
  'refund_links',
  'internal_transfer_links',
  'movement_source_records',
  'source_records',
  'movement_valuations',
  'decisions',
  'allocations',
  'exceptions',
  'expectation_reference_index',
  'movements',
  'expectations',
  'schedules',
  'account_entities',
  'entities',
  'account_openings',
  'events',
  'event_prune_state',
  'webhook_delivery_attempts',
  'webhook_rewinds',
  'cursors',
  'export_batches',
  'exports',
  'accrual_modes',
  'sync_state',
  'watched_accounts',
  'api_keys',
  'api_writes',
] as const

export function validateRemoveTenantInput(input: RemoveTenantInput): void {
  if (typeof input.tenantId !== 'string' || input.tenantId.trim() === '') {
    throw new Error('removeTenant requires a non-empty tenantId.')
  }
  if (!input.dryRun) {
    if (typeof input.actor !== 'string' || input.actor.trim() === '') {
      throw new Error('removeTenant requires a non-empty actor.')
    }
    if (typeof input.reason !== 'string' || input.reason.trim() === '') {
      throw new Error('removeTenant requires a non-empty reason.')
    }
  }
}

export function assertNoRemovalBlockers(tenantId: string, blockers: TenantRemovalBlockers): void {
  if (blockers.watchedAccounts.length > 0 || blockers.activeApiKeys.length > 0) {
    throw new TenantRemovalBlockedError(tenantId, blockers)
  }
}
