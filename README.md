# 反重力全自动顾问（agy-advisor）

将 DSH 的 `dsh-advisor-minimax` 主动审查 + 按需咨询体系原生移植到 Google Antigravity（反重力），全部调用你反重力订阅内的模型。

## 核心功能

- **中段定期抽查（`PreInvocation` Hook）**：主模型每连续执行 8 步（`reviewEverySteps`），自动调用中段顾问模型链（默认 `gemini-4-carbon-high` → `gemini-4-carbon-medium` → `gemini-4-neon-medium`）检查方向是否跑偏，并向主模型注入 `<advisor-review>` 提示。
- **交付前强制终审（`Stop` Hook）**：每轮实质性任务准备交付最终答复前，自动调用旗舰顾问模型链（默认 `gemini-4-carbon-high` → `gemini-4-neon-xhigh` → `claude-opus-5-5-high`）复核需求约束与验证证据；无异议（`NO_CONCERNS`）静默放行，发现遗漏或硬伤则自动拦截并拉回主模型补修（内置 `continuationActive` 与单回合次数上限，杜绝死循环）。
- **按需咨询工具（MCP 服务 `agy-advisor`）**：提供 `advisor_consult`（主动向更强订阅模型征求第二意见）与 `advisor_status`（查看实时配置、容灾链、配额冷却与脱敏状态）。
- **配额自动容灾降级 + 冷却**：当某个第三方或订阅模型触发配额上限/限流时，自动记入冷却表并无缝切换到链上的下一个订阅模型；冷却结束后自动尝试切回首选模型。
- **热加载敏感词脱敏（Fail-Closed）**：默认复用 `~/.dsh/advisor-redact.json`，改完词表即时生效；JSON 语法异常时优先沿用上次有效规则，若从未有效加载则拒绝外发（Fail-Closed），杜绝敏感原文泄漏。
- **持久会话复用 + 常驻流式 Worker + 增量 KV 缓存命中**：按 `(主会话 ID, 顾问模型)` 维度持久复用同一个 `agy` 顾问会话（固定稳定 `cwd`），并按需拉起本地 Unix Socket 常驻 `stream-json` Worker（保持嵌入式语言服务与 HTTP/2 长连接，消除冷启动延迟和 `[Notice] server restart` 噪声，空闲自动退出，异常透明降级 `--conversation`）；后续中段抽查、交付前终审与手动 `advisor_consult` 仅发送新增步骤增量（`<transcript_delta>`）、按段去重的 `<memory_invariants>` 与有变更的 `<workspace_snapshot>`；通过头/中/尾 SHA-256 指纹检测压缩/改写、按 Token/字符/轮次上限自动轮换并清理旧会话及 `antigravity-cli/brain/<uuid>` 目录，精准核算单轮 Token 与缓存命中率。
- **严格防递归**：子进程 `agy` 调用统一注入 `AGY_ADVISOR_ACTIVE=1`，确保顾问自身不会再次触发 Hook。

## 安装方法

```bash
git clone https://github.com/r-ayin/agy-advisor.git ~/.gemini/config/plugins/agy-advisor
```

如当前用户主目录不是 `/root`，请将 `mcp_config.json` 中的 `lib/mcp-server.mjs` 路径改为你本机的绝对路径，并在 Antigravity 的 Plugins / MCP 界面启用或刷新 `agy-advisor`。

## 配置文件（热加载，修改后无需重启）

- 插件主配置：`~/.gemini/config/agy-advisor.json`
- 敏感词脱敏规则：`~/.dsh/advisor-redact.json`
- 查看可用订阅模型列表：在终端运行 `agy models`

## License

本项目采用 **MIT License (Excluding Anthropic / Claude)** 协议开源，详见 [LICENSE](./LICENSE)。除 Anthropic / Claude 及其相关产品与模型外，所有个人、团队、开源项目与商业实体均可按标准 MIT 条款自由使用、修改与分发。
