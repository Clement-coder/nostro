# Security Policy

## Supported versions

| Version | Supported | Node.js |
| --- | --- | --- |
| 0.1.x (current line) | Yes | >=22.0.0 |

`nostro` supports the current `0.1.x` release line on Node.js versions declared by the package engines (`>=22.0.0`). Older lines and unsupported Node runtimes do not receive security fixes.

## Reporting

Report vulnerabilities privately via GitHub's **Report a vulnerability** (Security tab). Do not open a public issue. Include reproduction steps, affected component, and impact.

## Threat model

`nostro` reads ledger data, reconciles it against expectations, and exposes records over an HTTP API/CLI. It is designed for integrity and auditability of reconciliation records, not for custody.

### Global invariants

- **No custody/signing.** `nostro` never holds, requests, or uses secret keys and exposes no transaction-signing API. A compromise of `nostro` cannot directly move funds.
- **Out of scope.** TLS termination and network perimeter controls; operator webhook receiver security (authn/authz/availability of downstream endpoints beyond signature verification support); malicious or compromised Horizon/RPC inventing payments or omitting history in ways not detectable by on-chain cross-checks; correctness of expectations created by the operator's own systems.

### Components and claims

Each claim has an ID and executable/static proof. Test proofs use `path::describe > test`.

#### Library (`@nostro-labs/nostro`) — SEC-LIB-*

- `SEC-LIB-01` (packages/core/test/matching.test.ts::decide: refusing a confident match > refuses a lookalike asset with the same code but another issuer): Lookalike asset issuers are rejected; asset identity is code+issuer.
- `SEC-LIB-02` (packages/core/test/matching.test.ts::decide: refusing a confident match > refuses a second payment to a settled expectation as a duplicate): A memo/reference match against an already-settled expectation is reported as duplicate, not re-settled.
- `SEC-LIB-03` (packages/core/test/reconcile.test.ts::reconcile > catches a second payment quoting a settled text reference as a duplicate): Reconciliation records duplicate settled-reference payments as exceptions.
- `SEC-LIB-04` (packages/core/test/reconcile.test.ts::reconcile > leaves nothing pending and is a no-op when run again): Replay/re-delivery of the same movement is idempotent (no double business effect).
- `SEC-LIB-05` (packages/core/test/doctor.test.ts::doctor > reports a source that omitted a payment (I2)): Missing source movements are detected by invariant/balance cross-checks.
- `SEC-LIB-06` (packages/core/test/security-surface.test.ts::security surface > does not expose secret-key or transaction-signing APIs): Core package exports no secret-key/signing API.

#### Webhooks (`@nostro-labs/nostro` webhooks) — SEC-HOOK-*

- `SEC-HOOK-01` (packages/core/test/webhooks.test.ts::deliverWebhooks > posts each event once, in order, signed, and remembers how far it got): Webhook deliveries are signed and ordered with persisted cursor.
- `SEC-HOOK-02` (packages/core/test/webhooks.test.ts::deliverWebhooks > stops at the first failure and retries that event next time, never skipping it): Failed delivery stops the round and retries the same event (no skip/out-of-order advance).
- `SEC-HOOK-03` (packages/core/test/webhooks.test.ts::verifyWebhook > refuses a stale or future timestamp, so a captured request cannot be replayed): Signature verification rejects stale/future timestamps (replay window).
- `SEC-HOOK-04` (packages/core/test/webhooks.test.ts::verifyWebhook > accepts what was signed, and nothing changed): Signature verification rejects tampered body/secret/signature.
- `SEC-HOOK-05` (packages/client/test/webhooks.test.ts::webhook signature vectors > accepts and refuses exactly the same requests in Node and Web Crypto): Node and browser/WebCrypto verifiers accept/reject the same vectors.

#### API (`@nostro-labs/server`) — SEC-API-*

- `SEC-API-01` (packages/server/test/server.test.ts::authentication > answers /v1/health to anyone, and everything else only with a key): Non-health API routes require bearer API key auth.
- `SEC-API-02` (packages/server/test/server.test.ts::authentication > never shows one tenant another's records): Tenant isolation is enforced by authenticated principal.
- `SEC-API-03` (packages/server/test/server.test.ts::errors > says nothing about the inside of the server when the store fails): 500 responses are generic and omit internal/store details.
- `SEC-API-04` (packages/server/test/auth-security.test.ts::api key authentication > compares every configured key with a constant-time check and accepts a later key): API key verification compares digests with constant-time equality across configured keys (no early return on mismatch).

#### CLI / operations — SEC-CLI-*

- `SEC-CLI-01` (packages/cli/test/serve-log.test.ts::formatLog > keeps keys, secrets and database passwords out of every path (json)): Structured logs scrub secrets and DB passwords.
- `SEC-CLI-02` (packages/cli/test/serve-log.test.ts::formatLog > keeps keys, secrets and database passwords out of every path (text)): Text logs scrub secrets and DB passwords.
- `SEC-CLI-03` (packages/cli/test/serve-log.test.ts::formatLog > serialises errors as name and message, never a stack): Logged errors exclude stack traces.
- `SEC-CLI-04` (packages/cli/test/serve.test.ts::nostro serve > refuses to start without usable keys, a usable port, or an up-to-date database): Serve refuses weak/missing key configuration.

#### Container image — SEC-CONTAINER-*

- `SEC-CONTAINER-01` (packages/cli/test/container-contract.test.ts::container security contract > runs as non-root and does not bake in secrets or signing material): Docker image runs as non-root `USER node`, exposes only service port, and contains no secret/signing key env or material.
- `SEC-CONTAINER-02` (packages/cli/test/container-contract.test.ts::container security contract > smoke script uses the real API key and port contract without a healthcheck assumption): Smoke script exercises the real container contract (`NOSTRO_API_KEYS`, port 8080, migrate/serve/health/401/clean stop).

Static claims are verified by `scripts/check-security-claims.mjs`, which also verifies every test-linked claim exists and passes.
