# dsh-gpt-modes

DeepSeek Harness（DSH）插件：在输入框右侧加入 **∞ 持续** 和 **⚡ 1.5×** 两个 Codex 风格动画开关（按会话保存）。

## 功能

### ∞ 持续（所有模型，模拟）

- 开启后，发送的下一条用户消息会被转成一个 **DSH 目标（Goal）**（目标内容就是你的消息）。
- DSH 内置的 goal round driver 会在每一轮结束后自动续跑，直到模型把目标标记完成 / 阻塞、你暂停目标或达到轮数上限。
- 关闭开关时会暂停**由本插件创建**的正在运行的目标。
- 这是 DSH 原生的自治续跑模拟，**不是** OpenAI API 的 24 小时 persistent reasoning（后者需要 background 模式 + hosted clock 工具，当前 DSH 的 pi-ai 请求层无法表达）。因此 GPT 和其他模型都走这一套。
- 轮数上限默认 64，可在插件配置 `maxGoalRounds` 调整。

### ⚡ 1.5×（仅 GPT，真实 API 参数）

- 对 GPT 家族（`gpt-*`、`chatgpt-*`、`o数字` 系列）显示；不写死具体版本，新 GPT 型号出现后自动适用。
- 只对 DSH 中可携带内部请求标记的提供商显示（即 provider 元数据里 `settingsNs = "llm-pi-ai"` 的路由），因此 OpenAI、Tokens Anywhere 等 pi-ai 路由会自动可用，WorkBuddy 等自带适配器的路由不会出现假开关。
- 开启后给推理请求加上快速服务层：普通 OpenAI API / 兼容接口用 `service_tier: "fast"`；**ChatGPT Account (openai-codex) 用 `service_tier: "priority"`**（Codex 的 Fast 档在请求体里的实际取值，模型目录里的 `service_tiers[].id` 就是 `priority`，目录另外列出 `fast` 只是别名）。更快生成 token，但用量/价格更高。
- 实现方式：`llm-pi-ai/request-headers` waterfall 给对应请求打内部标记头，Host 侧**同时包装 `fetch` 和 `WebSocket`**：
  - `fetch` 包装器把标记头换成请求体里的 `service_tier`，支持明文 JSON 和 Codex SSE 路径的 zstd 压缩请求体；
  - `openai-codex` 默认 `transport: auto` 会先走 WebSocket，不经过 `fetch`；WebSocket 包装器在带标记的握手连接上，往 `{"type":"response.create",...}` 帧里注入 `service_tier: "priority"`（复用同一连接时每次发送都会注入）。
- **自动回退**：fetch 路径如果被提供商拒绝 `service_tier`（HTTP 400/404/422），包装器会立刻去掉该字段重试一次；重试成功后记住该端点+模型不再发送 fast，后续请求直接走标准模式。WebSocket 路径没有 HTTP 状态码，若后端拒绝 `service_tier` 会直接以流错误呈现，目前不会自动重试（关掉 1.5× 开关即可回到标准模式）。提供商接受但忽略该字段时无法从响应区分。
- **生效时机**：Host 侧代码改动后需要重启 DSH（或在 Host 重载插件后）才会生效；已经建立的 Codex WebSocket 连接不会被改写，重启后新建的连接才会带上 `priority`。成功注入时日志会写一条 `fast mode: service_tier=priority injected into ...`（每个路由+模型只记一次）。

## 安装

DSH Desktop：**设置 → 插件 → 添加插件** → 选本目录或 `github:Herobrine-ZXY/dsh-gpt-modes`，启用后刷新页面/重启。

## 注意

- 持续模式创建的目标会出现在 DSH 的目标 UI 与 `/goal` 命令中；模型调用目标工具（`create_goal` / `update_goal` 等）标记完成后自动续跑停止。
- 如果当前目标处于 paused / blocked，本插件不会自动恢复（尊重用户/阻塞状态）；清除后下一条消息可重新创建。
- 快速模式只对能走 pi-ai 请求链路的 GPT 模型生效；混合模型路由（model-crew）和 WorkBuddy 自带适配器不经过该链路，因此不会显示开关。它们在适配器层面支持后无需改本插件即可自动纳入。
- `1.5×` 的具体倍速由 OpenAI 服务端决定，这里沿用「Faster mode ≈ 1.5×」的叫法。

## 测试

```powershell
pnpm install
node test/host.test.mjs
```

离线测试覆盖 fetch 标记头改写与无标记请求原样放行、GPT 家族判断（不依赖枚举型号）、service_tier 被拒时的自动回退与记忆、目标文本提取、用户消息创建/暂停目标、请求头 waterfall 与配置更新同步。Client 和 Host 也都导出 `__internals` 供额外检查。
