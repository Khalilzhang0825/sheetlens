# AGENTS.md

## 项目主旨

**SheetLens**：一个面向真实企业“非一维脏表格”（多级合并表头、单 Sheet 多子表、小计/合计行混杂、隐藏行、单位混用、公式报错/未缓存与备注干扰等）的**自主调查与可溯源分析 Agent**（将 `Boring Harness` 的“协议级确定性护栏 + 洁净基线消融”方法论从 Coding Agent 泛化到企业数据/文档 Agent；v1 目标：2–4 周按 M1→M4 交付可演示、可复现评测的开源成品）。

- **真 Agent 范式（Runtime 协议约束，而非固定 Workflow 或靠自律的 Prompt Skill）**：基于 Pi 自主推理循环（无固定线性链路），TS Runtime 持有唯一权威 `SessionLedger` 并通过严格结构化 Tool Calling I/O 契约、`beforeToolCall` 拦截、`transformContext` 滑窗折叠与机械拼接 Audit Trailer 约束 **7 个正交表格原语**——`inspect_workbook`（全局 **Sheet Map**）、`search_workbook`（跨 Sheet 检索）、`peek_region`（局部细节，`max_rows=40` 附轻警报）、`normalize_region`（显式覆写参数生成 **Canonical Table** + Tukey 五数概括 + 表级 **Analytical Trap** 扫描 + 5 门禁）、`query_canonical`（只读 DuckDB SQL 颁发缓存 `query_id` + 查询级陷阱联动 + 3 级粒度 **Cell Provenance**）、`export_deliverable`（干净 CSV/XLSX、安全 **Annotated Copy** 副本，或严格走 `query_id` 句柄绑定的离线 HTML **Evidence Report**，仅 Bar/Line 内联 SVG）、`request_clarification`（统一 `ClarificationHandler` 实现三端 HITL，强制先摸底带异常去对齐）。
- **Runtime 原生独立质控（`--verify` 深度模式）**：TS Runtime 将结论与 `SessionLedger` 查询记录打包为 `VerificationPacket`，拉起零先验 **Independent Critic** Pi 子循环（授只读原语含只读 `query_canonical`，`max_steps=5`，严格 JSON Verdict）；`FAIL` 最多打回主 Agent 1 次，仍冲突则机械披露 `CRITIC_UNRESOLVED_CONFLICT`。
- **5 条高 ROI 确定性门禁（护栏而非死锁轨道）**：① 结构边界与多级合并表头；② **分层**小计（`group`）/总计（`total`）与横向合计列隔离 + **Reconciliation Mismatch** 账实勾稽（无合计行标注 `no_source_checksum`）；③ 隐藏行列与筛选态显式披露；④ 公式错误值/未缓存公式阻断（Hybrid OOXML 读取：值/日期走 `calamine`/`openpyxl` + 稀疏流式 XML 扫 `<f>`/`<v>`）+ 日期与长编码失真保护；⑤ 单位与量纲冲突（同列混用 `SOFT_BLOCK`，量级怀疑降为 `WARN`）。严格区分物理不建表的 `HARD_BLOCK` 与允许带理由记录 **Gate Override** 并由 Runtime 机械披露的 `SOFT_BLOCK / CLARIFY / WARN`。
- **产品与技术形态**：TypeScript（`@earendil-works/pi-agent-core` + `@earendil-works/pi-ai`）独立 Agent 运行时（CLI 支持无人值守三臂评测 + 轻量只读证据 Web 视口，工期紧时可降级为 CLI 生成带轨迹回放的离线 HTML 报告）；`uv` 托管 **Python 3.12** Session 级常驻 Worker（`os.dup(1)` 独占 stdio NDJSON + 每会话独立 `.duckdb` 1GB/15s 限额 + 自动重启重挂）。
- **输入与交付边界**：v1 以 `.xlsx` 为一等公民（`.csv` 走适用门禁子集），不做 `.xls` / OCR / LibreOffice / `.docx` / PPT / Playwright / 饼图；**绝不原地改写原始数据格或旧公式**——`Annotated Copy` 检测到图表/透视表/宏自动降级为独立《异常审计与标准表》工作簿。
- **验证标准与迭代节奏**：执行严格 **三臂消融（3-Arm Ablation）**——Arm A（裸跑 Pi + `run_python`）vs Arm B（裸跑 Pi + `run_python` + 同源防错 Checklist Prompt）vs Arm C（`SheetLens` + 可选 Critic），在 **`MiMoTable` 官方只读精选子集（30–50 题）**与**10 份高仿真中国式企业开放调查脏表**上分轨、按难度分桶（`Clean / Messy / Open-Ended`）独立计分；按 **M1 Python 脏表内核 → M2 Pi Runtime 7 原语与 Critic CLI → M3 双轨三臂消融 Eval → M4 HTML Evidence Report、轻量只读 Web 视口与开源发布** 推进。

## Agent skills

### Issue tracker

Issues and specs are tracked as local markdown files under `.scratch/<feature>/`. See `docs/agents/issue-tracker.md`.

### Triage labels

Uses the default five triage labels (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout (`GLOSSARY.md` and `docs/adr/` at the repo root). See `docs/agents/domain.md`.
