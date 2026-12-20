import { createHash } from 'node:crypto'

export type SchemaObjectKind = 'table' | 'column' | 'index' | 'constraint' | 'trigger'

export interface SchemaDifference {
  readonly kind: SchemaObjectKind
  readonly name: string
  readonly status: 'missing' | 'extra' | 'different'
  readonly expected?: string | undefined
  readonly actual?: string | undefined
}

export interface SchemaCheckResult {
  readonly ok: boolean
  readonly differences: readonly SchemaDifference[]
}

export interface SchemaColumnManifest {
  readonly type: string
  readonly nullable: boolean
}

export interface SchemaTableManifest {
  readonly columns: Readonly<Record<string, SchemaColumnManifest>>
  readonly indexes: Readonly<Record<string, string>>
  readonly constraints: Readonly<Record<string, string>>
  readonly triggers: Readonly<Record<string, string>>
}

export interface SchemaManifest {
  readonly version: number
  readonly tables: Readonly<Record<string, SchemaTableManifest>>
}

/** Compute lowercase hex SHA-256 of a migration's canonical SQL text. */
export function migrationChecksum(sql: string): string {
  return createHash('sha256').update(sql, 'utf8').digest('hex')
}

/** Compare an expected schema manifest (from a fresh migration) against an introspected database schema. */
export function compareSchemaManifest(expected: SchemaManifest, actual: SchemaManifest): SchemaCheckResult {
  const differences: SchemaDifference[] = []
  const expectedTables = Object.keys(expected.tables).sort()
  const actualTables = Object.keys(actual.tables).sort()

  for (const table of expectedTables) {
    if (!(table in actual.tables)) {
      differences.push({ kind: 'table', name: table, status: 'missing' })
      continue
    }
    const exp = expected.tables[table]!
    const act = actual.tables[table]!

    // Columns
    for (const col of Object.keys(exp.columns).sort()) {
      if (!(col in act.columns)) {
        differences.push({ kind: 'column', name: `${table}.${col}`, status: 'missing' })
        continue
      }
      const ec = exp.columns[col]!
      const ac = act.columns[col]!
      if (ec.type !== ac.type || ec.nullable !== ac.nullable) {
        differences.push({
          kind: 'column',
          name: `${table}.${col}`,
          status: 'different',
          expected: `${ec.type} ${ec.nullable ? 'NULL' : 'NOT NULL'}`,
          actual: `${ac.type} ${ac.nullable ? 'NULL' : 'NOT NULL'}`,
        })
      }
    }
    for (const col of Object.keys(act.columns).sort()) {
      if (!(col in exp.columns)) {
        differences.push({ kind: 'column', name: `${table}.${col}`, status: 'extra' })
      }
    }

    // Indexes, constraints, triggers
    const sections = [
      ['index', exp.indexes, act.indexes],
      ['constraint', exp.constraints, act.constraints],
      ['trigger', exp.triggers, act.triggers],
    ] as const
    for (const [kind, expMap, actMap] of sections) {
      for (const name of Object.keys(expMap).sort()) {
        if (!(name in actMap)) {
          differences.push({ kind, name: `${table}.${name}`, status: 'missing', expected: expMap[name]! })
        } else if (expMap[name] !== actMap[name]) {
          differences.push({
            kind,
            name: `${table}.${name}`,
            status: 'different',
            expected: expMap[name]!,
            actual: actMap[name]!,
          })
        }
      }
      for (const name of Object.keys(actMap).sort()) {
        if (!(name in expMap)) {
          differences.push({ kind, name: `${table}.${name}`, status: 'extra', actual: actMap[name]! })
        }
      }
    }
  }

  for (const table of actualTables) {
    if (!(table in expected.tables)) {
      differences.push({ kind: 'table', name: table, status: 'extra' })
    }
  }

  return { ok: differences.length === 0, differences }
}
