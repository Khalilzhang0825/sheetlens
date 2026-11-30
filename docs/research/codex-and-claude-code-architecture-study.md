# OpenAI Codex 与 Anthropic Claude Code 一手源码与工程架构深度调研：面向 SheetLens v1.5 的演进蓝图

> **调研性质**：严格基于一手源码与官方工程文档（Zero Secondary Blog Rumors）
> **一手基线**：
> - **OpenAI Codex (`openai/codex`)**：主干提交 [`39e7013b3fe7639f6f64e5dd3c0f9ed16729dc4c`](https://github.com/openai/codex/commit/39e7013b3fe7639f6f64e5dd3c0f9ed16729dc4c)（2026-11-30，`codex-rs/` Rust 工作区源码）
> - **Anthropic Claude Code**：官方文档主站 [`code.claude.com/docs/en/*.md`](https://code.claude.com/docs/llms.txt)、官方工程博客 [`Effective context engineering for AI agents`](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)（2025-09-29）与 [`Building effective agents`](https://www.anthropic.com/engineering/building-effective-agents)、以及官方仓库 [`anthropics/claude-code`](https://github.com/anthropics/claude-code)（`4bac1f5489`）与 [`anthropics/claude-agent-sdk-typescript`](https://github.com/anthropics/claude-agent-sdk-typescript)（`e774912de0`）
> - **SheetLens v1 现网代码**：`src/runtime/sheetlens-runtime.ts`、`src/runtime/ledger.ts`、`src/cli/runner.ts`、`src/cli/args.ts`、`src/web/session-manager.ts`、`src/web/trace-replay.ts`、`src/web/server.ts`、`src/web/ui.ts`

---

## 0. 执行摘要（Executive Summary）

SheetLens v1 已经在**协议级确定性护栏（Protocol-Level Deterministic Guardrails）**上站稳脚跟：`SessionLedger` 单一权威状态、`beforeToolCall` 拦截、5 条脏表门禁、3 级 `Cell Provenance`、零先验 `Independent Critic` 以及离线取证报告。

但将其与 **OpenAI Codex** 和 **Anthropic Claude Code** 的生产级 Agent Harness（工程底座）逐维对照，会发现当前 SheetLens v1 在**“长程交互体验、上下文生命周期、可观测性渲染与人机协同外壳”**上存在 6 处显著代差：

1. **动态规划缺位**：Codex 通过内置控制原语 `update_plan`、Claude Code 通过 `TaskCreate`/`TaskUpdate`（取代旧版 `TodoWrite`）在 **ReAct 循环内部**实现自我修正的活检查清单，而非僵化的静态 Plan-and-Execute；SheetLens v1 仅有隐式 ReAct，用户看不到任务阶段与进度。
2. **上下文折叠缺乏 Token 预算与锚点重注**：Codex 演进出了「本地/远程摘要压缩 + Token 预算换窗（`compact_token_budget.rs`）+ 后台投机异步压缩（`async_compaction.rs`）」；Claude Code 严守 **Prefix Cache 三层排序**并在 `/compact` 后机械重注 `CLAUDE.md`、`MEMORY.md`、计划与最近 5 个文件。SheetLens v1 目前仅做「4 轮以上折叠 `peek_region` + 折叠过期 `normalize_region`」（`sheetlens-runtime.ts:526-562`），既无 Token 阈值感知，也没有长会话压缩与 `SessionLedger` 机械重注。
3. **会话与跨会话记忆全在内存中易失**：Codex 具备 JSONL `rollout/` 持久日志 + SQLite `state_db` + **两阶段异步记忆巩固管线**（Phase 1 逐 Rollout 抽取 → Phase 2 Git 基线增量合并）+ 层级 `AGENTS.md`；Claude Code 具备 Per-Project 会话持久化（`--continue`/`--resume`/`--fork-session`）+ `CLAUDE.md` + `MEMORY.md`（前 200 行 / 25KB 启动加载）。SheetLens v1 的 `WebSessionManager`（`session-manager.ts:117`）把会话放在内存 `Map` 中，进程重启即丢失，也没有工作簿级业务口径记忆。
4. **思维链（Thinking/Reasoning）流与工具语义卡片断层**：Pi 1.7.0 SDK 已原生支持 `thinking_delta`（`node_modules/@earendil-works/pi-ai/dist/types.d.ts:632`），但 SheetLens v1 默认 `thinkingLevel: "off"`（`sheetlens-runtime.ts:216`），且 `extractTextDeltaFromEvent()`（`trace-replay.ts:44-57`）未区分 `thinking_delta` 与 `text_delta`，导致推理模型思考流缺失或错位；同时 Web/CLI 直接吐出原始 JSON 参数，未借鉴 Codex `ActivityGroup`/`ExecCell`（默认 5 行截断预览）和 Claude Code `Ctrl+O` 折叠聚合的设计。
5. **CLI 仅为一次性批处理脚本，缺 REPL 与桌面/Web 联动**：Codex（`slash_command.rs` + `app-server` + `/app` + `open_in_codex`）与 Claude Code（交互式 REPL + `/compact`、`/resume`、`/rewind`、`/remote-control`）都把终端打造成常驻交互外壳，并能一键拉起/桥接图形界面。SheetLens v1 的 `src/cli/runner.ts` 跑完单题即退出，`SheetLensRuntime.runFollowUp()`（`sheetlens-runtime.ts:375`）甚至尚未在 CLI 或 Web HTTP 路由中暴露。
6. **Web 界面缺多轮追问与现代 Workbench 结构**：当前 `src/web/ui.ts` 全英文硬编码、单轮表单式提交（无法多轮追问）、左栏工具步骤与右栏表格脱节。升级路径应拆分为 **Phase 1（Runtime 内核 + 持久会话 + CLI REPL + 协议升级）** 与 **Phase 2（面向 Apple-Style Frontend Skill 的现代证据工作台数据/SSE 契约与多语言架构）**——**Phase 2 的视觉样式与交互组件待引入用户的 Apple 风格前端 Skill 后再动手实现**。

---

## 1. 六维一手架构深度剖析（Codex vs Claude Code vs SheetLens）

### 维度 A：Agent Loop 与动态规划（Dynamic Planning inside ReAct）

#### 1. OpenAI Codex 一手实现
- **核心结论**：Codex **不采用**刚性的静态 Plan-and-Execute 流水线，而是保持自由 ReAct 循环，并提供一个极简的内置控制工具 `update_plan`。
- **Schema 与协议定义**（`codex-rs/protocol/src/plan_tool.rs`）：
  - `StepStatus` 仅 3 个枚举值：`pending` | `in_progress` | `completed`（snake_case）。
  - `UpdatePlanArgs` 包含 `explanation: Option<String>` 与 `plan: Vec<PlanItemArg { step, status }>`，且标注 `#[serde(deny_unknown_fields)]`。
- **Prompt 约束与语义边界**（`codex-rs/core/src/tools/handlers/plan_spec.rs`）：
  - Tool description 明确仅约束一条核心不变量：`"At most one step can be in_progress at a time."`
  - **关键设计**：`PlanHandler`（`codex-rs/core/src/tools/handlers/plan.rs`）实现 `CoreToolRuntime::is_builtin_control_tool() -> true`，执行时**不产生任何外部副作用**——只做两件事：① 校验反序列化并拦截 `ModeKind::Plan` 模式下的误用（明确区分「方案规划模式 Plan Mode」与「执行期活清单 `update_plan`」）；② 向前端发射 `EventMsg::PlanUpdate(args)` 事件，并给模型返回一个极省 Token 的固定回执 `"Plan updated"`。
  - 同时，Codex 在 `codex-rs/prompts/src/update_plan_instructions.rs` 中将清单指引拆成独立可剥离片段，在禁用 `update_plan` 时干净剥除，不污染系统提示词。

#### 2. Anthropic Claude Code 一手实现
- **核心结论**：Claude Code 官方文档 [`how-claude-code-works.md`](https://code.claude.com/docs/en/how-claude-code-works.md) 将其核心循环定义为三阶段融合的自由循环：**Gather context → Take action → Verify results**（*"These phases blend together... Claude decides what each step requires based on what it learned from the previous step"*），且人类可随时 `Esc` 打断纠偏（*"You're part of this loop too"*）。
- **工具演进**（[`tools-reference.md`](https://code.claude.com/docs/en/tools-reference.md)）：
  - 早期使用单工具 `TodoWrite` 整表覆写清单；现已演进为更细粒度的 **`TaskCreate` / `TaskGet` / `TaskList` / `TaskUpdate`**（支持状态、依赖关系与删除，`TodoWrite` 仅在设置 `CLAUDE_CODE_ENABLE_TASKS=0` 时回退启用）。
  - 与 Codex 一样，Claude Code 也严格区分「执行前只读设计模式（`EnterPlanMode` / `ExitPlanMode`，后者需用户审批）」与「执行期活任务清单（`TaskCreate`/`TaskUpdate`，无需审批，按 `Ctrl+T` 在状态栏折叠/展开）」。
- **工程共识（为何两者都拒绝静态 Plan-and-Execute）**：真实代码库与真实脏表格一样，充满未知异常（合并单元格错位、隐藏行、公式未缓存、口径歧义）。预先生成的静态计划在第 2 步就会失效；把规划做成 ReAct 循环内的**低开销状态广播工具**，既能给 LLM 提供工作记忆锚点，又能驱动 UI 进度条，且不剥夺 Agent 根据工具反馈临场变道的能力。

#### 3. SheetLens v1 现状差距
- SheetLens v1（`src/runtime/sheetlens-runtime.ts`）采用 Pi 1.7.0 的自由 ReAct 循环（`toolExecution: "sequential"`，`maxTurns = 15`），方向完全正确；但缺乏类似 `update_plan` 的轻控制原语，导致前端只能看到离散的底层工具调用，无法展示「1. 摸底工作簿结构 → 2. 规范化并校验勾稽 → 3. SQL 取证核验 → 4. 独立质控/导出报告」的阶段进度。

---

### 维度 B：上下文工程与多层压缩（Context Engineering & Multi-Tier Compaction）

#### 1. OpenAI Codex 一手实现
Codex 的上下文管理已从早期单一的 `compact.rs` 演化为**四层协同体系**：
- **Layer 1：单次工具输出预算截断（Micro-level）**：`codex-rs/core/src/context_manager/history.rs` 使用 `codex_utils_output_truncation`（`TruncationPolicy::Tokens(...)`、`approx_token_count`）对超长工具输出按 Token 估算做界限保护，防止单次调用直接撑爆窗口。
- **Layer 2：模型/服务端摘要压缩（`codex-rs/core/src/compact.rs` & `codex-rs/prompts/templates/compact/`）**：
  - 支持手动（`/compact`）与自动触发，并通过 `run_pre_compact_hooks` / `run_post_compact_hooks` 接入生命周期钩子；向 UI 发射 `TurnItem::ContextCompaction` 与 `EventMsg::ContextCompacted`。
  - **关键保留机制**：压缩不是“一刀切清零”。`compact.rs` 保留最近用户消息（上限 `COMPACT_USER_MESSAGE_MAX_TOKENS = 20_000`），通过 `compact_retained_tool_outputs.rs` 保留带有 `retain_across_windows` / `client_authored` 元数据的关键工具输出，并调用 `build_compaction_replacement_history()` 重建权威 `WorldState` 前缀与上下文。
  - **交接 Prompt 范式**（`codex-rs/prompts/templates/compact/prompt.md` + `summary_prefix.md`）：显式将压缩定位为 *CONTEXT CHECKPOINT COMPACTION — handoff summary for another LLM*，要求包含当前进度与关键决策、约束/用户偏好、剩余步骤、关键数据与引用。
- **Layer 3：无摘要换窗（`codex-rs/core/src/compact_token_budget.rs` & `session/token_budget.rs`）**：对于支持 Token Budget 管理的模型，可在阈值前注入 `reminder_message_template` 提醒模型主动收敛，并在必要时走 `start_new_context_window` 跳过摘要请求直接启用新上下文窗（仍复用同一套 `ContextCompaction` 生命周期与钩子）。
- **Layer 4：后台投机异步压缩（`codex-rs/core/src/session/async_compaction.rs`）**：当活跃 Token 达到 `async_compaction_threshold_percent` 时，在后台并行发起投机压缩（`BackgroundCompactionCandidate`），主循环到达检查点时零等待直接采纳，消除用户侧压缩卡顿；若历史版本（`history_version`）漂移则安全丢弃。

#### 2. Anthropic Claude Code 一手实现
- **理论底座**（[`Effective context engineering for AI agents`](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)）：提出 **Context Rot（上下文腐烂）** 概念（Transformer $n^2$ 注意力稀释），倡导 **Just-in-Time Retrieval（按需渐进披露，维护轻量引用句柄而非预加载全量数据）** 与 **Hybrid 策略**（核心规则预载 + 底层数据按需检索）。
- **Prompt Caching 严格三层前缀排序**（[`prompt-caching.md`](https://code.claude.com/docs/en/prompt-caching.md)）：
  | 层级（从稳态到易变） | 内容 | 破坏缓存的条件 |
  | :--- | :--- | :--- |
  | 1. System prompt | 核心指令 + 工具定义 | 工具集合变化（故 MCP 工具默认走 `ToolSearch` 延迟加载以锁定首轮工具列表） |
  | 2. Project context | `CLAUDE.md`、`MEMORY.md`、无路径作用域规则 | 会话启动、`/clear` 或 `/compact` |
  | 3. Conversation | 用户消息、助手回复、工具结果（Plan 模式指令与 Skill 也以消息追加，不改 System Prompt） | 每轮自然追加（前缀命中率最大化） |
- **自动/手动/局部压缩与机械重注**（[`context-window.md`](https://code.claude.com/docs/en/context-window.md) & [`how-claude-code-works.md`](https://code.claude.com/docs/en/how-claude-code-works.md)）：
  - 支持自动触发（可 `/autocompact <tokens>` 调阈值）、带焦点指令手动压缩（`/compact focus on ...`）、**局部回卷摘要**（`/rewind` 选择「Summarize from here / up to here」），以及**防抖动熔断（Thrashing Guard）**——若单次工具输出过大导致压缩后立刻再次撑爆，连续数次后停止死循环并报错。
  - **压缩后确定性重注（Post-Compact Re-injection）**：压缩后并非全靠 LLM 摘要记忆，Runtime 机械从磁盘重注：项目根 `CLAUDE.md`、`MEMORY.md`、Plan 模式计划、最近修改/读取的最多 5 个文件（超 5,000 Token 的文件降级为路径引用 `Referenced file`）、已调用 Skill（单 Skill 上限 5,000 Token / 总上限 25,000 Token）、运行中的后台任务清单，以及匹配 `compact` 来源的 `SessionStart` 钩子输出。

#### 3. SheetLens v1 现状差距
- SheetLens v1 的 `foldContextMessages()`（`src/runtime/sheetlens-runtime.ts:526-562`）已经做到了「不篡改原始消息历史，仅在 LLM 视图层无损折叠」（这一点与 Codex `ContextManager` 的只读投影思想高度一致！），且具备了 Just-in-Time 范式（`inspect_workbook` → `peek_region` → `normalize_region` → `query_canonical`）。
- **但短板明显**：
  1. 仅有固定轮数折叠（`peek_region > 4` 轮 + 过期 `normalize_region`），**不感知真实 Token 用量**，长对话或多轮追问下无自动/手动 `/compact`；
  2. 尚未利用 SheetLens 的最大结构优势——**`SessionLedger` 本身就是结构化、100% 确定性的“表与查询权威账本”**！压缩时如果把 `SessionLedger`（活跃规范表 Schema、门禁覆写、已执行 `query_id` 与口径澄清记录）作为 Post-Compact 机械重注块，比 Coding Agent 重读 5 个文件还要精准得多；
  3. 需要确保多轮追问时不动态篡改 System Prompt（保持工具定义与系统指令稳态前缀，兼容 DeepSeek/Anthropic/OpenAI 的 Prefix Cache）。

---

### 维度 C：记忆系统与会话持久化（Memory & Session Persistence）

#### 1. OpenAI Codex 一手实现
- **事件溯源级 Rollout 持久日志**（`codex-rs/rollout/src/lib.rs`、`recorder.rs`、`reverse_jsonl_scanner.rs`、`state_db.rs`）：
  - 每条会话以 append-only JSONL 写入 `sessions/`（归档移至 `archived_sessions/`），每行包含 `{ timestamp, ordinal, item: RolloutItem }`，并通过 SQLite `state_db` 建立会话索引、元数据与快速检索。
  - 区分持久化真相与压缩快照（`CompactedItem`、`ResumedHistory`），重启后可精准恢复（`/resume`、`/fork`）。
- **层级指令文件发现**（`codex-rs/core/src/agents_md.rs`）：
  - 从项目根标记（默认 `.git`）向下沿路径收集 `AGENTS.md`（本地优先 `AGENTS.override.md`），受 `project_doc_max_bytes` 字节预算严格控制，超限发出截断告警。
- **两阶段异步记忆巩固管线**（`codex-rs/memories/README.md` + `codex-memories-read` / `codex-memories-write`）：
  - **Phase 1（Per-Thread Rollout Extraction）**：根会话启动时后台异步扫描空闲、合格的历史 Rollout，通过 DB 租约（Lease）防并发重复，并行调用模型提取结构化 `{ raw_memory, rollout_summary, rollout_slug }`，经**密钥脱敏（secret redaction）**后写入 State DB。
  - **Phase 2（Global Consolidation）**：抢占全局单锁，按 `usage_count` 与 `last_usage` 筛选 Top-N 活跃记忆，同步到 `~/.codex/memories/`（该目录本身初始化为 `.git` 基线仓库！），生成 `phase2_workspace_diff.md` 增量 Diff；仅当工作区有脏变更时才拉起无网、本地只写的巩固 Sub-Agent 更新 `MEMORY.md` 与 `memory_summary.md`，完成后重置 Git 基线。

#### 2. Anthropic Claude Code 一手实现
- **双轨知识分离**（[`memory.md`](https://code.claude.com/docs/en/memory.md)）：
  - **人类权威指令轨（`CLAUDE.md` / `AGENTS.md` / `.claude/rules/`）**：分层加载（Managed Policy → `~/.claude/CLAUDE.md` → 项目根 `./CLAUDE.md` → 路径作用域规则）；强调 **CLAUDE.md 只是软上下文而非强门禁**（*"Claude treats CLAUDE.md files and auto memory as context. They aren't enforced configuration. To block an action regardless of what Claude decides, use a PreToolUse hook instead"* — 这与 SheetLens 把 5 条门禁做进 `beforeToolCall` 而不是写进 Prompt 的哲学完全同频！）。
  - **Agent 自维护记忆轨（Auto Memory）**：存放在 `~/.claude/projects/<project>/memory/`，启动时仅加载主索引 `MEMORY.md` 的**前 200 行或 25KB**（先到为准），详细主题文件按需读取。
- **完整会话生命周期**（[`sessions.md`](https://code.claude.com/docs/en/sessions.md)）：
  - 按项目目录落盘保存对话转录，支持 `--continue`、`--resume <id|name>`、`/rename`、`--fork-session` / `/branch`（分叉历史为新会话 ID 而不污染原会话）；恢复长历史前若缓存已过期还会弹出成本预估确认。

#### 3. SheetLens v1 现状差距
- SheetLens v1 的会话目前完全是**易失内存态**（`WebSessionManager.sessions = new Map()`，`src/web/session-manager.ts:117`；CLI 用 `os.tmpdir()` 临时目录，跑完即 `runtime.close()`）。
- **但企业脏表场景对记忆和会话持久化有极高刚需**：
  - 同一个财务/业务团队每周都会分析结构相似的月报/季报工作簿（例如“华东区口径不含关联交易”、“表头第 2 行单位是万元”）。
  - 如果引入轻量版 **Rollout JSONL 持久化（`.sheetlens/sessions/<sessionId>/rollout.jsonl` + `ledger.json`）** 和 **工作簿/工作区记忆（`.sheetlens/WORKBOOK_RULES.md` + 自动沉淀澄清口径的 `MEMORY.md`）**，既可一键 `--resume` 续聊，又能把用户之前在 `request_clarification` 里确认过的口径自动沉淀为可复用的跨会话记忆（同时仍受确定性门禁校验，绝不越权）。

---

### 维度 D：思维链流式渲染与工具语义卡片（Reasoning Streaming & Semantic Tool Rendering）

#### 1. OpenAI Codex 一手实现
- **三类独立推理协议事件**（`codex-rs/protocol/src/protocol.rs:1615-1622, 3040-3053`）：
  - `AgentReasoning(AgentReasoningEvent)`：面向用户展示的推理摘要增量；
  - `AgentReasoningRawContent(AgentReasoningRawContentEvent)`：原始 CoT 内容；
  - `AgentReasoningSectionBreak(AgentReasoningSectionBreakEvent)`：推理分段标题切换信号。
  - 在 TUI（`codex-rs/tui/src/chatwidget.rs:682-685`）中，推理流被渲染为可动态更新标题的思考状态区（`reasoning_header` / `reasoning_summary_parts`），与最终正文流（`tui/src/streaming/` 支持代码围栏与表格防闪烁 `table_holdback.rs`）严格隔离。
- **语义化工具分组与有界预览**（`codex-rs/tui/src/history_cell/activity_group.rs` & `exec_cell/render.rs`）：
  - 相邻同类型探索操作合并为 `ActivityGroup`，原位更新执行状态，避免刷屏；
  - `exec_cell/render.rs:42` 设定 `TOOL_CALL_MAX_LINES = 5`：默认只展示人类可读的一行语义动作标题（如 *Explored / Ran / Interacted with ...*）+ 最多 5 行输出预览，完整原始输出折叠进详情展开态，彻底消灭大段原始 JSON/Stdout 轰炸。
  - 计划更新也有专属渲染单元 `PlanUpdateCell`（`tui/src/history_cell/plans.rs`），渲染为勾选式待办清单。

#### 2. Anthropic Claude Code 一手实现
- **默认简洁、按需透视（Progressive Disclosure UX）**（[`interactive-mode.md`](https://code.claude.com/docs/en/interactive-mode.md)）：
  - 默认主时间线将重复工具调用聚合折叠为单行语义摘要（例如 `Called slack 3 times`、`Read 4 files`），不倾倒原始参数 JSON；
  - 按 `Ctrl+O` 切换 **Transcript Viewer（详细透视模式）**，展示时间戳、模型名、展开的工具入参/回执与完整推理；
  - 按 `Ctrl+T` 独立切换顶部/状态栏的 **Task Checklist** 进度条。

#### 3. SheetLens v1 现状差距（定位到具体代码行）
1. **Thinking 默认关闭且事件提取存在混流缺陷**：
   - `src/runtime/sheetlens-runtime.ts:216` 默认 `this.thinkingLevel = options.thinkingLevel ?? "off"`；`src/cli/runner.ts` 和 `src/web/session-manager.ts` 均未透传 `thinkingLevel`。
   - Pi 1.7.0 SDK（`node_modules/@earendil-works/pi-ai/dist/types.d.ts:632`）已明确区分 `thinking_start` / `thinking_delta` / `thinking_end` 与 `text_start` / `text_delta` / `text_end`。
   - 然而 `src/web/trace-replay.ts:44-57` 的 `extractTextDeltaFromEvent()` **完全未检查 `assistantMessageEvent.type`**，直接取 `ame.delta` 推送为 `message_update`，同时 `fullText` 只过滤 `b.type === "text"`！一旦接入 DeepSeek Reasoner / Claude Thinking，思考文本会被错误混进正文 delta 或在回合结束时凭空消失。
2. **工具卡片暴露底层协议 JSON**：
   - `src/cli/runner.ts:44` 直接打印 `[analyst] -> normalize_region({"sheet":...})`；
   - `src/web/ui.ts` 与 `src/web/trace-replay.ts:255-266` 将原始 JSON `args` 与完整 `envelope` 裸露给业务用户，缺乏「人类可读语义标题 + 关键指标徽章（如 `42 行 · 排除 3 条小计 · 勾稽通过`）+ 点击展开原始取证 JSON」的两层结构。

---

### 维度 E：交互式 CLI 外壳与 Web/Desktop 激活模式（Interactive CLI Shell & Activation）

#### 1. OpenAI Codex 一手实现
- **高频排序的斜杠命令菜单**（`codex-rs/tui/src/slash_command.rs`）：
  - 注释特意强调 `DO NOT ALPHA-SORT! Enum order is presentation order in the popup`——按使用频率排列核心命令：`/model`、`/memories`、`/skills`、`/review`、`/resume`、`/fork`、`/app`、`/compact`、`/plan`、`/status`、`/export`、`/daemon`。
- **CLI → Desktop/Web 统一后端协议（`app-server`）**（`codex-rs/app-server/README.md` & `codex-rs/tui/src/open_in_codex.rs`）：
  - Codex 把核心引擎抽象为基于 JSON-RPC 的 **App Server**（支持 `thread/list`、`thread/read`、`thread/search/stream`、`thread/memory/read`、断线重连后审批事件重放 `item/commandExecution/requestApproval`），CLI TUI、VS Code 插件、Desktop App 共享同一会话后端；
  - 终端内通过 `/app` 可直接将当前会话无缝切换到桌面端继续；模型还可以通过 `open_in_codex` 工具主动在侧边栏高亮打开某个文件与行号（`{ type: "file", path, line }`）。

#### 2. Anthropic Claude Code 一手实现
- **常驻 REPL + 快速前缀触发**（[`interactive-mode.md`](https://code.claude.com/docs/en/interactive-mode.md) & [`commands.md`](https://code.claude.com/docs/en/commands.md)）：
  - `/` 触发命令与技能补全（`/compact`、`/context`、`/memory`、`/model`、`/resume`、`/rewind`、`/remote-control`）；
  - `!` 触发直连 Shell 并将输出注入上下文；`@` 触发文件路径自动补全；`Esc` 随时打断而不丢失已完成工作；支持工作期间排队后续消息（Queue messages while Claude works）。
- **跨端无缝联动**（[`remote-control.md`](https://code.claude.com/docs/en/remote-control.md) & [`claude-code-on-the-web.md`](https://code.claude.com/docs/en/claude-code-on-the-web.md)）：
  - 本地终端执行 `/remote-control`（简称 `/rc`）即可在浏览器/移动端接管并继续同一个本地会话；反之 `--teleport` 可把云端会话拉回本地终端继续。

#### 3. SheetLens v1 现状差距
- `src/cli/runner.ts` 目前只能执行 `sheetlens -w file.xlsx -q "..."`，跑完立即 `runtime.close()` 销毁 Python Worker 与 DuckDB 会话——用户想追问一句“把华南区剔除异常行后再按月拆一下”，必须重新冷启动整个进程、重新解析工作簿、重新规范化！
- 实际上 `SheetLensRuntime` 已经在 `src/runtime/sheetlens-runtime.ts:375` 写好了 `runFollowUp(prompt: string)`，底层常驻 Python Worker 与 DuckDB 内存态天然适合多轮交互，只需补齐 **CLI 交互式 REPL 外壳** + **斜杠命令（`/open`、`/verify`、`/compact`、`/status`、`/export`、`/resume`、`/web`）**，即可在终端一键拉起共享同一 `SheetLensRuntime` 实例的本地 Web 证据工作台！

---

### 维度 F：现代 Coding Agent Web / Desktop UI 结构范式

#### 1. Claude Code Desktop / Web 与 Codex App 的共同布局基因
依据官方 [`desktop.md`](https://code.claude.com/docs/en/desktop.md)（*Code tab*）与 Codex `open_in_codex.rs` / `app-server` 架构，现代 Agent 图形界面已收敛为 **Workbench（双栏/可编排工作台）** 而非“传统表单页面”：

1. **左侧：多轮会话与推理流面板（Conversational Investigation Stream）**
   - **会话列表侧栏（可收起）**：按工作簿/历史会话管理，支持新建与恢复（对应 Claude Desktop Session Sidebar）。
   - **顶部动态计划进度条（Sticky Plan Bar）**：将 `update_plan` 的步骤实时折叠展示为一行胶囊/可展开清单（进行中步骤高亮呼吸灯，完成打勾）。
   - **三段式消息流**：
     - *可折叠思维链块（Thinking Disclosure）*：流式展示思考摘要，生成正文后默认自动收起为「已思考 4.2s ▸」；
     - *语义化工具步骤胶囊/卡片（Semantic Action Cards）*：将 7 个原语翻译为自然语言动作（如「透视工作簿 · 3 张表」「规范化 `销售明细` · 420 行 · 勾稽校验通过」），门禁警告用状态标签点亮，点击才展开原始 SQL/JSON；
     - *Markdown 结论 + 可点击内联证据角标（`[q_01]`）* + 底部自动挂载的折叠式审计摘要。
   - **内联澄清卡（Inline Clarification Card）**：取代突兀的全局模态弹窗（`modal-backdrop`），把 `request_clarification` 作为对话流内的交互式选项卡片渲染（类似 Claude `AskUserQuestion`），用户边看右侧原始表格边点选口径，无需被遮罩挡住表格！
   - **底部常驻多轮追问输入框（Composer）**：支持直接输入追问、拖拽切换工作簿、切换 `--verify` 深度质控开关与快捷斜杠命令。

2. **右侧：实时联动证据画布（Live Evidence & Artifact Canvas）**
   - **多视图 Tab 切换**：① **原始表格取证视口（Sheet Viewport）**（点击左侧 `[q_01]` 证据角标，或由 Agent 自动聚焦，自动滚动到对应工作表与行区间并高亮参与行/小计行/隐藏行）；② **规范化标准表 & SQL 结果预览（Canonical & Query View）**；③ **交付物预览（HTML 取证报告 / 下载清洁 CSV·XLSX·Annotated Copy）**。
   - **联动原则（借鉴 `open_in_codex`）**：Agent 每完成关键取证或用户点击 `[q_01]` 徽章，右侧画布自动定位到目标 Sheet 与行范围，实现「左侧讲逻辑、右侧看原表」的沉浸式取证体验。

> **重要说明（Phase 2 视觉实现边界）**：上述 F 节聚焦于**信息架构、状态机与数据/SSE 契约**。**所有视觉设计语言、排版层级、材质动效与具体前端组件样式，将严格延后至 Phase 2，在引入用户的 Apple-Style Frontend Skill 后统一设计与实现**，本调研不提前锁死 CSS 视觉细节。

---

## 2. 横向架构全景对比表（Codex vs Claude Code vs SheetLens v1 现状 vs SheetLens v1.5 目标）

| 架构维度 | OpenAI Codex (`openai/codex`) | Anthropic Claude Code (`code.claude.com`) | SheetLens v1 现状 | SheetLens v1.5 目标 |
| :--- | :--- | :--- | :--- | :--- |
| **A. Agent Loop & 规划** | 自由 ReAct + 内置控制工具 `update_plan`（`pending`/`in_progress`/`completed`，单步进行中，无副作用发 `PlanUpdate` 事件） | 自由三态融合循环 + `TaskCreate`/`TaskUpdate`/`TaskList`（替代 `TodoWrite`）+ `EnterPlanMode`/`ExitPlanMode` | 纯隐式 ReAct（Pi `sequential` 顺序执行，`maxTurns=15`），无显式计划工具 | 保持自由 ReAct + 新增第 8 个只读控制原语 **`update_plan`**（驱动 CLI/Web 顶部进度条，且不破坏原有 7 个数据原语正交性） |
| **B. 上下文与压缩** | 4 层：单输出 Token 截断 + `compact.rs` 摘要（保留 20k 用户消息 + `retain_across_windows` 工具结果 + `WorldState` 重建）+ `compact_token_budget.rs` 换窗 + `async_compaction.rs` 后台投机压缩 | Prefix Cache 三层稳态排序（System → Project → Conversation）+ 自动/`/compact <focus>`/`/rewind` 局部摘要 + 防抖动熔断 + 机械重注 `CLAUDE.md`/`MEMORY.md`/最近 5 文件 | `foldContextMessages()` 仅按固定轮数（>4 轮）折叠 `peek_region` 与过期 `normalize_region`；无 Token 估算与 `/compact` | **Token 感知多级压缩**：① 锁定 System Prompt & 工具列表前缀保 Prompt Cache；② 保留现有无损滑窗折叠；③ 达到上下文预算（如 75%）或 `/compact [focus]` 触发摘要压缩 + **机械重注 `SessionLedger` 权威快照**（活跃表 Schema、门禁覆写、已执行 `query_id`、已确认口径） |
| **C. 记忆与会话持久化** | JSONL `rollout/` 事件溯源 + SQLite `state_db` + `AGENTS.md` + 两阶段后台异步记忆巩固（Phase 1 抽取脱敏 → Phase 2 Git 基线增量合并） | Per-Project 转录落盘（`--continue`/`--resume`/`--fork-session`）+ 人工 `CLAUDE.md` + Agent 自维护 `MEMORY.md`（启动加载前 200 行/25KB） | 纯内存 `WebSessionManager` `Map`；CLI 临时目录用后销毁；无跨会话记忆 | ① **JSONL Rollout 持久会话**（`.sheetlens/sessions/<id>/rollout.jsonl` + `ledger.json`），支持 `--resume` 与 Web 历史恢复；② **工作区/工作簿记忆**：手工规则 `SHEETLENS.md` + 自动沉淀已确认业务口径的 `MEMORY.md`（仅作软提示，仍受 5 门禁强约束） |
| **D. 推理流与语义渲染** | `AgentReasoning` / `RawContent` / `SectionBreak` 三事件分离；`ActivityGroup` 同类归并；`ExecCell` 默认 5 行截断预览；`PlanUpdateCell` | 默认单行聚合折叠（`Called X 3 times`）；`Ctrl+O` 展开完整 Transcript；`Ctrl+T` 切换任务清单 | `thinkingLevel` 默认 `"off"`；`extractTextDeltaFromEvent` 未区分 `thinking_delta` 与 `text_delta`；原始 JSON 参数/回执直接外露 | ① 全链路透传 Pi `thinking_delta` / `text_delta` 分离事件；② **Semantic Action Presenter**：把 7+1 原语映射为中英双语自然语言动作与指标徽章，原始 SQL/JSON 折叠按需展开 |
| **E. CLI 外壳与端联动** | 常驻 TUI REPL + 频率排序斜杠命令（`/compact` `/resume` `/app` `/status`）+ JSON-RPC `app-server` 多端共享 + `open_in_codex` 侧栏联动 | 常驻 REPL + `/` 命令、`!` Shell、`@` 文件、`Esc` 打断排队 + `/remote-control` 跨端接管 + `--teleport` | 单次批处理命令行（跑完即关 Worker）；`runFollowUp()` 未接 CLI/Web | **交互式 CLI REPL**（支持多轮追问、无参数启动、斜杠命令 `/open` `/verify` `/compact` `/status` `/export` `/resume` `/web`）+ **`/web` 一键拉起共享同一 Runtime/Session 的本地 Web 工作台**（保留单次 `--question` 与 `--mode eval` 100% 兼容） |
| **F. Web / Desktop UI** | App Server 驱动桌面/IDE 多栏视图 + `open_in_codex` 文件行级联动 | Claude Code Desktop：会话侧栏 + 聊天气泡/思考折叠 + Diff/Browser/Terminal 可编排右侧画布 + 底部常驻追问框 | `src/web/ui.ts` 全英文硬编码、单轮表单式提交、模态遮罩打断看表、原始 JSON 日志流 | **Phase 2 双栏现代取证工作台**：默认中文 + 中英切换、多轮追问、内联澄清卡（不遮挡右侧表格）、顶部计划条、思考折叠、语义工具卡、右侧 Tab 化取证画布（**视觉与样式待引入 Apple-Style Frontend Skill 后实现**） |

---

## 3. 面向 SheetLens v1.5 的分阶段内化实施蓝图

> **护栏铁律**：所有升级严格遵守 `AGENTS.md` 边界——绝不削弱 5 条确定性门禁、绝不破坏三臂消融评测（`--mode eval` 保持无交互零侵入）、绝不让 LLM 改写 `SessionLedger` 或绕过机械 Audit Trailer。

### Phase 1：Kernel & Runtime 升级（后端内核、持久化与 CLI REPL）

Phase 1 不触碰前端视觉重构，专注于把 Codex 与 Claude Code 最具工程含金量的内核机制沉淀进 `src/runtime/`、`src/cli/` 与 `src/web/session-manager.ts`。

#### 1.1 ReAct 内置轻量控制原语：`update_plan`
- **借鉴来源**：OpenAI Codex `codex-rs/protocol/src/plan_tool.rs` & `core/src/tools/handlers/plan.rs`。
- **落点文件**：`src/contracts.ts`、`src/runtime/tools.ts`、`src/runtime/sheetlens-runtime.ts`、`src/runtime/ledger.ts`。
- **具体设计**：
  - 新增纯控制型原语 `update_plan`（不调用 Python Worker，无外部副作用）：
    ```ts
    export interface PlanStep {
      id: string;
      title: string;
      status: "pending" | "in_progress" | "completed" | "blocked";
    }
    export interface UpdatePlanParams {
      explanation?: string;
      steps: PlanStep[]; // 校验：至多 1 个 step 为 in_progress
    }
    ```
  - `beforeToolCall` 校验至多 1 个 `in_progress`（若模型同时标多个则友好提示纠正）；
  - `afterToolCall` 将最新 `plan` 快照写入 `SessionLedger.currentPlan`，并返回极简文本 `"Plan updated"`（省 Token）；
  - 在 `DEFAULT_ANALYST_SYSTEM_PROMPT` 末尾增加精简提示：面对多步骤复杂脏表调查时用 `update_plan` 维护 3–6 步检查清单并随发现动态更新；简单单步查数可跳过。
  - **评测兼容性**：在 `--mode eval` 下可选择保留或通过开关剥离 `update_plan` 指引（借鉴 Codex `update_plan_instructions.rs`），避免干扰已有基准。

#### 1.2 全链路 `thinking_delta` 推理流与事件分离
- **借鉴来源**：OpenAI Codex `AgentReasoning*` 协议分离 + Pi 1.7.0 `AssistantMessageEvent`（`thinking_start` / `thinking_delta` / `thinking_end` / `text_delta`）。
- **落点文件**：`src/runtime/sheetlens-runtime.ts`、`src/web/trace-replay.ts`、`src/web/session-manager.ts`、`src/cli/args.ts`。
- **具体设计**：
  - 修复 `src/web/trace-replay.ts:44-57`：将 `extractTextDeltaFromEvent()` 升级为 `extractMessageUpdateFromEvent()`，严格按 `assistantMessageEvent.type` 区分：
    - `thinking_start` / `thinking_delta` / `thinking_end` → 发射独立事件 `thinking_update`（含 `delta`、`fullThinking`、`durationMs`）；
    - `text_start` / `text_delta` / `text_end` → 发射 `message_update`（仅含正文 `delta` 与 `fullText`）。
  - 在 `SheetLensRuntimeOptions` 与 CLI/Web 配置中放开 `thinkingLevel`（默认：当模型 `model.reasoning === true` 时自动设为 `"medium"`，否则 `"off"`，并允许 `--thinking <off|low|medium|high>` 覆盖）。
  - 同时记录推理文本到 `TraceReplayEvent`（`type: "thinking"`），离线 HTML 轨迹回放也能折叠查看推理过程。

#### 1.3 Token 感知的多层上下文工程与 `SessionLedger` 机械重注压缩
- **借鉴来源**：Codex `compact.rs`（`WorldState` 重建 + 交接摘要）+ Claude Code `prompt-caching.md`（前缀稳态）& `context-window.md`（机械重注 + 防抖动熔断）。
- **落点文件**：新建 `src/runtime/compaction.ts`，集成到 `src/runtime/sheetlens-runtime.ts`。
- **具体设计**：
  - **稳态前缀原则**：保持 `DEFAULT_ANALYST_SYSTEM_PROMPT` 与工具列表在会话全程不变；动态信息（澄清答复、工作簿记忆、`--verify` 重试指令、压缩交接）全部以消息形式追加，最大化 DeepSeek / Claude / OpenAI 的 Prefix Cache 命中率。
  - **三层渐进控制**：
    1. *Layer 1（现有增强）*：`transformContext` 继续对 `>4` 轮的 `peek_region` 与被取代的 `normalize_region` 做无损视图折叠；同时对超长 `search_workbook` 结果做 Token 上限截断。
    2. *Layer 2（Auto / Manual Compaction）*：追踪累计输入 Token（优先读 Pi `AssistantMessage.usage.input`，无 usage 时按 `chars / 3.5` 保守估算）。当估算上下文达到 `model.contextWindow * 0.75` 或用户执行 `/compact [focus]` 时触发压缩：
       - 调用当前模型以 Codex 式「交接摘要 Prompt」压缩早期对话；
       - **SheetLens 专属机械重注块（Deterministic Post-Compact Anchor）**：由 TS Runtime 从 `SessionLedger` 机械拼装只读上下文锚点注入新窗口开头——包含：① `workbookMeta` 摘要（工作表清单与隐患计数）；② 所有 `activeTables` 的 `table_id` / 源范围 / 列 Schema / `gate_overrides` / `reconciliation_mismatches`；③ 已执行 `executedQueries` 的 `query_id` + SQL + 行数索引；④ 已确认的 `clarifications` 口径；⑤ 当前 `currentPlan`。
       - **防抖动熔断**：连续 2 次压缩后仍超 85% 窗口则停止自动压缩并提示用户导出/新开会话（借鉴 Claude Code Thrashing Guard）。
  - **向外发射**：压缩前后发射 `context_compaction_start` / `context_compaction_end`（含 `tokensBefore`、`tokensAfter`、`preservedTables`、`preservedQueries`），供 CLI/Web 展示。

#### 1.4 持久化 Rollout 日志、会话恢复与工作簿记忆
- **借鉴来源**：Codex `rollout/` JSONL + Claude Code `sessions.md` & `memory.md`（`CLAUDE.md` + `MEMORY.md` 双轨）。
- **落点文件**：新建 `src/runtime/session-store.ts`、`src/runtime/memory.ts`，集成到 `src/runtime/sheetlens-runtime.ts`、`src/web/session-manager.ts`。
- **具体设计**：
  - **Rollout 持久化（默认目录 `.sheetlens/sessions/<sessionId>/`）**：
    - `meta.json`：会话 ID、工作簿路径与 SHA-256 指纹、标题、模型、创建时间、最后活跃时间、状态；
    - `rollout.jsonl`：append-only 追加每条用户消息、助手回复（含 thinking）、工具调用/结果摘要、澄清决策、压缩检查点与 Critic 判定；
    - `ledger.json`：`SessionLedger` 可序列化快照（配合 Python Worker 同目录下的持久 `.duckdb` 文件，恢复会话时直接重挂 DuckDB 并恢复规范表，无需重跑解析！）。
  - **会话恢复与列举**：
    - CLI 支持 `--resume [sessionId]`、`--continue`；
    - Web `WebSessionManager` 启动时扫描 `sessionsDir` 恢复历史会话列表（只读回放即时可用；用户发追问时按需懒拉起 Python Worker 与 `SheetLensRuntime`）。
  - **轻量双轨工作簿记忆（非侵入、受门禁约束）**：
    - **人工规则文件**：若工作簿同目录或当前工作区存在 `SHEETLENS.md`（或 `.sheetlens/rules.md`），启动时注入初始上下文（硬预算上限 16KB，借鉴 Codex `project_doc_max_bytes`）；
    - **自动口径记忆**：当用户在 `request_clarification` 中确认了某个口径（或通过 `/remember` 显式保存），按工作簿指纹/表头签名摘要沉淀到 `~/.sheetlens/memory/MEMORY.md`（借鉴 Claude Code 200 行 / 25KB 启动预算上限）。启动新会话遇到相同结构工作簿时作为「历史参考口径」注入上下文——**绝不自动跳过 5 条确定性门禁**。

#### 1.5 交互式 CLI REPL 与 `/web` 桥接
- **借鉴来源**：Codex `slash_command.rs` + `/app`；Claude Code REPL + `/remote-control`。
- **落点文件**：新建 `src/cli/repl.ts`、`src/cli/presenter.ts`，更新 `src/cli/runner.ts` 与 `src/cli/args.ts`。
- **具体设计**：
  - **兼容策略**：传入 `-q / --question` 或 `--mode eval` 时，100% 走现有非交互单轮模式（零破坏现有测试与三臂评测）。
  - **无 `-q` 或传入 `--repl` 时进入常驻交互模式**（支持 `sheetlens [workbook.xlsx]` 直接进入）：
    - 复用同一个 `SheetLensRuntime`（通过 `run()` + `runFollowUp()`），实现真正的多轮连续取证；
    - 流式终端展示：思考流以灰字折叠摘要输出 → 工具调用经 `Semantic Action Presenter` 输出人类可读中文/英文动作行（如 `▸ 规范化区域 销售汇总!A3:H45 → 42 行，排除 3 条小计，勾稽核验通过`）→ 最终 Markdown 回答 + 精简审计尾注；
    - **斜杠命令集**：
      - `/open <path>`：打开/切换工作簿；
      - `/verify [on|off]`：切换独立 Critic 深度质控；
      - `/compact [focus]`：手动触发上下文压缩并展示前后 Token 对比；
      - `/plan`：查看当前调查计划清单；
      - `/status`：显示模型、估算 Token 占用、已规范表、已执行查询与门禁告警；
      - `/export <html|xlsx|csv>`：快速触发导出；
      - `/resume [id]`：列出并恢复历史会话；
      - `/web`：在后台拉起本地 Web 证据工作台（复用当前已运行的 `SheetLensRuntime` 与 `SessionLedger`，无需重新上传文件！），打印并自动打开 `http://127.0.0.1:<port>/?session=<sessionId>`；
      - `/help`、`/exit`。

---

### Phase 2：Apple-Style Frontend Evidence Workbench（数据契约先行，视觉待 Skill 就位）

> [!IMPORTANT]
> **明确分工边界**：Phase 2 的**后端 HTTP/SSE 协议与前端数据结构**在本阶段先设计完备；**所有视觉设计、CSS 体系、排版、暗亮色标与交互动效，待用户提供 Apple-Style Frontend Skill 后再进行 UI 落地**，不在此时盲写简陋样式。

#### 2.1 Web 后端与 SSE 协议升级（为现代 Workbench 准备完备数据面）
落点：`src/web/server.ts`、`src/web/session-manager.ts`、`src/web/presenter.ts`（与 CLI 复用同一套语义翻译层）。

1. **多轮追问与会话管理 REST API**：
   - `GET /api/sessions`：列出内存 + 磁盘持久化的历史会话（`sessionId`, `title`, `workbookName`, `updatedAt`, `status`, `turnCount`）；
   - `POST /api/sessions`：新建会话（上传工作簿或通过 CLI `/web` 挂载本地路径）；
   - `POST /api/sessions/:id/messages`（新增！）：调用 `runtime.runFollowUp(prompt, { verify })` 发起多轮追问，复用同一 SSE 流推送增量事件；
   - `POST /api/sessions/:id/compact`（新增！）：在 Web 端一键触发手动上下文压缩；
   - `POST /api/sessions/:id/abort`（新增！）：触发 `runtime.abort()` 中断当前推理，保留已完成工作（对标 Claude Code `Esc`）；
   - 保留现有 `GET /api/sessions/:id/events`（SSE）、`POST /api/sessions/:id/clarifications`、`GET /api/sessions/:id/sheet-window`、`GET /api/sessions/:id/deliverables/:filename`。

2. **升级后的 SSE 语义事件契约**：
   | SSE Event | 载荷关键字段 | 前端消费用途 |
   | :--- | :--- | :--- |
   | `user_message` | `turnIndex`, `text`, `timestamp` | 渲染多轮对话中的用户气泡 |
   | `plan_update` | `explanation`, `steps: [{ id, title, status }]` | 更新顶部 Sticky Plan Checklist |
   | `thinking_update` | `actor`, `delta`, `fullThinking`, `isDone`, `durationMs` | 渲染可折叠思维链卡片（结束后自动折叠） |
   | `message_update` | `actor`, `delta`, `fullText` | 流式渲染 Markdown 结论正文 + 可点击 `[q_xx]` 角标 |
   | `tool_execution_start` | `actor`, `toolCallId`, `toolName`, `semantic: { title, subtitle, category }`, `args` | 渲染语义化动作行（进行中状态） |
   | `tool_execution_end` | `actor`, `toolCallId`, `toolName`, `status`, `durationMs`, `semantic: { title, summaryBadge, metrics }`, `focusTarget?: { sheet, startRow, endRow }`, `gatesAndTraps`, `envelope` | 更新为完成/警告徽章；支持点击展开原始 SQL/JSON；可触发右侧画布自动定位 |
   | `context_compaction` | `phase: "start" \| "end"`, `tokensBefore`, `tokensAfter`, `preservedTables`, `preservedQueries` | 对话流内展示柔和的“上下文已压缩”分割条 |
   | `clarification_requested` / `clarification_resolved` | `toolCallId`, `ambiguity_type`, `summary_with_findings`, `options`, `default_option_id` | 对话流内渲染**内联澄清卡**（不遮挡右侧表格！） |
   | `critic_verdict` | `verdict`, `allVerdicts` | 渲染独立质控红绿灯徽章与发现列表 |
   | `turn_complete` / `session_complete` | `turnIndex`, `answerText`, `auditTrailer`, `deliverables`, `usage` | 解锁多轮输入框、更新交付物与审计摘要 |

3. **国际化（i18n）默认中文 + 中英切换**：
   - 将全量 UI 文案、空状态、按钮、图例、门禁解释与 `Semantic Action Presenter` 模板收口到 `zh-CN` / `en-US` 双语字典；
   - 默认 `zh-CN`（也可根据浏览器语言或右上角切换按钮即时切换，解决用户反馈的“打开 Web 全是英文”问题）。

#### 2.2 Workbench 结构蓝图（交接给 Apple-Style Frontend Skill 的架构输入）
当进入 Phase 2 UI 开发并加载 Apple-Style Frontend Skill 时，前端页面只需消费上述 REST + SSE 契约，按以下 4 块结构化区域组织即可：
- **可收起左侧导航栏**：历史会话列表、新建调查、工作簿元信息与记忆开关；
- **主左栏（Conversation & Reasoning Stream）**：Sticky 计划进度条 + 多轮消息流（用户气泡 / 折叠思考块 / 语义工具动作组 / 内联澄清卡 / Markdown 答案与 `[q_xx]` 证据胶囊 / 折叠审计尾注）+ 底部常驻多轮输入框（支持拖拽换表、`--verify` 开关、中止与 `/compact`）；
- **主右栏（Live Evidence Canvas）**：分段控制器切换 `原始表格取证` / `规范表与 SQL` / `质控与门禁` / `交付物报告`，与左侧 `[q_xx]` 及 `focusTarget` 双向联动高亮；
- **零外部 CDN 离线约束**：继续保持单机离线可用（若引入前端构建，打包为本地静态资源由 `src/web/server.ts` 托管，离线 HTML 报告仍保持 100% 单文件自包含）。

---

## 4. 一手参考索引（Primary Source Citations）

### OpenAI Codex (`github.com/openai/codex` @ `39e7013b3fe7639f6f64e5dd3c0f9ed16729dc4c`)
- **动态规划 (`update_plan`)**：
  - `codex-rs/protocol/src/plan_tool.rs`（`StepStatus`, `PlanItemArg`, `UpdatePlanArgs`）
  - `codex-rs/core/src/tools/handlers/plan.rs`（`PlanHandler`, `CoreToolRuntime::is_builtin_control_tool`, `EventMsg::PlanUpdate`）
  - `codex-rs/core/src/tools/handlers/plan_spec.rs`（Tool JSON Schema & 单 `in_progress` 约束）
  - `codex-rs/prompts/src/update_plan_instructions.rs`（可剥离清单提示词）
  - `codex-rs/tui/src/history_cell/plans.rs`（`PlanUpdateCell` 勾选渲染）
- **上下文工程与多层压缩**：
  - `codex-rs/core/src/compact.rs`（`COMPACT_USER_MESSAGE_MAX_TOKENS = 20_000`, `build_compaction_replacement_history`, pre/post-compact hooks）
  - `codex-rs/core/src/compact_token_budget.rs` & `codex-rs/core/src/session/token_budget.rs`（Token 预算提醒与无摘要换窗）
  - `codex-rs/core/src/compact_retained_tool_outputs.rs`（跨窗口保留关键工具输出）
  - `codex-rs/core/src/session/async_compaction.rs`（基于 `async_compaction_threshold_percent` 的后台投机压缩）
  - `codex-rs/core/src/context_manager/history.rs`（只读历史投影与输出 Token 截断）
  - `codex-rs/prompts/templates/compact/prompt.md` & `summary_prefix.md`（上下文交接摘要模板）
- **会话持久化与两阶段记忆**：
  - `codex-rs/rollout/src/lib.rs`（JSONL `RolloutLine`, `sessions/` & `archived_sessions/`, `state_db`）
  - `codex-rs/core/src/agents_md.rs`（`AGENTS.md` / `AGENTS.override.md` 向上探测与 `project_doc_max_bytes` 预算）
  - `codex-rs/memories/README.md`（Phase 1 逐 Rollout 并行抽取+脱敏 → Phase 2 Git 基线增量全局巩固）
- **推理流、语义工具渲染、CLI 与跨端桥接**：
  - `codex-rs/protocol/src/protocol.rs`（`AgentReasoningEvent`, `AgentReasoningRawContentEvent`, `AgentReasoningSectionBreakEvent`, `ContextCompactedEvent`, `PlanUpdate`）
  - `codex-rs/protocol/src/items.rs`（`TurnItem` 类型体系）
  - `codex-rs/tui/src/history_cell/activity_group.rs` & `codex-rs/tui/src/exec_cell/render.rs`（`TOOL_CALL_MAX_LINES = 5` 与活动归并）
  - `codex-rs/tui/src/slash_command.rs`（高频排序斜杠命令与 `/app` 切桌面端）
  - `codex-rs/tui/src/open_in_codex.rs`（Agent 驱动侧栏文件与行号高亮）
  - `codex-rs/app-server/README.md`（JSON-RPC 多端共享会话与审批重放协议）

### Anthropic Claude Code（官方文档与工程文章）
- **Agent Loop 与工具体系**：
  - `https://code.claude.com/docs/en/how-claude-code-works.md`（Gather context / Take action / Verify results 融合循环与自动压缩防抖动）
  - `https://code.claude.com/docs/en/tools-reference.md`（`TaskCreate`/`TaskUpdate`/`TaskList` 取代 `TodoWrite`、`EnterPlanMode`/`ExitPlanMode`、`AskUserQuestion`、`ToolSearch`）
- **上下文工程与 Prompt Caching**：
  - `https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents`（Context Rot、Just-in-Time Retrieval、Hybrid 上下文策略）
  - `https://code.claude.com/docs/en/prompt-caching.md`（System → Project → Conversation 三层前缀顺序与 MCP 延迟加载锁表）
  - `https://code.claude.com/docs/en/context-window.md`（`/compact <focus>`、`/rewind` 局部摘要、`/autocompact` 及压缩后机械重注规则）
- **记忆与会话管理**：
  - `https://code.claude.com/docs/en/memory.md`（`CLAUDE.md` vs Auto Memory `MEMORY.md` 前 200 行/25KB，软上下文与 `PreToolUse` 硬门禁分离）
  - `https://code.claude.com/docs/en/sessions.md`（`--continue`、`--resume`、`--fork-session`、跨 Worktree 会话存储）
- **交互模式、CLI 与 Desktop/Web UI**：
  - `https://code.claude.com/docs/en/interactive-mode.md` & `commands.md`（`Ctrl+O` 透视、`Ctrl+T` 任务清单、`Esc` 打断排队、`/` `!` `@` 快捷触发）
  - `https://code.claude.com/docs/en/desktop.md`、`remote-control.md` & `claude-code-on-the-web.md`（Code Tab 双栏/多面板工作台、会话侧栏、`/remote-control` 跨端接管）

### SheetLens v1 现网对照文件
- `src/runtime/sheetlens-runtime.ts`（`thinkingLevel` 默认 `"off"`、`runFollowUp()` 已具备、`foldContextMessages()` 固定 4 轮滑窗）
- `src/runtime/ledger.ts`（权威 `SessionLedger` 与 `MechanicalAuditTrailer`）
- `src/web/trace-replay.ts`（`extractTextDeltaFromEvent()` 未区分 `thinking_delta` 与 `text_delta`）
- `src/web/session-manager.ts` & `src/web/server.ts`（内存 `Map` 会话、缺少追问与压缩接口）
- `src/web/ui.ts`（全英文单轮表单式界面、模态弹窗遮挡表格）
- `src/cli/runner.ts` & `src/cli/args.ts`（单次批处理 CLI，缺 REPL 与 `/web` 激活）
