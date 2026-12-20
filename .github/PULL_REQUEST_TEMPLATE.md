## Summary

<!-- What changes, and why? -->

## Linked issue

Closes #

## Invariants

<!-- Does this affect I1 (total disposition), I2 (balance attestation) or I3 (journal balance)? -->

- [ ] No invariant behaviour changes
- [ ] Invariant behaviour changes, described above and covered by tests

## Checklist

- [ ] `pnpm typecheck && pnpm lint && pnpm build && pnpm test` pass locally
- [ ] No floats for money (`nostro/no-number-money`); assets compared on `CODE:ISSUER` (`nostro/no-asset-code-comparison`); no number-typed amount fields (`nostro/no-amount-number-field`)
- [ ] Any lint disable has a reason after `--` and is limited to the line that needs it
- [ ] Fixtures added for behaviour changes
- [ ] Docs updated where relevant
- [ ] Signed off (`git commit -s`)
