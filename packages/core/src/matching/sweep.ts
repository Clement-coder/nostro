import { ConstraintError, type Store } from '../store/index.js'

export interface SweepExpectationsOptions {
  readonly store: Store
  readonly tenantId: string
  readonly asOf?: Date
  readonly limit?: number
}

export interface SweepExpectationsReport {
  readonly errors: readonly { expectationId: string; message: string }[]
  readonly scanned: number
  readonly expired: number
  readonly skipped: number
}

export async function sweepExpectations(options: SweepExpectationsOptions): Promise<SweepExpectationsReport> {
  const { store, tenantId } = options
  const asOf = options.asOf ?? new Date()
  const limit = options.limit ?? 500
  const errors: { expectationId: string; message: string }[] = []
  let scanned = 0
  let expired = 0
  let skipped = 0
  let afterSeq: number | undefined
  for (;;) {
    const page = await store.listExpectations({
      tenantId,
      status: ['open', 'partially_paid'],
      expiresBefore: asOf,
      limit,
      ...(afterSeq === undefined ? {} : { afterSeq }),
    })
    if (page.length === 0) break
    for (const e of page) {
      afterSeq = e.seq
      if (e.expiresAt === null || e.expiresAt.getTime() > asOf.getTime()) continue
      scanned += 1
      try {
        const opened = await store.transaction(async (tx) => {
          const current = await tx.getExpectation(tenantId, e.id, true)
          if (current === null) return false
          if (current.status === 'settled' || current.status === 'cancelled') return false
          if (current.expiresAt === null || current.expiresAt.getTime() > asOf.getTime()) return false
          const already = await tx.listExceptions({ tenantId, expectationId: e.id })
          const expiresAt = current.expiresAt.toISOString()
          if (already.some((x) => x.code === 'EXPECTATION_EXPIRED' &&
            (x.status === 'open' || (x.evidence as { expiresAt?: string } | null)?.expiresAt === expiresAt))) return false
          const payments = await tx.listAllocations({ tenantId, expectationId: e.id })
          const amount = payments.reduce((due, a) => due.subtract(a.amount), current.amount)
          await tx.openException({
            tenantId,
            code: 'EXPECTATION_EXPIRED',
            expectationId: e.id,
            account: e.account,
            amount,
            detail: `${current.reference} expired ${current.expiresAt.toISOString()} without being fully paid.`,
            evidence: { expiresAt, asOf: asOf.toISOString(), status: current.status },
          })
          return true
        })
        if (opened) expired += 1
        else skipped += 1
      } catch (error) {
        if (error instanceof ConstraintError) skipped += 1
        else errors.push({ expectationId: e.id, message: error instanceof Error ? error.message : String(error) })
      }
    }
    if (page.length < limit) break
  }
  return { scanned, expired, skipped, errors }
}
