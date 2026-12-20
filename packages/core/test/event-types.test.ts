import { describe, expect, it } from 'vitest'
import { EVENT_TYPES, MemoryStore, Money, NATIVE, listEventsOfTypes, parseEventTypes } from '../src/index.js'

const T = 'acme'
const A = `G${'A'.repeat(55)}`

describe('parseEventTypes', () => {
  it('accepts known types, removes repeats and refuses unknown or empty lists', () => {
    expect(parseEventTypes('expectation.settled, exception.opened,expectation.settled')).toEqual(['expectation.settled', 'exception.opened'])
    expect(parseEventTypes('expectation.settled,nope')).toBeNull()
    expect(parseEventTypes('')).toBeNull()
    expect(parseEventTypes(' , ')).toBeNull()
    for (const type of EVENT_TYPES) expect(parseEventTypes(type)).toEqual([type])
  })
})

describe('listEventsOfTypes', () => {
  async function mixed(): Promise<MemoryStore> {
    const store = new MemoryStore()
    const open = (i: number) => store.transaction((tx) => tx.openException({ tenantId: T, code: 'MEMO_MISSING', account: A, detail: `e${i}` }))
    for (let i = 0; i < 3; i++) await open(i)
    // Four expectation.created events in a row: with a page size of 2, one whole page is other types.
    for (let i = 0; i < 4; i++) {
      await store.transaction((tx) => tx.insertExpectation({ tenantId: T, reference: `R${i}`, account: A, amount: Money.parse('1', NATIVE) }))
    }
    for (let i = 3; i < 6; i++) await open(i)
    return store
  }

  it('finds matching events past whole pages of other types, in order, and honours the limit', async () => {
    const store = await mixed()
    const all = await store.listEvents({ tenantId: T })
    const exceptions = all.filter((e) => e.type === 'exception.opened')
    expect(exceptions).toHaveLength(6)
    const small = await listEventsOfTypes(store, { tenantId: T, types: ['exception.opened'] }, 2)
    expect(small.map((e) => e.seq)).toEqual(exceptions.map((e) => e.seq))
    const limited = await listEventsOfTypes(store, { tenantId: T, types: ['exception.opened'], limit: 3 }, 2)
    expect(limited.map((e) => e.seq)).toEqual(exceptions.slice(0, 3).map((e) => e.seq))
    const none = await listEventsOfTypes(store, { tenantId: T, types: ['expectation.settled'] }, 2)
    expect(none).toEqual([])
  })

  it('continues after a position', async () => {
    const store = await mixed()
    const exceptions = (await store.listEvents({ tenantId: T })).filter((e) => e.type === 'exception.opened')
    const rest = await listEventsOfTypes(store, { tenantId: T, types: ['exception.opened'], afterSeq: exceptions[2]!.seq }, 2)
    expect(rest.map((e) => e.seq)).toEqual(exceptions.slice(3).map((e) => e.seq))
  })
})
