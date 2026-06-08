#!/usr/bin/env node
/**
 * v0.3.0 Batch 2 smoke test - 验证 L1 content-hash 硬隔离
 *
 * v0.3.0 流程调整 (USER_ID 自动生成后):
 *   1. 临时启 server.js 一次, 从 stderr 拿 autoGen 的 USER_ID (us...<8hex>)
 *   2. 杀 + 清状态
 *   3. 建 fake-vectors.db (用拿到的 USER_ID 当 session_key 前缀)
 *   4. 预填 bridge_state.json (v0.3.0 schema, 含 user_id)
 *   5. 启 mock-gateway-batch2
 *   6. 重启 server.js (这次 loadState 拿到持久化 USER_ID)
 *   7. capture_turn (注册 session_keys)
 *   8. end_session (触发 incremental backfill)
 *   9. search_memories → 验证只返 3 条 trae records
 *  10. memory_health → 验证 L1 段包含 hashes
 *
 * 验证矩阵:
 *   T1: search_memories result 包含 "Found 3 matching memories in namespace=<USER_ID>"
 *   T2: result 不包含 "opencode-frontend" / "Tailwind" / "Vue3"
 *   T3: prefix 显示 "kept=3, dropped=2"
 *   T4: memory_health L1 段包含 hashes 计数 (3 hashes)
 *   T5: end_session l1_backfill note = "+3 new hashes"
 *   T6: bridge_l1_index.json 落盘且 3 个 trae hashes
 */
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

let pass = 0, fail = 0;
function assert(cond, msg) {
  if (cond) { pass++; console.log('  ✅ ' + msg); }
  else { fail++; console.error('  ❌ ' + msg); }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_DIR = '/agent/work/memory-bridge-v0.2.5';
const FAKE_DB = path.join(__dirname, 'fake-vectors.db');
const BRIDGE_STATE = path.join(__dirname, 'bridge_state_batch2.json');
const BRIDGE_L1_INDEX = path.join(__dirname, 'bridge_l1_index_batch2.json');

// 清理上次
for (const p of [BRIDGE_STATE, BRIDGE_L1_INDEX, FAKE_DB]) {
  if (fs.existsSync(p)) fs.unlinkSync(p);
}

// === Step 1: 临时启 server.js 拿 USER_ID ===
console.log('🧪 Step 1: 临时启 server.js 拿 autoGen USER_ID ...');
const tmpStderr = [];
const tmpProc = spawn('node', ['server.js'], {
  cwd: PROJECT_DIR,
  env: {
    ...process.env,
    MEMORY_GATEWAY_URL: 'http://127.0.0.1:9999',
    MEMORY_GATEWAY_TOKEN: 'mock-token-1234567890abcdef',
    MEMORY_AGENT_NAME: 'trae-backend',
    MEMORY_SQLITE_PATH: FAKE_DB,  // 空文件, server 启动不会爆
    MEMORY_BRIDGE_STATE_PATH: BRIDGE_STATE,
    MEMORY_BRIDGE_L1_INDEX_PATH: BRIDGE_L1_INDEX,
  },
  stdio: ['pipe', 'pipe', 'pipe'],
});
tmpProc.stderr.on('data', (b) => tmpStderr.push(b.toString()));
await sleep(800);
tmpProc.kill();
await sleep(300);
const uidMatch = tmpStderr.join('').match(/auto-generated USER_ID=(usr_[0-9a-f]{8})/);
if (!uidMatch) {
  console.error('❌ 临时启动未拿到 USER_ID, 终止. stderr:');
  console.error(tmpStderr.join(''));
  process.exit(1);
}
const MY_UID = uidMatch[1];
console.log(`  拿到 USER_ID = ${MY_UID}\n`);

// 清临时状态
for (const p of [BRIDGE_STATE, BRIDGE_L1_INDEX, FAKE_DB]) {
  if (fs.existsSync(p)) fs.unlinkSync(p);
}

// === Step 2: 建 fake-vectors.db (用 MY_UID 当 session_key 前缀) ===
console.log('🧪 Step 2: setup fake-vectors.db (3 trae + 2 opencode records) ...');
{
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(FAKE_DB);
  db.exec(`
    CREATE TABLE IF NOT EXISTS l1_records (
      record_id TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      type TEXT NOT NULL,
      session_key TEXT NOT NULL,
      timestamp_start TEXT DEFAULT '',
      timestamp_end TEXT DEFAULT '',
      created_time TEXT DEFAULT '',
      updated_time TEXT DEFAULT '',
      metadata_json TEXT DEFAULT '{}'
    )
  `);
  // v0.3.0: 用 MY_UID 当 trae session_key 前缀, opencode 用不匹配的前缀 (测试隔离)
  const trae = [
    { id: 'r1', content: 'trae-backend 偏好: 用 FastAPI', type: 'persona', session: `${MY_UID}:batch2_sess1` },
    { id: 'r2', content: 'trae-backend 学到: SQL 注入要预编译', type: 'episodic', session: `${MY_UID}:batch2_sess1` },
    { id: 'r3', content: 'trae-backend 习惯: 中文回复', type: 'instruction', session: `${MY_UID}:batch2_sess1` },
  ];
  const opencode = [
    { id: 'r4', content: 'opencode-frontend 偏好: 用 Vue3 Composition API', type: 'persona', session: 'opencode-frontend:batch2_sess1' },
    { id: 'r5', content: 'opencode-frontend 笔记: Tailwind 配置很绕', type: 'episodic', session: 'opencode-frontend:batch2_sess1' },
  ];
  const ins = db.prepare(`INSERT INTO l1_records (record_id, content, type, session_key) VALUES (?, ?, ?, ?)`);
  for (const r of [...trae, ...opencode]) ins.run(r.id, r.content, r.type, r.session);
  db.close();
  console.log('  ✅ fake-vectors.db created with 5 records (3 trae + 2 opencode)');
  console.log(`     trae session_key 前缀: ${MY_UID}:`);
}

// === Step 3: 预填 bridge_state.json (v0.3.0 schema, 含 USER_ID) ===
console.log('\n🧪 Step 3: 预填 bridge_state.json (v0.3.0 schema, 含 user_id) ...');
fs.writeFileSync(BRIDGE_STATE, JSON.stringify({
  version: '0.3.0',
  user_id: MY_UID,
  updated_at: new Date().toISOString(),
  agents: {},  // 空, capture_turn 时注册
  stats: { total_agents: 0, total_session_keys: 0, last_backfill: null, backfill_status: 'pending' },
}, null, 2));
console.log(`  ✅ bridge_state.json 预填 (user_id=${MY_UID})`);

// === Step 4: 启 mock gateway ===
console.log('\n🧪 Step 4: 启动 mock-gateway-batch2 :9999 ...');
const mockProc = spawn('python3', [path.join(__dirname, 'mock-gateway-batch2.py'), '9999'], { stdio: ['ignore', 'pipe', 'pipe'] });
mockProc.stdout.on('data', (b) => process.stderr.write(`[mock] ${b.toString().trim()}\n`));
await sleep(500);

// === Step 5: 启 server.js ===
console.log('🧪 Step 5: 启动 server.js (持久化 USER_ID=' + MY_UID + ') ...');
const stderrBuf = [];
const proc = spawn('node', ['server.js'], {
  cwd: PROJECT_DIR,
  env: {
    ...process.env,
    MEMORY_GATEWAY_URL: 'http://127.0.0.1:9999',
    MEMORY_GATEWAY_TOKEN: 'mock-token-1234567890abcdef',
    MEMORY_AGENT_NAME: 'trae-backend',
    MEMORY_SQLITE_PATH: FAKE_DB,
    MEMORY_BRIDGE_STATE_PATH: BRIDGE_STATE,
    MEMORY_BRIDGE_L1_INDEX_PATH: BRIDGE_L1_INDEX,
  },
  stdio: ['pipe', 'pipe', 'pipe'],
});
proc.stderr.on('data', (b) => stderrBuf.push(b.toString()));
await sleep(1500);  // 等 startup backfill

// 启动 stderr
console.log('📋 启动 stderr (前 8 行):');
stderrBuf.join('').split('\n').filter(l => l.trim()).slice(0, 8).forEach(l => console.log('  ' + l));

// 收集 stdout JSON-RPC 响应
let stdoutBuf = '';
proc.stdout.on('data', (b) => { stdoutBuf += b.toString(); });

let msgId = 0;
function send(method, params) {
  const id = ++msgId;
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  return id;
}

async function waitForResponse(id, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const lines = stdoutBuf.split('\n').filter(l => l.trim());
    for (const line of lines) {
      try {
        const msg = JSON.parse(line);
        if (msg.id === id) return msg;
      } catch {}
    }
    await sleep(100);
  }
  throw new Error(`timeout waiting for response id=${id}`);
}

// === Step 6: initialize ===
console.log('\n🧪 Step 6: initialize MCP ...');
send('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test-batch2', version: '0.1.0' } });
const initResp = await waitForResponse(1);
assert(initResp.result?.serverInfo?.name === 'memory-mcp-bridge', 'T0.1: initialize OK, serverInfo.name=memory-mcp-bridge');
proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
await sleep(300);

// === Step 7: capture_turn 注册 session_keys ===
console.log('🧪 Step 7: capture_turn (session_id=batch2_sess1) — 注册 session_keys ...');
send('tools/call', { name: 'capture_turn', arguments: { user: '我想学 SQL 注入防御', assistant: '用预编译参数化查询', session_id: 'batch2_sess1' } });
const capResp = await waitForResponse(2);
const capText = capResp.result?.content?.[0]?.text || '';
console.log('  capture_turn →', capText);
assert(capText.includes(`namespace=${MY_UID}`), `T0.2: capture_turn in ${MY_UID} namespace`);
await sleep(300);

// === Step 8: end_session 触发 incremental backfill ===
console.log('\n🧪 Step 8: end_session (session_id=batch2_sess1) — 触发 incremental L1 backfill ...');
send('tools/call', { name: 'end_session', arguments: { session_id: 'batch2_sess1' } });
const endResp = await waitForResponse(3);
const endText = endResp.result?.content?.[0]?.text || '';
console.log('  end_session →', endText);
assert(endText.includes('L1 backfill +'), 'T5: end_session 返回 L1 backfill (capture_turn 已先 backfill +3, end_session 是兜底)');
await sleep(300);

// === Step 9: search_memories → L1 硬过滤 ===
console.log('\n🧪 Step 9: search_memories (query=后端) — 验证混合 5 records 过滤为 3 trae ...');
send('tools/call', { name: 'search_memories', arguments: { query: '后端', limit: 10 } });
const searchResp = await waitForResponse(4);
const searchText = searchResp.result?.content?.[0]?.text || '';
console.log('  search_memories →');
console.log('  ' + searchText.split('\n').join('\n  '));

// v0.3.0: namespace 是 MY_UID (USER_ID 内部)
assert(searchText.includes(`Found 3 matching memories in namespace=${MY_UID}`), `T1: header = "Found 3 matching memories in namespace=${MY_UID}"`);
assert(searchText.includes('(filtered from 5 total)'), 'T1b: header indicates "filtered from 5 total"');
assert(searchText.includes('trae-backend 偏好: 用 FastAPI'), 'T2.1: trae record 1 (FastAPI) present');
assert(searchText.includes('trae-backend 学到: SQL 注入要预编译'), 'T2.2: trae record 2 (SQL 注入) present');
assert(searchText.includes('trae-backend 习惯: 中文回复'), 'T2.3: trae record 3 (中文回复) present');
assert(!searchText.includes('opencode-frontend'), 'T2.4: opencode-frontend record 1 (Vue3) ABSENT');
assert(!searchText.includes('Tailwind'), 'T2.5: opencode-frontend record 2 (Tailwind) ABSENT');
assert(!searchText.includes('Vue3'), 'T2.6: "Vue3" string ABSENT');
await sleep(300);

// === Step 10: memory_health ===
console.log('\n🧪 Step 10: memory_health — 验证 L1 段 ...');
send('tools/call', { name: 'memory_health', arguments: {} });
const healthResp = await waitForResponse(5);
const healthText = healthResp.result?.content?.[0]?.text || '';
console.log('  memory_health →', healthText);
assert(healthText.includes('L1 index:'), 'T4.1: memory_health has L1 index section');
assert(healthText.includes('hashes') && healthText.includes('(backfill: completed)'), 'T4.2: L1 index mentions hashes and backfill=completed');
assert(healthText.match(/L1 index:\s*1 agents\s*\/\s*3 hashes/), `T4.3: ${MY_UID} L1 hash count = 3 (1 agents / 3 hashes)`);
assert(healthText.includes('my L1: hashes=3') || healthText.match(/my L1:.*hashes=3.*status=completed/), 'T4.4: my L1 shows 3 hashes status=completed');

// === Step 11: 验证 bridge_l1_index.json 落盘 ===
assert(fs.existsSync(BRIDGE_L1_INDEX), 'T6.1: bridge_l1_index.json persisted to disk');
const idxRaw = JSON.parse(fs.readFileSync(BRIDGE_L1_INDEX, 'utf-8'));
assert(idxRaw.agents?.[MY_UID]?.allowed_hashes?.length === 3, `T6.2: ${MY_UID} has 3 allowed_hashes on disk`);
assert(idxRaw.stats?.backfill_status === 'completed', 'T6.3: stats.backfill_status = completed');
assert(idxRaw.agents?.[MY_UID]?.session_keys_snapshot?.length === 1, `T6.4: ${MY_UID} session_keys_snapshot = 1`);
console.log('\n📋 bridge_l1_index.json 摘要:');
console.log(`  agents.${MY_UID}.allowed_hashes =`, idxRaw.agents[MY_UID]?.allowed_hashes?.length || 0, '个');
console.log(`  agents.${MY_UID}.session_keys_snapshot =`, JSON.stringify(idxRaw.agents[MY_UID]?.session_keys_snapshot));
console.log('  stats =', JSON.stringify(idxRaw.stats, null, 2));

// 关闭
proc.kill();
mockProc.kill();
await sleep(300);

// 打印关键 stderr
console.log('\n📋 关键 stderr (INFO/WARN/ERR + backfill 相关):');
const stderrLines = stderrBuf.join('').split('\n').filter(l => l.includes('INFO') || l.includes('WARN') || l.includes('ERR') || l.includes('registered') || l.includes('hash') || l.includes('backfill'));
stderrLines.forEach(l => console.log('  ' + l));

console.log(`\n🧪 冒烟结果: ${pass} pass / ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
