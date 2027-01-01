# 架构

本指南说明 mini-agent 的组装方式、一次 Run 做什么，以及在哪里修改。持久决策见 [`docs/adr/`](adr/)；领域术语见 [`GLOSSARY.md`](../GLOSSARY.md)。

## 仓库地图

```
apps/cli                 mini-agent：参数解析、TUI、运行时组装、Run 记录
packages/core            代理循环、执行上下文、工具契约、权限、
                         会话、压缩、检查点、委托、子代理
packages/providers       提供者适配器、配置/凭据、执行管道、模型网关、FakeProvider
packages/tools           内置工具与工作区路径监狱
evals                    私有夹具评估套件；不属于产品构建
```

依赖方向：`apps/cli → packages/tools, packages/providers → packages/core`。`packages/core` 不依赖线格式或具体工具。

CLI 分发为单个自包含 tarball：`@mini-agent/*` 在构建时内联，提示文件复制到 bundle 旁。内部包仍是独立源码模块，不是独立发布工件。见 [ADR-0014](adr/0014-m5-distribution-eval-and-release.md)。

## 一次 Run

一次 Run 从提示开始，到终止结果结束。`packages/core/src/loop.ts` 中的 `runAgent` 是集成接缝。

1. **组装运行时**（`apps/cli/src/runtime.ts`）：加载配置，解析编排器配置档和 API key，构建提供者，加载审批规则，创建检查点管理器，创建或恢复 Session。
2. **启动 Run 记录**：CLI Run 接口写入 `run_start`，并拥有之后所有会话写入。
3. **构建上下文**：根据项目指令和权限模式组合系统提示，追加提示。
4. **步骤循环**（最多 `maxSteps`）：
   - 上下文预算耗尽时先压缩。
   - 要求提供者流式返回一个响应。
   - 收集文本和工具调用；每个调用与恰好一个结果配对。
   - 对每个调用：解析参数、评估权限、准备状态变更调用、必要时请求审批、创建共享检查点、执行预备调用、追加工具结果。工具失败变为 `is_error` 结果，不崩溃。
   - 独立只读调用并发，状态变更调用串行。
5. **终止**于无工具调用（`completed`）、步骤上限（`max_steps`）、取消、预算耗尽或不可恢复错误。
6. **完成 Run 记录**：CLI Run 接口写入 `run_end`，等待一次刷新，返回最终消息、用量和系统提示。

重试包裹提供者调用：429、5xx、超时以指数退避加抖动重试，遵守 `Retry-After`，默认最多三次。

### 预备的状态变更调用

状态变更工具（`write_file`、`edit_file`、`shell`）暴露 `prepare(args, context)`，返回审批预览和绑定到该预览状态的执行器。循环准备一次，将预览展示给审批规则和用户，创建检查点，然后调用执行器。`edit_file` 在准备后文件变化时拒绝；可写工具在执行时重新限制路径。只读或控制工具暴露 `execute`；工具不能同时声明两者。见 [ADR-0013](adr/0013-m4-architecture-deepening.md)。

## 上下文与压缩

- `packages/core/src/compaction.ts` 拥有上下文预算，默认在 `contextWindow` 的 80% 处压缩（未指定时 128k）。
- `compact` 角色生成结构化摘要：目标、已定决策、相关文件、待办、错误。
- 压缩后保留系统提示、摘要和最后六条消息，从不拆分工具调用与结果。
- 摘要失败中止 Run，不静默截断上下文。
- `compaction` 事件携带摘要、覆盖计数和保留消息；恢复从该事件重建压缩上下文。

## 会话与恢复

- 一个 Session 是 `.mini-agent/sessions/` 下的一个 JSONL 文件：一个 `session_start`，每次 Run 一个 `run_start`/`run_end` 对，与消息、用量、审批、待办、检查点、压缩记录交错。
- `SessionStore` 只追加。一个读取器扫描一次，产生头部、记录、警告、用量、压缩上下文和不匹配数据；列表、恢复、id 解析都组合它。
- `--resume` 验证工作区、模型和配置档，不匹配时拒绝，除非 `--force`。
- 畸形记录变为警告，不改变列表或 id 解析行为。

## 委托

编排器通过 `task` 委托，通过 `task_plan` 运行计划。Core 从不导入工具。

### 子代理委托（`task`）

- `packages/tools/src/delegation.ts` 拥有单次委托：预算核算、取消、调度、缺失 `submit_result` 提醒、转录和结果信封；`task.ts` 只是模式与结果适配器。
- 内置类型：`explore`、`reviewer`、`planner` 只读；`implementer` 可写并运行命令。
- 只读子代理并发（最多 3）；实现者等待活跃只读委托，并阻止新只读直到完成。
- 子 Run 接收派生的 `RunExecutionContext`；每次运行的值（信号、工具、系统提示、回调、审批归属）保留在其旁。
- 每次委托在 `.mini-agent/subagents/<session-id>/<tool-call-id>.jsonl` 写转录；父 Session 只记录 `task` 调用及结果。
- 嵌套深度为 1：子代理不能进一步委托。

### 计划图（`task_plan`）

`packages/core/src/delegation/` 拥有协议、计划 id、一次性验证、图状态、准入调度器、令牌账本、并发引擎、基线捕获与工作树隔离、有界结果、持久记录与故障关闭记录器、容错重建、种子恢复引擎、实现者预检、补丁/应用原语与证据、应用恢复、终态回滚、依赖摘要、图报告、转录索引和图事件投影。`packages/tools/src/task-plan.ts` 适配工具：控制检查、Run 的单图租约、预检/基线捕获，以及包装子代理执行的执行器。

关键约束：

- **并发与准入**：每 Run 一图。最多三个只读节点并发；实现者单独运行，等待进行中只读，阻止新只读。准入按计划顺序不超越；同轮完成按计划顺序提交。每个节点在 `running` 前获取 Run 共享委托门租约，`task` 与 `task_plan` 共享容量。失败节点阻塞依赖项，独立分支继续。
- **预算**：每节点针对 `delegation.graphMaxTokens` 预留完整额度，并须在 `delegation.graphTimeoutMs`（或 `MINI_AGENT_DELEGATION_GRAPH_*`）前容纳完整节点超时。无法资助的节点不启动，报告 `budget_exceeded`、`graph_budget_exceeded` 和耗尽维度。Run 中止停止准入，排空进行中节点并保留部分用量与转录，取消未启动节点，保留已完成工作。
- **持久记录**：引擎通过故障关闭记录器写生命周期事件（`plan_started`、`node_ready`、`node_started`、`node_finished`、`graph_resumed`、`cancel_requested`、`graph_finished`）；验证/预检拒绝只写 `plan_rejected`。每次追加等待；追加失败停止准入、取消进行中子代、不再追加，报告 `session_not_durable` 且无 `graph_finished`。节点完成保留有界信封供重建。
- **重建**：`scanDelegationRecords` 与 `reconstructGraph` 仅从记录推导状态。`interrupted` 是推导的，从非实时；撕裂尾部可恢复，缺口、冲突重复、矛盾终态、非法顺序、不支持版本故障关闭。提示、转录、信封不决定状态；无委托记录的旧会话重建为 `none`，无新警告。
- **离线命令**：`graph show`/`graph list` 离线无锁，仅将活跃 Run 锁报告为提示。`graph resume` 重新验证计划，整次尝试持有并验证 Run 锁，延续 `graphSeq`/`graphAttempt`，保留终态节点，累积先前令牌用量并重置截止时间与节点额度，只向同一会话追加图记录。锁丢失取消进行中子代，不写 `graph_finished`，暴露 `run_lock_lost`。
- **工作树隔离**：实现者要求工作树隔离。git 顶层工作区预检捕获脏/未跟踪基线（排除代理状态、类秘密、忽略、超大路径），捕获不支持或不完整时以 `isolation_unavailable` 和具体原因拒绝整个计划。每次实现者尝试获得引擎提供的工作树，来自新节点基线；文件工具、仓库地图、shell cwd、子提示、实时转录、惰性节点检查点针对工作树解析，父会话记录保持父作用域。工作树子代不继承父审批规则：`ask` 要求每个状态变更调用获得显式计划/节点归属审批，`auto` 使用节点检查点。转录归档到 `.mini-agent/delegation/<planId>/node-<nodeId>/attempt-<n>/` 后再清理；仅已完成且未变化的已归档工作树移除，脏/失败/取消/超预算/中断工作树连同证据保留。非 git 工作区拒绝实现者，除非配置选择串行非隔离；`task` 实现者留在父工作区。
- **有序应用**：完成的工作树进入有序应用。应用为 `pending` 时，引擎生成并验证结果补丁，执行压缩字节/文件上限，跳过空差异，运行首次漂移检查，在 `ask` 请求逐节点审批，在 `auto` 为每次图尝试获取一个完整父安全检查点（不完整为冲突；`ask` 视为建议性）。应用审批用 `kind: "apply"` 预览和计划/节点/应用归属，不读写审批规则，审批者会话/工作区作用域视为 `once`；拒绝记录 `skipped` 并阻塞依赖项。通过门禁后分配单调 `applySequence`，写 `apply_started`/`apply_prepared`，在私有临时索引运行缓存的三方合并，保留前/后树引用，写不可变 `change.patch`、清单和日志工件（`0600`），仅物化不同路径，验证后指纹。冲突保留工作树、补丁、清单、日志、转录和 `conflictRef`；`applied` 和 `skipped(empty_patch)` 仅在证据归档后移除工作树。依赖项等待成功应用；取消跳过待处理应用，但让运行中应用完成。
- **应用恢复**：`apply_recovered` 与恢复针对父指纹解决中断应用：后指纹成为恢复的 `applied` 且不重应用；前指纹成为恢复的 `pending`，以验证过的存储补丁和新 `applyId` 重试为 `applyAttempt + 1`；歧义父状态仅通过所有者感知活锁检查恢复记录的完整安全检查点，按序重放已应用补丁并重试，或在证据或恢复/重放缺失时记录 `apply_interrupted` 冲突。
- **回滚**：`graph rollback <planId> --session <ref> [--from <nodeId>]` 是对终态图的离线持锁审计操作。按反向 `applySequence`（或 `--from` 起的尾段）回滚活跃已应用节点，执行后指纹检查、验证过的反向补丁/先暂存后落地、前指纹后检查；反向冲突向前重放已反向步骤，尽可能恢复回滚前状态，或保留状态与证据。终态后 `apply_rollback_finished` 记录在 `graph_finished` 后追加，连续 `graphSeq`、不变 `graphAttempt`，不改变图/应用状态，由重建和 `graph show` 暴露。回滚不需要应用审批或回滚检查点。
- **GC 与加固**：`mini-agent graph gc` 提供试运行清单和针对终态计划受管归档与计划作用域私有引用的持 Run 锁 `--apply`；保留工作树仅在 `--include-worktrees` 时移除；未记录孤儿仅警告；`graph rollback` 以 `rollback_evidence_missing`/`rollback_evidence_mismatch` 故障关闭。
- **可观测性**：依赖子提示按计划顺序追加直接依赖的有界不可信依赖摘要；`GraphResult.summary` 保持确定性，诊断图报告从实时或重建事实推导；转录索引从记录推导，仅在持久 `graph_finished` 后原子写为每计划私有工件；统一提交序列为每个已提交生命周期记录发出一个公共事件；stream-json 原样发出图事件，外层 Run `result` 不变；TUI 增加事件驱动冻结图面板、中断横幅、`Ctrl+G` 和 `/graph list|show|resume`。

剩余限制：每 Run 一图，无自动冲突解决，`task` 或非 git `serial-unisolated` 实现者无应用或逐节点回滚，尚无自动工件保留/GC、实时图证据、性能限制或完整安全审查。失败注入、崩溃/重启、安全和性能套件位于测试树；见 [delegation-evaluation.md](design/delegation-evaluation.md) 和 [delegation-threat-model.md](design/delegation-threat-model.md)。

## 权限、检查点与工作区

- `plan` 允许只读工具；`ask` 要求状态变更调用审批；`auto` 在检查点后允许。
- 审批作用域：一次、会话、工作区持久、拒绝。工作区规则匹配一个精确路径、一个精确命令或一个工具，持久化在 `.mini-agent/permissions.json`。
- 检查点管理器在第一个状态变更调用前拍摄一个运行级文件快照；编排器和每个被委托子代理共享。恢复将工作区返回到快照，先拍摄安全检查点，运行锁活跃时拒绝。
- 检查点快照与仓库地图共享一个工作区遍历器（忽略、符号链接、上限、中止策略）；符号链接跳过。
- 每个文件路径经 realpath 规范化，必须留在工作区内。这是路径监狱，不是 OS 沙箱。
- Shell 输出有上限，秘密值脱敏，子进程获得过滤环境。

## 提供者边界

`LLMProvider.stream(request)` 是核心唯一模型入口，产出规范化事件：文本增量、工具调用增量与结束、用量、完成。`packages/providers` 拥有适配器（OpenAI 兼容方言、Anthropic Messages、OpenAI Responses、Google Gemini 与自定义适配器）、配置/凭据解析、共享执行管道和模型网关。模型网关按顶层 Run 创建 `GatewayRun`：角色候选链确定性过滤、pin/回退、预算账本与尝试轨迹；运行时为 one-shot、交互 prompt、独立 `/compact` 与 graph resume 各创建一次作用域。会话/恢复校验确定性的基线身份。自定义适配器使用公共 `defineProviderAdapter` 与显式注册表注入。`FakeProvider` 为测试和评估脚本化轮次。详见 [provider-gateway.md](design/provider-gateway.md) 与 [provider-stage-8.md](design/provider-stage-8.md)。

提示是 `packages/core/prompts/` 下的版本化 Markdown，通过 `loadPrompt` 加载，从不作为散落字符串字面量。

## 评估架构

`evals/` 是私有工作区包：

- 夹具加载器将固定夹具仓库复制到临时工作区，之后移除。
- 场景注册表默认运行离线场景，仅显式 `--live` 时运行实时场景。
- 断言语义化：事件顺序、工具调用序列、文件内容、权限结果、会话记录、委托信封。
- 黄金期望仅覆盖稳定结构；时间戳、id、工作区路径比较前剥离。
- 多数离线场景驱动 `runAgent` 或 CLI Run 接口；配置和会话格式场景直接检验 `loadConfig` 和 Session 读取器。已安装二进制通过安装打包产物并针对本地模拟提供者运行来检验。
- 离线委托场景覆盖图依赖顺序与记录、并发与预算、工作树隔离与归档、审批门控应用、通过重建恢复、可观测性和限制。离线网关场景覆盖候选过滤/回退/轨迹与预算/会话/stream-json。实时 `live-graph` 手动针对真实提供者运行固定四节点图；`pnpm test:crash` 检验已构建 CLI 崩溃/重启。见 [ADR-0014](adr/0014-m5-distribution-eval-and-release.md)。

离线套件确定性且从不重试。实时场景仅 `--live` 运行，手动，不是 CI 门禁。

## 扩展点

### 添加工具

1. 在 `packages/tools/src/` 创建工具。
2. 选择执行形态：`readOnly: true` 配 `execute`，或 `readOnly: false` 配 `prepare`。
3. 执行函数内重新限制每个路径；普通失败返回工具结果而非抛出错误。
4. 导出并在 `createBuiltinTools` 或子代理工具集中注册。
5. 通过 `runAgent` 或工具公共接口添加结果测试。

### 添加提供者

1. 使用 `defineProviderAdapter` 声明适配器，将线格式规范化为提供者事件。
2. HTTP、重试、认证保留在适配器/共享执行管道内；网关负责路由、回退、预算与轨迹。
3. 适配器加入 `packages/providers` 注册表，从 `ModelProfile` 选择；自定义适配器可经显式注册表注入，无需全局可变状态。
4. 用本地模拟服务器测试；绝不在 CI 调用真实提供者。契约见 [provider-gateway.md](design/provider-gateway.md)。

### 添加子代理类型

1. 在 `packages/core/prompts/` 添加提示。
2. 类型加入子代理注册表，附带工具集和只读标志。
3. 委托机制保留在 `packages/tools/src/delegation.ts`；类型只固定提示和工具集。
4. 通过 `task` 工具覆盖该类型。

### 添加斜杠命令

1. 用法和描述加入 `apps/cli/src/slash.ts`。
2. 效果在 `apps/cli/src/interactive-session.ts` 实现，不在 TUI 视图。
3. 更新 `docs/cli.md` 和斜杠命令测试。

## 从哪里开始阅读

- `packages/core/src/loop.ts` — 循环与预备调用生命周期
- `packages/core/src/execution-context.ts` — Run 与子代共享的内容
- `packages/core/src/session.ts`、`session-reader.ts` — 持久化与恢复
- `packages/core/src/compaction.ts` — 上下文预算
- `packages/tools/src/delegation.ts` — 子代理执行
- `packages/core/src/delegation/` — 协议、验证、图引擎、记录/记录器、重建、恢复、应用/恢复、回滚、GC、依赖摘要、报告、转录索引、图事件
- `packages/core/src/run-lock.ts` — 工作区 Run 锁所有权与验证
- `packages/tools/src/task-plan.ts` — `task_plan` 工具适配器
- `apps/cli/src/graph-command.ts`、`graph-gc-command.ts`、`graph-gc-text.ts` — `graph list`/`show`、`resume`、`rollback`、`gc`
- `apps/cli/src/graph-event-text.ts`、`graph-report-text.ts`、`transcript-index-text.ts` — 生命周期、报告、索引文本渲染
- `apps/cli/src/graph-show-text.ts` — 共享 graph show/resume/result 文本渲染
- `apps/cli/src/graph-resume-core.ts` — 共享 CLI/TUI 恢复核心
- `apps/cli/src/graph-panel.tsx` — 图事件 reducer、TUI 面板、中断横幅
- `packages/providers/src/gateway/model-gateway.ts` — `ModelGateway`、`GatewayRun`、候选过滤/回退/pin/轨迹
- `packages/providers/src/gateway/budget.ts` — 运行预算账本与成本核算
- `packages/providers/src/gateway/candidates.ts`、`errors.ts`、`request.ts` — 候选过滤、聚合错误、候选请求塑形
- `packages/core/src/attempt-trace.ts` — 尝试轨迹契约、边界与序列化
- `apps/cli/src/provider-embed.ts`、`provider-batch.ts`、`provider-cli-files.ts` — 嵌入/批处理 CLI 与安全下载
- `apps/cli/src/runtime.ts` — 运行时组装与 Run 记录
- `apps/cli/src/interactive-session.ts` — TUI 命令、`/graph` 命令、会话状态

## ADR 索引

| ADR                                                                                     | 决定                                         |
| --------------------------------------------------------------------------------------- | -------------------------------------------- |
| [0001](adr/0001-from-scratch-agent-loop.md)                                             | 从零构建代理循环                             |
| [0002](adr/0002-openai-chat-completions-wire-format.md)                                 | OpenAI Chat Completions 为 v1 线格式         |
| [0003](adr/0003-monorepo-layout.md)                                                     | 四包 monorepo                                |
| [0004](adr/0004-subagent-execution-model.md)                                            | 编排器加类型化子代理                         |
| [0005](adr/0005-permissions-and-checkpoints.md)                                         | 权限模式与检查点                             |
| [0006](adr/0006-run-level-file-snapshots.md)                                            | 一个运行级文件快照                           |
| [0007](adr/0007-approval-rules.md)                                                      | 审批作用域与匹配规则                         |
| [0008](adr/0008-secret-containment.md)                                                  | 过滤环境与输出脱敏                           |
| [0009](adr/0009-approval-and-todo-events.md)                                            | 审批与待办事件                               |
| [0010](adr/0010-checkpoints-and-run-locks.md)                                           | 检查点与运行锁                               |
| [0011](adr/0011-subagent-task-contract.md)                                              | task 工具与结果契约                          |
| [0012](adr/0012-session-continuity-compaction-resume.md)                                | 会话连续性、压缩、恢复                       |
| [0013](adr/0013-m4-architecture-deepening.md)                                           | 预备工具与 M4 模块边界                       |
| [0014](adr/0014-m5-distribution-eval-and-release.md)                                    | 分发、评估门禁、0.1 发布                     |
| [0015](adr/0015-delegation-engine.md)                                                   | v0.2.0 委托引擎                              |
| [0016](adr/0016-delegation-protocol-bounds.md)                                          | 有界委托拒绝、v1 字段名                      |
| [0017](adr/0017-concurrent-admission-and-graph-budgets.md)                              | 并发准入与图预算                             |
| [0018](adr/0018-durable-graph-records-and-resume.md)                                    | 持久图记录、重建、恢复                       |
| [0019](adr/0019-worktree-isolation-boundary.md)                                         | 工作树隔离执行边界                           |
| [0020](adr/0020-apply-and-rollback-boundary.md)                                         | 有序应用、冲突与回滚边界                     |
| [0021](adr/0021-graph-observability-boundary.md)                                        | 图可观测性与报告/索引边界                    |
| [0022](adr/0022-graph-retention-and-hardening-boundary.md)                              | 图保留、GC 与加固边界                        |
| [0023](adr/0023-provider-gateway-boundary.md)                                           | 提供者网关边界                               |
| [0024](adr/0024-provider-contract-and-persistence.md)                                   | 提供者契约与增量持久化                       |
| [0025](adr/0025-provider-execution-pipeline.md)                                         | 共享执行管道与重试归属                       |
| [0026](adr/0026-openai-compatible-dialects-and-provider-operations.md)                  | OpenAI 兼容方言与提供者操作                  |
| [0027](adr/0027-anthropic-messages-adapter-and-provider-contract-extensions.md)         | Anthropic Messages 适配器与契约扩展          |
| [0028](adr/0028-openai-responses-adapter-and-stateless-reasoning-replay.md)             | OpenAI Responses 适配器与无状态推理回放      |
| [0029](adr/0029-google-gemini-adapter-and-api-version-profiles.md)                      | Google Gemini 适配器与 API 版本配置          |
| [0030](adr/0030-model-gateway-routing-budget-attempt-traces-and-safe-batch-download.md) | 模型网关路由、预算、尝试轨迹与安全批处理下载 |
