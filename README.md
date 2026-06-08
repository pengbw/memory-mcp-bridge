# Memory MCP Bridge

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D18-brightgreen)](https://nodejs.org)
[![MCP](https://img.shields.io/badge/MCP-1.29%2B-blue)](https://modelcontextprotocol.io)
[![Version](https://img.shields.io/badge/version-v0.3.0-orange)](CHANGELOG.md)

A cross-platform MCP (Model Context Protocol) bridge that wraps the
**TencentDB Agent Memory** HTTP Gateway and exposes it as standard MCP
tools. Any MCP-compatible agent (Claude Code, Cursor, Trae, OpenCode,
Cline, etc.) can call the bridge over stdio to read/write the user's
long-term memory — without changing the upstream TencentDB-Agent-Memory
repository.

This package is **independent** from the upstream `Tencent/Agent-Memory`
repo: it only adds a process in front of the HTTP Gateway. Upgrading
the upstream (`git pull origin master && npm install`) does not
conflict with this bridge.

> **Latest version:** v0.3.0 (2026-06-05) — auto-generated USER_ID, mandatory `MEMORY_AGENT_NAME`, and `<cwd>/data/bridge.sqlite` default. See [`CHANGELOG.md`](CHANGELOG.md) for the full history.
>
> **Verification:** 105/105 across 5 test suites + live v0.3.6 server E2E (capture_turn 200 OK, memory_health OK, GATEWAY_TOKEN fallback verified). See [`tests/`](tests/) for reproducible end-to-end test scripts.

---

## Table of Contents

- [Why this exists](#why-this-exists)
- [What v0.3.0 adds](#what-v030-adds)
- [Quick Start (5 minutes)](#quick-start-5-minutes)
- [Configuration](#configuration)
- [MCP Tools](#mcp-tools)
- [Architecture](#architecture)
- [Verification Matrix](#verification-matrix)
- [Upgrading from v0.2.3](#upgrading-from-v023)
- [Rollback](#rollback)
- [Troubleshooting](#troubleshooting)
- [File Inventory](#file-inventory)
- [License](#license)

---

## Why this exists

The upstream TencentDB Agent Memory HTTP Gateway exposes five endpoints
(`/capture`, `/recall`, `/search/memories`, `/search/conversations`,
`/session/end`) but is **HTTP only** — not directly consumable by
MCP-based agents like Claude Code, Cursor, or Trae.

This bridge:

1. Speaks **stdio MCP** (so any MCP client can spawn it as a subprocess)
2. Translates MCP `tools/call` into HTTP Gateway requests
3. Adds **Bearer Token authentication** (the upstream requires it
   starting from v0.3.6)
4. Adds **namespace isolation** for multi-agent setups — each agent
   sets its own `MEMORY_USER_ID`, and session keys are auto-prefixed
   with `${USER_ID}:` so different agents cannot read each other's
   conversations (v0.2.3) or L1 records (v0.2.4)
5. Persists a local index (`bridge_state.json` + `bridge_l1_index.json`)
   so the L1 strict filter works across restarts

---

## What v0.3.0 adds

v0.3.0 is a **configuration & lifecycle polish release** that builds on
v0.2.5 / v0.2.5.1 (which already aligned the bridge with the v0.3.6
upstream server). The change surface is small but high-leverage:

### 1. No more `MEMORY_USER_ID` env to copy between machines

The bridge **auto-generates** a stable `usr_<8hex>` USER_ID on first boot
and persists it into `bridge_state.json.user_id`. Restart, reinstall, or
move the project — the same USER_ID comes back. v0.2.5 required every
Trae / OpenCode / Cursor client to carry a hand-copied `usr_xxxx` env,
which was the single most common support burden.

### 2. `MEMORY_AGENT_NAME` is now mandatory

The bridge refuses to start without it (also rejects values longer than
32 bytes utf-8). This catches typos and whitespace-only values early —
v0.2.5 silently accepted a missing or empty AGENT_NAME and used
`"anonymous"` as the namespace, which made cross-agent deduplication
impossible in some Trae setups.

### 3. `MEMORY_SQLITE_PATH` defaults to `<cwd>/data/bridge.sqlite`

No more accidental `vectors.db` in your project root. The `data/`
directory is auto-created on first load (recursive `mkdir`).

### 4. Bridge state schema bumped to `version: "0.3.0"`

A new top-level `user_id` field is required. Old v0.2.5 state files are
detected by version mismatch, backed up as
`bridge_state.json.broken-XXXX`, and a fresh empty state is created.
Agents and session keys are rebuilt from the next `capture_turn` call.

### Internal: V8 22.x Proxy bug fix

`src/config.js`'s USER_ID resolver used a `Proxy` for dynamic
read/write. V8 22.x's optimizer treats `obj[Proxy]` as a callable and
crashes with `string X is not a function`. The resolver is now a
`String`-wrapper with a real setter (`Symbol.toPrimitive` makes
`${USER_ID}` interpolation still work). No user-visible change, but it
removes a class of crash-on-restart reports.

## What v0.2.5 adds (kept for history)

v0.2.5 builds on the v0.2.4 L1 isolation foundation with a **modular
refactor**, **7 new MCP tools**, and a **bidirectional result_ref** on
`search_memories`.

### M1 — Modular refactor + 8 hardening hotfixes

`server.js` is now ~50 lines (down from ~28 KB monolithic). All logic
lives in `src/` modules and one file per MCP tool under `src/tools/`.
Each tool exposes a uniform 6-section `description` template.

The 8 hotfixes close reliability gaps observed in the v0.2.4 rollout:

| # | Hotfix | Why it matters |
|---|---|---|
| 1 | `gateway()` 10s timeout | Slow upstream no longer hangs the bridge |
| 2 | Startup L1 backfill cooldown (30s) | Short restarts do not re-scan SQLite |
| 3 | `end_session` L1 backfill cooldown (30s) | Same, for the end-of-session path |
| 4 | `recall_context` client-side namespace filter | No longer trusts upstream to filter |
| 5 | Remove query-pollution hack from `search_memories` | The hack is no longer needed (v0.2.4 L1 filter is strict) |
| 6 | `search_conversations` regex downgraded to `LIKE` | Tolerates upstream format drift |
| 7 | `sanitizeError()` strips Bearer tokens from logs | Prevents accidental token leaks |
| 8 | Unit test suite (34 cases) | Catches regressions in non-MCP modules |

### M2 — Agent messaging layer (2 MCP tools)

A new `messages` table inside the existing `vectors.db` SQLite file
adds inter-agent messaging. The model is **passive pull**, not push:

```
┌──────────┐  send_message(shared:announcements)  ┌─────────────┐
│ hermes   │ ────────────────────────────────────► │  messages   │
│ trae     │                                       │  table      │
│ opencode │  read_messages(type=shared)          │  (SQLite)   │
│          │ ◄──────────────────────────────────── │             │
└──────────┘                                       └─────────────┘
```

- **Private DM** (e.g. `to=trae-backend`): recipient must be registered
  in `bridge_state.agents` (i.e. has called `capture_turn` at least
  once). Otherwise the tool returns `isError: true` with a clear
  message.
- **Shared broadcast** (e.g. `to=shared:announcements`): no whitelist,
  but a per-sender rate limit of **30 msg/min** is enforced. Sends over
  the limit return `isError: true`.
- `read_messages` filters by `type=private|shared|all` + `from` + `since`
  + `limit`.

The bridge reads/writes the table directly; the upstream Gateway does
not touch it. This means the messaging layer is **independent** of
upstream release cadence.

### M3 — L2 scene-blocks bridge (5 MCP tools)

Scene blocks are named topic clusters that an L1 memory can be
attached to. They carry an `allowed_agents` whitelist, so a scene
owner can curate which agents see the block.

| Tool | Purpose |
|---|---|
| `register_scene` | Create a scene block with an `allowed_agents` whitelist |
| `add_to_scene` | Append an L1 memory to a scene block (whitelist-gated) |
| `join_scene` | Request access to a scene block (owner approval) |
| `search_scene_blocks` | Query a scene block's contents (whitelist-gated) |
| `list_scenes` | Enumerate scene blocks visible to the calling agent |

### M4 — Bidirectional `result_ref` on `search_memories`

When you `capture_turn` a conversation, the bridge now also writes a
`{ conv_id, session_key, captured_at }` entry for each content string
into `agents[uid].result_refs[hash]` (FIFO 50 entries per agent). When
`search_memories` returns a kept record that has a `result_ref`, the
response now ends with:

```
  ↳ conv=c-1780591031243 session=trae-backend:batch2_sess1 captured=2026-06-05T...
```

This closes the **"I see the memory but where did it come from?"**
loop. One click and you can jump back to the originating conversation.

```
                  v0.2.0–v0.2.2     v0.2.3      v0.2.4          v0.2.5 (this)
L0 isolation      ❌                ✅ strict   ✅ strict       ✅ strict
L1 isolation      ❌                ⚠️ soft     ✅ strict       ✅ strict
L2 scene-blocks   ❌                ❌          ❌              ✅ (5 tools)
Inter-agent msg   ❌                ❌          ❌              ✅ (2 tools)
Result ref        ❌                ❌          ❌              ✅ (↳ line)
Modular code      ❌                ❌          ❌              ✅ (src/ tree)
```

Mechanism:
1. Bridge writes two local index files on every `capture_turn` /
   `end_session`:
   - `bridge_state.json` — `agent → [session_keys]`
   - `bridge_l1_index.json` — `agent → [sha256(content)]` whitelist
2. On startup, bridge does a **full backfill** from the upstream
   SQLite (one indexed `LIKE` query per agent, < 100 ms for typical
   workloads) and rebuilds both indices.
3. On `search_memories`, bridge fetches the upstream response, then
   **strips** any record whose `sha256(content)` is not in the local
   whitelist for the current `USER_ID`.

Zero changes to the upstream `Tencent/Agent-Memory` repo. Zero changes
to the HTTP Gateway. Zero changes to the SQLite schema.

---

## Quick Start (5 minutes)

### 1. Install

```bash
# Pick a directory (default /opt/memory-mcp-bridge works on any OS)
mkdir -p /opt/memory-mcp-bridge
cd /opt/memory-mcp-bridge

# Copy the 9 files from this repo:
#   server.js  package.json  README.md  CHANGELOG.md  LICENSE
#   .env.template
#   bridge_state.json  bridge_l1_index.json.template
#   trae-config.json  opencode-config.json
#   tests/  (optional, only needed for running the test suite)

# Install dependencies (the MCP SDK, globally is fine)
npm install -g @modelcontextprotocol/sdk
```

### 2. Configure

```bash
cp .env.template .env
nano .env
```

Fill in:

```bash
MEMORY_GATEWAY_URL=http://your-gateway-host:8420
MEMORY_GATEWAY_TOKEN=your-bearer-token-here

# Multi-agent isolation: each agent must set a unique USER_ID
# Examples: trae-backend, opencode-frontend, hermes
# Default (if unset): 'hermes' (the agent main process namespace)
MEMORY_USER_ID=trae-backend
```

### 3. Wire into your MCP client

**Trae / Cursor / Claude Code / Cline**: drop `trae-config.json`
(renamed as needed) into your MCP config location, and edit the
`__SERVER_JS_PATH__` placeholder to your actual install path.

**OpenCode**: use `opencode-config.json` (same idea, with
`USER_ID=opencode-frontend`).

**Other MCP clients**: spawn `node /opt/memory-mcp-bridge/server.js`
with the env vars from `.env` as the process environment.

### 4. Verify

```bash
node /opt/memory-mcp-bridge/server.js
```

You should see (on stderr):

```
[INFO] memory-bcp starting v0.2.4, gateway=http://your-host:8420, user_id=trae-backend, ...
[INFO] loaded bridge_state.json: 0 agents, 0 session_keys
[INFO] startup L1 backfill: mode=full, total=0
```

From your MCP client, call `search_memories` with any query. The
response should be prefixed with:

```
[v0.2.4-batch2 L1-hard-filter: user_id=trae-backend, mode=passthrough, kept=N, dropped=M]
```

(`mode=passthrough` means the L1 whitelist is still empty — once you
write some data via `capture_turn` + `end_session`, it switches to
`mode=filtered`.)

---

## Configuration

| Environment Variable | Required | Default | Purpose |
|---|---|---|---|
| `MEMORY_GATEWAY_URL` | yes | — | Upstream HTTP Gateway URL (e.g. `http://host:8420`) |
| `MEMORY_GATEWAY_TOKEN` | yes (v0.3.6+) | — | Bearer Token for the Gateway |
| `MEMORY_USER_ID` | no | `hermes` | Agent namespace identifier. Set to a unique value per agent for strict isolation. |
| `MEMORY_DEFAULT_SESSION` | no | `default` | Default `session_key` suffix (the `${USER_ID}:` prefix is added automatically) |
| `MEMORY_DEBUG` | no | `0` | Set to `1` for verbose debug logging |
| `MEMORY_SQLITE_PATH` | no | (auto-detected) | Path to the upstream `vectors.db`. Only needed if auto-detection fails. |
| `MEMORY_BRIDGE_STATE_PATH` | no | `/opt/memory-mcp-bridge/bridge_state.json` | Path for the `agent → session_keys` index |
| `MEMORY_BRIDGE_L1_INDEX_PATH` | no | `/opt/memory-mcp-bridge/bridge_l1_index.json` | Path for the `agent → content_hashes` whitelist |
| `MEMORY_L1_DISABLE` | no | `false` | Set to `true` to disable L1 hard filtering (fall back to v0.2.3 soft isolation) |

---

## MCP Tools

v0.2.5 exposes **13 MCP tools** (was 6 in v0.2.4).

| Tool | Purpose | v0.2.5 behavior |
|---|---|---|
| `capture_turn` | Write a user/assistant turn to L0 | Auto-prefix `session_key` with `${USER_ID}:`, update `bridge_state.json`, **M4**: also write `result_ref` |
| `recall_context` | Read L0 context for a session | SQL `WHERE session_key LIKE 'user_id:%'` (strict, client-side) |
| `search_conversations` | Search L0 raw messages | Same as above, regex downgraded to `LIKE` |
| `search_memories` | **Search L1 structured memories** | Post-filter by `sha256(content) ∈ agent whitelist`, **M4**: append `↳ conv=...` line per kept record |
| `end_session` | Close a session | Mark session as ended, trigger full L1 backfill (with 30s cooldown) |
| `memory_health` | Bridge + upstream health | Includes L1 index segment |
| `send_message` | **M2**: send DM or broadcast | DM whitelist + broadcast rate limit 30/min |
| `read_messages` | **M2**: read inbox | `type=private\|shared\|all` + `from` + `since` + `limit` |
| `search_scene_blocks` | **M3**: query a scene block | Whitelist-gated |
| `register_scene` | **M3**: create a scene block | Defines `allowed_agents` |
| `add_to_scene` | **M3**: append to a scene block | Whitelist-gated |
| `join_scene` | **M3**: request access | Owner approval required |
| `list_scenes` | **M3**: enumerate visible scenes | Returns blocks where caller is in `allowed_agents` |

The `memory_health` check (via HTTP `GET /health` on the upstream
Gateway) includes an `L1 Index` segment:

```
L1 Index: 1 agents / 3 total content_hashes / my (trae-backend)=3 hashes / backfill=completed
```

---

## Architecture

```
┌────────────────────┐     stdio (JSON-RPC)     ┌──────────────────────┐
│  MCP client        │ ◄──────────────────────► │  memory-bridge       │
│  (Trae / Cursor /  │                          │  (server.js, Node)   │
│   Claude Code)     │                          │                      │
└────────────────────┘                          │  - L0 client filter  │
                                                 │  - L1 hash whitelist │
                                                 │  - bridge_state.json │
                                                 │  - bridge_l1_index   │
                                                 └──────────┬───────────┘
                                                            │ HTTP (Bearer)
                                                            ▼
                                                 ┌──────────────────────┐
                                                 │  TencentDB Agent     │
                                                 │  Memory Gateway      │
                                                 │  (upstream, v0.3.6)  │
                                                 └──────────────────────┘
```

Key design points:

- **No code in the upstream repo is modified.** All isolation happens
  in this bridge process.
- **The SQLite file is read-only** from the bridge's perspective. The
  bridge reads `l1_records` to build the content-hash whitelist; the
  upstream Gateway still writes to it as before.
- **Index files are local** to the bridge host. If multiple bridge
  instances run (e.g. one per MCP client), each has its own index and
  they may briefly disagree — this is fine because the L1 content is
  append-only in the upstream.
- **Index files are per-agent, not per-bridge.** A single bridge
  instance can serve multiple `USER_ID`s if launched with different env
  vars (though in practice you launch one bridge per MCP client with
  one fixed `USER_ID`).

---

## Verification Matrix

| Test | Result | What it covers |
|---|---|---|
| `test-v0.2.4-batch1.mjs` | 6/6 | server.js core + mock gateway basics |
| `test-v0.2.4-batch2.mjs` | 19/19 | content-hash hard filter + cross-agent isolation |
| `test-v0.2.4-batch3.mjs` | 42/42 | 8-case E2E: startup / capture / isolation / recall / restart / corruption fallback / startup backfill / wild-client default |
| `test-v0.2.5-units.mjs` | 34/34 | config / hash / l1-filter / backfill cooldown / sanitize / description completeness / tool registration |
| `test-v0.2.5-messages.mjs` | 14/14 | M2 send/read: DM, broadcast, type isolation, rate limit, description |
| `test-v0.2.5-scene-blocks.mjs` | 16/16 | M3 scene blocks: register / add / join / search / list / whitelist |
| `test-v0.2.5-messages-e2e.mjs` | 10/10 | M2 cross-agent E2E (3 server.js subprocesses sharing one SQLite) |
| `test-v0.2.5-result-ref.mjs` | 10/10 | M4 result_ref: record / lookup / FIFO / legacy compat / `↳` line attachment |
| **Total** | **151/151** | |

The 8 E2E cases in Batch 3 are:

| # | Case | Expected |
|---|---|---|
| E1 | Bridge loads preset `bridge_state.json` on startup | Log: `loaded 2 agents, 3 session_keys` |
| E2 | `capture_turn` updates `bridge_state.json` immediately | File appears within 1s; `stats.total_session_keys` increases |
| E3 | `search_memories` strict whitelist (trae cannot see opencode L1) | `kept=3, dropped=4`; no `opencode-frontend` content in result |
| E4 | `search_memories` recalls own L1 normally | trae L1 records all returned |
| E5 | L1 index persists across bridge restart | Second startup log: `loaded l1_index.json: 1 agents, 3 content_hashes` |
| E6 | Corrupt `bridge_state.json` → fallback to empty index | Log: `failed to load`, `backed up to .broken-{ts}`, `fallback to empty`; `capture_turn` still works |
| E7 | Startup full backfill populates correct hash count | `mode=full`, `total=N` matches `SELECT count(*) FROM l1_records WHERE session_key LIKE 'user_id:%'` |
| E8 | Wild client (no `MEMORY_USER_ID`) defaults to `hermes` namespace | Log: `user_id=hermes`; cross-agent isolation still active |

To reproduce:

```bash
cd tests/
node test-v0.2.4-batch3.mjs   # 42/42
node test-v0.2.4-batch2.mjs   # 21/21
node test-v0.2.4-batch1.mjs   # 6/6
```

(`mock-gateway-batch2.py` and `mock-gateway-batch3.py` are spawned
automatically by the test scripts.)

---

## Upgrading from v0.2.3

```bash
# 1. Back up the v0.2.3 install
cp /opt/memory-mcp-bridge/server.js /opt/memory-mcp-bridge/server.js.v0.2.3.bak
cp /opt/memory-mcp-bridge/bridge_state.json /opt/memory-mcp-bridge/bridge_state.json.v0.2.3.bak

# 2. Replace with v0.2.4 files (unzip the release)
unzip memory-bridge-v0.2.4.zip -d /opt/memory-mcp-bridge/

# 3. Start the bridge (it will auto-backfill the L1 index on first run)
node /opt/memory-mcp-bridge/server.js
```

First-run log should include:

```
[INFO] loaded bridge_state.json: N agents, M session_keys
[INFO] startup L1 backfill: mode=full, total=K
```

If you see `failed to load bridge_state.json`, the file is corrupt;
the bridge will back it up as `.broken-{timestamp}` and start with an
empty index. This is **not an error** — it will rebuild on the next
`capture_turn` + `end_session`.

---

## Rollback

```bash
# 5-minute rollback to v0.2.3
cp /opt/memory-mcp-bridge/server.js.v0.2.3.bak /opt/memory-mcp-bridge/server.js
# Restart the bridge
```

v0.2.4 is a strict superset of v0.2.3: all v0.2.3 behavior is
preserved. Setting `MEMORY_L1_DISABLE=true` switches the L1 filter
off at runtime, effectively making v0.2.4 behave exactly like v0.2.3
without changing the binary.

---

## Troubleshooting

### Bridge exits immediately on startup

```bash
# 1. Check the MCP SDK is installed
node -e "require('@modelcontextprotocol/sdk')"

# 2. Check your .env values
cat .env

# 3. Run in the foreground to see stderr
node /opt/memory-mcp-bridge/server.js
```

### `search_memories` returns wrong agent's data

```bash
# 1. Check the L1 index file
cat /opt/memory-mcp-bridge/bridge_l1_index.json
# Look for `agents["<your_USER_ID>"].allowed_hashes`

# 2. If empty, the backfill did not run. Force it:
rm /opt/memory-mcp-bridge/bridge_l1_index.json
# Then restart the bridge → startup full backfill triggers
```

### `401 Unauthorized` from the Gateway

The upstream Gateway requires a Bearer Token starting from v0.3.6.
Make sure `MEMORY_GATEWAY_TOKEN` is set in `.env` and matches the
token configured on the Gateway side. Note: many HTTP clients
**silently truncate 64-character hex tokens** if you write them
inside a markdown code block — always paste directly into `.env`
without wrapping.

### Index files growing unbounded

The `bridge_state.json` and `bridge_l1_index.json` files grow
monotonically with the number of unique `session_key`s. For typical
use (dozens of sessions, hundreds of L1 records) this is fine. For
multi-year archives, see the v0.2.5+ roadmap in `CHANGELOG.md`.

---

## File Inventory

| File | Size | Purpose |
|---|---|---|
| `server.js` | ~2 KB | Bridge entry point — wires ctx + MCP protocol only |
| `src/` | ~15 KB | Modular core (config, logger, storage, l1-index, l1-filter, hash, sanitize, result-ref, storage-messages, storage-scene-blocks) |
| `src/tools/` | ~12 KB | One file per MCP tool (13 tools) |
| `package.json` | ~1 KB | npm metadata + dependencies |
| `README.md` | (this) | Documentation |
| `CHANGELOG.md` | ~6 KB | Version history |
| `LICENSE` | ~1 KB | MIT license text |
| `.env.template` | ~1 KB | Environment variable template |
| `.gitignore` | < 1 KB | Excludes runtime state + secrets |
| `bridge_state.json` | < 1 KB | Empty `agent → session_keys` template |
| `bridge_l1_index.json.template` | < 1 KB | Empty L1 hash whitelist template |
| `trae-config.json` | ~1 KB | Trae MCP config template |
| `opencode-config.json` | ~1 KB | OpenCode MCP config template |
| `tests/` | (optional) | Reproducible E2E test suite (8 test scripts, 151/151 passing) |

---

## License

[MIT](LICENSE) — see `LICENSE` for the full text.

This project is independent from the upstream
[`Tencent/Agent-Memory`](https://github.com/Tencent/Agent-Memory)
repository. All trademarks belong to their respective owners.
