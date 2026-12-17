# API contracts

`contracts/` contains deterministic, committed reports for nostro's public surfaces:

- `contracts/ts-api.json` — public TypeScript API for published packages (`core`, `client`, `server`, `store-*`, `cli`), including core subpaths (`./money`, `./json`, `./webhooks/verify`). Built from `dist/*.d.ts` with the TypeScript compiler API.
- `contracts/openapi.json` — the server OpenAPI document from `buildOpenApi()`.
- `contracts/webhooks.json` — webhook event types (`EVENT_TYPES`) and payload shapes/components from OpenAPI.
- `contracts/cli.json` — CLI commands/options/json/jsonl support and the `--json` stderr error envelope.

Reports contain no timestamps or absolute paths.

## Regenerate

```bash
pnpm -r build
pnpm contracts:generate
```

## Check

```bash
pnpm -r build
pnpm contracts:check
```

CI and the release workflow run `contracts:check` after build.

## PR policy

- A PR that changes a contract report must include a `CHANGELOG.md` entry describing the API surface change.
- A PR that removes or narrows an existing public API/webhook/CLI contract must also carry the `breaking` label and call the break out in docs/CHANGELOG.
- Additive changes should update the relevant report in the same PR (`pnpm contracts:generate`).
