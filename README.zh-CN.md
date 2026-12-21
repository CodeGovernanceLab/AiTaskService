# AiTaskService

集中式 AI 网关：一个 Cloudflare Worker，每家供应商只保存一份密钥，并按场景（`cheap_text`、`vision`、`quality_text`、`review`、`flagship_audit`、`coding_agent`）转发 OpenAI 兼容的对话请求。

- **调用方**使用 GitHub Actions OIDC、同账号 Service Binding 或已登记的机器密钥认证，不指定供应商。接入方式见 [docs/gateway-callers.md](docs/gateway-callers.md)。
- **模型**配置在 `config/gateway-models.json`，每周自动与公开目录核对。
- **部署**由私有记录仓库执行，固定到本仓库已审查的提交；供应商密钥只存在于其受保护环境。

原有的 OAuth 任务服务已随最后一批使用方下线而移除，最终版本为提交 `e02e654aef05`。

本地验证：`npm ci && npm run build && npm test`
