# Quick Start: Verify memory-bridge v0.2.5 in 5 minutes

A standalone smoke test for users who want to confirm the bridge works
on their machine before integrating it with an MCP client.

## Prerequisites

- Node.js >= 18 (`node -v` to check)
- ~200 MB free memory
- Internet access (for `npm install`, which fetches a single dependency)

## 5-step smoke test

### 1. Unpack the release archive

```bash
unzip memory-bridge-v0.2.5.zip
cd memory-bridge-v0.2.5/
```

### 2. Install the single dependency

```bash
bash scripts/install.sh
```

Expected output:

```
Installing memory-bridge v0.2.5 ...
  resolved 1 package in ...
  + @modelcontextprotocol/sdk@...
Done.
```

### 3. (Optional) Inspect `.env.template`

The bridge ships a `.env.template` instead of a real `.env`, so the test
suite can run against an in-process mock without contacting a real
Gateway. To inspect the variables the bridge reads:

```bash
cat .env.template
```

The two most important knobs are:

- `MEMORY_GATEWAY_URL` — default `http://127.0.0.1:8420` (mock)
- `MEMORY_USER_ID` — default `test-client` (overridable per agent)

### 4. Run the full test suite

```bash
bash scripts/test.sh
```

Expected output (8/8 suites, 151/151 cases):

```
============================================
memory-bridge v0.2.5 — full verification
============================================

[1/8] v0.2.4 regression — Batch 1 smoke .............  PASS  (6/6)
[2/8] v0.2.4 regression — Batch 2 hash filter .......  PASS  (19/19)
[3/8] v0.2.4 regression — Batch 3 full E2E ..........  PASS  (42/42)
[4/8] v0.2.5 M1 — modular refactor + hotfix units ...  PASS  (34/34)
[5/8] v0.2.5 M2 — messaging layer units .............  PASS  (14/14)
[6/8] v0.2.5 M2 — messaging E2E (cross-agent) .......  PASS  (10/10)
[7/8] v0.2.5 M3 — scene blocks units ................  PASS  (16/16)
[8/8] v0.2.5 M4 — result_ref back-reference .........  PASS  (10/10)

--------------------------------------------
Total: 8 suites, 151/151 cases passing
--------------------------------------------
memory-bridge v0.2.5 is ready for production.
============================================
```

### 5. (Optional) Verify the MCP handshake

```bash
echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
  | node server.js
```

Expected response includes `"serverInfo": { ..., "version": "0.2.5" }`
and a `tools/list` array of 13 tools (6 from v0.2.4 + 7 new in v0.2.5).

---

## Troubleshooting

### `node: command not found`

Install Node.js 18+ from <https://nodejs.org>.

### `ERR_MODULE_NOT_FOUND: '@modelcontextprotocol/sdk'`

`bash scripts/install.sh` did not run, or it ran in the wrong directory.
Make sure you `cd memory-bridge-v0.2.5/` first.

### A test suite fails

1. Read the per-case error message (each test prints its own diff).
2. Capture the **suite name** + **case name** + **error text**.
3. Do **not** modify the code to "fix" the failure — file an issue with
   the reproducer first. The bridge is covered by 151 deterministic
   cases; any regression is a real bug, not a flake.

### Test environment pollution concerns

The test runner uses `tests/`-local mock gateways and a per-test
`fake-vectors.db`. It **does not** read or write any real Gateway
data, nor does it touch `/opt/memory-mcp-bridge/` (the default
production path). Run the suite freely on any host.

---

## File inventory (after unpacking)

```
memory-bridge-v0.2.5/
|-- server.js                  MCP server entry point
|-- package.json               npm metadata + v0.2.5
|-- README.md                  Full project documentation
|-- CHANGELOG.md               v0.2.4 -> v0.2.5 history
|-- RELEASE_NOTES.md           (this release) highlights
|-- LICENSE                    MIT
|-- .env.template              Environment variable template
|-- .gitignore
|-- bridge_l1_index.json.template   Empty L1 hash whitelist starter
|-- bridge_state.json.template      Empty agent->session_keys starter
|-- trae-config.json           Trae MCP client config example
|-- opencode-config.json       OpenCode MCP client config example
|-- src/
|   |-- config.js, logger.js, hash.js, sanitize.js
|   |-- storage.js, storage-messages.js, storage-scene-blocks.js
|   |-- l1-index.js, l1-filter.js, result-ref.js
|   \-- tools/                 13 MCP tools, one file per tool
|       |-- search-memories.js, search-conversations.js
|       |-- recall-context.js, capture-turn.js
|       |-- end-session.js, memory-health.js
|       |-- send-message.js, read-messages.js
|       \-- register-scene.js, add-to-scene.js,
|           join-scene.js, list-scenes.js,
|           search-scene-blocks.js, index.js
|-- scripts/
|   |-- install.sh             npm install wrapper
|   |-- test.sh                Full test suite driver
|   \-- QUICKSTART.md          (this file)
\-- tests/                     8 deterministic test scripts
    |-- mock-gateway.py        In-process mock server
    |-- mock-gateway-batch2.py
    |-- mock-gateway-batch3.py
    |-- test-v0.2.4-batch1.mjs
    |-- test-v0.2.4-batch2.mjs
    |-- test-v0.2.4-batch3.mjs
    |-- test-v0.2.5-units.mjs
    |-- test-v0.2.5-messages.mjs
    |-- test-v0.2.5-messages-e2e.mjs
    |-- test-v0.2.5-scene-blocks.mjs
    \-- test-v0.2.5-result-ref.mjs
```

---

## Reporting results

- **All green:** Great — you can integrate the bridge with your MCP
  client using one of the example configs (`trae-config.json` or
  `opencode-config.json`) as a starting point.
- **One or more failures:** Open a GitHub issue with the failing
  suite name, the case name, the full error output, and your platform
  (`uname -a`). The maintainers will triage within 48 hours.
