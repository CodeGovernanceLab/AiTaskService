# AiTaskService

Shared Cloudflare Workers core for organization-isolated AI task services (OAuth provider, SQLite Durable Object task store, routing, completion webhooks, delivery diagnostics, and agent adapters).

## AI gateway

`src/gateway/` is a separate Worker that holds one vendor key per provider and routes OpenAI-compatible chat completions by scenario (`cheap_text`, `vision`, `quality_text`, `review`, `flagship_audit`, `coding_agent`). Callers authenticate with GitHub Actions OIDC (through `.github/actions/gateway-token`) or a same-account Service Binding, and never name a vendor. Scenarios live in `config/gateway-models.json`; public callers in `config/gateway-callers.json`. The caller contract is in [docs/gateway-callers.md](docs/gateway-callers.md). Vendor keys use the standard names `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENAI_API_KEY`, `OPENCODE_API_KEY` and `DEEPSEEK_API_KEY`.

## Architecture

`CodeGovernanceLab/AiTaskService` is the single canonical source for the Cloudflare Workers task-service runtime (`@codegovernancelab/ai-task-service`). Business repositories (`QuantStrategyLab/QuantAIService`, `PigbibiGovOps/PersonalAIService`, etc.) remain in their own organizations and consume this core via a pinned Git submodule (`vendor/ai-task-service`) and a local file dependency in `package.json` (works in hardened npm environments where `github:` and remote tarballs are disabled):

```json
{
  "dependencies": {
    "@codegovernancelab/ai-task-service": "file:./vendor/ai-task-service"
  }
}
```json
{
  "dependencies": {
    "@codegovernancelab/ai-task-service": "github:CodeGovernanceLab/AiTaskService#<40-char-commit-sha>"
  }
}
```

Each consumer keeps only:
- Its own private `wrangler.toml` / `wrangler.example.jsonc` (Worker name, Durable Object binding, org-specific env vars, and Secrets).
- A minimal `src/worker.mjs` wrapper that re-exports its existing Durable Object class name (e.g., `QuantTaskStore as PersonalTaskStore` or `PigbibiTaskStore as PersonalTaskStore`) so Cloudflare Durable Object SQLite state stays 100% intact with zero migration risk.
- Any org-specific Python scripts, prompts, or business workflows.

## Local verification

```bash
npm ci
npm run build
npm test
```
