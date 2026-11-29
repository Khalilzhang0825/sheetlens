# 12: `MiMoTable` Read-Only Subset Adapter, Curated Manifest & Offline Smoke Fixture

**What to build:** Prepare the official read-only `MiMoTable` benchmark track (`jasonNLP/MiMoTable`) cleanly decoupled from live code tests so the 3-Arm Ablation harness can load, bucket (`Clean / Messy`), and score 30–50 curated read-only tasks reproducibly—while shipping an offline smoke fixture so automated development and CI tests never depend on external network access.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Curated manifest selects 30–50 official `MiMoTable` read-only analysis tasks filtered strictly from `Lookup`, `Compare`, `Calculate`, and `Reasoning` categories (excluding `Edit` and `Visualize`), preserving official task IDs, Chinese/English prompts, ground-truth answers, and difficulty buckets (`Clean` vs `Messy`) without altering official evaluation definitions.
- [ ] Standalone fetch/cache script downloads or verifies `MiMoTable` `.xlsx` source files into a local git-ignored cache directory with integrity checks and clear user-facing error messages when offline.
- [ ] Dataset adapter normalizes `MiMoTable` tasks into the shared evaluation task schema (identical shape to Ticket 11's synthetic track, tagged with `track: "mimotable"` so tracks are always scored and reported separately).
- [ ] Included tiny offline smoke fixture (2–3 representative read-only tasks mirroring `MiMoTable` schema) lets automated tests verify the adapter, bucket tagging, and manifest validation with zero network calls.
