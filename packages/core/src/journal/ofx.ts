import { createHash } from 'node:crypto'
import type { AssetId } from '../money/index.js'
import { Money, NATIVE, STROOP_DECIMALS } from '../money/index.js'
import type { JournalEntry } from '../model/index.js'
import { ValidationError } from '../model/index.js'
import type { Store } from '../store/index.js'

export interface WalletStatementOptions {
  readonly store: Store
  readonly tenantId: string
  /** A Stellar address (G...), or a full ledger account code such as assets:stellar:public:G.... */
  readonly account: string
  readonly asset: AssetId
  /** Which network, when the address has records on more than one. */
  readonly network?: string
  readonly entityId?: string
  readonly from: Date
  readonly to: Date
  readonly currencyCode?: string
  readonly pageSize?: number
}

export interface WalletStatementLine {
  readonly id: string
  readonly effectiveAt: Date
  readonly amount: Money
  readonly direction: 'credit' | 'debit'
  readonly counterparty: string | null
  readonly txHash: string | null
  /** The invoice references this line pays, from the movement's allocations; joined by ", ". */
  readonly expectationReference: string | null
  readonly description: string
}

export interface WalletStatement {
  readonly account: string
  /** The OFX ACCTID: at most 22 characters, distinct per network, address and asset. */
  readonly accountId: string
  readonly asset: AssetId
  readonly currencyCode: string
  readonly from: Date
  readonly to: Date
  readonly openingBalance: Money
  readonly closingBalance: Money
  readonly lines: readonly WalletStatementLine[]
}

export function isIso4217(code: string): boolean {
  if (!/^[A-Z]{3}$/.test(code)) return false
  try {
    new Intl.NumberFormat('en', { style: 'currency', currency: code })
    const intlWithValues = Intl as typeof Intl & {
      supportedValuesOf?: (key: 'currency') => readonly string[]
    }
    const supported = intlWithValues.supportedValuesOf?.('currency')
    return supported === undefined || supported.includes(code)
  } catch {
    return false
  }
}

function resolveCurrencyCode(assetId: AssetId, supplied: string | undefined): string {
  if (supplied !== undefined) {
    if (!isIso4217(supplied)) {
      throw new ValidationError('currencyCode', `must be an ISO 4217 currency code, got ${JSON.stringify(supplied)}`)
    }
    return supplied
  }
  const separator = assetId.indexOf(':')
  const code = separator === -1 ? assetId : assetId.slice(0, separator)
  const issuer = separator === -1 ? null : assetId.slice(separator + 1)
  const inferred = assetId !== NATIVE && issuer === null && isIso4217(code) ? code : null
  if (inferred === null) {
    throw new ValidationError('currencyCode', `is required for asset ${assetId}`)
  }
  return inferred
}

function fitId(tenantId: string, account: string, assetId: AssetId, entryId: string, lineNo: number): string {
  return createHash('sha256')
    .update([tenantId, account, assetId, entryId, String(lineNo)].join('\u0000'))
    .digest('hex')
}

const ADDRESS = /^G[A-Z2-7]{55}$/

/** ACCTID: the address's last 8 characters, a dash, 13 hex of SHA-256 over network, address and asset. */
export function ofxAccountId(network: string, address: string, assetId: AssetId): string {
  const digest = createHash('sha256').update([network, address, assetId].join('\u0000')).digest('hex')
  return `${address.slice(-8)}-${digest.slice(0, 13)}`
}

interface Wallet {
  /** The address, or null when a custom ledger code was given. */
  readonly address: string | null
  /** The ledger code FITIDs are computed over; unchanged from earlier versions. */
  readonly code: string
  readonly network: string | null
  /** Match cash lines by ledger code (a code was given) rather than by the movement's account. */
  readonly byCode: boolean
}

function parseWallet(account: string, network: string | undefined): Wallet {
  if (ADDRESS.test(account)) return { address: account, code: '', network: network ?? null, byCode: false }
  const parts = account.split(':')
  const last = parts[parts.length - 1]!
  if (parts.length === 4 && parts[0] === 'assets' && parts[1] === 'stellar' && ADDRESS.test(last)) {
    if (network !== undefined && network !== parts[2]) {
      throw new ValidationError('network', `does not match the account code ${account}`)
    }
    return { address: last, code: account, network: parts[2]!, byCode: true }
  }
  return { address: null, code: account, network: network ?? null, byCode: true }
}

export async function walletStatement(options: WalletStatementOptions): Promise<WalletStatement> {
  const currencyCode = resolveCurrencyCode(options.asset, options.currencyCode)
  const pageSize = options.pageSize ?? 500
  const wallet = parseWallet(options.account, options.network)
  const { store, tenantId } = options

  const openings = wallet.address === null
    ? []
    : (await store.listAccountOpenings({ tenantId, account: wallet.address }))
        .filter((opening) => wallet.network === null || opening.network === wallet.network)
  const networks = new Set(openings.map((opening) => opening.network))

  let afterSeq: number | undefined
  let decimals = STROOP_DECIMALS
  let decimalsKnown = false
  let seen = false
  const candidates: { readonly entry: JournalEntry; readonly lineNo: number; readonly amount: Money; readonly network: string | null; readonly counterparty: string | null; readonly txHash: string | null }[] = []

  const useDecimals = (amount: Money) => {
    if (decimalsKnown && amount.decimals !== decimals) {
      throw new ValidationError('asset', `has mixed decimals for ${options.asset}`)
    }
    decimals = amount.decimals
    decimalsKnown = true
  }

  for (;;) {
    const page = await store.listJournalEntries({
      tenantId,
      ...(options.entityId === undefined ? {} : { entityId: options.entityId }),
      limit: pageSize,
      ...(afterSeq === undefined ? {} : { afterSeq }),
      effectiveBefore: options.to,
    })
    if (page.length === 0) break
    afterSeq = page[page.length - 1]!.seq

    const movementIds = [...new Set(page.flatMap((entry) => entry.movementId === null ? [] : [entry.movementId]))]
    const movements = new Map((await store.listMovements({ tenantId, ids: movementIds })).map((m) => [m.id, m]))

    for (const entry of page) {
      // Opening balances come from the account opening, not its journal entry.
      if (wallet.address !== null && openings.length > 0 && entry.kind === 'opening') continue
      const movement = entry.movementId === null ? undefined : movements.get(entry.movementId)
      for (const [index, line] of entry.lines.entries()) {
        if (options.entityId !== undefined && line.entityId !== options.entityId) continue
        if (line.role !== 'cash' || line.amount.asset !== options.asset) continue
        let network: string | null = null
        if (!wallet.byCode) {
          // Found by role and the movement's account, so custom charts work.
          if (movement === undefined || movement.account !== wallet.address) continue
          if (wallet.network !== null && movement.network !== wallet.network) continue
          network = movement.network
          networks.add(network)
        } else {
          if (line.account !== wallet.code) continue
          if (movement !== undefined) networks.add(movement.network)
        }
        useDecimals(line.amount)
        seen = true
        candidates.push({
          entry,
          lineNo: index + 1,
          amount: line.side === 'debit' ? line.amount : line.amount.negate(),
          network,
          counterparty: movement?.counterparty ?? null,
          txHash: movement?.txHash ?? null,
        })
      }
    }
    if (page.length < pageSize) break
  }

  if (!wallet.byCode && networks.size > 1) {
    throw new ValidationError('network', `is required: ${wallet.address} has records on ${[...networks].sort().join(' and ')}`)
  }
  const opening = openings.find((o) => o.balances.some((b) => b.amount.asset === options.asset)) ?? openings[0]
  if (!seen && opening === undefined) {
    throw new ValidationError('account', `has no movements and no opening for ${options.asset}: ${options.account}`)
  }
  const network = wallet.network ?? ([...networks].sort()[0] ?? null)
  const code = wallet.byCode ? wallet.code : `assets:stellar:${network ?? 'public'}:${wallet.address}`

  let openingRaw = 0n
  let rangeRaw = 0n
  const lines: WalletStatementLine[] = []
  const openingBalance = opening?.balances.find((b) => b.amount.asset === options.asset)?.amount
  if (opening !== undefined && openingBalance !== undefined) {
    useDecimals(openingBalance)
    if (opening.occurredAt < options.from) openingRaw += openingBalance.raw
    else if (opening.occurredAt < options.to) {
      rangeRaw += openingBalance.raw
      lines.push({
        id: fitId(tenantId, code, options.asset, `opening:${opening.id}`, 1),
        effectiveAt: opening.occurredAt,
        amount: openingBalance,
        direction: openingBalance.raw >= 0n ? 'credit' : 'debit',
        counterparty: null,
        txHash: null,
        expectationReference: null,
        description: opening.note ?? `Opening balance at ledger ${opening.ledger}`,
      })
    }
  }

  const inRange = candidates.filter((c) => {
    if (c.entry.effectiveAt < options.from) {
      openingRaw += c.amount.raw
      return false
    }
    rangeRaw += c.amount.raw
    return true
  })

  // References come from the movement's allocations (and any line expectation).
  const inRangeMovements = [...new Set(inRange.flatMap((c) => c.entry.movementId === null ? [] : [c.entry.movementId]))]
  const allocations = inRangeMovements.length === 0 ? [] : await store.listAllocations({ tenantId, movementIds: inRangeMovements })
  const lineExpectations = inRange.flatMap((c) => c.entry.lines[c.lineNo - 1]!.expectationId ?? [])
  const expectationIds = [...new Set([...allocations.map((a) => a.expectationId), ...lineExpectations])]
  const references = new Map(
    (expectationIds.length === 0 ? [] : await store.listExpectations({ tenantId, ids: expectationIds })).map((e) => [e.id, e.reference]),
  )
  const byMovement = new Map<string, string[]>()
  for (const allocation of allocations) {
    const reference = references.get(allocation.expectationId)
    if (reference === undefined) continue
    const list = byMovement.get(allocation.movementId) ?? []
    if (!list.includes(reference)) list.push(reference)
    byMovement.set(allocation.movementId, list)
  }

  for (const c of inRange) {
    const own = c.entry.lines[c.lineNo - 1]!.expectationId
    const refs = [
      ...(own === null ? [] : [references.get(own)].filter((r): r is string => r !== undefined)),
      ...(c.entry.movementId === null ? [] : (byMovement.get(c.entry.movementId) ?? [])),
    ].filter((r, i, all) => all.indexOf(r) === i)
    lines.push({
      id: fitId(tenantId, code, options.asset, c.entry.id, c.lineNo),
      effectiveAt: c.entry.effectiveAt,
      amount: c.amount,
      direction: c.amount.raw > 0n ? 'credit' : 'debit',
      counterparty: c.counterparty,
      txHash: c.txHash,
      expectationReference: refs.length === 0 ? null : refs.join(', '),
      description: c.entry.description,
    })
  }
  lines.sort((a, b) => a.effectiveAt.getTime() - b.effectiveAt.getTime())

  const accountId = wallet.address === null
    ? `${createHash('sha256').update(code).digest('hex').slice(0, 8)}-${createHash('sha256').update([code, options.asset].join('\u0000')).digest('hex').slice(0, 13)}`
    : ofxAccountId(network ?? 'public', wallet.address, options.asset)

  return {
    account: code,
    accountId,
    asset: options.asset,
    currencyCode,
    from: options.from,
    to: options.to,
    openingBalance: Money.fromRaw(openingRaw, options.asset, decimals),
    closingBalance: Money.fromRaw(openingRaw + rangeRaw, options.asset, decimals),
    lines,
  }
}

function ofxDate(date: Date): string {
  const iso = date.toISOString()
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}.${iso.slice(20, 23)}`
}

function xml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

/** Cut to at most `max` characters (code points), never inside a surrogate pair. */
export function cut(text: string, max: number): string {
  const chars = [...text]
  return chars.length <= max ? text : chars.slice(0, max).join('')
}

/** A short counterparty for NAME: GABC…WXYZ. */
function shortAddress(address: string): string {
  return address.length <= 32 ? address : `${address.slice(0, 4)}...${address.slice(-4)}`
}

/** OFX 2.2 limits (specification section numbers in docs/journal.md). */
export const OFX_LIMITS = { ACCTID: 22, NAME: 32, MEMO: 255, FITID: 255 } as const

/** An OFX 2.2 (XML) bank statement. */
export function renderOfx(statement: WalletStatement): string {
  const el = (name: string, value: string) => `<${name}>${xml(value)}</${name}>`
  const rows: string[] = [
    '<?xml version="1.0" encoding="UTF-8" standalone="no"?>',
    '<?OFX OFXHEADER="200" VERSION="220" SECURITY="NONE" OLDFILEUID="NONE" NEWFILEUID="NONE"?>',
    '<OFX>',
    '<SIGNONMSGSRSV1>',
    '<SONRS>',
    '<STATUS>',
    el('CODE', '0'),
    el('SEVERITY', 'INFO'),
    '</STATUS>',
    el('DTSERVER', ofxDate(statement.to)),
    el('LANGUAGE', 'ENG'),
    '</SONRS>',
    '</SIGNONMSGSRSV1>',
    '<BANKMSGSRSV1>',
    '<STMTTRNRS>',
    el('TRNUID', '1'),
    '<STATUS>',
    el('CODE', '0'),
    el('SEVERITY', 'INFO'),
    '</STATUS>',
    '<STMTRS>',
    el('CURDEF', statement.currencyCode),
    '<BANKACCTFROM>',
    el('BANKID', 'NOSTRO'),
    el('ACCTID', cut(statement.accountId, OFX_LIMITS.ACCTID)),
    el('ACCTTYPE', 'CHECKING'),
    '</BANKACCTFROM>',
    '<BANKTRANLIST>',
    el('DTSTART', ofxDate(statement.from)),
    el('DTEND', ofxDate(statement.to)),
  ]

  for (const line of statement.lines) {
    const name = line.expectationReference ?? (line.counterparty === null ? 'NOSTRO' : shortAddress(line.counterparty))
    const memo = line.txHash === null ? line.description : `${line.txHash} ${line.description}`
    rows.push(
      '<STMTTRN>',
      el('TRNTYPE', line.amount.raw >= 0n ? 'CREDIT' : 'DEBIT'),
      el('DTPOSTED', ofxDate(line.effectiveAt)),
      el('TRNAMT', line.amount.toString()),
      el('FITID', line.id),
      el('NAME', cut(name, OFX_LIMITS.NAME)),
      el('MEMO', cut(memo, OFX_LIMITS.MEMO)),
      '</STMTTRN>',
    )
  }

  rows.push(
    '</BANKTRANLIST>',
    '<LEDGERBAL>',
    el('BALAMT', statement.closingBalance.toString()),
    el('DTASOF', ofxDate(statement.to)),
    '</LEDGERBAL>',
    '</STMTRS>',
    '</STMTTRNRS>',
    '</BANKMSGSRSV1>',
    '</OFX>',
  )
  return `${rows.join('\r\n')}\r\n`
}
