# Herdchestra 8.5.7

Fixes same-model subagent prefix drift from recomputed SSOT blog snapshots, tightens disk space complexity for fork/child snapshots, aligns in-memory fork metadata, adds `<repo-rules>` fallback injection for hetero-model or missing-`committed-head` subagents, wires fail-closed tool-prefix pinning from unpruned live steward frames, and ships the accompanying LLM-facing mechanism & contract updates across prompts, schemas, receipts, and runtime wording:

- **Frozen `blog-snapshot` inheritance & $O(1)$ disk footprint**:
  - Added `exportBlogSnapshot(session, ctx)` and `applyInheritedBlogSnapshot(session, inherited, { label, persist = true })` in `src/host/blogger-bridge.mjs` (retaining `inheritBlog`); `hydrateOfficialWorker` passes `persist: false` so hydrated child JSONLs gain zero redundant `herdchestra.blog-snapshot` bytes.
  - `src/host/prefix-store.mjs` adds `normalizeBlogSnapshot` and `readPrefixSliceMetadata` (single-pass read of `[0, byteOffset)` for both `date-cwd-reminder` and `herdchestra.blog-snapshot`, cleared on `reset_boundary`). `recordOfficialForks` omits `blogSnapshot` from `herdchestra.fork` when matching `parentMeta.persistedBlogSnapshot`, emits a compact `{ blogEmpty: true, blogId? }` sentinel for unpersisted explicit empty snapshots, and inlines `blogSnapshot` only when unpersisted or mismatched.
  - `matchForkEntry` now returns `null` on unmatched non-empty `scopeKey` values so non-Herd native subagents are never hydrated against an unrelated Herd fork.
- **`--no-session` in-memory fork parity**:
  - Exported `lookupInMemoryFork` and extended `recordOfficialForks(..., { parentMeta })` to carry `modelKey`, `systemPrompt` (stripped of stale `blog-snapshot`), `wire`, `promptCacheKey`, `blogSnapshot`, `dateCwdReminders`, `stewardToolFrame`, and `repoRules`. Shared `wire` and `stewardToolFrame` are cloned once per batch.
  - Same-model in-memory children recover the full cache-aligned metadata; hetero-model children drop cache-coupled fields while retaining `blogSnapshot`, `dateCwdReminders`, and `repoRules`.
- **`<repo-rules>` fallback for hetero-model / missing-`committed-head` children**:
  - Added pure, idempotent `extractRepoRulesBlock` and `injectRepoRulesBlock` in `src/core/prompts.mjs` (ignoring prose mentions inside the `herdchestra:system-prompt` managed block, inserting inside `<project-context>` when present).
  - `readOfficialParentForkContext` tracks the latest `committed-head` after the last `reset_boundary` for `repoRules` fallback, and `wiring.mjs` injects it on subagent `before_agent_start` when `fork.systemPrompt` is absent.
- **`wire.pruned === true` guard & `pinQaToolPrefix` wiring**:
  - Kept the `fork.wire.pruned !== true` guard before `adoptWireTools`, added `isUnprunedToolFrame` checks in `src/host/prefix-store.mjs`, and pinned unpruned live steward frames via `pinQaToolPrefix` for same-process children.
- **LLM-facing guidance**:
  - Updated `resources/prompts/constitution.md` (`### External repository boundary`) and `src/core/domain/task-dispatch.mjs` (`context` description) to document `AGENTS.md` stripping on `task` subagents, `<dir-context>` body loss on compaction, and `<project-context>` / `<repo-rules>` preservation during prompt rewrites.
- **Tests**:
  - Added `tests/unit/subagent-prefix-and-blog-inheritance.test.mjs` covering snapshot inheritance, $O(1)$ disk omission/sentinel/post-`reset_boundary` inlining, in-memory parity, `<repo-rules>` fallback, non-Herd subagent isolation, `wire.pruned` guard, unpruned `stewardToolFrame` pinning, and prompt guidance constraints.
  - Added `tests/unit/llm-facing-contract.test.mjs` covering the LLM-facing prompt, schema, control-ticket, receipt, and runtime wording contracts.
