import { describe, expect, it } from 'vitest'
import * as core from '../src/index.js'

describe('security surface', () => {
  it('does not expose secret-key or transaction-signing APIs', () => {
    const names = Object.keys(core)
    const allowed = new Set(['signWebhook', 'MIN_WEBHOOK_SECRET_LENGTH'])
    const forbidden = names.filter((name) => /secret|signtransaction|keypair|signer/i.test(name) && !allowed.has(name))
    expect(forbidden).toEqual([])
    expect('Keypair' in core).toBe(false)
  })
})
