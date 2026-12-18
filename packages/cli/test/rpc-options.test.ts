import { expect, it } from 'vitest'
import { COMMON, RPC, parse, rpcTokens, rpcUrl } from '../src/args.js'
import { UsageError } from '../src/errors.js'
import type { Io } from '../src/io.js'

const CONTRACT = 'CDPA6UK4WBQREP3JQIPZPNTG7W7M7ICX3B3JMMUKSVSUAQJ3EZ6IWWHA'

function io(env: Record<string, string | undefined> = {}): Io {
  return { env, cwd: '/tmp', stdout: { write: () => true }, stderr: { write: () => true } }
}

it('reads --rpc and --token from flags', () => {
  const args = parse(['--rpc', 'https://rpc.example', '--token', `${CONTRACT}:7`], { ...COMMON, ...RPC })
  expect(rpcUrl(args, io())).toBe('https://rpc.example')
  expect(rpcTokens(args, io())).toEqual([{ id: CONTRACT, decimals: 7 }])
})

it('reads the same options from environment variables', () => {
  const args = parse([], { ...COMMON, ...RPC })
  const env = io({ NOSTRO_RPC_URL: 'http://localhost:8000', NOSTRO_TOKENS: `${CONTRACT}:9` })
  expect(rpcUrl(args, env)).toBe('http://localhost:8000')
  expect(rpcTokens(args, env)).toEqual([{ id: CONTRACT, decimals: 9 }])
})

it('rejects a malformed token and a non-URL RPC endpoint', () => {
  const badToken = parse(['--token', 'C123:7'], { ...COMMON, ...RPC })
  expect(() => rpcTokens(badToken, io())).toThrow(UsageError)
  const badUrl = parse(['--rpc', 'not-a-url'], { ...COMMON, ...RPC })
  expect(() => rpcUrl(badUrl, io())).toThrow(UsageError)
})
