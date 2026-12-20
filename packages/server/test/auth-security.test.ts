import { describe, expect, it, vi } from 'vitest'
import * as crypto from 'node:crypto'

vi.mock('node:crypto', async () => {
  const actual = await vi.importActual<typeof import('node:crypto')>('node:crypto')
  return { ...actual, timingSafeEqual: vi.fn(actual.timingSafeEqual) }
})

import { apiKeys } from '../src/index.js'

describe('api key authentication', () => {
  it('compares every configured key with a constant-time check and accepts a later key', () => {
    const a = 'a'.repeat(64)
    const b = 'b'.repeat(64)
    const c = 'c'.repeat(64)
    const authenticate = apiKeys({ [a]: 'acme', [b]: 'beta', [c]: 'gamma' })
    const spy = crypto.timingSafeEqual as unknown as ReturnType<typeof vi.fn>
    spy.mockClear()

    expect(authenticate('x'.repeat(64))).toBeNull()
    expect(spy).toHaveBeenCalledTimes(3)

    spy.mockClear()
    expect(authenticate(c)).toMatchObject({ tenantId: 'gamma' })
    expect(spy).toHaveBeenCalledTimes(3)

    spy.mockClear()
    expect(authenticate(a)).toMatchObject({ tenantId: 'acme' })
    expect(spy).toHaveBeenCalledTimes(3)
  })
})
