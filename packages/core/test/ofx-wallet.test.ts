/** OFX 2.2 statements for a G address: valid XML, spec lengths, and useful line text. */
import { describe, expect, it } from 'vitest'
import type { Movement, NewMovement } from '../src/index.js'
import { MemoryStore, Money, NATIVE, ValidationError, asset, openAccount, ofxAccountId, renderOfx, walletStatement } from '../src/index.js'

const T = 'acme'
const WALLET = `G${'W'.repeat(55)}`
const PAYER = `G${'P'.repeat(55)}`
const USDC = asset('USDC', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN')
const usdc = (v: string) => Money.parse(v, USDC)
const FROM = new Date('2026-10-01T00:00:00Z')
const TO = new Date('2026-11-01T00:00:00Z')
const HASH = 'ef'.repeat(32)

function store(): MemoryStore {
  let n = 0
  return new MemoryStore({ ids: () => `id-${++n}`, now: () => FROM })
}

let ext = 0
function movement(over: Partial<NewMovement> = {}): NewMovement {
  ext += 1
  return {
    tenantId: T, network: 'public', source: 'horizon', externalId: `fx-${ext}`, account: WALLET,
    direction: 'credit', kind: 'transfer', amount: usdc('10'), counterparty: PAYER,
    memo: { type: 'text', value: 'PAYER-SECRET' }, ledger: 10 + ext, txHash: HASH,
    occurredAt: new Date('2026-10-05T12:00:00Z'), ...over,
  }
}

async function insert(s: MemoryStore, m: NewMovement): Promise<Movement> {
  return (await s.transaction((tx) => tx.insertMovements([m]))).inserted[0]!
}

/** Post a movement's cash line on any account code: a custom chart. */
function post(s: MemoryStore, m: Movement, cash: string, side: 'debit' | 'credit' = 'debit', description = 'Receipt') {
  return s.transaction((tx) => tx.postJournalEntry({
    tenantId: T, movementId: m.id, postingNo: 1, kind: 'initial', effectiveAt: m.occurredAt, description,
    lines: [
      { account: cash, role: 'cash', side, amount: m.amount },
      { account: 'liabilities:unapplied-receipts', role: 'unapplied', side: side === 'debit' ? 'credit' : 'debit', amount: m.amount },
    ],
  }))
}

/** A strict little XML reader: every element closed, properly nested; returns elements by name. */
function parseXml(text: string): Map<string, string[]> {
  const body = text.replace(/^<\?xml [^?]*\?>\r\n<\?OFX [^?]*\?>\r\n/, '')
  const values = new Map<string, string[]>()
  const stack: string[] = []
  const re = /<(\/?)([A-Z0-9.]+)>([^<]*)/g
  let m: RegExpExecArray | null
  let consumed = 0
  while ((m = re.exec(body)) !== null) {
    expect(m.index).toBe(consumed)
    consumed = re.lastIndex
    const [, close, name, after] = m
    if (close === '/') {
      expect(stack.pop()).toBe(name)
    } else {
      stack.push(name!)
      const value = after!.replace(/\r\n$/, '')
      if (value !== '') values.set(name!, [...(values.get(name!) ?? []), value.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')])
    }
    if (after!.includes('<') || /&(?!amp;|lt;|gt;)/.test(after!)) throw new Error(`bad text in ${name}`)
  }
  expect(consumed).toBe(body.length)
  expect(stack).toEqual([])
  return values
}

const REQUIRED = ['OFX', 'SIGNONMSGSRSV1', 'SONRS', 'STATUS', 'CODE', 'SEVERITY', 'DTSERVER', 'LANGUAGE', 'BANKMSGSRSV1',
  'STMTTRNRS', 'TRNUID', 'STMTRS', 'CURDEF', 'BANKACCTFROM', 'BANKID', 'ACCTID', 'ACCTTYPE', 'BANKTRANLIST',
  'DTSTART', 'DTEND', 'LEDGERBAL', 'BALAMT', 'DTASOF']

describe('OFX for a G address', () => {
  it('finds the cash lines of a custom chart by role and movement, and writes valid OFX 2.2', async () => {
    const s = store()
    const m = await insert(s, movement())
    await post(s, m, 'assets:bank:crypto-wallet', 'debit', `A description that is very long ${'x'.repeat(400)}`)
    const statement = await walletStatement({ store: s, tenantId: T, account: WALLET, asset: USDC, currencyCode: 'USD', from: FROM, to: TO })
    expect(statement.lines.map((l) => l.amount.toString())).toEqual(['10.0000000'])
    expect(statement.closingBalance.toString()).toBe('10.0000000')
    const ofx = renderOfx(statement)
    expect(ofx.split('\r\n')[1]).toBe('<?OFX OFXHEADER="200" VERSION="220" SECURITY="NONE" OLDFILEUID="NONE" NEWFILEUID="NONE"?>')
    const el = parseXml(ofx)
    for (const name of REQUIRED) expect(el.has(name) || ['OFX', 'SIGNONMSGSRSV1', 'SONRS', 'STATUS', 'BANKMSGSRSV1', 'STMTTRNRS', 'STMTRS', 'BANKACCTFROM', 'BANKTRANLIST', 'LEDGERBAL'].includes(name), name).toBe(true)
    expect(ofx).toContain('<LEDGERBAL>')
    for (const v of el.get('ACCTID')!) expect(v.length).toBeLessThanOrEqual(22)
    for (const v of el.get('NAME')!) expect(v.length).toBeLessThanOrEqual(32)
    for (const v of el.get('MEMO')!) expect(v.length).toBeLessThanOrEqual(255)
    expect(el.has('CHECKNUM')).toBe(false)
    expect(el.get('ACCTID')).toEqual([ofxAccountId('public', WALLET, USDC)])
    expect(el.get('NAME')).toEqual(['GPPP...PPPP'])
    expect(el.get('MEMO')![0]!.startsWith(`${HASH} A description`)).toBe(true)
    expect(ofx).not.toContain('PAYER-SECRET')
  })

  it('names the invoices of a split payment from its allocations', async () => {
    const s = store()
    const [a, b] = await s.transaction(async (tx) => [
      await tx.insertExpectation({ tenantId: T, reference: 'INV-1', account: WALLET, amount: usdc('4') }),
      await tx.insertExpectation({ tenantId: T, reference: 'INV-2', account: WALLET, amount: usdc('6') }),
    ])
    const m = await insert(s, movement())
    await s.transaction(async (tx) => {
      await tx.allocate({ tenantId: T, movementId: m.id, expectationId: a!.id, amount: usdc('4'), strategy: 'manual' })
      await tx.allocate({ tenantId: T, movementId: m.id, expectationId: b!.id, amount: usdc('6'), strategy: 'manual' })
    })
    await post(s, m, `assets:stellar:public:${WALLET}`)
    const statement = await walletStatement({ store: s, tenantId: T, account: WALLET, asset: USDC, currencyCode: 'USD', from: FROM, to: TO })
    expect(statement.lines[0]!.expectationReference).toBe('INV-1, INV-2')
    expect(parseXml(renderOfx(statement)).get('NAME')).toEqual(['INV-1, INV-2'])
  })

  it('takes the opening balance from the account opening', async () => {
    const s = store()
    await openAccount(s, { tenantId: T, network: 'public', account: WALLET, ledger: 5, occurredAt: new Date('2026-09-01T00:00:00Z'),
      balances: [{ amount: usdc('100'), lastModifiedLedger: null }] })
    const m = await insert(s, movement({ direction: 'debit', amount: usdc('30'), counterparty: null }))
    await post(s, m, `assets:stellar:public:${WALLET}`, 'credit', 'Payout')
    const statement = await walletStatement({ store: s, tenantId: T, account: WALLET, asset: USDC, currencyCode: 'USD', from: FROM, to: TO })
    expect(statement.openingBalance.toString()).toBe('100.0000000')
    expect(statement.closingBalance.toString()).toBe('70.0000000')
    expect(statement.lines.map((l) => l.amount.toString())).toEqual(['-30.0000000'])
    // An opened wallet with no movements is still a statement.
    const quiet = store()
    await openAccount(quiet, { tenantId: T, network: 'public', account: WALLET, ledger: 5, occurredAt: new Date('2026-09-01T00:00:00Z'),
      balances: [{ amount: usdc('100'), lastModifiedLedger: null }] })
    const q = await walletStatement({ store: quiet, tenantId: T, account: WALLET, asset: USDC, currencyCode: 'USD', from: FROM, to: TO })
    expect(q.closingBalance.toString()).toBe('100.0000000')
  })

  it('refuses an unknown wallet, and asks for a network when there are two', async () => {
    const s = store()
    await expect(walletStatement({ store: s, tenantId: T, account: WALLET, asset: USDC, currencyCode: 'USD', from: FROM, to: TO }))
      .rejects.toThrow(ValidationError)
    await post(s, await insert(s, movement()), `assets:stellar:public:${WALLET}`)
    await post(s, await insert(s, movement({ network: 'testnet' })), `assets:stellar:testnet:${WALLET}`)
    await expect(walletStatement({ store: s, tenantId: T, account: WALLET, asset: USDC, currencyCode: 'USD', from: FROM, to: TO }))
      .rejects.toThrow(/network/)
    const one = await walletStatement({ store: s, tenantId: T, account: WALLET, network: 'testnet', asset: USDC, currencyCode: 'USD', from: FROM, to: TO })
    expect(one.lines).toHaveLength(1)
  })

  it('keeps FITIDs from the ledger-code form, and two assets get two ACCTIDs', async () => {
    const s = store()
    await post(s, await insert(s, movement()), `assets:stellar:public:${WALLET}`)
    await post(s, await insert(s, movement({ amount: Money.parse('1', NATIVE) })), `assets:stellar:public:${WALLET}`)
    const byAddress = await walletStatement({ store: s, tenantId: T, account: WALLET, asset: USDC, currencyCode: 'USD', from: FROM, to: TO })
    const byCode = await walletStatement({ store: s, tenantId: T, account: `assets:stellar:public:${WALLET}`, asset: USDC, currencyCode: 'USD', from: FROM, to: TO })
    expect(byAddress.lines.map((l) => l.id)).toEqual(byCode.lines.map((l) => l.id))
    const xlm = await walletStatement({ store: s, tenantId: T, account: WALLET, asset: NATIVE, currencyCode: 'USD', from: FROM, to: TO })
    expect(xlm.accountId).not.toBe(byAddress.accountId)
  })
})
