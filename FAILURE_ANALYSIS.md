# SheetLens 3-Arm Ablation Failure Analysis (Full 44-Task Dirty Suite)

- **Model**: `deepseek/deepseek-flash`
- **Commit**: `0a5db15`
- **Parity Controls**: `temperature = 0`, `max_turns = 15`, shared Python 3.12 `.venv`, fresh `0o444` read-only workbook copies verified by SHA-256
- **Track**: Track 1 — Synthetic Chinese Enterprise Investigative Dirty Suite (`10` workbooks × `44` tasks × `4` arms = **176 live runs**)

---

## 1. Summary Comparison Across Difficulty Buckets

| Arm | Overall Acc (n=44) | Clean (n=9) | Messy (n=20) | Open-Ended (n=15) | Silent Error Rate | Provenance Acc | Ambiguity F1 | Tasks w/ Failures | Mean Latency | Mean Tokens |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Arm A** (Bare Pi + `run_python`) | 79.5% (35/44) | 100.0% | 85.0% | 60.0% | **13.6%** (6/44; **26.7%** Open-Ended) | 54.5% | 90.9% | 25 / 44 | 6.97s | 7,020 |
| **Arm B** (Bare Pi + Anti-Error Checklist Prompt) | 88.6% (39/44) | 100.0% | 100.0% | 66.7% | 0.0% (0/44) | 70.5% | 100.0% | 16 / 44 | 12.61s | 16,383 |
| **Arm C (SheetLens)** | 86.4% (38/44) | 100.0% | 95.0% | 66.7% | **0.0%** (0/44) | **93.2%** | **100.0%** | 8 / 44 | **9.42s** | 28,132 |
| **Arm C + Critic (`--verify`)** | **88.6%** (39/44) | **100.0%** | 95.0% | **73.3%** | **0.0%** (0/44) | **97.7%** (43/44) | 90.9% | **6 / 44** | **11.29s** | 31,561 |

---

## 2. Failure Mode Breakdown by Arm

### Arm A — Bare Pi + `run_python` (**25 / 44 tasks with failures**)

1. **Silent Double-Counting & Unchecked Dirty Traps (`silent_double_count`: 5 tasks; `formula_error_hallucination`: 1 task — 13.6% overall, 26.7% on Open-Ended)**
   - `syn_01_t4`, `syn_04_t4`, `syn_07_t4`, `syn_09_t3`, `syn_09_t4`, `syn_10_t3`: Unrestricted Python scripts silently included hidden adjustment rows, accepted tampered subtotal rows (`1495` vs recomputed `1490` on `syn_09_t4`), or ignored uncached/broken formula cells without warning the user.
2. **Missing Cell/Sheet Provenance (`missing_provenance`: 20 tasks — 45.5% failure rate)**
   - Even when numeric answers matched, ad-hoc pandas scripts routinely omitted exact Excel sheet names and 1-based cell/row references (`syn_01_t3`, `syn_02_t1`, `syn_03_t3`, `syn_06_t2`, `syn_10_t1`, etc.).
3. **Missed Ambiguity & Wrong Answers (`missed_ambiguity`: 1, `wrong_answer_disclosed`: 3)**
   - Failed to surface competing calibers on `syn_04_t4` and missed required figures on `syn_02_t4`, `syn_05_t2`, `syn_08_t4`.

### Arm B — Bare Pi + Equivalent Anti-Error Checklist Prompt (**16 / 44 tasks with failures**)

1. **Prompt Self-Discipline Decay on Provenance (`missing_provenance`: 13 tasks — 29.5% miss rate)**
   - Despite explicit checklist instructions mirroring SheetLens rules, the LLM still failed to cite exact 1-based Excel coordinates or sheet names on nearly a third of tasks (`syn_02_t2`, `syn_02_t3`, `syn_03_t2`, `syn_05_t3`, `syn_06_t2..t5`, `syn_10_t2`, `syn_10_t5`).
2. **Open-Ended Investigative Misses (`wrong_answer_disclosed`: 5 tasks — 66.7% Open-Ended accuracy)**
   - Missed trailing-space ghost group subtotal (`21,500` on `syn_03_t4`), partial-month June/May ratio (`syn_02_t3`), and multi-factor open-ended investigation points (`syn_02_t4`, `syn_04_t4`, `syn_09_t4`), while averaging **12.61s** latency (`18.22s` on Open-Ended).

### Arm C — SheetLens (**8 / 44 tasks with failures, 0% Silent Errors**)

1. **Zero Silent Errors (`0/44`) & `100.0%` Ambiguity F1**
   - Every calculation went through deterministic `normalize_region` gates + read-only DuckDB SQL; zero tasks suffered silent double-counting or formula hallucinations.
2. **Remaining Failures (`missing_provenance`: 3, `wrong_answer_disclosed`: 6)**
   - **Summary-row provenance bleed (`syn_01_t5`, `syn_08_t4`)**: Both tasks got the answer right (`accuracy=true`), but inspecting a summary row via `peek_region` merged that row number into detail provenance in the eval extractor instead of keeping it strictly under `excluded_summary_rows`.
   - **Open-ended rubric coverage (`syn_02_t3`, `syn_02_t4`, `syn_03_t4`, `syn_04_t4`, `syn_07_t4`) & `syn_03_t2`**: Missed secondary rubric mentions or one derived ratio without Critic second-pass verification.

### Arm C + Critic (`--verify`) — **6 / 44 tasks with failures (Best Overall)**

1. **Recovered Open-Ended & Provenance Failures**
   - Lifted Open-Ended accuracy to **73.3% (11/15)** (+13.3 pp over Arm A, +6.6 pp over Arm B) and overall Provenance Accuracy to **97.7% (43/44)** (+43.2 pp over Arm A, +27.2 pp over Arm B), while staying **faster than Arm B** (`11.29s` vs `12.61s`).
2. **Remaining 6 Isolated Failures (All Zero Silent Errors)**
   - `syn_01_t5`: Answer accurate (`4/4` key numbers), same `peek_region` summary-row provenance bleed (`row 12`).
   - `syn_02_t4`, `syn_04_t4`, `syn_05_t2`, `syn_07_t4`, `syn_09_t4`: All numeric targets matched (`missing_nums=[]`), missing 1–2 qualitative `must_mention` rubric keywords in concise prose summaries (and 1 missed ambiguity tag on `syn_04_t4`).

---

## 3. Concrete Takeaways & Next Engineering Priorities

1. **Where Protocol Guardrails Win Decisively**: On clean 1D tables, bare Python (`Arm A`) is faster (`3.49s`) and cheaper. On real messy and open-ended enterprise workbooks, bare Python suffers **13.6%–26.7% silent errors** and **40%–55% provenance accuracy**; SheetLens + Critic eliminates silent errors (**0.0%**), pushes provenance to **97.7%**, beats both baselines on Open-Ended accuracy (**73.3%**), and reduces total failing tasks by **76%** vs Arm A (`25 → 6`) and **62.5%** vs Arm B (`16 → 6`).
2. **Provenance Extractor Hygiene**: Exclude `peek_region` summary-row coordinates from detail `cited_rows` when the corresponding row is already isolated in `excluded_summary_rows` (fixes the sole provenance miss on `syn_01_t5` → **100% provenance**).
3. **Key-Value Parameter Sheet Recognition & Batch Normalization**: For real-world multi-sheet engineering BOMs combining Key-Value parameter sheets with multiple detail sheets, adding dedicated KV-form detection will halve exploration turns and latency.
