/**
 * Intercompany balances (issue #218).
 *
 * One tenant can hold several legal entities. A transfer between two of them
 * posts Dr `due_from` on the payer's books and Cr `due_to` on the recipient's,
 * each leg stamped with the entity its wallet carried at ingest. Neither line
 * names the other side, so a group's balance sheet shows the same money as
 * both an asset and a liability.
 *
 * `intercompanyReport()` rebuilds the pairing at read time from the stored
 * `InternalTransferLink` rows — no new column, no migration — and reports,
 * per pair of entities and per asset, what flowed each way, the net, and who
 * owes it. A pair whose two legs disagree (one side posted later, typically
 * because its period was closed) is marked and makes the report as a whole
 * disagree, so the caller can exit non-zero instead of trusting a one-sided
 * figure. Entity `none` is a normal row: it holds wallets that were never
 * assigned an entity.
 *
 * The same due-role facts feed the consolidated trial balance and balance
 * sheet (see `reports.ts`), which remove the `due_from`/`due_to` amounts that
 * match and leave anything unmatched visible.
 */
import type { InternalTransferLink, LineRole, Movement } from '../model/index.js'
import type { Store } from '../store/index.js'
import { scanEntries } from './reports.js'

/** The entity label for movements whose wallet has no entity assigned. */
export const NO_ENTITY = 'none'

export interface IntercompanyPairRow {
  /** The first entity id, or `none`; rows are ordered by it. */
  readonly entityA: string
  /** The second entity id, or `none`. */
  readonly entityB: string
  /** The first entity's name, or null when it is `none`. */
  readonly nameA: string | null
  /** The second entity's name, or null when it is `none`. */
  readonly nameB: string | null
  readonly asset: string
  readonly decimals: number
  /** Raw amount the first entity paid the second. */
  readonly paidAToB: bigint
  /** Raw amount the second entity paid the first. */
  readonly paidBToA: bigint
  /** `paidAToB − paidBToA`; positive means the second entity owes the first. */
  readonly net: bigint
  /** The entity that owes the net amount, or null when it nets to zero. */
  readonly owedBy: string | null
  /**
   * Whether both entities' books state this pair's transfers identically.
   * False when one leg is missing (its period may still be open) or the two
   * sides disagree on the amount.
   */
  readonly agreed: boolean
}

export interface IntercompanyReport {
  readonly asOf: Date | null
  readonly rows: readonly IntercompanyPairRow[]
  /** True when every row agrees; false asks for a person before trusting the net. */
  readonly agreed: boolean
}

export interface IntercompanyOptions {
  readonly store: Store
  readonly tenantId: string
  /** Only legs effective before this instant count. Omit for everything posted. */
  readonly asOf?: Date
}

/** Movement ids per link lookup: bounded, batched, never one query per movement. */
const LINK_BATCH = 200

interface LegSlot {
  /** Net signed raw amount for one (movement, role, asset); debit-positive. */
  net: bigint
  decimals: number
}

const DUE_ROLES: readonly LineRole[] = ['due_from', 'due_to']

/**
 * The net amount one movement's books claim under `role`, per asset, from the
 * journal as of `asOf`. A debit-side role (`due_from`) yields a positive net;
 * a credit-side role (`due_to`) yields a negative one, so both sides of a
 * transfer cancel when they agree.
 */
async function dueLegs(
  store: Store,
  tenantId: string,
  asOf: Date | undefined,
): Promise<{ legs: Map<string, LegSlot>; movementIds: Set<string> }> {
  const legs = new Map<string, LegSlot>()
  const movementIds = new Set<string>()
  for await (const entry of scanEntries(store, tenantId, asOf)) {
    for (const line of entry.lines) {
      if (!DUE_ROLES.includes(line.role)) continue
      const movementId = entry.movementId
      if (movementId === null) continue
      movementIds.add(movementId)
      const key = `${movementId}\0${line.role}\0${line.amount.asset}`
      const slot = legs.get(key) ?? { net: 0n, decimals: line.amount.decimals }
      slot.net += line.side === 'debit' ? line.amount.raw : -line.amount.raw
      legs.set(key, slot)
    }
  }
  return { legs, movementIds }
}

/** Links that touch any movement carrying a due line, read in batches. */
async function linksFor(
  store: Store,
  tenantId: string,
  movementIds: Set<string>,
): Promise<Map<string, InternalTransferLink>> {
  const links = new Map<string, InternalTransferLink>()
  const ids = [...movementIds]
  for (let i = 0; i < ids.length; i += LINK_BATCH) {
    const batch = ids.slice(i, i + LINK_BATCH)!
    for (const link of await store.listInternalTransferLinks({ tenantId, movementIds: batch })) {
      links.set(link.id, link)
    }
  }
  return links
}

/** Movements by id, read in batches rather than one query per leg. */
async function movementsFor(
  store: Store,
  tenantId: string,
  ids: readonly string[],
): Promise<Map<string, Movement>> {
  const byId = new Map<string, Movement>()
  for (let i = 0; i < ids.length; i += LINK_BATCH) {
    const batch = ids.slice(i, i + LINK_BATCH)!
    for (const m of await store.listMovements({ tenantId, ids: batch, limit: batch.length })) {
      byId.set(m.id, m)
    }
  }
  return byId
}

interface PairSlot {
  readonly entityA: string
  readonly entityB: string
  readonly asset: string
  decimals: number
  paidAToB: bigint
  paidBToA: bigint
  agreed: boolean
}

export async function intercompanyReport(options: IntercompanyOptions): Promise<IntercompanyReport> {
  const { store, tenantId, asOf } = options
  const { legs, movementIds } = await dueLegs(store, tenantId, asOf)
  const links = await linksFor(store, tenantId, movementIds)

  const linkMovementIds = new Set<string>()
  for (const link of links.values()) for (const id of link.movementIds) linkMovementIds.add(id)
  const movements = await movementsFor(store, tenantId, [...linkMovementIds])

  const names = new Map<string, string>()
  for (const entity of await store.listEntities({ tenantId })) names.set(entity.id, entity.name)

  const entityOf = (m: Movement): string => m.entityId ?? NO_ENTITY
  const legNet = (movementId: string, role: LineRole, asset: string): bigint =>
    legs.get(`${movementId}\0${role}\0${asset}`)?.net ?? 0n
  const abs = (v: bigint): bigint => (v < 0n ? -v : v)

  const pairs = new Map<string, PairSlot>()
  for (const link of [...links.values()].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1))) {
    const first = movements.get(link.movementIds[0]!) ?? null
    const second = movements.get(link.movementIds[1]!) ?? null
    if (first === null || second === null) continue
    const sender = first.direction === 'debit' ? first : second.direction === 'debit' ? second : null
    const receiver = sender === first ? second : sender === second ? first : null
    if (sender === null || receiver === null) continue

    const payer = entityOf(sender)
    const recipient = entityOf(receiver)
    const [entityA, entityB] = payer <= recipient ? [payer, recipient] : [recipient, payer]

    const assets = new Set([sender.amount.asset, receiver.amount.asset])
    for (const asset of assets) {
      const senderClaim = abs(legNet(sender.id, 'due_from', asset))
      const receiverClaim = abs(legNet(receiver.id, 'due_to', asset))
      const agreed = senderClaim === receiverClaim
      // Whichever side is posted names the transfer; a one-sided claim keeps
      // the row but flags it, rather than inventing or hiding the amount.
      const amount = senderClaim !== 0n ? senderClaim : receiverClaim
      const decimals = (legs.get(`${sender.id}\0due_from\0${asset}`) ?? legs.get(`${receiver.id}\0due_to\0${asset}`))?.decimals
        ?? sender.amount.decimals
      const key = `${entityA}\0${entityB}\0${asset}`
      const slot = pairs.get(key) ?? {
        entityA,
        entityB,
        asset,
        decimals,
        paidAToB: 0n,
        paidBToA: 0n,
        agreed: true,
      }
      slot.decimals = decimals
      if (payer === entityA) slot.paidAToB += amount
      else slot.paidBToA += amount
      slot.agreed = slot.agreed && agreed
      pairs.set(key, slot)
    }
  }

  const rows: IntercompanyPairRow[] = [...pairs.values()].map((slot) => {
    const net = slot.paidAToB - slot.paidBToA
    return {
      entityA: slot.entityA,
      entityB: slot.entityB,
      nameA: names.get(slot.entityA) ?? null,
      nameB: names.get(slot.entityB) ?? null,
      asset: slot.asset,
      decimals: slot.decimals,
      paidAToB: slot.paidAToB,
      paidBToA: slot.paidBToA,
      net,
      owedBy: net > 0n ? slot.entityB : net < 0n ? slot.entityA : null,
      agreed: slot.agreed,
    }
  })
  rows.sort(
    (a, b) =>
      a.entityA.localeCompare(b.entityA) ||
      a.entityB.localeCompare(b.entityB) ||
      a.asset.localeCompare(b.asset),
  )

  return { asOf: asOf ?? null, rows, agreed: rows.every((row) => row.agreed) }
}

/**
 * The wire shape of one pair row: amounts are exact decimal strings in raw
 * units of the asset's decimals. The CLI `--json` output, the HTTP route and
 * the client types all agree on it.
 */
export const intercompanyPairRowJson = (r: IntercompanyPairRow): {
  entityA: string
  entityB: string
  nameA: string | null
  nameB: string | null
  asset: string
  paidAToB: string
  paidBToA: string
  net: string
  owedBy: string | null
  agreed: boolean
} => ({
  entityA: r.entityA,
  entityB: r.entityB,
  nameA: r.nameA,
  nameB: r.nameB,
  asset: r.asset,
  paidAToB: r.paidAToB.toString(),
  paidBToA: r.paidBToA.toString(),
  net: r.net.toString(),
  owedBy: r.owedBy,
  agreed: r.agreed,
})

/** The wire shape of the whole report, `asOf` folded to ISO-8601 or null. */
export const intercompanyReportJson = (r: IntercompanyReport): {
  asOf: string | null
  agreed: boolean
  rows: ReturnType<typeof intercompanyPairRowJson>[]
} => ({
  asOf: r.asOf?.toISOString() ?? null,
  agreed: r.agreed,
  rows: r.rows.map(intercompanyPairRowJson),
})
