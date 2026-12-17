# AiTaskService

Shared Cloudflare Workers core for organization-isolated AI task services (OAuth provider, SQLite Durable Object task store, routing, completion webhooks, delivery diagnostics, and agent adapters).

## AI gateway

`src/gateway/` is a separate Worker that holds one vendor key per provider and routes OpenAI-compatible chat completions by scenario (`cheap_text`, `vision`, `quality_text`, `review`, `flagship_audit`, `coding_agent`). Callers authenticate with GitHub Actions OIDC (through `.github/actions/gateway-token`) or a same-account Service Binding, and never name a vendor. Scenarios live in `config/gateway-models.json`; public callers in `config/gateway-callers.json`. The caller contract is in [docs/gateway-callers.md](docs/gateway-callers.md). Vendor keys use the standard names `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENAI_API_KEY`, `OPENCODE_API_KEY` and `DEEPSEEK_API_KEY`.

## Architecture

`CodeGovernanceLab/AiTaskService` is the single canonical repository for both the central AI gateway Worker (`src/gateway/`, deployed as `cgl-ai-gateway` via `CodeGovernanceLab/AgentOpsRecords`) and the reusable task-service core (`@codegovernancelab/ai-task-service`).

- **Production gateway deployment**: `CodeGovernanceLab/AgentOpsRecords` pins a reviewed full commit SHA in `gateway/release.json`, merges private caller registrations (`gateway/callers.private.json`), builds `dist/gateway.mjs`, and deploys to Cloudflare Workers with upstream vendor keys stored exclusively in the protected `gateway-production` environment.
- **Zero dispersed LLM keys**: downstream GitHub Actions workflows authenticate via GitHub Actions OIDC (`id-token: write`, `refs/heads/main`) using `.github/actions/gateway-token`, and same-account Cloudflare Workers authenticate via Cloudflare Service Bindings.
- **Standalone / legacy consumers**: any downstream runtime embedding `@codegovernancelab/ai-task-service` consumes a pinned commit (for example via a local submodule `"@codegovernancelab/ai-task-service": "file:./vendor/ai-task-service"`) and keeps its own private `wrangler.toml` / `wrangler.example.jsonc`.

## Local verification

```bash
npm ci
npm run build
npm test
```
