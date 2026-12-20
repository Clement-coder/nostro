import { createHash } from 'node:crypto'
import type { Json } from '../model/index.js'

/** Stable JSON encoding used for evidence identity. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

export function sourceRecordDigest(value: Json): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

export function sourceRecordKey(tenantId: string, network: string, kind: string, id: string, digest: string): string {
  return createHash('sha256').update(canonicalJson([tenantId, network, kind, id, digest])).digest('hex')
}
