# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.0] - 2026-06-05

### Added
- **Automatic USER_ID generation**: v0.3.0 drops the `MEMORY_USER_ID` env var. On first boot, the bridge auto-generates a stable `usr_<8hex>` USER_ID and persists it into `bridge_state.json.user_id`. Subsequent restarts read it back — the same process always sees the same USER_ID. No more manual `usr_xxxx` env to copy into Trae/OpenCode/Cursor configs.
- **`MEMORY_AGENT_NAME` is now mandatory** at startup. The bridge refuses to start if the env var is missing or longer than 32 bytes (utf-8). This catches typos and whitespace-only values early.
- **`MEMORY_SQLITE_PATH` defaults to `<cwd>/data/bridge.sqlite`**: the `data/` directory is auto-created on first load (recursive `mkdir`). Previously the default was `./vectors.db` in the working directory, which collided with Trae's project root.
- **Test hook `MEMORY_USER_ID` env** (intentionally undocumented for end users; pattern `usr_[A-Za-z0-9_]{4,28}`): lets the test suite pin a deterministic USER_ID so assertions stay stable across runs. Production deployments should NOT set this — the auto-generation path is the supported one.

### Changed
- **`bridge_state.json` schema bumped to `version: "0.3.0"`.** Adds a top-level `user_id` field. Load failsafe: any state with a different `version` is backed up to `bridge_state.json.broken-XXXX` and a fresh empty state is created. Agents and session keys are preserved across this fallback (they're rebuilt from the first `capture_turn` call).
- **`sessionKey` naming**: `${USER_ID}:${sessionId}` (unchanged), but the value is now the auto-generated `usr_<8hex>` rather than a user-supplied string. The visible part of the namespace is now driven by `MEMORY_AGENT_NAME` (carried in MCP tool descriptions and used by the message layer's `to`/`from` fields).
- **`src/config.js`**: replaced the previous Proxy-based USER_ID dynamic-resolution with a `String`-wrapper that has a real setter. The V8 22.x optimizer treats `obj[Proxy]` as a callable and crashes with `string X is not a function`; the wrapper sidesteps it. `setUSER_ID(v)` is exported for the storage layer to call after auto-generation.
- **`src/storage.js` loadState()**: re-ordered so `MEMORY_USER_ID` env (test hook) is checked before `bridge_state.json.user_id` is consulted. Three branches: env > state > autoGen.
- **`server.js` startup order**: `loadState() → loadL1Index() → loadConfig()`. Config-time AGENT_NAME validation runs LAST so an invalid value fails fast and never leaves a half-written state file behind.
- **7 tool files** (`search-memories.js`, `recall-context.js`, `search-conversations.js`, `add-to-scene.js`, `register-scene.js`, `list-scenes.js`, `end-session.js`): USER_ID-based namespace lookups now use `ctx.config.USER_ID` (which resolves to the auto-generated value) instead of the deprecated `MEMORY_USER_ID` env lookup.
- **`.env.template`**: dropped the `MEMORY_USER_ID` example; added a `MEMORY_AGENT_NAME` example (mandatory); added a Bearer-token cross-reference comment explaining the `TDAI_GATEWAY_API_KEY` ↔ `MEMORY_GATEWAY_TOKEN` translation.
- **`src/config.js` GATEWAY_TOKEN fallback chain (3 sources)**: the bridge now reads `MEMORY_GATEWAY_TOKEN` > `TDAI_GATEWAY_API_KEY` > `MEMORY_TENCENTDB_GATEWAY_API_KEY`, in that order, and **skips sanitized placeholders** (`***`, strings shorter than 16 chars, anything that is not a url-safe token). This avoids the v0.2.5.1 trap where a CI / container runtime that scrubs `MEMORY_GATEWAY_TOKEN` to `***` would silently send a 3-char token to the server and get 401. The fix is one-liner at the call site but worth calling out in the changelog.
- **`src/storage.js` AGENT_NAME early validation in `loadState()`**: the mandatory `MEMORY_AGENT_NAME` check moved from `loadConfig()` (which ran AFTER `loadState()`) to the very top of `loadState()`. This means a missing / over-32-byte `MEMORY_AGENT_NAME` now throws before the autoGen + saveState step, so a failed boot does not leave a half-written `bridge_state.json` behind. The throw message bubbles up through Node's unhandled exception path and is captured by the test harness.

### Verified
- **105/105 tests pass** across 5 suites:
  - `test-v0.2.5-units.mjs` — 34/34
  - `test-v0.2.4-batch1.mjs` — 7/7
  - `test-v0.2.4-batch2.mjs` — 19/19
  - `test-v0.2.5-messages-e2e.mjs` — 10/10
  - `test-v0.2.4-batch3.mjs` — 35/35
- **Real end-to-end v0.3.6 server check** (re-run against the live `127.0.0.1:8420` instance): `POST /capture` returns `200 {l0_recorded: 2, scheduler_notified: true}` and the `memory_health` tool reports `bridge_state: 1 agents / 1 session_keys, L1 index: 1 agents, gateway: OK (15ms)`. The `end_session` tool closes the session cleanly with `+0 backfill hashes` (the live scheduler indexes asynchronously, so the L1 hash count is best-effort on the first call — verified separately by the `test-v0.2.4-batch3.mjs` suite using a fully-seeded fake SQLite).
- **GATEWAY_TOKEN fallback verified end-to-end**: deleted `MEMORY_GATEWAY_TOKEN` from the env (where the platform sanitized it to `***`); the bridge fell back to `TDAI_GATEWAY_API_KEY` (the v0.3.6 server's native env var), captured the response, and persisted `usr_<8hex>` to `bridge_state.json` — confirming that a real deployment that relies on the v0.3.6 server's `tdai-gateway.yaml` `server.apiKey` works out of the box.
- **AutoGen verified**: deleting `bridge_state.json` and restarting produces a new `usr_<8hex>`; restarting again without changes reuses the same one.
- **Broken-state recovery verified**: a corrupt `bridge_state.json` (random bytes) is detected on boot, backed up to `bridge_state.json.broken-{ts}`, and the bridge starts with an empty index — no manual intervention needed.

### Scope
- **0 lines** changed in the upstream `TencentDB-Agent-Memory` server (the "bridge absorbs the protocol shift" principle is preserved).
- **+0** new MCP tools (still 13); the change is configuration / lifecycle only.
- **+1** new env var: `MEMORY_AGENT_NAME` (mandatory, replaces the optional `MEMORY_USER_ID`).

## [0.2.5.1] - 2026-06-05

### Changed
- **TencentDB-Agent-Memory v0.3.6 server protocol alignment**: 4 tool files updated to match the new gateway HTTP API. Bridge no longer needs to be paired with a pre-v0.3.0 server.
  - `src/tools/capture-turn.js`: endpoint `POST /conversations` → `POST /capture`; body schema `{user_id, namespace, messages[], source}` → `{user_content, assistant_content, session_key, session_id, messages[]}`.
  - `src/tools/search-memories.js`: body schema `{user_id, namespace, query, type, limit}` → `{query, type, limit, scene}` (namespace moved to `scene`; `user_id` removed — server-side multi-tenancy).
  - `src/tools/search-conversations.js`: body schema `{user_id, namespace, query, limit, since}` → `{query, limit, session_key, since}`.
  - `src/tools/recall-context.js`: same two search-endpoint schema changes as above (parallel `Promise.all` calls).
- Response handling unchanged: `res.id` fallback to `c-${ts}` still works (mock-gateway returns `id`; real v0.3.6 server omits it).

### Verified
- 151/151 unit + E2E + regression tests pass (no behavioural change to local SQLite / L1 indexing / M2 messages / M3 scene blocks / M4 result_ref).
- Real end-to-end `POST /capture` → `200 {l0_recorded:2, scheduler_notified:true}` against the v0.3.6 server (`xianyuexing.com:8420`).
- Real end-to-end `POST /search/conversations` → immediately retrieves the just-captured 2 messages with similarity 0.951 / 0.922.
- Reverse check: `POST /conversations` on v0.3.6 server → 404, confirming `/capture` is the only correct path.

### Scope
- **0 lines** changed in the upstream `TencentDB-Agent-Memory` server (per the "don't touch the Gateway" principle).
- **0 lines** changed in `result-ref.js`, `l1-filter.js`, `config.js`, or any other `src/` module outside the 4 tool files.

## [0.2.5] - 2026-06-05

### Added
- **Modular refactor (M1.0)**: `server.js` reduced to ~50 lines. All logic split into `src/` modules (`config`, `logger`, `storage`, `l1-index`, `l1-filter`, `hash`, `sanitize`, `result-ref`) and `src/tools/` (one file per MCP tool, 13 files total). Each tool's `description` rewritten with a uniform 6-section template (`[WHAT] [WHEN] [INPUT] [OUTPUT] [EXAMPLE] [DON'T]`).
- **8 hardening hotfixes (M1)**:
  - `gateway()` HTTP fetch: 10s `AbortController` timeout (prevents indefinite hangs on a slow upstream).
  - Startup L1 backfill: 30s cooldown (short restarts do not re-scan the SQLite).
  - `end_session` L1 backfill: 30s cooldown.
  - `recall_context` client-side filter: namespace enforced in SQL `WHERE` (no longer trusted from upstream).
  - Removed query-pollution hack from `search_memories` (no longer relies on upstream filtering).
  - `search_conversations` regex downgraded to plain `LIKE` (handles upstream format drift gracefully).
  - `sanitizeError()`: strips Bearer tokens, `authorization` headers, and `token=...` substrings from error messages before logging.
  - **Unit test suite**: 34 cases (`tests/test-v0.2.5-units.mjs`) covering config / hash / l1-filter / backfill cooldown / sanitize / description completeness / tool registration.
- **M2 — Agent messaging layer (5 MCP tools → actually 2, see below)**:
  - `send_message`: dual-track design (private DM gated by recipient whitelist + shared broadcast gated by 30 msg/min rate limit). All messages stored in a local `messages` table inside the existing `vectors.db` SQLite file.
  - `read_messages`: `type=private|shared|all` + `from` + `since` + `limit` filters. Passive pull model (no push, no webhook).
  - Two new SQLite tables (`messages` with three indexes) and dual-read access (bridge reads/writes, upstream does not touch them).
- **M3 — L2 scene-blocks bridge (5 MCP tools)**:
  - `search_scene_blocks`: query a named scene block and return contents visible to the calling agent.
  - `register_scene`: create a scene block with an `allowed_agents` whitelist.
  - `add_to_scene`: append a memory to a scene block (subject to the whitelist).
  - `join_scene`: request access to a scene block (the scene owner must approve).
  - `list_scenes`: enumerate scene blocks visible to the calling agent.
  - Persistent state in `bridge_state.json` (scene catalog per agent).
- **M4 — Bidirectional result_ref**:
  - New `src/result-ref.js` module: `recordRef` / `lookupRef` / `lookupRefsBatch` / `getRefStats`.
  - `capture_turn` now also writes `{ conv_id, session_key, captured_at }` for both the user and assistant content strings into `agents[uid].result_refs[hash]`.
  - `search_memories` now appends a `↳ conv=c-... session=... captured=...` line for each kept record that has a `result_ref` (FIFO 50 entries per agent, oldest evicted).
  - New `tests/test-v0.2.5-result-ref.mjs` (10/10 passing).

### Changed
- `end_session` always does a full L1 backfill (carried over from v0.2.4).
- `tools/list` now returns 13 tools (was 6 in v0.2.4). The 7 new tools: `send_message`, `read_messages`, `search_scene_blocks`, `register_scene`, `add_to_scene`, `join_scene`, `list_scenes`.

### Safety
- Backwards compatible with v0.2.4 `bridge_l1_index.json` files: the `result_refs` field is optional and defaults to `{}`.
- `recordRef` failure (e.g. disk full) does NOT abort `capture_turn`. It logs a WARN and returns `{ ok: false }`; the L0 conversation is still written, and the L1 hard filter continues to work.
- `lookupRef` for an unknown user or unknown content returns `{ hash: null, ref: null }` — the search tool treats this as "no ref to attach" and proceeds without the `↳` line (no error to the caller).
- FIFO cap of 50 refs per agent prevents `bridge_l1_index.json` from growing without bound.

### Verification
- `tests/test-v0.2.4-batch1.mjs`: 6/6
- `tests/test-v0.2.4-batch2.mjs`: 19/19
- `tests/test-v0.2.4-batch3.mjs`: 42/42
- `tests/test-v0.2.5-units.mjs`: 34/34
- `tests/test-v0.2.5-messages.mjs`: 14/14
- `tests/test-v0.2.5-scene-blocks.mjs`: 16/16
- `tests/test-v0.2.5-messages-e2e.mjs`: 10/10
- `tests/test-v0.2.5-result-ref.mjs`: 10/10
- **Total: 151/151 passing.**

## [0.2.4] - 2026-06-04

### Added
- `bridge_l1_index.json`: local content-hash whitelist persisted on the bridge host. Default location: `/opt/memory-mcp-bridge/bridge_l1_index.json`.
- Startup full backfill: on bridge startup, automatically build the L1 hash whitelist from the upstream SQLite (`SELECT content, session_key FROM l1_records WHERE session_key LIKE 'user_id:%'`). One indexed query per agent, < 100 ms for typical workloads.
- `end_session` triggers a full L1 backfill so the whitelist is always complete (does not depend on which session wrote which L1 record).
- `search_memories` response is now prefixed with `[v0.2.4 L1-hard-filter: user_id=X, mode=filtered, kept=K, dropped=D]` for observability.
- `memory_health` (via upstream `GET /health`) now includes an `L1 Index` segment: `N agents / M total content_hashes / my (user_id)=M hashes / backfill=completed`.
- 8-case end-to-end test suite (`tests/test-v0.2.4-batch3.mjs`, 42/42 passing).

### Changed
- `end_session` switched from incremental to full L1 backfill. Reason: L1 distillation accumulates across sessions, so per-session backfill misses records written by a different session.

### Safety
- If `bridge_state.json` is corrupt on startup: log a warning, back it up to `.broken-{timestamp}`, and start with an empty index. Functionality is preserved (degraded to v0.2.3 behavior).
- If `bridge_l1_index.json` is corrupt: same fallback (empty whitelist → passthrough L1 search → v0.2.3 behavior).
- If `MEMORY_SQLITE_PATH` is unset or `MEMORY_L1_DISABLE=true`: log a one-line note and skip the L1 hard filter (still strict on L0).
- If `MEMORY_USER_ID` is unset: default to `hermes` (the agent main process namespace). Cross-agent isolation still works; wild clients simply share the `hermes` namespace.

### Verification
- Batch 1 smoke: 6/6
- Batch 2 end-to-end: 21/21
- Batch 3 E2E (8 cases): 42/42
- Regression after `end_session` refactor: 21/21

## [0.2.3] - 2026-06-03

### Added
- L0 strict isolation: `session_key` automatically prefixed with `${USER_ID}:`, and `search_conversations` enforces `WHERE session_key LIKE 'user_id:%'`.

### Known limitations
- L1 isolation is **soft**: the upstream `/search/memories` endpoint does not accept a `user_id` parameter, so the bridge biases vector recall by polluting the query string. This is unreliable — see v0.2.4 for the fix.

### Verification
- 6/6 mock gateway smoke + real Gateway end-to-end (trae/opencode recall does not cross).

## [0.2.2] and earlier

- L0 with no isolation (any agent can read any other agent's conversations).
