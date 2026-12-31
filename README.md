# AiTaskService

The central AI gateway: one Cloudflare Worker that holds one key per vendor and routes OpenAI-compatible chat completions by scenario (`cheap_text`, `summary`, `vision`, `quality_text`, `review`, `flagship_audit`, `flagship_second`, `flagship_third`, `transcript_index`, `captcha`, `coding_agent`).

- **Callers** authenticate with GitHub Actions OIDC (through `.github/actions/gateway-token`), a same-account Service Binding, or a registered machine secret. They never name a vendor. Public callers are in `config/gateway-callers.json`; the contract is in [docs/gateway-callers.md](docs/gateway-callers.md).
- **Models** live in `config/gateway-models.json`. A weekly job compares it with the public catalog and keeps one issue open while something needs review.
- **Deployment** runs from the protected `gateway-production` environment in `CodeGovernanceLab/AgentOpsBroker`, which pins a reviewed commit of this repository and merges private callers from the private records repository. Vendor keys exist only in that protected environment.

The OAuth task service that used to live here was removed after its last consumers were deleted. Its final version is commit `e02e654aef05`.

## Local verification

```bash
npm ci
npm run build
npm test
```
