import { RuleTester } from 'eslint'
import tseslint from 'typescript-eslint'
import plugin from '../src/index.js'
import { describe, it } from 'vitest'

Object.assign(globalThis, { describe, it })

const tester = new RuleTester({ languageOptions: { parser: tseslint.parser } })

tester.run('no-number-money', plugin.rules['no-number-money'] as never, {
  valid: [
    { code: 'Number(m.seq)' },
    { code: 'Number(ledger)' },
    { code: 'Number(raw) // -- CLI integer flag' },
    { code: 'Number(amount) // -- webhook t is a unix timestamp' },
  ],
  invalid: [
    { code: 'Number(m.raw)', errors: 1 },
    { code: '+m.raw', errors: 1 },
    { code: 'Number(m.amount.amount)', errors: 1 },
    { code: 'parseFloat("12.5")', errors: 1 },
  ],
})

tester.run('no-asset-code-comparison', plugin.rules['no-asset-code-comparison'] as never, {
  valid: [
    { code: 'if (a.asset_code === b.asset_code && a.asset_issuer === b.asset_issuer) {} // -- issuer compared alongside' },
  ],
  invalid: [
    { code: 'if (a.asset_code === b.asset_code) {}', errors: 1 },
  ],
})

tester.run('no-amount-number-field', plugin.rules['no-amount-number-field'] as never, {
  valid: [
    { filename: 'model/types.ts', code: 'interface T { amount: Money }' },
    { filename: 'rows.ts', code: 'interface T { amount: string }' },
  ],
  invalid: [
    { filename: 'model/types.ts', code: 'interface T { amount: number }', errors: 1 },
    { filename: 'store.ts', code: 'interface T { balance: number }', errors: 1 },
  ],
})
