import { describe, expect, it } from 'vitest'
import { classify } from '../src/matching/report.js'
import type { Movement } from '../src/model/types.js'

function movementWith(disposition: string): Movement {
  return { disposition } as unknown as Movement
}

describe('matchingReport classification (#202)', () => {
  it('separates automatic, manual, ignored and open movements', () => {
    expect(classify(movementWith('allocated'))).toBe('automatic')
    expect(classify(movementWith('partial'))).toBe('manual')
    expect(classify(movementWith('exception'))).toBe('manual')
    expect(classify(movementWith('ignored'))).toBe('ignored')
    expect(classify(movementWith('pending'))).toBe('open')
  })
})
