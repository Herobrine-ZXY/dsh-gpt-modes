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

- 仅当当前模型是 OpenAI / Tokens Anywhere 路由下的 **GPT-6.3 Astra、GPT-6.2 Astra、GPT-6.2 Sol** 时显示。
- 开启后对推理请求加上 `service_tier: "fast"`（OpenAI fast mode；更快生成 token，但用量/价格更高）。
- 实现方式：`llm-pi-ai/request-headers` waterfall 给对应请求打内部标记头，Host 侧的 fetch 包装器把标记头换成请求体里的 `service_tier`，不修改内置适配器包。

## 安装

DSH Desktop：**设置 → 插件 → 添加插件** → 选本目录或 `github:Herobrine-ZXY/dsh-gpt-modes`，启用后刷新页面/重启。

## 注意

- 持续模式创建的目标会出现在 DSH 的目标 UI 与 `/goal` 命令中；模型调用目标工具（`create_goal` / `update_goal` 等）标记完成后自动续跑停止。
- 如果当前目标处于 paused / blocked，本插件不会自动恢复（尊重用户/阻塞状态）；清除后下一条消息可重新创建。
- 快速模式只对上面的 GPT 模型 + OpenAI/Tokens Anywhere 路由生效；混合模型路由（model-crew）下不生效。
- `1.5×` 的具体倍速由 OpenAI 服务端决定，这里沿用「Faster mode ≈ 1.5×」的叫法。

## 测试

```powershell
pnpm install
node test/host.test.mjs
```

离线测试覆盖 fetch 标记头改写与无标记请求原样放行、模型/提供商判断、目标文本提取、用户消息创建/暂停目标、请求头 waterfall 与配置更新同步。Client 和 Host 也都导出 `__internals` 供额外检查。
