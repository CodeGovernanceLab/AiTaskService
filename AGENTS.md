# AiTaskService AGENTS.md

## What this repository is

Central AI gateway: a Cloudflare Worker that authenticates callers, routes scenarios to vendors, and enforces budgets.

## Stack

- JavaScript ES Modules (`src/`, `config/`)
- Node.js built-in test runner (`test/`)
- esbuild bundle (`scripts/`)

## Layout

- `src/gateway/` — Worker, OIDC and token auth, model routing, vendor adapters, budget ledger
- `src/validation.mjs` — JSON Schema validation without network access
- `config/` — Model table, caller registry and its schema
- `scripts/` — Build and the weekly model table check
- `test/` — Gateway unit and contract tests

## Local checks

```bash
npm ci
npm run build
npm test
```

## Do not

- Do not add a vendor key or a caller secret here; keys live only in the deployment environment.
- Do not commit real API keys, webhook tokens, account IDs, or production domains.

<!-- content-boundary:begin -->
- Public repository: NEVER commit real account IDs, credentials, personal info, or private deployment origins.
- Keep `wrangler.gateway.example.jsonc` strictly placeholder-only.
<!-- content-boundary:end -->

## Commits and pull requests

- Use imperative Conventional Commits (`feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `ci`) within 72 characters.
- Run `npm test` before pushing and keep PRs focused on a single concern.
