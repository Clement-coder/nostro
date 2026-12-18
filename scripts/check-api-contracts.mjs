#!/usr/bin/env node
/**
 * Generates/checks deterministic API contract reports.
 *
 *   node scripts/check-api-contracts.mjs generate
 *   node scripts/check-api-contracts.mjs check
 *
 * Covers: published package TS entrypoints (including core subpaths), the
 * server OpenAPI document, webhook event types/payload shapes, and the
 * CLI command/option/JSON-error contract. No timestamps or absolute paths.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'

const root = fileURLToPath(new URL('..', import.meta.url))
const contractsDir = join(root, 'contracts')
const mode = process.argv[2]
if (mode !== 'generate' && mode !== 'check') {
  console.error('Usage: node scripts/check-api-contracts.mjs <generate|check>')
  process.exit(2)
}

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'))
const sortKeys = (v) => {
  if (Array.isArray(v)) return v.map(sortKeys)
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]))
  return v
}
const stable = (v) => `${JSON.stringify(sortKeys(v), null, 2)}\n`

function pkgDirs() {
  return readdirSync(join(root, 'packages'), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => join(root, 'packages', d.name))
    .filter((d) => existsSync(join(d, 'package.json')))
    .sort()
}

function publishedPackages() {
  return pkgDirs()
    .map((dir) => ({ dir, pkg: readJson(join(dir, 'package.json')) }))
    .filter(({ pkg }) => !pkg.private)
}

function entrypoints(pkg, dir) {
  const entries = new Map()
  const add = (name, types) => {
    if (typeof types !== 'string' || !types.endsWith('.d.ts')) return
    const file = join(dir, types)
    if (existsSync(file)) entries.set(name, relative(root, file).replaceAll('\\', '/'))
  }
  if (typeof pkg.types === 'string') add('.', pkg.types)
  if (pkg.exports && typeof pkg.exports === 'object') {
    for (const [key, val] of Object.entries(pkg.exports)) {
      if (val && typeof val === 'object' && typeof val.types === 'string') add(key, val.types)
      else if (typeof val === 'string' && val.endsWith('.d.ts')) add(key, val)
    }
  }
  return [...entries.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, file]) => ({ name, file }))
}

function typeText(checker, symbol, location) {
  const decl = symbol.declarations?.[0] ?? symbol.valueDeclaration
  const node = decl ?? location
  try {
    const t = checker.getTypeOfSymbolAtLocation(symbol, node)
    return checker.typeToString(t, node, ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope)
  } catch {
    return 'unknown'
  }
}

function symbolKind(symbol) {
  const flags = symbol.getFlags()
  const kinds = []
  if (flags & ts.SymbolFlags.Function) kinds.push('function')
  if (flags & ts.SymbolFlags.Class) kinds.push('class')
  if (flags & ts.SymbolFlags.Interface) kinds.push('interface')
  if (flags & ts.SymbolFlags.TypeAlias) kinds.push('type')
  if (flags & ts.SymbolFlags.Enum) kinds.push('enum')
  if (flags & ts.SymbolFlags.ConstEnum) kinds.push('const-enum')
  if (flags & ts.SymbolFlags.Variable) kinds.push('variable')
  if (flags & ts.SymbolFlags.BlockScopedVariable) kinds.push('variable')
  if (flags & ts.SymbolFlags.Module) kinds.push('module')
  if (flags & ts.SymbolFlags.ValueModule) kinds.push('module')
  if (flags & ts.SymbolFlags.NamespaceModule) kinds.push('namespace')
  if (flags & ts.SymbolFlags.Alias) kinds.push('alias')
  return kinds.length ? kinds.sort() : ['unknown']
}

function exportSig(checker, symbol, location) {
  const resolved = symbol.getFlags() & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol
  const decl = resolved.declarations?.[0]
  const sig = {
    name: symbol.getName(),
    kind: symbolKind(resolved),
  }
  // For type-only/interface/type alias show declaration text; for values show type.
  const isTypeOnly = (resolved.getFlags() & (ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias | ts.SymbolFlags.TypeParameter)) !== 0 &&
    (resolved.getFlags() & (ts.SymbolFlags.Variable | ts.SymbolFlags.Function | ts.SymbolFlags.Class | ts.SymbolFlags.Enum | ts.SymbolFlags.ConstEnum | ts.SymbolFlags.ValueModule)) === 0
  if (isTypeOnly && decl) {
    sig.declaration = decl.getText().replace(/\s+/g, ' ').trim()
  } else {
    sig.type = typeText(checker, resolved, location)
  }
  // include optionality/readonly not captured above; declaration covers most. keep deterministic.
  return sig
}

function analyzeEntrypoint(entryFile) {
  const configPath = ts.findConfigFile(root, ts.sys.fileExists, 'tsconfig.base.json')
  const base = configPath
    ? ts.readConfigFile(configPath, ts.sys.readFile).config?.compilerOptions ?? {}
    : {}
  const options = {
    ...base,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true,
  }
  const abs = join(root, entryFile)
  const program = ts.createProgram([abs], options)
  const checker = program.getTypeChecker()
  const source = program.getSourceFile(abs)
  if (!source) throw new Error(`Cannot load ${entryFile}`)
  const moduleSymbol = checker.getSymbolAtLocation(source)
  const exports = moduleSymbol ? checker.getExportsOfModule(moduleSymbol) : []
  const rows = exports
    .map((s) => exportSig(checker, s, source))
    .sort((a, b) => a.name.localeCompare(b.name) || JSON.stringify(a).localeCompare(JSON.stringify(b)))
  return { entrypoint: entryFile, exports: rows }
}

function buildTsContracts() {
  const packages = []
  for (const { dir, pkg } of publishedPackages()) {
    const entries = entrypoints(pkg, dir)
    if (entries.length === 0) continue
    packages.push({
      name: pkg.name,
      version: pkg.version,
      entrypoints: entries.map((e) => ({ subpath: e.name, file: e.file, api: analyzeEntrypoint(e.file) })),
    })
  }
  return {
    format: 'nostro-ts-contracts-v1',
    note: 'Generated from built .d.ts files via TypeScript compiler API. No timestamps/absolute paths.',
    packages,
  }
}

function buildOpenApiContract() {
  // Import built server module. Build must have run.
  const modPath = join(root, 'packages/server/dist/openapi.js')
  if (!existsSync(modPath)) throw new Error('packages/server/dist/openapi.js missing; run build first')
  return import(pathToFileURL(modPath).href).then((m) => {
    const doc = m.buildOpenApi()
    return { format: 'nostro-openapi-v1', openapi: doc }
  })
}

function buildWebhookContract(openapiDoc) {
  const eventTypesPath = join(root, 'packages/core/dist/store/events.js')
  if (!existsSync(eventTypesPath)) throw new Error('packages/core/dist/store/events.js missing; run build first')
  return import(pathToFileURL(eventTypesPath).href).then((m) => {
    const types = [...m.EVENT_TYPES]
    const schemas = openapiDoc.components?.schemas ?? {}
    const webhooks = openapiDoc.webhooks ?? {}
    const events = types.sort().map((type) => {
      const wh = webhooks[type]?.post
      const bodyRef = wh?.requestBody?.content?.['application/json']?.schema?.$ref
      const schemaName = typeof bodyRef === 'string' ? bodyRef.split('/').pop() : null
      return {
        type,
        schema: schemaName,
        signatureHeader: 'Nostro-Signature',
        eventIdHeader: 'Nostro-Event-Id',
        eventTypeHeader: 'Nostro-Event-Type',
        payloadShape: schemaName ? schemas[schemaName] ?? null : null,
      }
    })
    return {
      format: 'nostro-webhooks-v1',
      note: 'Webhook event types from core EVENT_TYPES; payload shapes from server OpenAPI schemas.',
      events,
      verification: {
        module: '@nostro-labs/nostro/webhooks/verify',
        header: 'Nostro-Signature',
        format: 't=<unix_seconds>,v1=<hex_hmac_sha256>',
      },
    }
  })
}

function cliOptionInfo(spec) {
  // spec is the parseArgs option config object
  const out = {}
  for (const [name, cfg] of Object.entries(spec).sort(([a], [b]) => a.localeCompare(b))) {
    const item = { type: cfg.type }
    if (cfg.short) item.short = cfg.short
    if (cfg.multiple) item.multiple = true
    if (cfg.default !== undefined) item.default = cfg.default
    out[name] = item
  }
  return out
}

async function buildCliContract() {
  const mainPath = join(root, 'packages/cli/dist/main.js')
  const argsPath = join(root, 'packages/cli/dist/args.js')
  if (!existsSync(mainPath)) throw new Error('packages/cli/dist/main.js missing; run build first')
  const main = await import(pathToFileURL(mainPath).href)
  const argsMod = await import(pathToFileURL(argsPath).href)
  const commands = [...main.COMMANDS].map((c) => {
    const opts = cliOptionInfo(c.options)
    return {
      name: c.name,
      summary: c.summary,
      usage: c.usage,
      options: opts,
      supportsJson: Object.prototype.hasOwnProperty.call(opts, 'json'),
      supportsJsonl: Object.prototype.hasOwnProperty.call(opts, 'jsonl'),
    }
  }).sort((a, b) => a.name.localeCompare(b.name))
  // derive global options from COMMON/NETWORK/RATE_LIMIT if exported
  const globalOptions = {}
  if (argsMod.COMMON) globalOptions.COMMON = cliOptionInfo(argsMod.COMMON)
  if (argsMod.NETWORK) globalOptions.NETWORK = cliOptionInfo(argsMod.NETWORK)
  if (argsMod.RATE_LIMIT) globalOptions.RATE_LIMIT = cliOptionInfo(argsMod.RATE_LIMIT)

  return {
    format: 'nostro-cli-v1',
    note: 'CLI command contract generated from built command registry. JSON mode is per-command --json/--jsonl support.',
    versionSource: 'packages/cli/package.json version',
    globalOptionGroups: globalOptions,
    jsonErrorEnvelope: {
      description: 'When --json is present, errors are emitted as JSON on stderr.',
      stderrShape: { error: { code: 'string', message: 'string' } },
      exitCodes: { success: 0, error: 1, usage: 2 },
    },
    commands,
  }
}

function writeOrCheck(file, content) {
  const rel = relative(root, file).replaceAll('\\', '/')
  if (mode === 'generate') {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
    console.log(`wrote ${rel}`)
    return true
  }
  const existing = existsSync(file) ? readFileSync(file, 'utf8') : null
  if (existing === content) {
    console.log(`ok  ${rel}`)
    return true
  }
  console.error(`FAIL ${rel} ${existing === null ? 'missing' : 'out of date'}`)
  return false
}

async function main() {
  const tsContracts = buildTsContracts()
  const openapi = await buildOpenApiContract()
  const webhooks = await buildWebhookContract(openapi.openapi)
  const cli = await buildCliContract()

  let ok = true
  ok = writeOrCheck(join(contractsDir, 'ts-api.json'), stable(tsContracts)) && ok
  ok = writeOrCheck(join(contractsDir, 'openapi.json'), stable(openapi)) && ok
  ok = writeOrCheck(join(contractsDir, 'webhooks.json'), stable(webhooks)) && ok
  ok = writeOrCheck(join(contractsDir, 'cli.json'), stable(cli)) && ok

  if (!ok) process.exit(1)
}

main().catch((err) => {
  console.error(err.stack ?? err.message)
  process.exit(1)
})
