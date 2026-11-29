# 15: Live 3-Arm Ablation Benchmark Execution & `FAILURE_ANALYSIS.md`

**What to build:** Run the unmocked live LLM 3-Arm Ablation benchmark (`Arm A`, `Arm B`, `Arm C`, and `Arm C + Critic`) using real model credentials across the curated `MiMoTable` read-only subset and the 10 synthetic Chinese enterprise workbooks, then publish reproducible benchmark tables and a candid human-reviewed `FAILURE_ANALYSIS.md`.

**Blocked by:** 13: 3-Arm Ablation Eval Harness (Arm A / B / C / C+Critic) & 5-Metric Bucketed Scorers

**Status:** ready-for-human

- [ ] Fetch and verify the full curated `MiMoTable` read-only subset locally using Ticket 12's cache script.
- [ ] Execute live unmocked runs for Arm A, Arm B, Arm C, and Arm C + Critic under identical model, `temperature = 0`, and `max_turns = 15` across both tracks (`MiMoTable` 30–50 tasks and 10 synthetic enterprise workbooks).
- [ ] Save raw run logs and bucketed (`Clean / Messy / Open-Ended`) comparison tables reporting Exact/Tolerance Accuracy, Silent Error Rate, **Cell Provenance** Accuracy, **Ambiguity Point** Detection F1, and Token/Latency cost strictly separated by track.
- [ ] Author and verify `FAILURE_ANALYSIS.md` documenting representative failure cases across all arms (including cases where SheetLens or Independent Critic still fails or incurs latency overhead) and update `README.md` with the verified benchmark table.
