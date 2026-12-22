# mini-agent 设计基线

> 压缩版，保留关键决策与约束；架构/协议变更仍需 ADR，细节以原文与 `docs/adr/` 为准。状态：2026-12-14 达成，2026-12-16 为 M5 扩展；M5 由 issue #40 及子 issue 跟踪。

## 1. 定位

- 生产级、长期维护的多 Agent 编码 Agent；CLI 优先，后续可选 Web/IDE。
- 从零实现 Agent loop 与编排，不使用 LangGraph/CrewAI/AutoGen。
- 私有仓库（2026-12-16 决定），MIT 许可，英文文档；不发布到任何公共 registry。
- 每个里程碑必须 CI 绿、可演示、有文档、有 changeset。
- 文档集：README、`docs/architecture.md`、`docs/configuration.md`、`docs/cli.md`、`CONTRIBUTING.md`；ADR 与 `GLOSSARY.md` 是决策和术语来源。

## 2. 技术栈与仓库形态

- Node `>=26` LTS、TypeScript strict、ESM、pnpm 12。
- Monorepo：
  - `apps/cli` → `mini-agent`
  - `packages/core` → `@mini-agent/core`：loop、context、permissions、tool registry、subagents、prompts
  - `packages/providers` → `@mini-agent/providers`：`LLMProvider` + adapters/provider gateway（v0.3.0 扩展；ADR-0023）+ fake provider
  - `packages/tools` → `@mini-agent/tools`：内置工具
- 工具链：TS typecheck、tsdown 构建、vitest 测试、Biome lint/format、zod 校验、Changesets 发布。
- Windows/Linux 为一等支持并在 CI 测试；macOS 尽力支持但不测试。Windows 无法验证 symlink/Unix mode 保证，相关测试跳过且边界需文档化。
- 分发：一个自包含 CLI tarball；内部 workspace 包构建期内联并移出运行时依赖；`commander`、`ink`、`react` 保留为普通运行时依赖。
- Trunk-based：保护 `main`（当前 `master`），短生命周期 `feat/*`，PR、squash merge、conventional commits。
- 架构/协议变更需 `docs/adr/` ADR；领域术语在 `GLOSSARY.md`。

## 3. 协议

- v1 wire format：OpenAI Chat Completions，支持 streaming 与 `tool_calls`；v0.3.0 经 ADR-0023 扩展为 provider gateway，增加 adapters 与 capabilities。
- 可配置 `baseURL`、API key env、model、extra headers；开发端点为 DeepSeek OpenAI-compatible API。
- 内部模型 provider-independent：`Message { role, parts }`，parts 为 text/tool call/tool result；v0.3.0 经 ADR-0023 增加 reasoning、multimodal、citations、opaque metadata。
- 归一化事件流：`text_delta`、`tool_call_*`、`tool_result`、`usage`、`approval_requested`、`approval_resolved`、`todo_updated`、`checkpoint_created`、`error`、`compaction`、`subagent_event`、`done`；v0.3.0 增加 reasoning/provider events。
- `LLMProvider.stream(request): AsyncIterable<ProviderEvent>` 是唯一模型入口。
- 终止条件：无 tool calls、`max_steps`（默认 50）、用户取消、预算耗尽、不可恢复 provider 错误。
- 重试：429/5xx/timeout 指数退避 + jitter，遵守 `Retry-After`；v0.3.0 将重试归属移至 provider execution pipeline（ADR-0023）；工具失败转为 `is_error` tool result，不崩溃 loop。
- Prompts 放在 `packages/core/prompts/` 的版本化 `.md` 文件，禁止散落字符串。

## 4. 工具

- Tool 只有一种执行形态：状态变更工具声明 `prepare(args, ctx)`，返回 approval preview 与绑定 prepared state 的 executor；只读/控制工具声明 `execute(args, ctx)`；二者不可同时声明。
- v1 工具：`read_file`、`write_file`、`edit_file`、`list_dir`/`glob`、`grep`（优先 ripgrep，内置 fallback）、`shell`、`todo_write`、`task`。
- 暂缓：`web_fetch`/`web_search`、`apply_patch`、LSP diagnostics、interactive commands。
- 同一 assistant message 中只读工具并发（最多 4）；写和 shell 串行。
- 超大输出截断；shell 输出每流最多落盘 10 MB，7 天或总量 100 MB 后清理，清理前脱敏已知 secret；模型收到 head、tail 和路径。
- Windows 上 `shell` 使用 Git Bash；工作目录 jailed，有 timeout/output cap，无 TTY。

## 5. 权限与安全

- 模式：`plan` 只读；`ask` 写/命令需审批；`auto` 自动但先 checkpoint。
- 审批范围：once、session、workspace-persistent、deny；规则匹配精确 workspace path（文件工具共享）、精确 command 或单个 tool；持久化到 `.mini-agent/permissions.json`。
- 非交互运行必须显式指定模式；默认 `plan`。
- 所有路径 realpath-normalized；逃逸 workspace（含 symlink escape）拒绝。
- 子进程使用过滤环境；已知 secret 从输出脱敏。
- 首次状态变更调用前做一次 run-level 文件快照 checkpoint，存于 `.mini-agent/checkpoints/`；遵守根 `.gitignore`，排除 secret-like 与超大文件；`auto` 无法完整快照时 fail closed。Restore 恢复整个 workspace，先取 safety checkpoint，不重写用户 git 历史。
- 灾难性命令 deny list 是纵深防御，不是 sandbox 声明。

## 6. 多 Agent 模型

- Orchestrator 通过 `task` 工具 spawn subagents；输入 `{ type, prompt }`；相关路径写入 prompt，预算来自配置而非模型。
- Subagent 使用 fresh context 和过滤后的工具集。Orchestrator 与每个 delegated child Run 共享一个 Run execution context，用于 provider/model 选择、预算、权限、审批、checkpoint、compaction、limits；per-run 值（signal、tools、session、system prompt、callbacks、approval attribution）另置。
- 内置类型：`explore`、`reviewer`、`planner` 只读；`implementer` 可写。
- 只读三类获得 `read_file`、`list_dir`、`glob`、`grep`、`repo_map`；`implementer` 另加 `write_file`、`edit_file`、`shell`。Subagent 不得使用 `todo_write` 或 `task`；todo 与 delegation 归 orchestrator。
- 只有只读 subagent 可并行；可写 subagent 串行。最大嵌套深度 1，并发 3。
- 每个 subagent 有 token/time 预算，默认 100k tokens、10 分钟，可配置；耗尽停止并返回部分结果，`status: budget_exceeded`。
- Delegation 结果 tagged：`completed`、`budget_exceeded`、`cancelled`、`error`；非 completed envelope 作为 tool error 携带 partial payload。
- Subagent 失败返回结构化错误给 orchestrator，由 orchestrator 决定继续方式。
- Subagent 继承 run 权限模式与审批规则；审批归属 subagent。
- Subagent 通过 `submit_result` 结束，schema：`{ summary, findings[], files_touched?, next_steps? }`；未调用则提醒一次，之后返回结构化错误。
- 取消经 AbortSignal 传播。每次 delegation 写独立 JSONL：`.mini-agent/subagents/<session-id>/<tool-call-id>.jsonl`；父 session 只记录 `task` 调用与结果。

## 7. 上下文与持久化

- 一个 session 可含多个 runs，共享 message history；新 prompt 延续旧消息。`runAgent` 接受 initial messages，TUI 与 `--resume` 共用路径。
- Token accounting 来自 provider usage，带 estimation fallback。
- 自动 compaction 在模型 context window 80% 触发（可配置；profile 未指定默认 128k），使用 `compact` role 生成结构化摘要（goal、settled decisions、relevant files、pending work、errors）。保留 system prompt、summary、最后 6 条消息；不得拆分 tool call 与其 result。
- 摘要失败中止 run，不静默截断 context。
- Compaction 记录 `compaction` 事件，含 summary、covered message count、kept messages；`--resume` 从该事件重建 compacted context，不重新摘要；原始消息仍在 JSONL。
- Run 返回最终 system prompt 与 messages，供 TUI 将 compaction summary 带入后续 run。
- Session 持久化为 `.mini-agent/sessions/` 下 JSONL；每文件一个 `session_start`，每 run 一对 `run_start`/`run_end`。`--resume <session-id|path>` 加载旧消息，校验 workspace 与 model profile，不匹配则拒绝，除非 `--force`。
- 一个 Session reader 负责 resume、listing、id resolution 的 JSONL 解码；每个候选文件只扫描一次；`SessionStore` 只追加。
- Checkpoint snapshots 与 repo map 共用 workspace walker，统一 ignore、symlink、cap、abort 策略；跳过 symlink 条目。
- 启动加载 `AGENTS.md` 与 `CLAUDE.md`。
- Repo map 是只读 `repo_map` 工具，不自动注入 prompt；懒扫描，缓存 `.mini-agent/repo-map.json`，返回文件树 + 顶层导出 TS/JS symbols（regex 近似），遵守 `.gitignore`，排除 `node_modules`、`dist`、`.mini-agent`，输出上限 2–4k tokens；system prompt 仅提及工具存在。
- 检索为 glob + grep + repo map；v1 无 vector store，learned memory 后续。

## 8. CLI 与配置

- Ink TUI + `-p/--print` headless + `--output-format text|json|stream-json`。
- CLI Run interface 负责 Run recording，暴露单一 flush point；TUI/headless 只传 view inputs：signal、approver、system、initial messages、event listener。
- Slash commands：`/help /model /permissions /compact /resume`；仅 idle 运行，未知命令显示帮助。`/model`、`/permissions` 影响后续 runs（roles 固定）；`/compact` 压缩当前对话；`/resume` 用加载 session 替换当前对话。
- Approval dialog 默认 deny；`Esc` deny；审批中 `Ctrl+C` deny，streaming 中 `Ctrl+C` 取消 run。
- `Ctrl+C` 中止当前工具但保留 session。
- 配置层：全局 `~/.config/mini-agent/config.json` < 项目 `.mini-agent/config.json` < `MINI_AGENT_*` env < CLI flags。
- Model profiles 与 role mapping（`orchestrator`、`subagent`、`compact`）指向 `main` 或 `cheap` profile；reviewer 是 subagent type，不是 model role。
- Secrets 来自 env 或 OS keychain，永不写入 config 文件。

## 9. 测试与 CI

- vitest；core 纯逻辑单测；scripted fake provider 集成测试；fixture repos + golden JSONL transcripts；`-p` CLI smoke。
- M3 seams：`runAgent` 主集成 seam；`Compaction`、`SessionStore`、`RepoMap` 模块 seam；slash commands 与 approval dialogs 经 TUI 组件测试。
- M4 seams：`runAgent` 验证 prepared tool calls；CLI Run interface 验证 recording/flush；`SessionStore.load` 与 listing 验证 Session reader；workspace walker 与 checkpoint/repo map 结果验证遍历。Interactive Session 与 Delegation interfaces 落地后成为 seam。
- M5 seams：多数 eval 经 `runAgent` 或 CLI Run interface；配置/session-format 可直接测 `loadConfig` 与 Session reader；packed-artifact smoke 安装 release artifact 并对本地 mock OpenAI-compatible server 跑 headless `-p`。
- Eval suite：私有 `evals/` workspace package 拥有 fixture repos、scripted providers、semantic assertions、selected golden expectations、`pnpm eval --update`。离线 12 个跨模块场景，gate CI；live 5 场景对 DeepSeek，需凭证，手动运行，不 gate。
- 离线 eval 确定性：不重试，flake 即 bug；离线 ≤2 分钟；live ≤15 分钟。
- CI 拓扑：`verify` matrix 在 `ubuntu-latest` 与 `windows-latest`（Node 26，typecheck + Biome + test + build + pack）；独立 `eval` job 在 ubuntu 跑离线套件；packed-artifact smoke 在两 OS 安装并运行 tarball；tag 触发 `release` workflow 发布 GitHub Release。
- CI 不访问真实模型 provider；live evals env-gated。允许依赖安装访问 registry。
- 0.1 仅报告 coverage，不设阈值 gate；v1.1 再议。

## 10. 里程碑

| 里程碑               | 范围                                                                                                                            |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| M1 只读 loop         | Scaffold、core loop、OpenAI-compatible + fake providers、只读工具、`-p`、streaming、session 持久化、配置、CI                    |
| M2 写入与安全        | 写工具、权限模式 + approval UI、checkpoints/restore、基础 TUI、`todo_write`                                                     |
| M3 多 Agent 与上下文 | `task` + 四类 subagent、compaction、`--resume`、repo map、slash commands、subagent transcripts                                  |
| M4 架构加固          | Prepared tool calls、统一 CLI Run recording、统一 Session reader、统一 workspace walker、interactive Session、Delegation runner |
| M5 生产化            | 离线/live eval、自包含 CLI tarball + packed-artifact smoke、五文档集、Windows/Linux 支持矩阵、0.1.0 GitHub Release              |

**M1 DoD（压缩）**：Windows/Linux CI 上 `pnpm build/test/typecheck` 绿；fixture repo 上 `mini-agent -p "..." --permission-mode plan` 仅用只读工具、stream、exit 0、写 session；fake-provider 集成覆盖多轮 tool pairing、tool error feedback、429 retries、`max_steps`、stream cancellation；`plan` 下写尝试被清晰 tool result 拒绝并有测试；配置校验错误可读，`--help/--version` 可用。

**M5 DoD（压缩）**：`master` 在 ubuntu/windows 验证通过；离线 eval 为独立 CI job 通过；release tarball 在两 OS 安装，`--version/--help` 可用，对本地 mock provider 的 headless `-p` exit 0；README、architecture、configuration、cli、CONTRIBUTING 完整，README 无过期里程碑状态；支持矩阵与 Windows 能力边界文档化；四包均为 `0.1.0` 且 CHANGELOG 生成；tag `v0.1.0` 存在，GitHub Release 携带 tarball、`SHA256SUMS`、`docs/releases/0.1.0.md` notes；无 M5 issue 未关闭，父 issue 关闭；release 前 live eval 至少手动跑过一次，否则 release notes 说明。

## 11. 发布

- 不公开出版（2026-12-14 决定）；不 npm publish，不发布任何 registry。
- 四个包属于同一 Changesets `fixed` group，共享版本。现有 changesets 为 `minor`，故 `0.0.0` 在一个 version PR（`chore: release 0.1.0`）中升至 `0.1.0`，并生成 CHANGELOG。
- 唯一 release artifact：一个自包含 CLI tarball；内部 workspace 包构建期内联，prompts 作为 CLI 包文件发布，内部依赖移出 published runtime dependency list。
- Release notes 在 `docs/releases/0.1.0.md`，可在仓库 review；首行声明 0.1 为 experimental。
- version PR 合并后由维护者手动 push tag `v0.1.0`；tag-triggered workflow 校验 tag 与包版本一致，跑完整验证，构建打包，写 `SHA256SUMS`，创建正常 GitHub Release（tarball、checksums、notes）。
- 安装文档基于下载 artifact：`npm i -g ./mini-agent-0.1.0.tgz`。

## 12. 延后到 v1.1 / v2

MCP client（先 stdio 后 HTTP/SSE）、hooks、`web_fetch`、learned memory、skills/plugins、worktree isolation、Web UI/IDE、OpenTelemetry tracing、vector retrieval、更大 eval suite、macOS CI、coverage thresholds、SBOM/provenance/signing、registry publishing、live eval 的 model-quality scoring。Anthropic 与 OpenAI Responses adapters 已由 ADR-0023 排入 v0.3.0，与完整 provider gateway 计划一起推进。
