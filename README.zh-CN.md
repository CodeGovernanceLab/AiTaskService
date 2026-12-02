# 组织 AI 任务服务

[English](README.md) | 简体中文

独立部署的 Cloudflare Worker、OAuth KV 和 SQLite Durable Object。此目录的生产入口使用 Quant 状态空间；Pigbibi 回归夹具使用单独的测试状态类。保留 DO 类名 PersonalTaskStore 仅为存储绑定兼容，组织身份由服务端配置限定。

参考配置启用 `clauderoutine`（推送）与 `claudeduet`（拉取），并将 `muse`、`grokbot`、`gemini_spark` 与 `dot` 保持关闭直至显式配置。API 模式为 `openai_api`、`anthropic_api` 和 `gemini_api` 结构化 JSON 路由保留同一任务提交、查询、事件和幂等合同，默认全部关闭。Grok Routine 及其余 Agent 适配默认关闭。

MCP 的资源 metadata 和未登录 challenge 广告 `AUTH_CLIENTS` 中精确匹配该资源、provider 非 null 的已配置工作角色 scope 并集，顺序沿服务端 `SCOPES`；不根据请求、当前 token 或 REST 调用方推断权限。该广告供客户端在正常授权时申请所需能力，不是执行许可：MCP 基本操作仍要求 `tasks:work`，订阅及其管理仍要求 `events:subscribe`，原 client、admission、组织、项目和 audience 校验保持不变。REST 继续只广告当前读取或提交操作的最小 scope。

部署这个广告修复不会扩大已有 grant。已准入的 Dot 连接可发现事件能力及六个工具，各工具的 `securitySchemes` 明确声明所需 scope。`get_event_subscription` 与 `list_event_subscriptions` 返回该调用方自己的订阅生命周期和最近一次投递（`last_attempt_at`、`last_status`、`last_error_class`、`consecutive_failures`），`callback_host` 对有效地址统一返回 `redacted-host`，不含原始主机名、secret、路径或 query；`consecutive_failures` 每次投递失败时按数据库当前值加一，成功时归零。若旧连接仅授予 `tasks:work`，它仍不能执行订阅、列出、读取或删除订阅记录：原生事件请求返回官方 OAuth 403 scope challenge，订阅管理工具返回带 `_meta["mcp/www_authenticate"]` 的错误结果，提示正常补充授权；拒绝时不写订阅、不发送 webhook。普通任务操作仍只要求 `tasks:work`。

需要使用原插件正常授权所需 scope，再核验事件目录、active 订阅及真实任务结果，不能修改 KV grant 或借用其他客户端 token 代替。资源 metadata 更新不保证宿主立即更新已保存的 scope；以工具和事件实际发现、授权页面及最终 grant 为准。

API 路由由受保护的服务端配置注入：项目 `PROJECT_POLICIES[project].providers` 的 `api` 或 `api:<profile>` 指向显式 provider 别名，`models[别名]` 限定模型。另在 Worker 的 `API_PROVIDERS[别名]` 配置 `type`（`"openai_api"`、`"anthropic_api"` 或 `"gemini_api"`）、`enabled: true`、`api_usage_authorized: true`、准确 `model` 和 `key_env`（已有 Secret 的绑定名）；可设置 `max_output_tokens`（1..32768；OpenAI/Anthropic 默认 4096，Gemini 默认 1024）与 `timeout_seconds`（1..180；OpenAI/Anthropic 默认 90，Gemini 默认 60）。缺少任一启用、授权、模型或凭据条件时拒绝 API 请求。这里的布尔配置记录既有批准，本身不授予付费授权；生产启用与真实调用仍需相应授权。

场景路由可在 `API_PROVIDERS[别名].tier_models` 中按 `simple`、`standard`、`complex` 配置各档的有序模型数组。Gemini 提供方按当前档位与项目允许名单取交集，优先核对场景首选，再通过同一账号的 Gemini 模型元数据接口筛选支持 `generateContent` 的型号。已显式指定型号的请求保留该约束。未配置分档的现有提供方沿用固定型号。

API 仅访问固定的官方 HTTPS 源（`api.openai.com`、`api.anthropic.com` 或 `generativelanguage.googleapis.com`），不接收调用者提供的 URL，不跟随跳转，不重试推理。OpenAI 与 Anthropic 支持文本与有界内联图像材料，Gemini 仅接收文本数据材料。收到模型与配置不同、非正常终止或不符合输出 schema 的结果不会作为成功输出。HTTP 拒绝记为失败；连接丢失、服务端错误或无法确认的回执保留 `outcome_unknown`，原冻结意图仍可查询，不重发新任务。执行前先持久化 submitting；网络在 SQLite 事务和阻塞整个 DO 的短临界区以外。同步 API 的取消仅表示已请求，未声称远端已停止；若随后收到已核验的完整回执，仍按该事实记录结果。

旧 ChatGPT-plan OAuth Responses 提供者尚未迁入 Worker，暂不支持 OAuth 套餐配额转发。

## GitHub Actions 调用方身份

REST 机器调用方可使用 GitHub Actions OIDC JWT。`TaskClient` 分别配置服务 URL 与 token audience；旧 Python 服务对 REST 和 MCP 都核对同一个 `config.resource`，不能因 REST 路径是 `/v1/tasks` 就替原调用方重写 audience。本入口与 Dot 的 OAuth、MCP 身份分开，不能领取任务、回传结果或管理事件订阅。

配置机器 grant 时必须同时显式设置服务端 `GITHUB_WORKLOAD_AUDIENCE`，值为该原调用方已批准的准确 audience（包括既有 `/mcp` resource 的场合）；必须是单个、不含凭据、query、fragment或空白的 HTTPS URL。缺失或无效均拒绝，不推断旧地址，不同时接受新旧两个 audience。迁移时可仅更改调用方的服务 URL，保留其原 token audience；这里的值只用于 JWT 精确核对，不作为请求 URL，也不会开放 MCP。内部服务绑定的 resource 仍固定为当前 `PUBLIC_ORIGIN + "/v1/tasks"`。

默认不准入任何机器调用。受保护服务端变量 `GITHUB_WORKLOAD_GRANTS_JSON` 只接收一个准确既有调用方的 grant，沿用 Python 的 `issuer`、`subject`、`identity`、`project`、`scopes` 和 `claims` 字段。`project` 必须等于当前 `PROJECT_ID` 在 `PROJECT_CONTEXTS` 中的准确仓库，owner 和组织也由该映射提供；不能用其他仓库的 token、请求头或请求参数更改项目。不得直接复制占位值上线。例如，以下仅表示合成配置的结构：

```json
[
  {
    "issuer": "https://token.actions.githubusercontent.com",
    "subject": "repo:example-org/ExampleProject:ref:refs/heads/main",
    "identity": "example-project-workflow",
    "project": "example-org/ExampleProject",
    "scopes": ["tasks:read", "tasks:submit"],
    "claims": {
      "repository": "example-org/ExampleProject",
      "workflow_ref": "example-org/ExampleProject/.github/workflows/ai-task.yml@refs/heads/main",
      "ref": "refs/heads/main"
    }
  }
]
```

按 [GitHub OIDC 参考](https://docs.github.com/en/actions/reference/security/oidc)及[固定发现文档](https://token.actions.githubusercontent.com/.well-known/openid-configuration)，只接受固定 issuer、HTTPS JWKS 与 RS256；验证唯一字符串 audience、kid、签名、exp/iat/nbf、subject、仓库、workflow_ref 和分支 ref，不使用 JWT 的 jku/x5u。密钥缓存5分钟；未知 kid 或取钥失败均拒绝，不回退其他身份源。

普通分支 subject 必须与准确仓库及 ref 一致；若既有仓库使用 immutable subject，必须在 grant 中同时准确绑定 `repository_owner_id`、`repository_id`，并使用 GitHub 实际的精确 subject。不能据仓库名猜测或自动转换 subject。PR、PR target、tag、环境 subject 和多仓 grant 均不进入本次准入。

GitHub 通常不提供 OAuth scope；权限取自有限 grant，如 token 显式带 scope 则只取交集。GitHub 签名的 `repository_owner` 必须等于准确仓库 `project` 的所属组织；`PROJECT_CONTEXTS.ownerId` 是既有内部身份名，可以与 GitHub 组织名不同，进入 RPC 时原样保留，不为迁移改名。内部 RPC 的 `githubUserId` 对机器调用方沿用 GitHub 签名 `actor_id` 的数字形状，仅作身份记录，不能据此授予权限；`provider` 固定为 null。外部提供的身份、项目、组织和 provider 头在进入服务绑定前删除。业务 `mode` 仍由既有项目策略选择 Dot 或已明确启用的 API，本鉴权不会启用任何 provider。

REST 机器入口中，`tasks:read` 允许 `GET /v1/tasks/lookup`、`GET /v1/tasks/{id}` 和 `GET /v1/tasks/{id}/events?after={seq}`；`tasks:submit` 允许 `POST /v1/tasks`、`POST /v1/tasks/{id}/messages` 和 `POST /v1/tasks/{id}/cancel`。
### 只读任务列表与统计

`GET /v1/tasks` 和 `GET /v1/tasks/stats` 要求服务端 workload grant 显式包含 `tasks:list`。原有 `tasks:read`、`tasks:submit` 不获得列表权限，token 只能缩小 grant 的 scope。仅含 `tasks:list` 的 grant 不能读取任务内容、提交、取消、追加消息、领取或回传任务。查询始终限于 grant 绑定的项目，provider 身份不能访问。OAuth 调用方同样须经 client、admission 和 grant 显式准入此 scope。

列表支持可选参数 `since`、`provider`、`status`、`limit`、`cursor`。`since` 是含时区的 ISO 8601 时间戳，按创建时间筛选，包含边界值；省略时从 Unix epoch 开始。`limit` 默认 50，超过 200 按 200 处理。结果按创建时间降序、ID 降序排列。将响应的 `next_cursor` 作为下一页 `cursor`，保持筛选条件；`next_cursor: null` 表示结束。游标使用服务端持久化密钥认证加密，不包含可解码的项目、租户或任务标识，绑定项目、筛选条件和排序。篡改、跨项目、筛选不匹配及旧版游标均返回相同的通用 400；升级后须从第一页开始。分页期间任务状态仍可变化。参数格式错误或重复返回 400，未知 provider 返回空列表。

响应含 `tasks` 和 `next_cursor`。每条任务仅含 `id`、`provider`、`status`、`created_at`、`claimed_at`、`completed_at`、`error_code`。时间戳为 UTC ISO 字符串或 null。`completed_at` 表示进入任一终态的时间，包括失败和取消。新领取记录准确的 `claimed_at`；旧任务无法可靠恢复领取时间，保留 null。旧终态任务使用已有的最终更新时间。

`error_code` 仅返回 `deadline_before_submission`、`deadline_exceeded`、`acceptance_unknown`、`submission_rejected`、`output_schema_mismatch`；其他存储错误统一映射为 `unknown_error`，无错误时为 null。接口不返回 prompt、结果、handle、调用方身份或凭据。

统计仅支持可选的 `since`，含义与列表相同。每次最多读取 1,001 条索引记录：匹配任务不超过 1,000 条时单遍计算精确计数；超过时返回通用 400，不返回部分统计，调用方应缩小 `since` 范围。响应的 `counts` 按 provider 和 status 分组，每项含 `provider`、`status`、`count`；`stuck` 包含 `claimed_not_completed`、`queued_over_threshold` 和二者之和 `total`。`queued_threshold_minutes` 为 15，对应源码常量 `STUCK_QUEUE_MINUTES`。

`claimed_not_completed` 统计明确领取且仍处于非终态的任务，包括有 attempt 但领取时间未知的旧任务；失败和取消属于终态。`queued_over_threshold` 统计仍在 queued 状态且排队超过 15 分钟的任务。没有匹配任务时，`counts` 为空数组，stuck 计数为零。

两个接口都返回 `Cache-Control: no-store`，查询不写任务、不调用 provider、不调度任务。既有 Durable Object SQLite 初始化时添加可空的生命周期列，补齐无筛选、仅 provider、仅 status、provider+status 四种组合的项目/创建时间/ID 索引，并在初始化阶段一次性生成持久化游标密钥。查询阶段不生成或轮换密钥；列表通过索引范围直接定位分页边界，每次最多读取 `limit+1` 条匹配记录。离线 `npm test` 使用合成 ID、本地签名 workload token 和模拟 JWKS 覆盖授权、隔离、筛选、分页、统计和迁移。


消息沿用原 SDK 的 JSON `text`、可选 `materials` 与稳定幂等键，同键同正文不重复增加 revision，同键异文返回409；终态和已请求取消的任务不接受新消息。事件沿用原递增 seq 游标，无新事件返回成功空数组；游标无效返回400，未知任务404。取消 body 必须为 `{}`，保留既有幂等及终态语义，不能把已失败任务改称已取消。

隔离单位沿用原合同的仓库 project：task owner 是仓库，只有当前精确 grant 准入的项目可读取任务和事件、追加消息或取消该项目任务，不能跨项目或组织；不声称已提供同一项目内逐人或逐 client 的提交者隔离。机器入口不授予 MCP、claim/report、订阅或管理操作；新增 REST 路由不会创建或扩大线上 grant，真实调用仍须核验现用客户端、准确 audience 与项目映射。

生产验收还需核定一个实际原调用程序、其有效原 grant/audience、准确服务端映射及受限配置。由原程序请求真实 GitHub token，提交有限任务后用同一幂等键和任务 ID 完成查询及原客户端消费；单独的 events 合成提交脚本不等于业务调用闭环。离线测试不替代该闭环。

OAuth access token 默认有效期为 3600 秒（1 小时），可通过受保护的服务端变量 `OAUTH_ACCESS_TOKEN_TTL_SECONDS`（60..86400 整数，如 `21600`）显式覆盖。客户端应在有效期内复用 token，并在到期前通过 refresh token 换取新 token；校验和复用不会写入 OAuth KV，也不会延长已签发 token 的到期时间。每次刷新仍保留 provider 原有的 access/refresh token 轮换与两次 KV 写入。显式延长有效期意味着泄露的访问令牌在被动过期前可用更久；audience、scope、准入和撤销校验继续生效。

## 本地验证与部署

运行 `npm ci`、`npm test`、`npm run build`。`npm test` 包含本地 OAuth 有效期回归，验证默认 3600 秒（及显式覆盖 21600 秒）签发、到期前零写入复用、刷新轮换、过期拒绝、错误 audience 拒绝和撤销。测试在本地 workerd 中分别验证 Quant、Pigbibi，以及跨组织、错误 owner 拒绝；GitHub、webhook 与 Gemini HTTP 使用合成替身，包含真实 SQLite 状态、输出验证、跨组织、未知回执与不重发回归；不证明线上 Dot 或生产 API 完成。

机器入口另运行 `node test/workload.mjs`：本地生成临时 RSA 密钥、模拟固定 JWKS，验证两组织本地 SQLite 提交/读取/lookup、消息幂等与 revision、事件游标、read/submit 分权、错误身份和越权拒绝；不请求外网 JWT、不调用模型，也不把测试签发能力放进生产 bundle。

这项回归还使用 Python 3 加载同仓未修改的 `TaskClient`，捕获其消息和事件请求后交给本地 Worker；捕获进程禁止 socket 网络访问。鉴权夹具显式推进 alarm，确保消息测试在任务仍可接收后续材料时执行；终态取消仍调用生产 alarm，真实定时投递由 `native.mjs` 验证。

将 wrangler.example.jsonc 复制到受保护配置目录并填入已有资源与批准的项目策略；真实账号、客户端和授权名单不进入仓库。示例打开 Workers Logs（`observability.enabled` 与 `logs.enabled`，`head_sampling_rate` 为 1），并关闭 invocation logs，避免请求头和订阅正文里的 token、签名或完整回调 URL 进入平台日志。投递诊断只写脱敏后的自定义 JSON：订阅短标识、回调主机脱敏标记（`redacted-host`）、事件类型、任务 ID、尝试次数、HTTP 状态或错误类别、耗时。受保护配置需保留同一段后才会在下次获准部署时生效；本仓库变更不执行部署。GitHub client secret 通过批准的凭据存储配置。部署由统筹执行 `wrangler deploy --config /absolute/private/wrangler.jsonc`，不依赖默认目录。占位示例不可直接上线。

公有 OAuth 客户端注册脚本要求 `node scripts/register-clients.mjs --config /absolute/private/registration.json`，配置含 organization、PROJECT_ID、PUBLIC_ORIGIN。远端模式另需 --remote 与准确 --namespace-id。已有 .local 注册计划时先读回，禁止盲重；不发 grant 或 token。

生产采用须分别验证 OAuth、active 订阅、同一任务提交/领取/回传/原客户端消费和重连恢复；这些通过后才能切旧调用者并清理 VPS 专属项。

## 其他 Routine 执行方

`AGENT_PROVIDERS` 按服务端 provider 别名配置。每项必须显式设置 `enabled: true`、`type`、`url` 和 `key_env`，并注入对应 Secret；缺失配置、关闭或缺少凭据时，提交前拒绝。项目 policy、模型白名单及 OAuth worker 准入仍须分别配置，请求不能选择任意 provider。示例保持关闭：

```json
{"AGENT_PROVIDERS":{"clauderoutine":{"type":"claude_routine","enabled":true,"url":"https://api.anthropic.com/v1/claude_code/routines/trig_CONFIGURE/fire","key_env":"CLAUDE_ROUTINE_TOKEN"},"grok":{"type":"grok_webhook","enabled":false,"url":"https://CONFIGURE_ROUTINE_HOST/trigger","key_env":"GROK_ROUTINE_KEY"}}}
```

Claude 使用[官方 Routine API](https://platform.claude.com/docs/en/api/claude-code/routines-fire)，以 Routine 专用 Bearer token、`anthropic-version` 和 `text` 请求体触发；Grok 使用[Routine webhook](https://cursor.com/help/grok-bot/routines)。触发只发送任务 ID、项目、revision、change 和 MCP 地址，不携带任务材料或推理凭据。HTTP 200 只表示开始执行，结果仍须经已准入的相同 provider 领取和回报。不会用触发回执证明模型身份。

触发前持久化状态；超时、5xx 或进程中断保留 `outcome_unknown`，不会自动重新触发。追加材料和取消通知按事件发送至多一次；取消完成仍需 worker 确认。Claude Routine 没有幂等键，不能把 Dot 的事件重试规则套到 Routine。开启任一 Routine、创建 token 或实际测试均按具体授权执行；参考配置只启用 `clauderoutine`，并以 `claudeduet` 作为拉取回退。

## 多项目准入

一个组织的 Worker 可承载多个显式项目上下文，沿用同一任务存储中的项目隔离。`GITHUB_WORKLOAD_GRANTS_JSON` 接受最多 100 个精确 grant；签名核验前的 JWT 声明仅用于选择候选，必须唯一匹配 subject 和固定 workflow/ref/仓库约束，随后仍核验完整签名、audience 和 scope。项目来自选中的服务端 grant 和唯一 context，同组织下的 context 还必须属于原服务 owner；调用方不能用 query 或任务内容切换项目。

worker 默认保持原项目。要访问其他项目，在对应 `AUTH_CLIENTS[client_id].projects` 中列出准确的仓库全名，并分别配置 `PROJECT_CONTEXTS` 和 `PROJECT_POLICIES`；这些项目必须与原身份同组织、同 owner，并允许该 provider。额外项目可显式传入 `project`。为兼容原生宿主已缓存的单项目工具 schema，任务工具在未传 project 时仅在该 worker 的明确准入列表内按已存任务 ID 定位项目；不会搜索或访问其他项目。事件订阅仍按准确 project 建立。既有 token、OAuth client、scope 和原项目行为保持；配置列表不会代替各业务调用方准入，也不会自动创建原生宿主订阅。服务端移除项目或连接后，相关订阅停止投递。

首次切换前，由原调用方完成合成任务提交和消费，并由原 worker 连接完成相同项目的订阅、领取和回报。各项目验证通过后分别修改调用地址和启用开关；不要将配置检查当成真实任务验收，也不要在仍有旧调用方时停止旧服务。

## 未领取 Dot 任务的取消

Dot agent 在 worker 领取前仅有持久化事件，没有正在执行的工作。显式取消或期限到达时，未领取任务直接进入 cancelled，释放并发名额；旧版本留下的同类 cancel_requested 会由 alarm 完成取消，保留原请求和错误原因。已经领取的任务仍须原 worker 确认停止，已有终态不会被取消请求改写。其他 provider 的未知提交和取消规则保持不变。

### Agent 槽位（`clauderoutine`、`claudeduet`、`muse`、`grokbot`、`gemini_spark`、`dot`）

配置与准入步骤见 [agent providers](../../docs/agent-providers.md)。参考配置优先启用 `clauderoutine`（推送，Claude Code Routine API），并以 `claudeduet`（拉取，每小时调度）作为有序回退。`muse`、`grokbot`、`gemini_spark` 与 `dot` 保持 `enabled: false` 且不填 URL/Secret；`gemini_spark` 的每次写入工具调用还需人工确认，因此不出现在任何场景中。`poll_muse_tasks` / `muse_poll_seconds` 定时轮询已停用。终态任务可经 `COMPLETION_WEBHOOKS` 异步通知调用方。未显式启用的 `dot_events`、`grok_webhook` 与 `muse` 槽位在提交前与路由阶段默认关闭。Claude Duet 不复用 Claude Code Routine token，禁止 Cursor Cloud Agents 拉起 Muse。
