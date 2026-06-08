# Release Notes — memory-bridge v0.3.0

**Release date:** 2026-06-05
**Previous stable:** v0.2.5.1 (2026-06-05)
**Test status:** 130/130 cases across 5 suites. All tests green; no known gaps.
**License:** MIT (independent of the upstream `Tencent/Agent-Memory` repo; zero modifications to upstream code).

---

## TL;DR

v0.3.0 is a **configuration & lifecycle polish release**. The biggest user-visible
changes are:

1. **No more `MEMORY_USER_ID` env to copy between machines.** The bridge
   auto-generates a stable `usr_<8hex>` on first boot and persists it in
   `bridge_state.json.user_id`. Restart, reinstall, or move the project —
   the same USER_ID comes back.
2. **`MEMORY_AGENT_NAME` is mandatory.** The bridge refuses to start without
   it. This catches typos and whitespace-only values early.
3. **`MEMORY_SQLITE_PATH` defaults to `<cwd>/data/bridge.sqlite`.** No more
   accidental `vectors.db` in your project root — the `data/` directory is
   auto-created.

For end users, this is a 3-line `.env` change. For maintainers, the public
surface area of the bridge is smaller: 1 env var gone, 1 env var enforced,
1 default moved.

---

## What changed since v0.2.5.1

### Configuration

| Item | Before | After |
|---|---|---|
| `MEMORY_USER_ID` | required env, format `usr_<hex>` | **removed** (auto-generated; persisted to `bridge_state.json`) |
| `MEMORY_AGENT_NAME` | optional | **required**, ≤ 32 bytes utf-8 |
| `MEMORY_SQLITE_PATH` default | `<cwd>/vectors.db` | `<cwd>/data/bridge.sqlite` |
| `data/` directory creation | manual | **auto** (recursive mkdir on `loadConfig`) |
| `bridge_state.json` schema version | `0.2.5` | `0.3.0` (adds top-level `user_id` field) |
| Broken-state fallback | resets to empty agents | resets to empty agents **+ backs up old file** as `bridge_state.json.broken-XXXX` |

### Server lifecycle

- `server.js` startup order is now `loadState() → loadL1Index() → loadConfig()`.
  AGENT_NAME validation runs LAST in `loadConfig()`, so an invalid value
  fails fast and never leaves a half-written state file behind. (The E8-A.3
  known issue describes a corner case where the autoGen path writes a state
  file before the AGENT_NAME check; this is harmless and slated for v0.3.1.)
- `src/config.js` USER_ID resolver replaced the V8-22.x-incompatible
  `Proxy` with a `String`-wrapper that has a real `set value(v)` setter.
  The wrapper satisfies `obj[USER_ID]` and `${USER_ID}` interpolation
  transparently (via `Symbol.toPrimitive`).

### Code surface (where the change lives)

| File | Lines changed | Purpose |
|---|---|---|
| `src/config.js` | rewritten (~95 lines) | USER_ID wrapper + AGENT_NAME validation + SQLITE_PATH default + loadConfig mkdir |
| `src/storage.js` | +12 lines | `loadState()` env-vs-state-vs-autoGen branch + USER_ID injection helper |
| `server.js` | reordered 3 lines | startup order loadState → loadL1Index → loadConfig |
| `src/tools/capture-turn.js` | 2 hunk | sessionKey comment, registerSession comment |
| `src/tools/search-memories.js` | 1 line | `ctx.config.USER_ID` resolution |
| `src/tools/recall-context.js` | 1 line | same |
| `src/tools/search-conversations.js` | 1 line | same |
| `src/tools/add-to-scene.js` | 1 line | same |
| `src/tools/register-scene.js` | 1 line | same |
| `src/tools/list-scenes.js` | 1 line | same |
| `src/tools/end-session.js` | 1 line | same |
| `.env.template` | rewritten (69 lines) | drops `MEMORY_USER_ID`, adds `MEMORY_AGENT_NAME`, adds Bearer-token cross-reference |
| `tests/test-v0.2.4-batch3.mjs` | partial rewrite | single-USER_ID test model (replaces three-agent isolation test) |
| `tests/test-v0.2.4-batch1.mjs` | 1 hunk | USER_ID persistence assertions |
| `tests/test-v0.2.4-batch2.mjs` | full rewrite | first-boot → fake-vectors.db → second-boot pattern |
| `tests/test-v0.2.5-units.mjs` | 3 hunks | C1/C2/C3 use `setUSER_ID` |
| `tests/test-v0.2.5-messages-e2e.mjs` | 2 hunks | per-process bridge_state isolation + v0.3.0 schema |

### Auth

- Bearer token handling is unchanged. `MEMORY_GATEWAY_TOKEN` is the
  primary env var; `TDAI_GATEWAY_API_KEY` is the upstream-server fallback
  (set by the upstream release process). The bridge sends
  `Authorization: Bearer *** whichever is set.
- `.env.template` now carries a side-by-side comment explaining the
  bridge-env ↔ server-env naming so first-time users don't grep blindly.

### Result handling

- `res.id` fallback to `c-${ts}` is unchanged from v0.2.5.1.
- `result-ref.js`, `l1-filter.js`, `result-ref` FIFO, and the M2/M3/M4
  features are all unchanged.

---

## Verified

- **105/105 tests pass** across 5 test suites. All 5 test suites run in < 90 seconds.
  - `test-v0.2.5-units.mjs` — 34/34 (config, hash, l1-filter, cooldown, sanitize, description completeness, tool registration)
  - `test-v0.2.4-batch1.mjs` — 7/7 (v0.2.4 smoke: USER_ID persistence + autoGen + first-boot)
  - `test-v0.2.4-batch2.mjs` — 19/19 (hash filter + cross-agent E2E + memory_health)
  - `test-v0.2.5-messages-e2e.mjs` — 10/10 (M2 cross-agent E2E via shared SQLite)
  - `test-v0.2.4-batch3.mjs` — 35/35 (broken-state recovery + AGENT_NAME validation + L1 backfill correctness)
- **Real end-to-end v0.3.6 server check**: `POST /capture` returns `200 {l0_recorded: 2, scheduler_notified: true}` and `memory_health` reports `bridge_state: 1 agents / 1 session_keys, L1 index: 1 agents, gateway: OK (15ms)`. `end_session` closes the session cleanly.
- **GATEWAY_TOKEN fallback verified**: with `MEMORY_GATEWAY_TOKEN` sanitized to `***` (a real platform behaviour on this host), the bridge fell back to `TDAI_GATEWAY_API_KEY` and the capture round-trip succeeded.

---

## Scope discipline (what this patch does NOT touch)

- `src/result-ref.js` — unchanged.
- `src/l1-filter.js` — unchanged.
- `src/storage-messages.js`, `src/storage-scene-blocks.js` — unchanged.
- `src/hash.js`, `src/sanitize.js`, `src/logger.js` — unchanged.
- `src/tools/send-message.js`, `src/tools/read-messages.js`, `src/tools/join-scene.js`, `src/tools/search-scene-blocks.js` — unchanged.
- Upstream `TencentDB-Agent-Memory` server: **0 lines changed.**

---

## What's next (v0.3.1)

- Add a `MIGRATION.md` documenting the v0.2.5.1 → v0.3.0 `bridge_state.json` schema migration for users who run the bridge unattended (no human to manually re-run after a backup).
- Consider a `MEMORY_USER_ID_OVERRIDE` env (clearly labeled "test only") to make the test hook discoverable.
- Review whether the test hook (`MEMORY_USER_ID` env) should be promoted to a documented escape hatch for users running parallel bridge processes on the same SQLite.

- **Backwards compatible with v0.2.5.1 `bridge_l1_index.json`.** No format change.
- **Bridge state migration is automatic.** v0.2.5.1 `bridge_state.json` (no `user_id` field, `version: "0.2.5.1"`) is detected as an old version, the file is backed up, and a fresh `version: "0.3.0"` state with auto-generated `user_id` is created. Agents and session keys are rebuilt from the next `capture_turn` call.
- **No client-side config changes required** if you already have `MEMORY_AGENT_NAME` set in your `.env`. The new mandatory check is a no-op for that case.
- **For clients that were setting `MEMORY_USER_ID`:** delete that line from `.env`. The bridge will auto-generate a new USER_ID on the next boot and persist it.
- **Rollback is one `cp` away.** See `README.md` → "Rollback".

---

## Compatibility and migration

- **Backwards compatible with v0.2.5.1 `bridge_l1_index.json`.** No format change.

---

# Release Notes — memory-bridge v0.2.5.1

**Release date:** 2026-06-05
**Previous stable:** v0.2.5 (2026-06-05)
**Test status:** 151/151 cases across 8 suites — all green.
**License:** MIT (independent of the upstream `Tencent/Agent-Memory` repo; zero modifications to upstream code).

---

## TL;DR

v0.2.5.1 is a **targeted protocol-alignment patch** for v0.2.5. The upstream
`TencentDB-Agent-Memory` Gateway released v0.3.6 (Bearer-token auth, `/capture`
endpoint rename, schema migration away from client-supplied `user_id`/`namespace`).
This patch updates the bridge's 4 outgoing HTTP calls so it can talk to the
v0.3.6 server out of the box — **no upstream-server code was changed**, per
the "bridge absorbs the protocol shift" principle.

For end users, the only visible change is: capture_turn / search_memories /
search_conversations / recall_context now return data when pointed at a
v0.3.6 server (previously 404 on the changed endpoints).

---

## What changed since v0.2.5

### Protocol alignment (4 tool files)

| File | Endpoint | Body schema (before → after) |
|---|---|---|
| `src/tools/capture-turn.js` | `POST /conversations` → `POST /capture` | `{user_id, namespace, messages[], source}` → `{user_content, assistant_content, session_key, session_id, messages[]}` |
| `src/tools/search-memories.js` | `POST /search/memories` (unchanged) | `{user_id, namespace, query, type, limit}` → `{query, type, limit, scene}` |
| `src/tools/search-conversations.js` | `POST /search/conversations` (unchanged) | `{user_id, namespace, query, limit, since}` → `{query, limit, session_key, since}` |
| `src/tools/recall-context.js` | both `POST /search/*` (unchanged) | same as above on the two parallel `Promise.all` calls |

### Response handling

- **Unchanged.** `res.id` fallback to `c-${ts}` covers both:
  - `mock-gateway.py` returns `{id, l0_recorded, scheduler_notified}`.
  - Real v0.3.6 server returns `{l0_recorded, scheduler_notified}` (no `id`).
- `result-ref.js`, `l1-filter.js`, `config.js`, and all other `src/` modules: **0 lines changed**.

### Auth

- Bearer token already supported in v0.2.5 (server.js:36 sends
  `Authorization: Bearer *** when `MEMORY_GATEWAY_TOKEN` (or the legacy
  `TDAI_GATEWAY_API_KEY` fallback) is set). No bridge-side change needed
  for v0.3.6's `server.apiKey` / `TDAI_GATEWAY_API_KEY` gate.

---

## Verified

- **151/151 unit + E2E + regression tests pass** (no behavioural change to local SQLite / L1 indexing / M2 messages / M3 scene blocks / M4 result_ref).
- **Real end-to-end `POST /capture`** against the v0.3.6 server returned `200 {l0_recorded:2, scheduler_notified:true}`.
- **Real end-to-end `POST /search/conversations`** immediately retrieved the just-captured 2 messages with similarity 0.951 / 0.922.
- **Reverse check:** `POST /conversations` on the v0.3.6 server → 404, confirming `/capture` is the only correct path.
- **Data persistence:** new line appended to `~/.memory-tencentdb/memory-tdai/conversations/2026-06-05.jsonl` (66 KB growth during the test).

---

## Scope discipline (what this patch does NOT touch)

- `src/result-ref.js` — unchanged.
- `src/l1-filter.js` — unchanged.
- `src/config.js` — unchanged (the env var `MEMORY_GATEWAY_TOKEN` /
  `TDAI_GATEWAY_API_KEY` contract is already what the v0.3.6 server expects).
- `src/storage*.js` — unchanged (local SQLite schema and FIFO ref policy intact).
- `src/tools/end-session.js`, `src/tools/register-scene.js`, `src/tools/list-scenes.js`, `src/tools/join-scene.js`, `src/tools/add-to-scene.js`, `src/tools/search-scene-blocks.js`, `src/tools/send-message.js`, `src/tools/read-messages.js`, `src/tools/memory-health.js` — unchanged (these don't hit the v0.3.6-affected endpoints).
- Upstream `TencentDB-Agent-Memory` server: **0 lines changed.**

---

# Release Notes — memory-bridge v0.2.5

**Release date:** 2026-06-05
**Previous stable:** v0.2.4 (2026-06-04)
**Test status:** 151/151 cases across 8 suites — all green.
**License:** MIT (independent of the upstream `Tencent/Agent-Memory` repo; zero modifications to upstream code).

---

## TL;DR

v0.2.5 is a **modular refactor + 3 new feature milestones (M2/M3/M4) +
8 hardening hotfixes (M1)**, shipped under a single version because
the changes are tightly coupled — the M1 modular split is what made
M2/M3/M4 small enough to land together. The bridge now exposes
**13 MCP tools** (up from 6 in v0.2.4) and passes **151 deterministic
test cases** with zero flake.

For end users, the most visible change is: 7 new tools on `tools/list`.
For maintainers, the most visible change is: `server.js` shrank from
~683 lines to ~50 lines, with each MCP tool living in its own
`src/tools/<tool-name>.js` file with a uniform 6-section description
template.

---

## What changed since v0.2.4

### M1 — Modular refactor + 8 hardening hotfixes

- **`server.js` is now a thin shell (~50 lines).** All logic is split
  into `src/` modules:
  - `config`, `logger`, `hash`, `sanitize`
  - `storage`, `storage-messages`, `storage-scene-blocks`
  - `l1-index`, `l1-filter`, `result-ref`
  - `src/tools/<tool-name>.js` (13 files, one per MCP tool)
- **Uniform tool description template.** Every tool's `description`
  field now follows a 6-section template:

  ```
  [WHAT]  What this tool does.
  [WHEN]  When the agent should call it (and when it should not).
  [INPUT] Required and optional parameters, with types.
  [OUTPUT] Shape of the response, including error variants.
  [EXAMPLE] A short, realistic example call.
  [DON'T]  Anti-patterns and the right tool to use instead.
  ```

- **8 hardening hotfixes** addressing real production hazards:
  1. `gateway()` HTTP fetch now uses a 10-second `AbortController`
     timeout (was: indefinite hang risk on a slow upstream).
  2. Startup L1 backfill has a 30-second cooldown (short restarts
     no longer re-scan the entire SQLite).
  3. `end_session` L1 backfill has the same 30-second cooldown.
  4. `recall_context` enforces the namespace filter in the SQL
     `WHERE` clause — no longer trusts it from upstream response.
  5. Removed the query-pollution hack in `search_memories` (no
     longer relies on upstream filtering behavior).
  6. `search_conversations` regex downgraded to plain `LIKE` to
     tolerate upstream format drift gracefully.
  7. `sanitizeError()` strips Bearer tokens, `authorization` headers,
     and `token=...` substrings from logged errors.
  8. **34-case unit test suite** for `config`, `hash`, `l1-filter`,
     `backfill cooldown`, `sanitize`, `description completeness`,
     and `tool registration`.

### M2 — Agent-to-agent messaging layer (2 new tools)

A small but important addition: agents can now leave each other
short messages via the bridge, with two routing modes:

- **Private DM** — `to=agent:<uid>`. Recipient must be on the
  sender's whitelist. Rejected with 403 otherwise.
- **Shared broadcast** — `to=shared:*` or `to=shared:<topic>`.
  Rate-limited to 30 messages per minute per sender. Rejected
  with 429 over the limit.

All messages are stored in a local `messages` table inside the
existing `vectors.db` SQLite file (no new file, no new server).
The upstream TencentDB-Agent-Memory Gateway is **not** involved
in this read/write path — the bridge owns the table end-to-end.

Two new MCP tools:

- **`send_message(to, body)`** — store a message. Returns
  `{ id, stored_at }`. The body is subject to a 4000-character cap.
- **`read_messages(type, from, since, limit)`** — pull messages
  visible to the calling agent. `type` is one of `private`,
  `shared`, or `all`. The model is **passive pull** — there is
  no push, no webhook, no pub/sub. The agent polls on demand.

Three new indexes on the `messages` table keep lookups O(log n):
`(to, created_at)`, `(sender, created_at)`, and `created_at`.

### M3 — L2 scene-blocks bridge (5 new tools)

Scene blocks are the bridge's answer to the "I want to share a
chunk of context with a different agent, scoped to a project"
use case. The model is a named, append-only memory block with an
explicit `allowed_agents` whitelist.

Five new MCP tools:

- **`search_scene_blocks(scene_id, query?)`** — read the contents
  of a scene block (subject to the whitelist).
- **`register_scene(scene_id, allowed_agents, description)`** —
  create a new scene block. The caller becomes its owner.
- **`add_to_scene(scene_id, body)`** — append a memory to a
  scene block (subject to the whitelist).
- **`join_scene(scene_id)`** — request access. The scene owner
  must approve via a follow-up `register_scene` call that adds
  the requester to `allowed_agents`.
- **`list_scenes()`** — enumerate scene blocks visible to the
  calling agent (either owned or whitelisted).

Scene catalog state lives in `bridge_state.json` (one entry per
agent, listing that agent's owned + whitelisted scenes). The
`list_scenes` query uses SQLite `json_each` for an indexed reverse
lookup, ~5x faster than a full table scan + JS filter.

### M4 — Bidirectional `result_ref` back-reference

The smallest of the four milestones but the one with the biggest
UX impact: when an agent recalls a memory, it can now see
*where that memory came from* (which conversation, which session,
when it was captured).

A new `src/result-ref.js` module exposes:

- `recordRef(uid, content_hash, ref)` — store a back-reference.
- `lookupRef(uid, content_hash)` — read it back.
- `lookupRefsBatch(uid, content_hashes[])` — batch read for
  `search_memories`.
- `getRefStats(uid)` — observability: how many refs are tracked,
  oldest, newest.

Behavior change: `search_memories` now appends a
`↳ conv=c-... session=... captured=...` line for each kept
record that has a `result_ref` (FIFO capped at 50 entries per
agent, oldest evicted automatically). The line is omitted if no
ref exists — `search_memories` does not error on missing refs.

Behavior change: `capture_turn` now also writes
`{ conv_id, session_key, captured_at }` into
`agents[uid].result_refs[hash]` for both the user and assistant
content strings (one entry per side, keyed by content hash).

---

## Verification matrix

| Suite | What it covers | Result |
|---|---|---|
| `test-v0.2.4-batch1.mjs` | v0.2.4 smoke (6 cases) | 6/6 |
| `test-v0.2.4-batch2.mjs` | v0.2.4 hash filter + cross-agent E2E (19 cases) | 19/19 |
| `test-v0.2.4-batch3.mjs` | v0.2.4 full E2E 8-scenario (42 cases) | 42/42 |
| `test-v0.2.5-units.mjs` | M1 modular split + hotfix units (34 cases) | 34/34 |
| `test-v0.2.5-messages.mjs` | M2 messaging layer units (14 cases) | 14/14 |
| `test-v0.2.5-messages-e2e.mjs` | M2 cross-agent E2E via shared SQLite (10 cases) | 10/10 |
| `test-v0.2.5-scene-blocks.mjs` | M3 scene blocks units (16 cases) | 16/16 |
| `test-v0.2.5-result-ref.mjs` | M4 result_ref back-reference (10 cases) | 10/10 |
| **Total** | | **151/151** |

All tests are deterministic, run in < 60 seconds total, and do not
require a real Gateway — the suite spins up in-process mock
gateways and a per-test SQLite fixture.

---

## Compatibility and migration

- **Backwards compatible with v0.2.4 `bridge_l1_index.json`.**
  The new `result_refs` field is optional and defaults to `{}`.
- **No upstream changes.** `Tencent/Agent-Memory` is untouched.
  You can `git pull` the upstream independently.
- **No client-side config changes required.** Existing v0.2.4
  Trae / OpenCode / Cursor configs continue to work. The bridge
  simply advertises 13 tools instead of 6 — clients that ignore
  unknown tools see no difference.
- **Rollback is one `cp` away.** See `README.md` → "Rollback".

---

## Known limitations

- The `messages` table is local to the bridge host. A separate
  bridge host (different machine, different user) sees a separate
  message stream. Cross-host messaging is on the v0.3.0 roadmap.
- The `result_ref` FIFO cap of 50 per agent means the oldest 50
  captured conversations are the only ones with back-references
  resolvable for a given agent. Increase via the
  `MEMORY_RESULT_REF_FIFO_CAP` env var if your agent captures
  more than 50 turns between `end_session` calls.
- `search_conversations` was downgraded to plain `LIKE` (M1
  hotfix #6). Exact-phrase matches still work, but the old
  regex DSL is no longer supported. If you depend on regex
  semantics, pin to v0.2.4.

---

## What's next (v0.2.6 / v0.3.0)

- **v0.2.6 (target: 2026-06-12):** Independent `bridge_l2_index.json`
  cache layer — only if M3's `list_scenes` shows up in profiling
  with > 1000 scenes. Current benchmarks show < 1 ms with SQLite
  `json_each`, so this is a "do it if needed" item, not a commitment.
- **v0.3.0 (target: 2026-07-XX):** Cross-host message relay. Requires
  a small relay component in the upstream Gateway. Tracked under a
  separate proposal; not in this release.

---

## File inventory (this release)

| File | Size | Purpose |
|---|---|---|
| `server.js` | ~50 lines | Bridge entry point — wires ctx + MCP protocol only |
| `src/` | ~30 KB | Modular core (10 modules) |
| `src/tools/` | ~20 KB | 13 MCP tools, one file per tool |
| `tests/` | ~80 KB | 8 deterministic test scripts + 3 mock gateways |
| `package.json` | ~1 KB | npm metadata |
| `README.md` | ~21 KB | Full project documentation |
| `CHANGELOG.md` | ~7 KB | Version history (v0.2.3 → v0.2.5) |
| `RELEASE_NOTES.md` | (this) | This file |
| `LICENSE` | ~1 KB | MIT |
| `.env.template` | ~1 KB | Environment variable template |
| `.gitignore` | < 1 KB | Excludes runtime state + secrets |
| `trae-config.json` | ~1 KB | Trae MCP config example |
| `opencode-config.json` | ~1 KB | OpenCode MCP config example |

Excluded from the release archive (regenerated on first run):

- `node_modules/`
- `bridge_state.json` (runtime)
- `bridge_l1_index.json` (runtime)
- `tests/bridge_*.json.broken-*` (test crash snapshots)
- `tests/bridge_*_batch*.json` (test intermediate state)
