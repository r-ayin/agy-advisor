---
name: agy-advisor
description: 配置、查看与排查「反重力全自动顾问」（agy-advisor）插件：切换订阅模型、调整中段抽查与交付前终审节奏、查看模型配额冷却状态，或编辑热加载外发敏感词脱敏规则。
---

# 反重力全自动顾问（`agy-advisor`）使用与配置指南

`agy-advisor` 将 DSH 的主动审查与按需顾问机制原生移植到反重力，使用你反重力订阅内的模型（经 `agy` CLI 调用）自动把关质量。

## 核心文件位置
- **热加载主配置**：`~/.gemini/config/agy-advisor.json`（改完立即生效，无需重启）
- **共享热加载脱敏词表**：`~/.dsh/advisor-redact.json`（JSON 语法异常时默认 Fail-Closed 防泄漏）
- **插件安装目录**：`~/.gemini/config/plugins/agy-advisor/`

## 常用操作
1. **查看当前状态**：调用 MCP 工具 `advisor_status`（或直接读取 `~/.gemini/config/agy-advisor.json`）。
2. **手动征求第二意见**：调用 MCP 工具 `advisor_consult`，可附带 `question`（聚焦问题）或 `model`（临时指定订阅模型）。
3. **查看所有可用订阅模型**：运行 `agy models`。
4. **热修改模型、步数或开关**：直接编辑 `~/.gemini/config/agy-advisor.json`：
   - `enabled`：总开关（`true` / `false`）
   - `reviewEverySteps`：中段抽查间隔步数（默认 `8`）
   - `enableMidWorkReview` / `enableFinalReview`：分别独立开关中段抽查（`PreInvocation`）与交付前终审（`Stop`）
   - `finalModels` / `proactiveModels` / `toolModels`：按优先级排序的订阅模型容灾链（遇配额耗尽/限流自动切换并冷却）
   - `enableSessionCache` / `enablePersistentWorker` / `maxSessionChars` / `maxSessionTokens` / `maxSessionTurns` / `workerIdleSec`：开启持久顾问会话复用、常驻 `stream-json` Worker 与增量同步（默认 `true` / `true` / `240000` 字符 / `140000` Token / `24` 轮 / 空闲 `600s` 退出），实现严格稳定的 KV 缓存命中
   - `redactRulesFile`：外发敏感词脱敏规则 JSON 文件路径（默认 `~/.dsh/advisor-redact.json`）
