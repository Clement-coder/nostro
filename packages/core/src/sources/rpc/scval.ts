/**
 * Minimal base64 XDR ScVal decoder for Stellar RPC `getEvents` (#165).
 *
 * RPC returns topics and values as base64-encoded ScVals. Only the handful of
 * ScVal types needed for SEP-41 / CAP-67 token events are decoded here, with no
 * runtime dependency. Anything this decoder cannot read fails closed: a known
 * event with an unreadable value stops the stream rather than being dropped.
 *
 * XDR reference: Stellar-contract.x (v30), ScValType constants.
 */

import { encodeAccountId, encodeContractId, encodeMuxedId } from '../../strkey.js'

export type DecodedScVal =
  | { readonly type: 'bool'; readonly value: boolean }
  | { readonly type: 'void' }
  | { readonly type: 'number'; readonly value: bigint }
  | { readonly type: 'string' | 'symbol'; readonly value: string }
  | { readonly type: 'bytes'; readonly value: string }
  | { readonly type: 'address'; readonly value: string }
  | { readonly type: 'vec'; readonly value: readonly DecodedScVal[] }
  | { readonly type: 'map'; readonly value: readonly { readonly key: DecodedScVal; readonly value: DecodedScVal }[] }

const TAG = {
  bool: 0,
  void: 1,
  error: 2,
  u32: 3,
  i32: 4,
  u64: 5,
  i64: 6,
  timepoint: 7,
  duration: 8,
  u128: 9,
  i128: 10,
  u256: 11,
  i256: 12,
  bytes: 13,
  string: 14,
  symbol: 15,
  vec: 16,
  map: 17,
  address: 18,
} as const

export class ScValDecodeError extends Error {
  public readonly code = 'SCVAL_DECODE_ERROR'
  constructor(message: string) {
    super(message)
    this.name = 'ScValDecodeError'
  }
}

class Reader {
  private readonly view: DataView
  private offset = 0

  constructor(bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }

  u32(): number {
    const value = this.view.getUint32(this.take(4))
    return value
  }

  i64(): bigint {
    return this.view.getBigInt64(this.take(8))
  }

  u64(): bigint {
    return this.view.getBigUint64(this.take(8))
  }

  bytes(length: number): Uint8Array {
    return new Uint8Array(this.view.buffer, this.view.byteOffset + this.take(length), length)
  }

  text(): string {
    const length = this.u32()
    const bytes = this.bytes(length)
    this.take((4 - (length % 4)) % 4)
    return new TextDecoder().decode(bytes)
  }

  hex(): string {
    const length = this.u32()
    const bytes = this.bytes(length)
    this.take((4 - (length % 4)) % 4)
    return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
  }

  private take(n: number): number {
    if (n < 0 || this.offset + n > this.view.byteLength) {
      throw new ScValDecodeError('truncated XDR value')
    }
    const at = this.offset
    this.offset += n
    return at
  }
}

function fromBase64(value: string): Uint8Array {
  if (typeof value !== 'string' || value.trim() === '') throw new ScValDecodeError('expected a base64 XDR value')
  let binary: string
  try {
    binary = atob(value.trim())
  } catch {
    throw new ScValDecodeError('invalid base64 XDR value')
  }
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/** Decode one base64 XDR ScVal. Unsupported types throw rather than being guessed. */
export function decodeScVal(base64: string): DecodedScVal {
  return decodeFrom(new Reader(fromBase64(base64)))
}

function decodeFrom(reader: Reader): DecodedScVal {
  const tag = reader.u32()
  switch (tag) {
    case TAG.bool:
      return { type: 'bool', value: reader.u32() !== 0 }
    case TAG.void:
      return { type: 'void' }
    case TAG.error:
      reader.u32()
      reader.u32()
      return { type: 'number', value: 0n }
    case TAG.u32:
    case TAG.timepoint:
    case TAG.duration:
      return { type: 'number', value: BigInt(reader.u32()) }
    case TAG.i32: {
      const raw = reader.u32()
      return { type: 'number', value: BigInt(raw >= 0x80000000 ? raw - 0x100000000 : raw) }
    }
    case TAG.u64:
      return { type: 'number', value: reader.u64() }
    case TAG.i64:
      return { type: 'number', value: reader.i64() }
    case TAG.u128: {
      const hi = reader.u64()
      const lo = reader.u64()
      return { type: 'number', value: (hi << 64n) | lo }
    }
    case TAG.i128: {
      const hi = reader.i64()
      const lo = reader.u64()
      return { type: 'number', value: (hi << 64n) | lo }
    }
    case TAG.u256:
      reader.bytes(32)
      return { type: 'bytes', value: '' }
    case TAG.i256:
      reader.bytes(32)
      return { type: 'bytes', value: '' }
    case TAG.bytes:
      return { type: 'bytes', value: reader.hex() }
    case TAG.string:
      return { type: 'string', value: reader.text() }
    case TAG.symbol:
      return { type: 'symbol', value: reader.text() }
    case TAG.vec: {
      const present = reader.u32()
      const count = present === 0 ? 0 : reader.u32()
      if (count > 10_000) throw new ScValDecodeError('unreasonable ScVec length')
      const value: DecodedScVal[] = []
      for (let i = 0; i < count; i++) value.push(decodeFrom(reader))
      return { type: 'vec', value }
    }
    case TAG.map: {
      const present = reader.u32()
      const count = present === 0 ? 0 : reader.u32()
      if (count > 10_000) throw new ScValDecodeError('unreasonable ScMap length')
      const value: { key: DecodedScVal; value: DecodedScVal }[] = []
      for (let i = 0; i < count; i++) {
        const key = decodeFrom(reader)
        const entry = decodeFrom(reader)
        value.push({ key, value: entry })
      }
      return { type: 'map', value }
    }
    case TAG.address: {
      const kind = reader.u32()
      if (kind === 2) {
        // MuxedEd25519Account is { uint64 id; uint256 ed25519 } in XDR order.
        const id = reader.u64()
        return { type: 'address', value: encodeMuxedId(reader.bytes(32), id) }
      }
      const payload = reader.bytes(32)
      if (kind === 0) return { type: 'address', value: encodeAccountId(payload) }
      if (kind === 1) return { type: 'address', value: encodeContractId(payload) }
      throw new ScValDecodeError(`unsupported ScAddress type ${kind}`)
    }
    default:
      throw new ScValDecodeError(`unsupported ScVal type ${tag}`)
  }
}

/** Decode a topic segment into the string form the normaliser compares. */
export function decodeTopic(base64: string): string {
  const value = decodeScVal(base64)
  switch (value.type) {
    case 'symbol':
    case 'string':
      return value.value
    case 'address':
      return value.value
    case 'bytes':
      return `0x${value.value}`
    case 'number':
      return value.value.toString()
    default:
      throw new ScValDecodeError(`unsupported topic ScVal ${value.type}`)
  }
}

export function decodeTopics(topics: readonly string[]): string[] {
  return topics.map(decodeTopic)
}

/** Decode an event value into an i128 amount and an optional muxed id. */
export function decodeAmount(base64: string): { amount: bigint; toMuxedId: bigint | null } {
  const value = decodeScVal(base64)
  if (value.type === 'number') return { amount: value.value, toMuxedId: null }
  if (value.type !== 'map') throw new ScValDecodeError('event value is not an i128 or a map')
  let amount: bigint | undefined
  let toMuxedId: bigint | null = null
  for (const entry of value.value) {
    const key = entry.key.type === 'symbol' || entry.key.type === 'string' ? entry.key.value : ''
    if (key === 'amount') amount = toBigInt(entry.value)
    else if (key === 'to_muxed_id') toMuxedId = toBigInt(entry.value)
    // Unknown map keys are ignored, as SEP-41 allows implementations to add fields.
  }
  if (amount === undefined) throw new ScValDecodeError('event map is missing the amount field')
  return { amount, toMuxedId }
}

function toBigInt(value: DecodedScVal): bigint {
  if (value.type === 'number') return value.value
  if (value.type === 'bytes') return BigInt(`0x${value.value}`)
  if (value.type === 'string' || value.type === 'symbol') return BigInt(value.value)
  if (value.type === 'void') return 0n
  throw new ScValDecodeError(`cannot read ${value.type} as an integer`)
}

/** A trailing SEP-11 asset topic means Horizon already records the movement. */
export function isSep11AssetTopic(value: string): boolean {
  return value === 'native' || /^[A-Z0-9]{1,12}:[A-Z2-7]{56}$/.test(value)
}

/** The ledger carried in an RPC event id (`<toid>-<event index>`). */
export function ledgerOfEventId(id: string): number | null {
  const toid = id.split('-')[0]
  if (toid === undefined || !/^\d+$/.test(toid)) return null
  const ledger = Number(BigInt(toid) >> 32n)
  return Number.isSafeInteger(ledger) && ledger > 0 ? ledger : null
}
