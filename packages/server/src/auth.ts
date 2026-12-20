/**
 * Who is calling. Every request but `/v1/health` carries
 * `Authorization: Bearer <key>`, and the key decides both the tenant and
 * what the caller may do: a caller never names a tenant, so it cannot ask
 * for another one's records, and a key without a scope gets 403 on the
 * routes that need it (see `scopes.ts`).
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Store } from '@nostro-labs/nostro'
import { ALL_SCOPES, SCOPES, type Scope } from './scopes.js'

export { ALL_SCOPES, SCOPES, type Scope } from './scopes.js'

/** A key is `nstk_` and 43 characters of base64url: 256 random bits, and a prefix secret scanners can find. */
export const KEY_PREFIX = 'nstk_'
export const KEY_LABEL_MAX = 80
export const TENANT_ID_PATTERN = /^[^[\]:\s]+$/

/** Who a valid key is: its tenant, the scopes it carries, and an id for logs when one is known. */
export interface Principal {
  readonly tenantId: string
  readonly scopes: ReadonlySet<Scope>
  readonly keyId?: string
}

const keyLabels = new WeakMap<Principal, string | null>()
export const principalLabel = (p: Principal | undefined): string | null => (p === undefined ? null : (keyLabels.get(p) ?? null))

/** Returns the principal a bearer token belongs to, or `null`. A wrong and a revoked key both return `null`. */
export type Authenticate = (token: string) => Principal | null | Promise<Principal | null>

/** Shorter keys can be guessed; generate them with `openssl rand -hex 32`. */
export const MIN_KEY_LENGTH = 32

/**
 * A key's grant. A bare tenant string is a grant of every scope: that is how
 * keys written before scopes existed keep working. Pass `scopes` to narrow it.
 */
export type KeyGrant = string | { readonly tenant: string; readonly scopes?: readonly Scope[] }

const digest = (s: string) => createHash('sha256').update(s, 'utf8').digest()

/**
 * Authenticate with a fixed set of API keys, each mapped to a tenant and
 * scopes. Keys are kept only as SHA-256 digests and compared in constant
 * time, every one of them on every request, so timing says nothing about
 * which key was close.
 */
export function apiKeys(keys: Readonly<Record<string, KeyGrant>>): Authenticate {
  const entries = Object.entries(keys).map(([key, grant]) => {
    if (key.length < MIN_KEY_LENGTH) throw new Error(`API keys must be at least ${MIN_KEY_LENGTH} characters.`)
    const tenant = typeof grant === 'string' ? grant : grant.tenant
    const scopes = typeof grant === 'string' || grant.scopes === undefined ? SCOPES : grant.scopes
    if (tenant.trim() === '') throw new Error('Every API key needs a tenant.')
    for (const s of scopes) if (!(ALL_SCOPES as readonly string[]).includes(s)) throw new Error(`Unknown scope: ${s}.`)
    const principal: Principal = {
      tenantId: tenant,
      scopes: new Set(scopes),
      keyId: `env:${digest(key).toString('hex').slice(0, 8)}`,
    }
    keyLabels.set(principal, null)
    return {
      hash: digest(key),
      principal,
    }
  })
  if (entries.length === 0) throw new Error('Give at least one API key.')
  return (token) => {
    const hash = digest(token)
    let found: Principal | null = null
    for (const e of entries) if (timingSafeEqual(hash, e.hash)) found = e.principal
    return found
  }
}

/** A key's digest as the store keeps it: lowercase hex SHA-256 of the plain key. */
export const keyDigest = (plain: string): string => digest(plain).toString('hex')

const isScope = (name: string): name is Scope => (ALL_SCOPES as readonly string[]).includes(name)

export function validateNewKeyInput(
  input: { readonly tenant: string; readonly label: string; readonly scopes: readonly string[] },
  options: { readonly allowOperator?: boolean } = {},
): { readonly tenant: string; readonly label: string; readonly scopes: readonly Scope[] } {
  const tenant = input.tenant
  if (typeof tenant !== 'string' || !TENANT_ID_PATTERN.test(tenant)) {
    throw new Error('tenant must be a non-empty identifier without spaces, [ ], or :.')
  }
  const label = (typeof input.label === 'string' ? input.label : '').trim()
  if (label === '' || label.length > KEY_LABEL_MAX) {
    throw new Error(`label must be 1 to ${KEY_LABEL_MAX} characters.`)
  }
  const allowed: readonly string[] = options.allowOperator ? ALL_SCOPES : SCOPES
  const rawScopes = input.scopes.map((s) => s.trim()).filter((s) => s !== '')
  if (rawScopes.length === 0) {
    throw new Error(`scopes must name at least one scope: ${allowed.join(', ')}.`)
  }
  for (const name of rawScopes) {
    if (!allowed.includes(name)) {
      throw new Error(`Unknown scope ${name}; allowed scopes are ${allowed.join(', ')}.`)
    }
  }
  return { tenant, label, scopes: [...new Set(rawScopes)] as Scope[] }
}

export const generatePlainApiKey = (): string => KEY_PREFIX + randomBytes(32).toString('base64url')

export interface StoredKeys {
  readonly authenticate: Authenticate
  /** Write last-used times not yet stored, and stop the timer. Call on shutdown. */
  flush(): Promise<void>
}

/**
 * Authenticate with keys kept in the store. Each request looks its key up by
 * digest, so a revoked key is refused on the very next request: there is no
 * cache to wait out. Last-used times are kept in memory, the latest per key,
 * and written in one batch every `flushEveryMs` (a minute by default), so a
 * busy key costs one write a minute, not one per request.
 */
export function storedKeys(store: Store, options: { readonly flushEveryMs?: number } = {}): StoredKeys {
  const pending = new Map<string, Date>()

  const flush = async (): Promise<void> => {
    if (pending.size === 0) return
    const uses = [...pending].map(([id, at]) => ({ id, at }))
    pending.clear()
    try {
      await store.transaction((tx) => tx.recordApiKeyUse(uses))
    } catch (err) {
      // Keep what did not reach the store, unless a later use has already replaced it.
      for (const use of uses) if (!pending.has(use.id)) pending.set(use.id, use.at)
      throw err
    }
  }

  const timer = setInterval(() => {
    flush().catch(() => undefined)
  }, options.flushEveryMs ?? 60_000)
  timer.unref()

  const authenticate: Authenticate = async (token) => {
    const row = await store.findApiKeyByDigest(keyDigest(token))
    if (row === null || row.revokedAt !== null) return null
    pending.set(row.id, new Date())
    const principal: Principal = { tenantId: row.tenantId, scopes: new Set(row.scopes.filter(isScope)), keyId: row.id }
    keyLabels.set(principal, row.label)
    return principal
  }

  return {
    authenticate,
    flush: async () => {
      clearInterval(timer)
      await flush()
    },
  }
}

/** Try each authenticator in turn; the first that knows the key decides. */
export function firstOf(...authenticators: Authenticate[]): Authenticate {
  return async (token) => {
    for (const authenticate of authenticators) {
      const principal = await authenticate(token)
      if (principal !== null) return principal
    }
    return null
  }
}
