# AGENTS.md

## 项目主旨

**SheetLens**：一个面向真实企业“非一维脏表格”（多级合并表头、单 Sheet 多子表、小计/合计行混杂、隐藏行、单位混用、公式报错/未缓存与备注干扰等）的**企业级表格智能工作台（审 · 算 · 改 · 报一体化）**。它延续 `Boring Harness` 的“协议级确定性护栏 + 洁净基线消融”方法论，只围绕**表格与表格衍生交付物**做深，建立超越通用 Coding Agent（Codex / Claude Code）的垂直护城河。

- **v1 已交付基线（只读取证与消融闭环）**：基于 Pi 自主推理循环（`@earendil-works/pi-agent-core` + `@earendil-works/pi-ai`）+ Python 3.12 常驻 Worker（Hybrid OOXML 读取 + per-session DuckDB + `sqlglot`），落地 7 个正交表格原语、5 条确定性门禁（`G1`–`G5`）、表/查询两级 **Analytical Trap**、3 级 **Cell Provenance**、独立零先验 **Independent Critic (`--verify`)** 与 44 题三臂消融评测（0.0% 静默错误、97.7% 溯源准确、Open-Ended +13.3 pp）。所有 v1 单表契约与单元测试在 v2 中保持 100% 向后兼容。
- **v2 核心升级方向（审 · 算 · 改 · 报一体化产品）**：
  1. **多工作簿 `Workbook Workspace`、安全隔离写表与周期复跑（[ADR-0004](docs/adr/0004-hybrid-guarded-write-engine-and-post-write-gates.md)）**：单会话支持多张 `.xlsx`/`.csv`（`wb_01`, `wb_02`…）进统一 DuckDB 跨表联查与四桶 **Reconciliation Summary**（含大平表/大 CSV 直通 DuckDB 防 OOM 与成品表一键转正回 `wb_N`）；新增**独立短生命周期子进程沙箱**原语 `transform_workbook` 生成带真公式的 **Derived Workbook**（普通无复杂对象模板表支持 Copy 增量填数；含图表/透视表/宏的原表显式披露并干净新建）；写后强制执行分层 **Post-Write Gate**（`verify_xlsx` 行高/列宽/格式/平滑折线校验 + 自动探测 LibreOffice Headless 全表公式重算，明确区分 `recalculated_verified` 绿标与 `static_only_uncached` 黄标）并输出业务级 **Workbook Diff**；支持一键导出/套用轻量 **Table Recipe**（`recipe.json`）实现周期性报表同口径复跑与结构漂移检测。
  2. **隔离 `Report Designer` 子代理与可定制离线 HTML 报告（[ADR-0005](docs/adr/0005-isolated-report-designer-subagent-and-verified-custom-html.md)）**：先 3 秒确认 **Outline & Visual Plan**，主循环打包 **Verified Data Bundle** 交给隔离上下文的 **Report Designer**，按 `huashu-excel` 咨询级方法论生成纯离线单文件 HTML **Evidence Report**；通过基于 `data-query-ref` + `data-raw-value` 的**单位缩放感知数字门禁**（防误杀“6,700 万 / 0.67 亿 / 23.5%”）与 SVG 校验；支持 `v1/v2/v3` 版本快照回滚、多轮局部修改与单张 SVG 一键导出 PNG 贴 PPT/微信。
  3. **按需加载的内置 `Domain Playbook`（表格专项强化）**：仿 Claude Code Skills 机制，首批内置 5 个高频企业表格 Playbook（`dirty-table-audit`、`multi-table-consolidate`、`reconciliation-check`、`excel-craft-builder`、`executive-report-design`）并支持企业自定义扩展目录，在不污染 Prompt Cache 的前提下提供领域级专项强化。
  4. **可上线单容器三方活体联动工作台与安全 BYOK（[ADR-0006](docs/adr/0006-single-container-react-workbench-and-stateless-byok.md)）**：Vite + React 19 + Tailwind 三栏现代工作台由现有 TS App-Server 统一托管（单 `Dockerfile` 含 LibreOffice Headless + **`fonts-noto-cjk` 中文字体**）；支持脱离静态白名单的任意自定义模型 BYOK + SSRF 私网防护 + 严格 `sandbox="allow-scripts"`（禁止 `allow-same-origin`）报告预览隔离；核心差异化交付**源表框选直问 ↔ 成品表在线网格与公式透视 ↔ 报告点击直达源表高亮行**的三方活体联动、四桶对账视口与一键 `.zip` 打包交付。
- **明确边界**：专注表格与表格衍生交付物（`.xlsx`/`.csv`/离线 HTML 报告），不做 `.xls` / OCR / `.docx` / PPT / 通用写代码 / 重型多租户 SaaS 账号计费；语音输入与复杂 CLI REPL 交互命令延后至 v2.1；**绝不原地改写任何上传源文件**。
- **v2 验证标准与迭代节奏**：按 **v2-M1（多工作簿防 OOM + 独立子进程写表 & 分层 Post-Write Gate + 内置 Playbooks + Table Recipe）→ v2-M2（Outline-First Report Designer + 缩放感知 HTML 门禁 & 版本回滚 + App-Server 安全 BYOK/SSRF 与最小 React 三栏报告预览壳实时联调）→ v2-M3（完整三方活体联动工作台 + 成品表网格公式透视 + 完整 BYOK Settings + 含中文字体 Docker）→ v2-M4（Track 4 多表写表评测 + 大表/安全回归 + HTML 质量烟测 + 轨迹精调）** 推进。

## Agent skills

### Issue tracker

Issues and specs are tracked as local markdown files under `.scratch/<feature>/`. See `docs/agents/issue-tracker.md`.

### Triage labels

Uses the default five triage labels (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout (`GLOSSARY.md` and `docs/adr/` at the repo root). See `docs/agents/domain.md`.
