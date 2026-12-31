# Calling the AI gateway

Use an OpenAI-compatible client with base URL `${AI_GATEWAY_URL}/v1` and
`POST /v1/chat/completions`. Set `model` to an authorized scenario
(see the table below). `flagship_audit`, `flagship_second` and `flagship_third` need a GitHub OIDC caller.
Use non-streaming requests unless the scenario declares `stream` capability (`coding_agent` supports OpenAI-compatible SSE streaming. It has no fallback: when the subscription is used up it returns `upstream_rate_limited` until the reset). Only `vision` and `quality_text` accept user
`image_url` parts with inline base64 PNG, JPEG, GIF or WebP data URLs.
Use `response_format` with `json_object` or a named `json_schema` with a
closed object schema (`additionalProperties: false` on each object).

Disable SDK retries (`max_retries=0`, Node `maxRetries: 0`). Silently skip the
run only for `error.type == "quota_exhausted"` (429). Fail on every other error,
including `upstream_rate_limited` (503) and `upstream_unavailable` (502).
Upstream errors list `attempts` (`vendor`, `model`, `kind`, `status`, and a fixed `reason` word) for each hop, without vendor messages.
`max_tokens` limits the answer you expect; the gateway adds room for model thinking, which is billed as output.
Reasoning models ignore `temperature`. On Anthropic hops, a forced `tool_choice` (`required` or a named function) is rewritten to `auto` plus a system instruction to call the tool.
The gateway handles fallback; a request with a fallback counts once against `daily_requests`. A vendor that refused a credential or quota (401, 402, 429) is skipped for 15 minutes, one that is down (502, 503, 504, 529) for two; the only vendor of a scenario is still tried. Each successful response sets `x-gateway-vendor`, `x-gateway-model`, and `x-gateway-fallback` response headers, and non-streaming JSON responses also carry `gateway: {vendor, model, fallback}` (plus `downgraded_from` when budget soft-downgrade applies) naming the hop that answered. All scenarios share the caller's limits.

## Choosing a scenario

A scenario describes a kind of work, not an application, so several callers can share one.
`config/gateway-models.json` maps it to a model. The gateway does not choose a model per request.

| Scenario | Use it for |
|---|---|
| `cheap_text` | short, frequent text work where cost matters most |
| `summary` | short plain-language summaries and translations; the only scenario allowed to route to DeepSeek (with Anthropic fallback) |
| `quality_text` | writing and reasoning that people read |
| `vision` | reading images |
| `review` | a second opinion from a vendor other than OpenAI |
| `captcha` | reads one CAPTCHA picture; free Google quota first, the paid key when it is used up. Google may use free-tier input, so send only the cropped CAPTCHA, never a page |
| `transcript_index` | title, category and summary of a private transcript; one vendor, no fallback |
| `coding_agent` | multi-step code work by an agent, with streaming |
| `flagship_audit`, `flagship_second`, `flagship_third` | rare, important judgements. Ask one, two or all three for a single, dual or triple opinion; each is the best model of a different vendor |

## GitHub Actions

Register each workflow by numeric repository ID, `refs/heads/main` and exact
`workflow` value. Set `workflow_claim` to `workflow_ref` for a plain workflow
or `job_workflow_ref` for a reusable workflow. Allowed events are `schedule`,
`workflow_dispatch`, `push` and `repository_dispatch`. Set the repository or
organization variable `AI_GATEWAY_URL` to the gateway origin. Replace `<sha>`
with the reviewed full commit SHA. The action exports a masked
`AI_GATEWAY_TOKEN` for subsequent steps in this job.

```yaml
on: workflow_dispatch
jobs:
  check:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
    env:
      AI_GATEWAY_URL: ${{ vars.AI_GATEWAY_URL }}
    steps:
      - uses: actions/checkout@<sha>
      - uses: CodeGovernanceLab/AiTaskService/.github/actions/gateway-token@<sha>
      - run: python -m pip install openai
      - run: python check.py
```

Same-account Workers use their own registered Service Binding entrypoint
and call `env.AI_GATEWAY.fetch(request)` without a bearer token.

## Machine secret authentication (`POST /v1/token/machine`)

Non-GitHub hosts registered with `auth.type: "machine_secret"` exchange their
provisioned secret for a short-lived signed gateway token (1-hour TTL):

- Send `POST ${AI_GATEWAY_URL}/v1/token/machine` with `x-caller-id: <caller-id>`
  and `Authorization: Bearer <secret>`.
- The configured Worker secret (`auth.secret_env`) must be at least 32 characters
  and is compared in constant time.
- Returns `200` with `{token, expires_at}`. Use `token` as the bearer key on
  `/v1/chat/completions` and `/v1/quota`.

## Quota preflight (`GET /v1/quota`)

Call `GET ${AI_GATEWAY_URL}/v1/quota` with a gateway bearer token (or via a
Service Binding) to check remaining budget and upstream health without making a
vendor request. The response returns `caller`, `scenarios`,
`daily_requests_remaining`, `monthly_budget_remaining_usd`,
`upstream: {usable, by_scenario, degraded_vendors}`, and `sufficient`.

## Weekly usage (`GET /v1/usage`)

Returns the cost of the last seven full UTC days: `from`, `to`, `total_usd`,
`previous_total_usd` (the seven days before) and per caller `requests`, `cost_usd` and
`previous_cost_usd`, plus `month_cost_usd` (this UTC month so far, open reservations included)
and `month_limit_usd`. Only a caller registered with `"usage_report": true` may read it.
A caller that only reads usage gets `monthly_cost_usd: 0`, so it cannot call a model.
Days before this ledger version count as zero.

## Budget soft-downgrade (`quality_text` -> `cheap_text`)

When a caller requests `quality_text`, is also authorized for `cheap_text`, has
`monthly_cost_usd > 0`, and sends no `image_url` parts, the gateway automatically
routes to `cheap_text` once remaining monthly budget drops to `<= 20%` (80% or
more spent, while still `> 0`). The JSON response sets `model: "cheap_text"` and
`gateway.downgraded_from: "quality_text"`, and the structured log records
`downgraded_from`.

## Python (check.py)

```python
import os
from openai import APIStatusError, OpenAI

client = OpenAI(base_url=os.environ["AI_GATEWAY_URL"].rstrip("/") + "/v1",
                api_key=os.environ["AI_GATEWAY_TOKEN"], max_retries=0)
try:
    result = client.chat.completions.create(
        model="cheap_text", messages=[{"role": "user", "content": "Say hello."}])
except APIStatusError as exc:
    if exc.type != "quota_exhausted":
        raise
else:
    print(result.choices[0].message.content)
```

## Node.js (ES modules, openai package)

```js
import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: process.env.AI_GATEWAY_URL.replace(/\/$/, '') + '/v1',
  apiKey: process.env.AI_GATEWAY_TOKEN,
  maxRetries: 0,
});
try {
  const result = await client.chat.completions.create({
    model: 'cheap_text', messages: [{role: 'user', content: 'Say hello.'}],
  });
  console.log(result.choices[0].message.content);
} catch (err) {
  if (!(err instanceof OpenAI.APIError && err.error?.type === 'quota_exhausted')) throw err;
}
```
