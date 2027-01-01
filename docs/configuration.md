# 配置

mini-agent 从三层 JSON 配置读取，并叠加 CLI flags。Secrets 只来自环境变量，永不来自配置文件。

## 层与优先级

从低到高：

1. `~/.config/mini-agent/config.json`
2. `<workspace>/.mini-agent/config.json`
3. `MINI_AGENT_*` 环境变量
4. CLI flags

文件是合并而非替换：`models` 按 profile 合并，`roles` 按 role 合并，`compaction` 与 `subagents` 按 key 合并；其他顶层 key 取高层值。

文件缺失不是错误。无效 JSON、未知 shape 或校验失败需给出可读错误并指出路径。

## 提供方网关配置（规范形态）

`providers` 定义提供方连接，`models` 定义引用连接的模型配置集，`roles` 定义模型角色候选链。旧 `models.<name>.provider`/`baseURL`/`apiKeyEnv`/`headers` 内联形态仍兼容并带 warning 归一化；`mini-agent provider migrate [--scope project|global] [--write]` 输出规范形态。字段与操作见 [provider-gateway.md](./design/provider-gateway.md)、[provider-stage-4.md](./design/provider-stage-4.md)、[provider-stage-5.md](./design/provider-stage-5.md)、[provider-stage-6.md](./design/provider-stage-6.md)、[provider-stage-7.md](./design/provider-stage-7.md) 与 [provider-stage-8.md](./design/provider-stage-8.md)。

```json
{
  "providers": {
    "main": {
      "adapter": "openai-compatible",
      "baseURL": "https://api.deepseek.com",
      "apiKeyEnv": "DEEPSEEK_API_KEY",
      "headers": { "X-Example": "value" },
      "dialect": "deepseek"
    }
  },
  "models": {
    "main": {
      "connection": "main",
      "model": "deepseek-chat",
      "contextWindow": 128000,
      "temperature": 0.2,
      "maxOutputTokens": 8192,
      "pricing": {
        "inputPerMillion": 0.27,
        "outputPerMillion": 1.1,
        "currency": "USD"
      }
    }
  },
  "roles": {
    "orchestrator": { "candidates": ["main"], "require": ["streaming"] }
  }
}
```

`openai-compatible` 连接字段：`variant`（`openai` 默认，`azure`）、`dialect`（`standard` 默认，`deepseek`、`openrouter`）、`apiVersion`（Azure 必填且仅 Azure 可用）；Azure 仅支持 `standard` 方言，base URL 必须是资源根且默认 `api-key` 认证（可显式 `bearer`），OpenAI 仅 `bearer`。`providerOptions["openai-compatible"]` 与请求映射细节见 [provider-stage-4.md](./design/provider-stage-4.md)。

`anthropic` 连接字段：`apiVersion`（可选，缺省 `2026-10-21`；1–128 个安全 token 字符）；`baseURL` 为 API 根（可带代理路径前缀），路由追加 `/v1/messages`、`/v1/models` 等；`apiKeyEnv` 缺省 `ANTHROPIC_API_KEY`，默认 `x-api-key` 认证（可显式 `bearer`），`anthropic-version` 与 `anthropic-beta` 为协议保留头且不可由连接 `headers` 覆盖。能力矩阵、请求/流式映射、结构化输出、thinking、引用、多模态、显式缓存、token 计数、模型发现与 Message Batches 见 [provider-stage-5.md](./design/provider-stage-5.md)。

`openai-responses` 连接字段：无适配器专属字段（任何额外字段 preflight 拒绝）；`baseURL` 为 API 基础地址（例如 `https://api.openai.com/v1`，可带代理路径前缀），路由追加 `/responses`、`/responses/input_tokens`、`/embeddings`、`/models`、`/files`、`/batches`；`apiKeyEnv` 缺省 `OPENAI_API_KEY`，仅支持 `bearer` 认证；`openai-beta` 为保留头，连接 `headers` 可设置组织/项目等非认证头。能力矩阵、无状态请求/流式映射、加密推理回放、多模态、结构化输出、自动缓存提示、嵌入、token 计数、模型发现与 Batch 见 [provider-stage-6.md](./design/provider-stage-6.md)。

`google-gemini` 连接字段：仅可选 `apiVersion`（缺省 `v1beta`，1–32 个安全 token 字符；仅支持已注册 profile，未知版本配置校验失败）；`baseURL` 为 Gemini 服务根（例如 `https://generativelanguage.googleapis.com`，可带代理路径前缀），所有路由追加 `/{apiVersion}/...`；`apiKeyEnv` 缺省 `GEMINI_API_KEY`，仅支持 `x-goog-api-key` 认证，`x-goog-api-key` 为保留头且连接 `headers` 不可覆盖。`providerOptions["google-gemini"]` 仅接受 `safetySettings`、有界 `vendorFields`、`thinkingConfig` 与 `cachedContent`。能力矩阵、generateContent/streamGenerateContent、函数工具/历史、thoughtSignature 回放、结构化输出/tool schema、多模态/工具结果附件、缓存引用与使用量、引用、嵌入、token 计数、模型发现与 Batch 见 [provider-stage-7.md](./design/provider-stage-7.md)。

Stage 8 模型网关配置：`roles.<role>` 的规范形态为 `{ candidates: string[1..16], require?: string[], fallback?: "off"|"before-pin"|"always" }`，`fallback` 缺省 `before-pin`；候选按配置顺序过滤/尝试，`--model` 与 `/model <profile>` 选择显式 profile 不回退且无 pin。角色驱动运行的压缩窗口取满足 `orchestrator.require` 的静态候选最小有效 `contextWindow`，显式 profile 使用自身窗口。顶层应用配置可选 `budget`：`{ maxTokens?: 正整数, maxCostMicros?: 非负整数, currency?: 非空字符串 }`，至少设置一个上限，成本预算必须同时设置 `currency`；预算只作用于单顶层运行网关流式调用（orchestrator/compaction/subagent/graph node），不影响独立 `provider embed`/`provider batch` 操作。缺少定价或币种不匹配的候选在成本预算下按 `budget` 过滤；失败尝试已上报用量计入账本，运行/Session usage 仍只统计成功响应。详见 [provider-stage-8.md](./design/provider-stage-8.md)。

## 完整 Schema（应用与旧内联模型兼容）

```json
{
  "models": {
    "main": {
      "provider": "openai-compatible",
      "baseURL": "https://api.deepseek.com",
      "model": "deepseek-chat",
      "apiKeyEnv": "DEEPSEEK_API_KEY",
      "headers": { "X-Example": "value" },
      "contextWindow": 128000,
      "temperature": 0.2,
      "maxOutputTokens": 8192,
      "pricing": {
        "inputPerMillion": 0.27,
        "outputPerMillion": 1.1,
        "currency": "USD"
      }
    }
  },
  "roles": {
    "orchestrator": "main",
    "subagent": "main",
    "compact": "main"
  },
  "maxSteps": 50,
  "permissions": "plan",
  "compaction": {
    "threshold": 0.8,
    "keepMessages": 6
  },
  "subagents": {
    "maxTokens": 100000,
    "timeoutMs": 600000
  },
  "delegation": {
    "nonGitImplementers": "reject",
    "graphMaxTokens": 500000,
    "graphTimeoutMs": 1800000
  }
}
```

### `models`

命名模型配置集的记录；以下为旧内联形态（兼容），规范化后生成同名 `providers.<name>` 连接。

| Key               | 类型    | 默认                 | 含义                                                                                                                 |
| ----------------- | ------- | -------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `provider`        | string  | `openai-compatible`  | v1 唯一 wire format。                                                                                                |
| `baseURL`         | URL     | 必填                 | API base URL。                                                                                                       |
| `model`           | string  | 必填                 | 发送给 provider 的模型名。                                                                                           |
| `apiKeyEnv`       | string  | `MINI_AGENT_API_KEY` | 保存 API key 的环境变量名。                                                                                          |
| `headers`         | object  | 无                   | 额外 HTTP headers。                                                                                                  |
| `contextWindow`   | integer | compaction 时 128000 | 模型硬上下文上限（tokens）。                                                                                         |
| `temperature`     | number  | provider 默认        | 0–2。                                                                                                                |
| `maxOutputTokens` | integer | provider 默认        | 单次响应输出 token 上限。                                                                                            |
| `pricing`         | object  | 无                   | 可选成本显示：`inputPerMillion`、`outputPerMillion`、可选 `cacheReadPerMillion`/`cacheWritePerMillion`、`currency`。 |

API key 本身永不从 JSON 读取；`apiKeyEnv` 指定环境变量，缺失时启动失败并给出清晰错误。

### `roles`

三个 role 映射到 profile 候选链；规范形态支持 `candidates`（1–16，按配置顺序）、可选 `require` 能力路径与 `fallback`（`off`/`before-pin`/`always`，默认 `before-pin`）。旧字符串 role 仍归一化为单候选并带 warning。显式 `--model`/`/model` 不参与 role fallback。

| Role           | 用途            | Fallback                                 |
| -------------- | --------------- | ---------------------------------------- |
| `orchestrator` | 顶层 agent      | `models.main`，否则第一个 profile        |
| `subagent`     | 委派 subagent   | orchestrator profile                     |
| `compact`      | compaction 摘要 | `subagent` role，再 orchestrator profile |

Reviewer 是 subagent **type**，不是 model role。`fallback` 控制候选链回退策略；`before-pin` 为缺省。

### 其他 key

| Key                             | 默认       | 含义                                                  |
| ------------------------------- | ---------- | ----------------------------------------------------- |
| `maxSteps`                      | `50`       | 单 Run 最大模型步数。                                 |
| `permissions`                   | `plan`     | `plan`、`ask` 或 `auto`。                             |
| `compaction.threshold`          | `0.8`      | 触发 compaction 的 context window 比例。              |
| `compaction.keepMessages`       | `6`        | compaction 后保留的近期消息数。                       |
| `subagents.maxTokens`           | `100000`   | 单个 subagent token 预算。                            |
| `subagents.timeoutMs`           | `600000`   | 单个 subagent 时间预算（ms）。                        |
| `delegation.nonGitImplementers` | `reject`   | 非 git workspace 中 `reject` 或 `serial-unisolated`。 |
| `delegation.graphMaxTokens`     | `500000`   | 单 graph 所有节点 token 额度。                        |
| `delegation.graphTimeoutMs`     | `1800000`  | 单 graph admission window（ms）。                     |
| `delegation.applyMaxPatchBytes` | `10485760` | 每次 apply 的 gzip 压缩 `change.patch` 最大字节数。   |
| `delegation.applyMaxPatchFiles` | `5000`     | 每次 apply patch 最大变更文件数。                     |
| `budget.maxTokens`              | 无         | 单顶层运行网关流式调用 Token 上限（正整数）。         |
| `budget.maxCostMicros`          | 无         | 单顶层运行网关流式调用成本上限（非负整数微单位）。    |
| `budget.currency`               | 无         | 成本预算币种（设置 `maxCostMicros` 时必填）。         |

## 环境变量

| 变量                                          | 作用                                      |
| --------------------------------------------- | ----------------------------------------- |
| `MINI_AGENT_PERMISSION_MODE`                  | 覆盖 `permissions`。                      |
| `MINI_AGENT_MAX_STEPS`                        | 覆盖 `maxSteps`。                         |
| `MINI_AGENT_SUBAGENT_MAX_TOKENS`              | 覆盖 `subagents.maxTokens`。              |
| `MINI_AGENT_SUBAGENT_TIMEOUT_MS`              | 覆盖 `subagents.timeoutMs`。              |
| `MINI_AGENT_DELEGATION_NON_GIT_IMPLEMENTERS`  | 覆盖 `delegation.nonGitImplementers`。    |
| `MINI_AGENT_DELEGATION_GRAPH_MAX_TOKENS`      | 覆盖 `delegation.graphMaxTokens`。        |
| `MINI_AGENT_DELEGATION_GRAPH_TIMEOUT_MS`      | 覆盖 `delegation.graphTimeoutMs`。        |
| `MINI_AGENT_DELEGATION_APPLY_MAX_PATCH_BYTES` | 覆盖 `delegation.applyMaxPatchBytes`。    |
| `MINI_AGENT_DELEGATION_APPLY_MAX_PATCH_FILES` | 覆盖 `delegation.applyMaxPatchFiles`。    |
| `MINI_AGENT_BUDGET_MAX_TOKENS`                | 覆盖 `budget.maxTokens`。                 |
| `MINI_AGENT_BUDGET_MAX_COST_MICROS`           | 覆盖 `budget.maxCostMicros`。             |
| `MINI_AGENT_BUDGET_CURRENCY`                  | 覆盖 `budget.currency`。                  |
| `MINI_AGENT_BASE_URL`                         | 设置 `models.main.baseURL`。              |
| `MINI_AGENT_MODEL`                            | 设置 `models.main.model`。                |
| `MINI_AGENT_API_KEY_ENV`                      | 设置 `models.main.apiKeyEnv`。            |
| `<apiKeyEnv>`                                 | 所选 profile 读取的 API key。             |
| `BASH`                                        | 覆盖 shell 工具使用的 `bash` 可执行文件。 |

设置 `MINI_AGENT_BASE_URL`、`MINI_AGENT_MODEL`、`MINI_AGENT_API_KEY_ENV` 会创建/更新 `main` profile，因此三者齐备时配置文件可选。

## Delegation（压缩）

- `delegation.nonGitImplementers` 决定 `task_plan` 能否在非 git workspace 运行 implementer 节点。默认 `reject` 以 `isolation_unavailable` 拒绝整个 plan；`serial-unisolated` 串行直接在工作区运行 implementer，apply 报 `not_applicable`，并在 Graph 结果加 isolation warning。git top-level 始终使用 worktree isolation 并忽略该 opt-in；仓库子目录或 repository probe 失败则拒绝 implementer。该策略仅由配置控制，plans/prompts/model 不能启用。
- 每个 graph 有 token 预算与 admission window（`graphMaxTokens`/`graphTimeoutMs`）。节点额度仍来自 `subagents.maxTokens`/`timeoutMs`；graph 限制决定可准入多少节点。无法资助的节点不启动，报 `budget_exceeded` + `graph_budget_exceeded` 与耗尽维度（`tokens`/`time`）；已准入节点完成，未启动节点不阻塞下游。
- Admission 并发且公平：最多 3 个只读节点同时运行；implementer 在 in-flight 只读工作排空后单独运行；plan 顺序打破平局且不越序。graph 与 `task` 共享一个容量 gate。graph 时间限制是 admission deadline，不是硬 kill：每个已准入节点启动前仍须容纳完整 `subagents.timeoutMs`，因此其 timer 在 deadline 前或等于 deadline 到期。模型不能调整这些限制，只能来自配置和环境变量。
- git top-level implementer plan 使用有序 apply。`applyMaxPatchBytes`（默认 `10485760`，gzip 压缩 `change.patch` 字节）与 `applyMaxPatchFiles`（默认 `5000`）限制每次 apply patch；超限为 materialization 前 `conflict(patch_too_large)`；无效值 fail closed 为正整数。`ask` 要求每次 apply 专用 approval preview/attribution，且不读写 approval rules；`auto` 要求每次 graph attempt 一个完整 parent safety checkpoint。`graph rollback` 是显式 terminal-graph 审计动作，无 apply approval 或 rollback checkpoint。
- Stage 5 证据（AP-01..07、F-13..16、CR-03）记录在 `delegation-evaluation.md`。限制：无自动冲突解决；`task` 或非 git `serial-unisolated` implementer 无 apply/rollback。Apply/rollback 证据与保留 worktrees 直到显式 Graph GC。
- Stage 6 observability 不新增配置 key 或环境变量。Dependency digest bounds、Graph report fields、Graph lifecycle events、`GraphResult.transcriptIndexPath`、Transcript index artifact、TUI graph panel 是固定契约与引擎生成值；model/plans/prompts 不能改变。证据记录在 `delegation-evaluation.md` 与 `delegation-threat-model.md`，含 ubuntu/windows 离线 `delegation-observability` eval。
- Stage 7 不新增配置 key 或环境变量。Graph GC 通过 `mini-agent graph gc` 显式调用（默认 dry-run；`--apply` 需 `--plan` 或 `--older-than` 并持有 Run lock；保留 worktrees 需 `--include-worktrees`）。live `live-graph` eval 使用现有 live 环境变量（`MINI_AGENT_API_KEY`/`MINI_AGENT_API_KEY_ENV`、`MINI_AGENT_BASE_URL`、`MINI_AGENT_MODEL`）。Failure injection、crash tests、performance bounds、security checks 是固定契约，不是运行时配置。证据记录在 `delegation-evaluation.md`、`delegation-threat-model.md`、`docs/releases/0.2.0.md`。

## CLI 覆盖

这些 flags 优先于所有配置层：

- `--permission-mode <plan|ask|auto>`
- `--max-steps <n>`
- `--model <profile>`

见 `cli.md`。

## 权限与审批规则

权限模式：

- `plan`：仅只读工具。
- `ask`：状态变更调用需审批。
- `auto`：状态变更调用在 run checkpoint 后运行。

Workspace 审批规则持久化在 `.mini-agent/permissions.json`：

```json
{
  "version": 1,
  "rules": [
    { "match": "path", "value": "src/generated.ts" },
    { "match": "command", "value": "pnpm test" },
    { "match": "tool", "value": "shell" }
  ]
}
```

- `path` 匹配一个精确的 workspace 相对文件路径。
- `command` 匹配一个精确的 trim 后命令字符串。
- `tool` 匹配对某工具的所有调用。

匹配规则跳过 approval prompt。`session` scope 规则仅在内存；`workspace` scope 重写该文件。规则文件格式错误时忽略并 warning，不使 run 失败。

## Agent 状态与磁盘布局

所有生成状态位于 workspace 的 `.mini-agent/`：

| 路径                                                               | 内容                                                     |
| ------------------------------------------------------------------ | -------------------------------------------------------- |
| `sessions/<timestamp>-<id>.jsonl`                                  | Session records                                          |
| `checkpoints/<checkpoint-id>/`                                     | 文件快照与 manifests                                     |
| `permissions.json`                                                 | Workspace approval rules                                 |
| `run.lock`                                                         | 活跃 Run 标记                                            |
| `subagents/<session-id>/<tool-call-id>.jsonl`                      | 每次 delegation transcript                               |
| `subagents/<session-id>/<plan-id>/<node-id>/attempt-<n>.jsonl`     | Graph 节点 transcripts                                   |
| `worktrees/<plan-id>/node-<node-id>/attempt-<n>/`                  | 隔离 implementer worktrees                               |
| `delegation/<plan-id>/baseline.json`                               | Graph baseline manifest（`0600`）                        |
| `delegation/<plan-id>/node-<node-id>/attempt-<n>/transcript.jsonl` | 归档节点 transcripts                                     |
| `delegation/<plan-id>/transcript-index.json`                       | 派生 Transcript index artifact（`0600`，目录 `0700`）    |
| `delegation/<plan-id>/node-<node-id>/attempt-<n>/apply-<m>/`       | Apply patch/manifest/log/conflict artifacts（`0600`）    |
| `delegation/<plan-id>/rollback/<rollback-id>/`                     | Rollback manifest/reverse patches/log/conflict（`0600`） |
| `tool-output/<session-id>/<tool-call-id>.*.log`                    | 完整 shell 输出                                          |
| `repo-map.json`                                                    | 缓存 repo map                                            |

这些文件是 agent state，不是源码内容；从 checkpoint snapshots 与 repo map 排除。Transcript index artifact 是派生便利副本；持久 session records 仍为权威。

## Secrets

- 模型 API keys 只接受环境变量。
- shell 工具从子进程移除名称疑似 secret 的环境变量（`KEY`、`TOKEN`、`SECRET`、`PASSWORD`、`CREDENTIAL`）。
- 已知 secret 值从 shell 输出脱敏。
- 配置文件不得包含凭据。

这是 secret containment，不保证有决心的命令无法读取 secret。见 `ADR-0008`。
