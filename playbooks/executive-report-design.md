---
name: executive-report-design
description: "咨询级离线 HTML 分析报告设计手册：Outline-First 确认、5-Token Design Plan、结论先行与基线层、诚实内联 SVG 图表与可溯源数字绑定"
triggers:
  - "定制分析报告"
  - "HTML 报告"
  - "给领导看"
  - "汇报材料"
  - "executive report"
  - "generate_report"
version: "1.0.0"
---

# 咨询级离线 HTML 报告设计手册（`executive-report-design`）

> 适用场景：通过 `generate_report` / `revise_report` 驱动隔离上下文的 `Report Designer` 子代理，为真实业务读者量身定制 100% 离线、高审美、数字可溯源的单文件 HTML **Evidence Report**。

## 一、Outline-First 快速对齐（动笔前 3 秒确认）

在开放式报告请求下，**在消耗大量 Token 编写完整 HTML 之前**，先向用户快速确认报告大纲与视觉计划（若用户已给出明确结构或套用了含 `reportDesignPlan` 的 `Table Recipe`，可直接跳过确认）：
1. **目标读者与阅读场景**（如管理层 3 分钟决策简报 / 财务月度复盘 / 渠道运营诊断）；
2. **3 条核心结论标题**（演绎结构、结论先行，而非“第一章数据概览”）；
3. **计划图表清单**（每张图回答一个具体业务问题，注明图型）；
4. **5-Token 视觉风格方向**（或基于用户上传参考样例蒸馏出的风格摘要）。

## 二、5-Token Design Plan（拒绝套模板，先定设计语言）

每份报告在 `<style>` 顶部必须声明注释块 `/* Design Plan ... */` 并映射到 CSS 变量（`:root`）：
1. **Palette（配色系统）**：底色、主墨色、1 个核心强调色、1 个警示/负向色、柔和中性灰（克制留白，拒绝廉价彩虹渐变与深色大黑块印刷灾难）；
2. **Typography（字体层级）**：无依赖系统 CJK + 拉丁字体栈（`PingFang SC`, `Noto Sans CJK SC`, `Microsoft YaHei`, `Inter`, `system-ui`），数字列统一启用 `font-variant-numeric: tabular-nums`；
3. **Layout & Rhythm（版式节奏）**：清晰栅格、首屏 10 秒看懂结论（Hero + KPI 带），章节间充足留白，配套 `@media print` 分页保护（`break-inside: avoid`）；
4. **Chart Grammar（图表语法）**：全内联 `<svg viewBox="...">`，标签直接标注（减少来回扫视），禁用无意义 3D 效果与截断 Y 轴；
5. **Reference Style Distillation（客户参考风格蒸馏）**：若用户上传参考 HTML/文本/截图说明，只吸收其 5 项设计 Token（配色、排版密度、标题语气、卡片风格、表格线型），严禁整段抄袭或引入外链。

## 三、内容架构铁律

1. **结论先行（Conclusion-First Hero）**：标题即观点，首屏给出 2–4 张高信号 KPI 卡片与核心行动建议；
2. **基线语境层（Baseline Layer）**：解释“这个数字算好还是算坏”（同比、环比、预算目标、中位数/IQR 分位或行业基线；若无外部基准，显式标注“本次分析未引入外部行业基准”）；
3. **事实与判断分离**：数据事实明确标注来源与口径，战略建议标明证据强度与预期影响；
4. **折叠审计附录（`<details>` Audit Appendix）**：在报告底部以折叠 `<details>` 收纳完整口径声明、数据体检异常（隐藏行/小计差额/公式报错）、分析陷阱与引用查询清单，既不打扰高管阅读，又经得起随时追问。

## 四、强制数字绑定与离线门禁（`verify_report_html`）

1. **100% 离线自包含**：严禁任何 `http://` 或 `https://` 外链（无 CDN CSS、无 Google Fonts、无远程 JS/图片）。
2. **结构化数字溯源绑定**：
   - 每个 `.kpi-value`、`[data-kpi]` 与正文核心结论数字，必须携带 `data-query-ref="q_XX"` 与 `data-raw-value="<原始精确数值>"`（或 `data-cell-ref="Sheet!A1"`）；
   - 展示文本允许合规单位缩放（如 `67000000` 展示为 `6,700 万` 或 `0.67 亿`，`0.235` 展示为 `23.5%`），但**必须保持正负号一致**且单位词（`万`/`亿`/`K`/`%`/`pp`）必须显式出现在元素或紧邻单位标签中；
   - 严禁出现 `undefined`、`NaN`、`None` 或未绑定的编造 KPI。
3. **诚实内联 SVG 图表**：
   - 每个 `<svg>` 必须声明合法 `viewBox`；
   - 柱状图/条形图必须从 `0` 基线起步；
   - 可点击图表元素附带 `data-query-ref="q_XX"` 以支持工作台联动高亮源表行与单图导出 PNG。
4. **多轮局部修改（`revise_report`）**：后续微调配色、删改段落、新增图表时，优先读取最新版本快照并局部补丁（`patch_report_html`），保留已有已验数字绑定与版本快照可回滚性。
