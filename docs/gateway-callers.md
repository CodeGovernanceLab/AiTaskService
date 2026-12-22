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
Reasoning models ignore `temperature`, and a forced `tool_choice` becomes an instruction to call the tool.
The gateway handles fallback. Each successful response carries `gateway: {vendor, model, fallback}` naming the hop that answered. All scenarios share the caller's limits.

## Choosing a scenario

A scenario describes a kind of work, not an application, so several callers can share one.
`config/gateway-models.json` maps it to a model. The gateway does not choose a model per request.

| Scenario | Use it for |
|---|---|
| `cheap_text` | short, frequent text work where cost matters most |
| `summary` | short plain-language summaries and translations |
| `quality_text` | writing and reasoning that people read |
| `vision` | reading images |
| `review` | an opinion on a change from a vendor other than OpenAI and Google |
| `review_second` | another opinion, from OpenAI or Google, so never from the vendor that answered `review` |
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
      - uses: actions/checkout@v4
      - uses: CodeGovernanceLab/AiTaskService/.github/actions/gateway-token@<sha>
      - run: python -m pip install openai
      - run: python check.py
```

Same-account Workers use their own registered Service Binding entrypoint
and call `env.AI_GATEWAY.fetch(request)` without a bearer token.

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
