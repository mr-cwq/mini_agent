# mini-agent CLI 参考

## 命令

- `mini-agent [options]`
- `mini-agent restore <checkpoint-id> [--dry-run] [--force]`
- `mini-agent graph list [--session <ref>] [--output-format text|json]`
- `mini-agent graph show <plan-id> --session <ref> [--output-format text|json]`
- `mini-agent graph resume <plan-id> --session <ref> [--cancel] [--force] [--output-format text|json|stream-json]`
- `mini-agent graph rollback <plan-id> --session <ref> [--from <node-id>] [--output-format text|json]`
- `mini-agent graph gc [--session <ref>] [--plan <plan-id>] [--older-than <days>] [--apply] [--include-worktrees] [--output-format text|json]`
- `mini-agent provider list [--output-format text|json]`
- `mini-agent provider check [target] [--capability <path>...] [--live] [--output-format text|json]`
- `mini-agent provider models [connection] [--live] [--output-format text|json]`
- `mini-agent provider migrate [--scope project|global] [--write] [--output-format text|json]`
- `mini-agent provider auth set|delete|status <connection> [--output-format text|json]`

`--live` 显式运行实况手动探测；离线命令不联网。`openai-compatible`、`anthropic`、`openai-responses` 与 `google-gemini` 连接共用同一组命令与退出码；`provider list` 离线展示能力，实况 `provider check --live` / `provider models --live` 仅执行配置/凭据检查与模型 listing 探测（不发送聊天/工具/批处理请求），凭据缺失时跳过且零网络请求。详见 [provider-stage-4.md](./design/provider-stage-4.md)、[provider-stage-5.md](./design/provider-stage-5.md)、[provider-stage-6.md](./design/provider-stage-6.md)、[provider-stage-7.md](./design/provider-stage-7.md) 与 [provider-conformance.md](./design/provider-conformance.md)。

无 `-p/--print` 时启动交互 TUI；要求 stdin 和 stdout 均为 TTY，否则退出码 2 并提示使用 `-p`。使用 `-p` 时无头运行、流式输出，Run 到达终态后退出。

## 选项

| 选项                       | 默认                   | 含义                                             |
| -------------------------- | ---------------------- | ------------------------------------------------ |
| `-p, --print <prompt>`     | 无                     | 非交互运行一个 prompt                            |
| `--permission-mode <mode>` | config，否则 `plan`    | `plan`/`ask`/`auto`                              |
| `--model <profile>`        | orchestrator role      | 为 orchestrator 选择模型 profile                 |
| `--output-format <format>` | `text`                 | `text`/`json`/`stream-json`                      |
| `--session-dir <dir>`      | `.mini-agent/sessions` | 会话转录目录                                     |
| `--no-session`             | 启用会话               | 本进程禁用会话持久化                             |
| `--resume <session>`       | 无                     | 按完整 id、唯一 id 前缀或 `.jsonl` 路径恢复      |
| `--force`                  | 关                     | 忽略 workspace/model profile 不匹配；仅配合 `-p` |
| `--max-steps <n>`          | config，否则 `50`      | 最大模型步数                                     |
| `-V, --version`            |                        | 版本                                             |
| `-h, --help`               |                        | 帮助                                             |

`--force` 必须同时有 `--resume` 和 `--print`；交互式 resume 遇到不匹配会拒绝而非覆盖。

## 权限模式

| 模式   | 只读工具 | 状态变更工具         |
| ------ | -------- | -------------------- |
| `plan` | 允许     | 以工具错误拒绝       |
| `ask`  | 允许     | 需要批准             |
| `auto` | 允许     | Run 检查点创建后允许 |

无 TTY 的 headless：`ask` 无审批者，状态变更调用被拒；`auto` 在检查点后运行；`plan` 始终拒绝。`-p` 在 TTY 中审批提示输出到 stderr：`[o] once [s] session [w] workspace [d] deny (default: deny):`

## 委托计划

- orchestrator 可调用 `task_plan`，最多 8 个子代理节点。节点含 kebab-case id、type、prompt、`dependsOn`；依赖完成后才启动。Graph 结果按计划顺序报告每个节点状态、usage、耗时、转录路径、错误、有界结果，并给出确定性 summary。
- 被接受的计划即使 graph 为 `partial`/`failed` 也返回 `isError: false`；拒绝或参数格式错误才是工具错误。
- 独立只读节点可并发，每个 Run 最多 3 个。implementer 等待在途只读节点，单独运行并阻塞新只读启动；准入按计划顺序，后节点不能越过同类更早 ready 节点。`task` 与 `task_plan` 共享容量门。同 turn 完成按计划顺序提交；节点耗时不含门队列等待。
- 每个 graph 有 token 预算和准入窗口。节点必须按 `subagents.maxTokens` 预留全额，并满足 `delegation.graphMaxTokens`；且完整 `subagents.timeoutMs` 仍能放入 `delegation.graphTimeoutMs`。配置或环境变量 `MINI_AGENT_DELEGATION_GRAPH_MAX_TOKENS`、`MINI_AGENT_DELEGATION_GRAPH_TIMEOUT_MS`。无法资助的节点不启动，报 `budget_exceeded`，含 `graph_budget_exceeded` 与 `details.dimension` 为 `tokens` 或 `time`；已准入节点完成，无阻塞级联。
- 取消 Run 停止准入，排空在途节点并保留部分 usage/转录，取消未启动节点，保留已完成工作。计划本身不能通过工具修改或取消。
- 计划/节点记录通过 fail-closed 的 per-plan recorder 追加到 session JSONL：`plan_started`、`plan_rejected`、`node_ready`、`node_started`、`node_finished`、`graph_resumed`、`cancel_requested`、`graph_finished`。每次追加 await；持久取消意图先于清理；追加失败则停止准入、取消在途子节点、不再追加、暴露 `session_not_durable` 且无 `graph_finished`。节点转录位于 `.mini-agent/subagents/<session-id>/<plan-id>/<node-id>/attempt-<n>.jsonl`。父中止且 recorder 持久时先写 `cancel_requested` 再清理；`graph resume --cancel` 只用 `graph_resumed(resumeAction:"cancel")`。
- 含 implementer 的计划需要 worktree 隔离。git 顶层 workspace 中 preflight 捕获 graph baseline；每个 implementer attempt 在 `.mini-agent/worktrees/<plan-id>/node-<node-id>/attempt-<n>/` 独立 worktree 运行；文件工具、shell cwd、repo map、prompt、转录、节点检查点均解析到该处。脏的 completed/failed/cancelled/budget-exceeded/interrupted worktree 保留供审查；仅 completed 且无变更且转录已归档的 worktree 删除。记录和 Graph 结果含有限 worktree 证据；转录归档到 `.mini-agent/delegation/<plan-id>/node-<node-id>/attempt-<n>/transcript.jsonl`。
- baseline/worktree 失败在节点启动前拒绝计划：`isolation_unavailable` + 具体 `details.reason`，如 `non_git_workspace`、`git_subdirectory`、`baseline_unborn`、`baseline_incomplete`、`baseline_unsupported`、`worktree_unavailable`、`worktree_path_too_long`。非 git 默认拒绝 implementer，可用 `delegation.nonGitImplementers: "serial-unisolated"` 或 `MINI_AGENT_DELEGATION_NON_GIT_IMPLEMENTERS` 选择串行无隔离；`task` implementer 留在父 workspace。
- 已完成 implementer worktree 通过引擎有序 apply 落地。补丁生成/校验、压缩大小/文件上限、空补丁检测、首次 drift 检查、`ask` apply 批准、`auto` 安全检查点在 apply 为 `pending` 时进行。apply 批准使用专用 `kind:"apply"` 预览（补丁指针、变更文件、插入/删除、警告、baseline 指纹），归因到 `planId`、`nodeId`、`applyId`、`taskCallId`；不读写批准规则，审批者 session/workspace 范围计为 `once`。`auto` 每个 graph attempt 需要一个完整父安全检查点；`ask` 将不完整检查点视为警告。通过门后分配单调 `applySequence`，写 `apply_started`/`apply_prepared`，在私有临时 index 合并，仅物化有差异路径，验证 post-fingerprint。冲突保留 worktree、`change.patch`、manifest、log、transcript、`conflictRef`（存在则 `conflict.json`）并阻塞依赖节点；`applied` 和 `skipped(empty_patch)` 仅在证据归档后清理 worktree。
- `graph resume` 按父指纹解决中断 apply：post → 恢复为 `applied`，不重放；pre → 恢复 `pending`，用已校验存储补丁重试；歧义 → 完整时按 owner-aware 安全检查点恢复并有序补丁重放，否则 `apply_interrupted` 冲突。旧 Stage 4 会话将 apply 重建为 `not_applicable`。
- Stage 5 限制：每个 Run 一个 graph；无自动冲突解决；`task` 或非 git `serial-unisolated` implementer 无 apply/逐节点 rollback。apply/rollback 证据、私有 tree refs、保留 worktree、归档转录由显式 `graph gc` 保留策略管理。
- Stage 6 增加依赖摘要、Graph report 与 Transcript index、统一 graph 生命周期事件和 `graph_result`、stream-json/text 可观测性、TUI graph 面板、`/graph` 命令；无新配置键。
- Stage 7 增加显式 `graph gc` 保留、rollback 证据 fail-closed 检查、故障注入/崩溃重启套件、PERF 规模检查、`graph-security.*` 加固、跨平台验证、live `live-graph` 场景；无新配置键。

## Graph 历史与 resume

- `graph list` 与 `graph show <planId> --session <ref>` 离线从 session 记录重建 graph；无需 provider、凭据或 Run lock；仅支持 `text|json`。live Run lock 只作为 `liveRun` 提示，不改变状态。派生状态：`completed`、`partial`、`failed`、`cancelled`、`interrupted`、`rejected`、`unsupported`、`none`。无有效最终记录即 `interrupted`；损坏/冲突记录设 `resumable:false`，`reason` 为 `record_corrupt` 或 `record_conflict`。尾部撕裂/畸形行仍可 resume；后续记录前有畸形记录则 sequence gap 并 fail closed。`recordVersion > 1` 为 `unsupported`。旧 session 无 delegation 记录时不变并重建为 `none`。
- `graph show` 还报告终态后的 `apply_rollback_finished` 审计事实（JSON 的 `rollbacks`，text 的 `Rollbacks:` 块），不改变 graph/apply 状态。派生诊断 Graph report 和 Transcript index：JSON 增加可选 `report`、`transcriptIndex`；text 渲染 Graph summary、report、rollbacks、transcript index。per-plan 的 `.mini-agent/delegation/<planId>/transcript-index.json` 仅在持久 `graph_finished` 后原子写为私有 `0600` 状态（目录 `0700`）；写失败仅警告，记录为准，缺失/过期 artifact 不改变重建状态。`GraphResult.summary` 确定性；Graph 结果内不嵌入 `report`。
- `graph resume <planId> --session <ref> [--cancel] [--force]`：加载当前 runtime，重新校验记录计划（当前配置必须允许记录的隔离模式；`plan` 权限下拒绝 implementer 计划；workspace/model 不匹配遵循 session `--resume` + `--force` 规则），整个 attempt 获取 workspace Run lock。新 attempt 记录追加到同一 session，不写 `run_start`/`run_end`、messages、usage，并打印结果。completed/failed/blocked/cancelled/budget-exceeded 节点保持终态且不重跑；interrupted 和从未启动节点用下一 node attempt 运行。记录的 budgets、permission mode、isolation mode 作为已接受计划契约；当前 runtime 提供 provider、model、节点 allowance、permission mode、approval rules、checkpoints。implementer 批准和检查点遵循当前 runtime 权限模式：headless `ask` 拒绝状态变更，`auto` 在状态变更工具调用时创建检查点。resume 本身不创建/恢复检查点；原 Run 检查点仍用于 apply 恢复。lock 在 attempt 前、每个节点准入前、等待子节点时、finalization 前验证；lock 丢失则取消在途子节点、不写 `graph_finished`、非零退出 `run_lock_lost`。
- 记录 graph 使用 worktree 模式且存在 pending/interrupted implementer 时，resume 在写 `graph_resumed` 或启动节点前重新校验 repository、worktree 能力、完整 baseline 捕获、baseline metadata 兼容性、下一 attempt 路径；校验捕获为每次 attempt 定义新节点 baseline，不替换 `plan_started`。每个 resumed implementer 在新 `attempt-<n+1>` worktree 运行；旧 `attempt-<n>` worktree 原地不动；旧 worktree 缺失则给 `graph_resumed` 记录和结果加警告。`--cancel`、持久 `cancel_requested`、或 resume 仅有终态 implementer 时跳过隔离校验。
- `--cancel` 或持久 `cancel_requested` 不启动节点，保留已启动 interrupted attempt，取消从未启动节点，最终化为 `cancelled`。拒绝非零退出，稳定码：`graph_not_resumable`、`record_schema_unsupported`、`graph_lock_held`、`isolation_unavailable`、`session_not_durable`、`run_lock_lost`、`session_mismatch`。`isolation_unavailable` 包含具体 baseline/worktree 原因及失败门 details。

## Graph rollback

- `graph rollback <planId> --session <ref> [--from <nodeId>] [--output-format text|json]` 离线重建终态 graph，整个 attempt 获取 workspace Run lock，按 `applySequence` 逆序回滚活跃 applied 节点，使用父 `postFingerprint` 检查、校验的 reverse patches、stage-then-land 物化、`preFingerprint` 后检查。
- 无 `--from` 目标为所有活跃 applied 节点；`--from` 目标为该有效 applied implementer 及其后所有活跃 apply（后缀）。
- 持久 `0600` manifest 和 artifacts 位于 `.mini-agent/delegation/<planId>/rollback/<rollbackId>/`（`reverse.patch`、`rollback-manifest.json`、`rollback.log`、可选 `conflict.json`）。
- 中断 manifest 下次 rollback 按父指纹对齐：已完成则审计并 finalize；初始指纹则丢弃 manifest；其他状态拒绝 `rollback_conflict`。reverse 冲突时正向重放已回滚步骤；成功恢复 rollback 前状态，失败保留当前状态和全部证据。
- session `apply_rollback_finished` 记录在 `graph_finished` 后追加，连续 `graphSeq`、不变 `graphAttempt`；不改变 graph/apply 状态（`applied` 保持）。rollback 不需要 apply 批准或额外安全检查点。
- 拒绝/冲突非零退出，稳定码：`graph_not_rollbackable`、`nothing_to_rollback`、`rollback_conflict`、`graph_lock_held`、`session_mismatch`、`run_lock_lost`。`graph_not_rollbackable` 带 `details.reason`，含 `rollback_evidence_missing`（私有 pre/post tree refs 被清除或从未存在）与 `rollback_evidence_mismatch`（保留 ref 被改动）。

## Graph GC 与保留

- `graph gc [--session <ref>] [--plan <planId>] [--older-than <days>] [--apply] [--include-worktrees] [--output-format text|json]` 是显式离线保留命令。默认 dry-run：扫描 workspace session 目录所有 session 文件（或仅 `--session`，但仍将其他 session 的记录计划分类为非 orphan），按 `--plan` 和/或 `--older-than <非负整数天>` 基于计划最后持久记录时间戳（含终态后 rollback 审计）选择，打印 eligible terminal graphs（`completed`、`partial`、`failed`、`cancelled`）及 managed archive files/bytes、Transcript index、plan-scoped private refs、保留 worktrees、rollback manifests/audit、totals、orphan warnings。
- interrupted、rejected、unsupported、corrupt、incomplete/ambiguous rollback 计划不合格；未记录 orphan 目录/refs 仅警告且永不删除。dry-run 不修改 sessions、artifacts、refs、worktrees，不获取 Run lock；live lock 仅提示。
- `--apply` 必须带 `--plan` 或 `--older-than`，获取 workspace Run lock，删除选中 eligible 计划的 `.mini-agent/delegation/<planId>/` 归档目录和 plan-scoped private refs `refs/mini-agent/delegation/<planId>/*`。保留 worktrees 默认保留，仅 `--include-worktrees` 删除 `.mini-agent/worktrees/<planId>/...` 下 identity-derived managed worktrees；使用安全 managed-path 检查、symlink/未知目录拒绝、Windows 清理重试、admin prune、空父目录清理。dry-run 报告可回收 worktrees 和脏状态警告；apply 输出 removed counts。
- 删除 best-effort、幂等、从不重写 session 记录；失败收集并非零退出（`graph_lock_held`、`run_lock_lost`、`gc_incomplete`）。purge 后 `graph rollback` 对受影响计划拒绝 `rollback_evidence_missing`。无自动/后台 GC、TUI GC 命令或新配置键。

## 输出格式

- `text`：assistant 文本到 stdout；工具、审批、todo、checkpoint、graph 生命周期（`[graph]`、`[node]`、`[apply]`）、完成摘要到 stderr；`graph_result` 打印最终 Graph report summary。最终 stderr 行报告 terminal reason、token usage、session id。示例：`mini-agent -p "Summarize src/loop.ts" --permission-mode plan`
- `json`：Run 后 stdout 为一个 JSON 对象：`{ "text": "...", "reason": "completed", "usage": { "inputTokens": 1200, "outputTokens": 300, "totalTokens": 1500 }, "sessionId": "…", "sessionPath": ".mini-agent/sessions/…jsonl" }`。错误为 `{ "error": "message" }`。
- `stream-json`：stdout 为 NDJSON，每个 agent event 一个对象，最后一条 `{ "type": "result", ... }`。事件类型含 `text_delta`、`tool_call_start`、`tool_call_end`、`tool_result`、`usage`、`todo_updated`、`checkpoint_created`、`approval_requested`、`approval_resolved`、`subagent_event`、`compaction`、`graph_started`、`graph_rejected`、`graph_resumed`、`graph_cancel_requested`、`node_ready`、`node_started`、`node_finished`、`apply_started`、`apply_prepared`、`apply_finished`、`apply_recovered`、`graph_finished`、`graph_result`、`error`、`done`。Graph 生命周期事件共享已提交记录的 `planId`、`graphAttempt`、`graphSeq`、`at`；`graph_result` 是无 `graphSeq` 的 payload 事件，携带 `result` 和 `report`。外层 `result` 不变。`graph resume --output-format stream-json` 输出相同 graph 事件流加 `graph_result`（无外层 Run `result` 行）。

## 退出码

| 码    | 含义                                     |
| ----- | ---------------------------------------- |
| `0`   | Run 完成                                 |
| `1`   | 配置、provider 或不可恢复执行错误        |
| `2`   | 达到 `max_steps`，或请求交互模式但无 TTY |
| `130` | 用户取消，或 restore 批准被拒绝          |

Provider CLI 独立退出码（`provider list/check/models/auth/migrate`）：`0` 成功；`2` 本地配置/能力/凭据失败；`3` 显式 `--live` 实况手动探测失败（本地失败优先）；`1` 内部错误。离线命令不发起网络请求；`provider check --live` 在凭据缺失时将实况手动探测项标为 `skip` 且不联网。

## Sessions 与 resume

- Session 默认是 `.mini-agent/sessions/` 下 JSONL；一个文件含一个 `session_start`，每个 Run 一对 `run_start`/`run_end`。
- 示例：`mini-agent -p "Continue the refactor" --resume 1a2b3c4d --permission-mode ask`；`mini-agent -p "Continue" --resume .mini-agent/sessions/2026-12-16T10-00-00.000Z-1a2b3c4d.jsonl`
- Resume 校验记录的 workspace root、model、profile；不匹配可读错误，除非 `--force`。`--force` 仍加载上下文并记录警告。
- `--no-session` 不读写 session；`--session-dir` 同时改变查找和写入位置。Session resume 不自动恢复 delegation graph；必须显式 `graph resume`。交互 `/resume` 列出最近 session 并加载到当前 session context。

## 交互 TUI

- 输入 prompt 回车提交；`Ctrl+C` 取消活跃 Run；在 `/graph resume` 中取消 graph 并拒绝打开的审批对话框；其他审批对话框拒绝请求。`Ctrl+D` 退出。`Ctrl+G` 切换 graph 面板；审批对话框打开时忽略。
- 空闲时可用 `/help`、`/model`、`/permissions`、`/resume`、`/compact`、`/graph`。未知 slash 命令显示帮助而非作为 prompt 运行。
- 状态栏显示 active profile、permission mode、token usage、可选 cost、session id。审批对话框显示已准备文件预览或命令，默认 deny：`a` once、`s` session、`p` workspace、`d`/`Esc` deny。
- `/help` 帮助；`/model` 列 profiles，`/model <name>` 切换 orchestrator profile；`/permissions` 显示模式，`/permissions <mode>` 切换；`/resume` 列最近 session，`/resume <id|path>` 加载；`/compact` 立即压缩当前 session context；`/graph` 显示 graph 帮助，支持 `list`、`show <planId>`、`resume <planId> [--cancel]`。
- 命令仅空闲运行；`/model`、`/permissions` 影响后续 Run，roles 固定；`/compact` 在 session 记录 `compaction` 事件。
- Graph 面板位于输入上方、转录和 todos 下方；header 显示短 plan id、attempt、status、基于事件时间戳的 live elapsed、tokens/budget、counts。计划顺序行显示依赖标记、节点类型、状态、apply badge、耗时、tokens、reason/error code、截断转录指针。在 `graph_result` 冻结并显示 Graph report summary。TUI 启动及 runs/resumes 后，活跃 session 中 interrupted graph 若可 resume 显示 `/graph resume <planId>` banner；不可 resume 标记但无提示；扫描失败仅警告为系统行。
- `/graph list` 和 `/graph show <planId>` 只读活跃持久 session，不修改状态。`/graph resume <planId> [--cancel]` 在活跃 session 运行，持有 workspace Run lock，复用 CLI resume 校验、seed、apply、取消、错误码语义，审批走审批对话框，阻塞并发输入/命令，`Ctrl+C` 中止并取消 graph。TUI resume 无 `--session` 选择器、转录查看器或 TUI rollback。

## Restore

- Checkpoint ids 出现在 `[checkpoint] …` 输出和 session 记录中。示例：`mini-agent restore 1f3c9a2b --dry-run`、`mini-agent restore 1f3c9a2b`
- Restore 先预览 diff counts。无 `--force` 时需交互批准；非 TTY restore 无 `--force` 拒绝继续。Restore 先取安全检查点以便撤销。Run lock 活跃时拒绝 restore。Gitignored、疑似 secret、超大文件不恢复。
