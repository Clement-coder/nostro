/**
 * Where movements come from.
 *
 * A source turns some external feed into `NewMovement`s and tells the ingest
 * loop where to resume. It does no storage and holds no state between pulls;
 * the cursor it returns is persisted by the ingest loop in the same
 * transaction as the movements it covers (ADR 0005).
 */
import type { NewMovement } from '../model/index.js'

export interface PullRequest {
  readonly tenantId: string
  readonly account: string
  /** Where the previous pull left off, or `null` if this account has never been read. */
  readonly cursor: string | null
  /** Upper bound on records read from the feed in this pull. */
  readonly limit: number
  /** Ask an evidence-aware source to return the raw inputs it normalised. */
  readonly includeSourceRecords?: boolean
}

/** Evidence that a feed starts after the point this pull needed to read from. */
export interface SourceGap {
  /** Why the source looked: a stored cursor before the window, or a first sync. */
  readonly reason: 'stale_cursor' | 'first_sync'
  /** Ledger of the stored cursor, when there was one. */
  readonly cursorLedger?: number
  /** Ledger of the first record Horizon returned. */
  readonly firstLedger: number
  /** Oldest ledger Horizon still keeps history for, from GET /. */
  readonly elderLedger: number
}

export interface PullResult {
  readonly movements: readonly NewMovement[]
  /**
   * Where the next pull should resume. Equal to the request's cursor when
   * nothing new was read. A source may return a cursor with no movements, for
   * example after skipping records that carry no value movement.
   */
  readonly cursor: string | null
  /** True when the feed had nothing beyond this batch at the time of the pull. */
  readonly caughtUp: boolean
  /**
   * History Horizon no longer keeps, when detected. Ingest carries on with
   * the movements that were returned; the caller opens a
   * SOURCE_GAP_DETECTED exception for a person to resolve.
   */
  readonly gap?: SourceGap
  /** Raw upstream inputs with the movement external ids they produced. */
  readonly movementSourceRecords?: readonly PulledSourceRecord[]
}

export interface PulledSourceRecord {
  readonly kind: 'effect' | 'operation' | 'transaction'
  readonly id: string
  readonly json: import('../model/index.js').Json
  readonly movementExternalIds: readonly string[]
}

export interface MovementSource {
  /** Stored on each movement and in the cursor key, e.g. `horizon`. */
  readonly name: string
  /** e.g. `testnet` or `public`. */
  readonly network: string
  /** History retained by the source, when it can report an upstream window. */
  historyWindow?(): Promise<{ readonly elderLedger: number; readonly latestLedger: number }>
  pull(request: PullRequest): Promise<PullResult>
}
