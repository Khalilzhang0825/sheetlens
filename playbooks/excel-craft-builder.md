---
name: excel-craft-builder
description: "构建带真公式、出版级排版的 Excel 成品工作簿：严格区分 Copy-and-Augment 与 Clean Rebuild，满足 verify_xlsx 与 LibreOffice 重算门禁"
triggers:
  - "生成成品表"
  - "写回 Excel"
  - "填模板"
  - "带公式导出"
  - "excel craft"
  - "transform_workbook"
version: "1.0.0"
---

# 出版级 Excel 成品表构建手册（`excel-craft-builder`）

> 适用场景：通过 `transform_workbook` 生成包含真实 Excel 公式、规范排版与可视化图表的 **Derived Workbook（成品工作簿 `.xlsx`）**。绝不原地改写任何上传源文件。

## 一、两种安全写表模式（必须显式区分）

在调用 `transform_workbook` 前，必须根据 `inspect_workbook` 返回的 `has_complex_objects` 决定写入模式：

1. **模式 A：Copy-and-Augment（模板保真增量填数）**
   - **适用前提**：目标模板为普通样式工作簿，且 **`has_complex_objects = false`**（不含图表、透视表、VBA 宏、ActiveX 控件或外部链接）。
   - **做法**：设置 `write_mode = "copy_augment"` 与 `base_workbook_id`，沙箱会先将源表只读复制到 `deliverables/` 副本，再在其上精准填充数据、追加计算列或汇总公式，最大限度保留企业既有 LOGO、配色、边框与打印版式。
2. **模式 B：Clean Rebuild（干净新建工作簿）**
   - **适用前提**：任意引用源表 **`has_complex_objects = true`**（含图表/透视表/VBA 宏，因 `openpyxl` 保存会破坏或丢失复杂对象 XML），或属于多工作簿合并/新建分析底稿任务。
   - **做法**：设置 `write_mode = "clean_rebuild"`，向用户**显式披露**原表含复杂对象因此采用干净新建而非原地保真保存；从零构建清晰的多 Sheet 结构，必要时使用原生 `openpyxl` 图表重建关键可视化。

## 二、两种 Sheet 的排版铁律（参考 `huashu-excel` 工艺）

1. **Report Sheet（看板/汇报页）**：
   - 首行放置标题与口径副标题（时间窗口、单位、数据来源）；
   - 紧接核心 KPI 摘要区（带真实汇总公式）与主结论表；
   - 合并单元格仅用于标题栏或跨列分组表头，**禁止在数据明细区随意合并**；
   - 关闭网格线或保持克制浅灰细边框，视觉层次分明（标题色、表头深色底白字或柔和浅底深字、合计行加粗顶单底双边框）。
2. **Data Sheet（底表/明细页）**：
   - 严格一维关系表结构：**无合并单元格、无空表头、无混杂小计行**；
   - **必须设置冻结窗格（`ws.freeze_panes = "A2"`）** 并开启自动筛选（`auto_filter`），方便财务/业务二次透视。

## 三、公式与数字格式工艺（零硬编码原则）

1. **真实动态公式优先**：所有合计、小计、占比、同比、环比、毛利率、对账差额一律写原生 Excel 公式（`SUM`、`SUMIFS`、`COUNTIFS`、`AVERAGEIFS`、`IFERROR(..., 0)`、`INDEX/MATCH`），**禁止把 Python 算好的静态数硬塞进合计格**。
2. **兼容性注意**：优先使用通用函数（`SUMIFS`、`INDEX/MATCH`、`IFERROR`），仅在明确需要时使用 `XLOOKUP`（并注意 LibreOffice / 旧版 Excel 兼容性）。
3. **显式数字格式（`number_format`）**：
   - 金额：`#,##0.00` 或 `¥#,##0.00`（整数大额用 `#,##0`）；
   - 百分比：`0.0%` 或 `0.00%`；
   - 日期：`yyyy-mm-dd`；
   - 编码/单号/邮编：强制文本格式 `@`，严防前导零丢失或科学计数法。
4. **图表工艺**：折线图必须显式设置 **`series.smooth = False`**（禁止平滑曲线制造虚假极值），柱状图从 0 基线起步，图例与标题清晰无遮挡。

## 四、防裁字与排版卫生（满足 `verify_xlsx` 与 LibreOffice 门禁）

1. **列宽按中英文视觉宽度精确估算**：中文/全角字符按 `2.0` 宽度、ASCII 按 `1.05` 宽度计算，再加 `4` 个字符余量并考虑数字格式（千分位、货币符号、百分号），彻底消灭 `####`。
2. **合并单元格与换行文本必须显式算行高**：对 `wrap_text=True` 的普通或横向合并单元格，按**总合并列宽**折算换行行数，显式设置 `row_dimensions[r].height = max(22, lines * 18 + 8)`，彻底消灭打印与预览截断裁字。
3. **诚实披露重算状态**：
   - 若环境具备 LibreOffice Headless，Post-Write Gate 会全表重算并校验零 `#REF!`/`#DIV/0!`/`#VALUE!`/`#NAME?`/`#N/A`/`#NUM!`，产出 `recalculated_verified`（绿标）；
   - 若无 LibreOffice，产物标记为 `static_only_uncached`（黄标）——必须提醒用户在桌面 Excel 打开保存一次以刷新公式缓存，避免微信/飞书预览空白。
4. **DuckDB 校验和对齐**：在 `expected_checks` 中传入关键指标的 DuckDB 期望总值，由门禁机械核验写表结果与上游 SQL 口径一致。
