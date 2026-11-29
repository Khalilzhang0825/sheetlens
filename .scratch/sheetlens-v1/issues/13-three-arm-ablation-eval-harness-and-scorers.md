# 13: 3-Arm Ablation Eval Harness (Arm A / B / C / C+Critic) & 5-Metric Bucketed Scorers

**What to build:** Build the reproducible headless 3-Arm Ablation evaluation harness (`Arm A`, `Arm B`, `Arm C`, and `Arm C + Critic`) with strict experimental parity and automated five-metric bucketed reporting—fully verified offline via scripted `streamFn` and `--dry-run` so no live API budget is spent during automated coding.

**Blocked by:** 10: Interactive Local CLI, `package.json` Scripts & Full 7-Primitive E2E Seam Verification; 11: Synthetic 10-Workbook Enterprise Dirty Eval Suite & Ground-Truth Rubric; 12: `MiMoTable` Read-Only Subset Adapter, Curated Manifest & Offline Smoke Fixture

**Status:** ready-for-agent

- [ ] Headless Eval CLI implements four cleanly isolated arms under identical model configuration, `temperature = 0`, `max_turns = 15`, shared `uv` Python 3.12 venv, and fresh read-only temporary workbook copies per task:
  - **Arm A**: Bare Pi (`@earendil-works/pi-agent-core`) + single `run_python` tool (minimal prompt);
  - **Arm B**: Bare Pi + `run_python` + equivalent anti-error Checklist Prompt (simulating a prompt-only spreadsheet Skill);
  - **Arm C**: `SheetLens` (`--mode eval`);
  - **Arm C + Critic**: `SheetLens` (`--mode eval --verify`).
- [ ] Deterministic scorers compute all five spec metrics independently per track (`MiMoTable` vs Synthetic Enterprise—never blended) and bucketed by `Clean / Messy / Open-Ended`: Exact/Tolerance Accuracy, Silent Error Rate, **Cell Provenance** Accuracy, **Ambiguity Point** Detection F1 (evaluating logged `clarifications[]` on ambiguity tasks), and Token/Latency cost.
- [ ] Report generator outputs machine-readable JSON run logs, a Markdown comparison table per track/bucket, and a structured `FAILURE_ANALYSIS.md` skeleton categorizing failure modes per arm.
- [ ] Vitest tests exercise the entire 3-Arm runner, read-only copy isolation, `--dry-run` mode, and all five scorers offline using scripted `streamFn` against the synthetic suite and `MiMoTable` offline smoke fixture.
