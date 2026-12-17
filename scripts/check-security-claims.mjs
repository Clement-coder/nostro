#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = process.cwd()
const read = (p) => readFileSync(resolve(root, p), 'utf8')

function fail(msg) {
  console.error(`security-claims: ${msg}`)
  process.exit(1)
}

const security = read('SECURITY.md')
const pkg = JSON.parse(read('package.json'))
const dockerfile = read('Dockerfile')
const smoke = read('scripts/smoke-image.sh')
const authSrc = read('packages/server/src/auth.ts')
const serverSrc = read('packages/server/src/server.ts')

const claims = [...security.matchAll(/^- `(SEC-[A-Z]+-\d+)` \(([^)]+)\):/gm)].map((m) => ({
  id: m[1],
  proof: m[2],
}))
if (claims.length < 12) fail(`expected at least 12 claims, found ${claims.length}`)

const ids = new Set()
for (const claim of claims) {
  if (ids.has(claim.id)) fail(`duplicate claim id ${claim.id}`)
  ids.add(claim.id)
  const m = claim.proof.match(/^(.+?)::([^>]+?) > (.+)$/)
  if (!m) fail(`claim ${claim.id} has invalid proof format: ${claim.proof}`)
  const [, file, describeName, testName] = m
  const testPath = resolve(root, file)
  let testSrc
  try {
    testSrc = readFileSync(testPath, 'utf8')
  } catch {
    fail(`claim ${claim.id} references missing test file ${file}`)
  }
  if (!testSrc.includes(`describe('${describeName}'`) && !testSrc.includes(`describe("${describeName}"`)) {
    fail(`claim ${claim.id} references missing describe "${describeName}" in ${file}`)
  }
  if (!testSrc.includes(`it('${testName}'`) && !testSrc.includes(`it("${testName}"`) && !testSrc.includes(`it(\`${testName}\``)) {
    fail(`claim ${claim.id} references missing test "${testName}" in ${file}`)
  }
  const run = spawnSync('pnpm', ['exec', 'vitest', 'run', file, '-t', `${describeName} ${testName}`], {
    cwd: root,
    stdio: 'pipe',
    encoding: 'utf8',
  })
  if (run.status !== 0) {
    const out = `${run.stdout}\n${run.stderr}`.slice(-2000)
    fail(`claim ${claim.id} test did not pass: ${file} :: ${describeName} > ${testName}\n${out}`)
  }
}

// Static claims.
const mustContain = (name, haystack, needle) => {
  if (!haystack.includes(needle)) fail(`${name} missing required text: ${needle}`)
}
const mustNotContain = (name, haystack, needle) => {
  if (haystack.includes(needle)) fail(`${name} contains forbidden text: ${needle}`)
}

mustContain('server/src/auth.ts', authSrc, 'timingSafeEqual(hash, e.hash)')
mustContain('server/src/auth.ts', authSrc, 'for (const e of entries) if (timingSafeEqual(hash, e.hash)) found = e.principal')
mustNotContain('server/src/auth.ts', authSrc, 'return e.principal')
mustContain('server/src/auth.ts', authSrc, "throw new Error(`API keys must be at least ${MIN_KEY_LENGTH} characters.`)")

mustContain('server/src/server.ts', serverSrc, "new HttpProblem(500, 'internal', 'The request could not be completed.')")
mustNotContain('server/src/server.ts', serverSrc, 'err.stack')
mustNotContain('server/src/server.ts', serverSrc, 'error.stack')

const coreIndex = read('packages/core/src/index.ts')
const forbiddenCore = ['Keypair', 'signTransaction', 'secretKey', 'mnemonic']
for (const token of forbiddenCore) {
  mustNotContain('core/src/index.ts', coreIndex, token)
}


mustContain('Dockerfile', dockerfile, 'USER node')
mustContain('Dockerfile', dockerfile, 'EXPOSE 8080')
mustContain('Dockerfile', dockerfile, 'NOSTRO_HOST=0.0.0.0')
mustNotContain('Dockerfile', dockerfile, 'SECRET_KEY')
mustNotContain('Dockerfile', dockerfile, 'PRIVATE_KEY')
mustNotContain('Dockerfile', dockerfile, 'SIGNING')
mustNotContain('Dockerfile', dockerfile, 'SEED')

mustContain('smoke-image.sh', smoke, 'NOSTRO_API_KEYS=')
mustContain('smoke-image.sh', smoke, '/v1/health')
mustContain('smoke-image.sh', smoke, 'PORT="${PORT:-8080}"')
mustNotContain('smoke-image.sh', smoke, 'NOSTRO_API_KEY=')
mustNotContain('smoke-image.sh', smoke, 'openapi.json')
mustNotContain('smoke-image.sh', smoke, '.State.Health.Status')

const engines = pkg.engines?.node
if (engines !== '>=22.0.0') fail(`root package.json engines.node must be >=22.0.0, got ${engines}`)
mustContain('SECURITY.md', security, '>=22.0.0')
mustContain('SECURITY.md', security, '## Supported versions')

console.log(`security-claims: ok (${claims.length} claims)`)
