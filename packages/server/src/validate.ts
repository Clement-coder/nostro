/**
 * A small checker that runs a value against one of this package's own JSON Schema objects (the same
 * objects the routes and the OpenAPI document use), so a batch item is held to exactly the rules of
 * `POST /v1/expectations`. It supports only the keywords those schemas use.
 */

type Schema = Record<string, unknown>
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i

/** The first problem found, as a sentence naming the field, or null when the value fits the schema. */
export function checkSchema(schema: unknown, value: unknown, path = 'item'): string | null {
  if (!isObject(schema)) return null
  const s = schema as Schema

  if (Array.isArray(s.anyOf)) {
    return s.anyOf.some((option) => checkSchema(option, value, path) === null) ? null : `${path} does not match any allowed form.`
  }
  if (Array.isArray(s.oneOf)) {
    const matches = s.oneOf.filter((option) => checkSchema(option, value, path) === null).length
    return matches === 1 ? null : `${path} does not match exactly one allowed form.`
  }
  if ('const' in s && value !== s.const) return `${path} must be ${JSON.stringify(s.const)}.`
  if (Array.isArray(s.enum) && !s.enum.includes(value)) return `${path} must be one of ${s.enum.map((v) => JSON.stringify(v)).join(', ')}.`

  if (s.type === 'string') {
    if (typeof value !== 'string') return `${path} must be a string.`
    if (typeof s.minLength === 'number' && value.length < s.minLength) return `${path} is too short.`
    if (typeof s.maxLength === 'number' && value.length > s.maxLength) return `${path} is too long.`
    if (typeof s.pattern === 'string' && !new RegExp(s.pattern).test(value)) return `${path} has the wrong format.`
    if (s.format === 'date-time' && (!DATE_TIME.test(value) || Number.isNaN(Date.parse(value)))) return `${path} must be an RFC 3339 date-time.`
    return null
  }
  if (s.type === 'array') {
    if (!Array.isArray(value)) return `${path} must be an array.`
    if (typeof s.minItems === 'number' && value.length < s.minItems) return `${path} has too few entries.`
    if (typeof s.maxItems === 'number' && value.length > s.maxItems) return `${path} has too many entries.`
    for (let i = 0; i < value.length; i++) {
      const problem = checkSchema(s.items, value[i], `${path}[${i}]`)
      if (problem !== null) return problem
    }
    return null
  }
  if (s.type === 'object') {
    if (!isObject(value)) return `${path} must be an object.`
    const properties = isObject(s.properties) ? s.properties : {}
    for (const name of Array.isArray(s.required) ? (s.required as string[]) : []) {
      if (!(name in value)) return `${path}.${name} is required.`
    }
    const keys = Object.keys(value)
    if (typeof s.maxProperties === 'number' && keys.length > s.maxProperties) return `${path} has too many properties.`
    for (const key of keys) {
      if (key in properties) {
        const problem = checkSchema(properties[key], value[key], `${path}.${key}`)
        if (problem !== null) return problem
      } else if (s.additionalProperties === false) {
        return `Unknown field ${path}.${key}.`
      } else if (isObject(s.additionalProperties)) {
        const problem = checkSchema(s.additionalProperties, value[key], `${path}.${key}`)
        if (problem !== null) return problem
      }
    }
    return null
  }
  return null
}
