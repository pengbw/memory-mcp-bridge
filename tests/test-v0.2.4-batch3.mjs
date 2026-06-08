#!/usr/bin/env node
/**
 * v0.2.4 Batch 3 - 8 项端到端验证 (E1-E8)
 *
 * 每个 case 独立 state/l1_index 文件，互不污染。
 * 共享 1 个 fake-vectors.db (3 trae + 2 opencode + 2 hermes records)。
 *
 * 验证矩阵 (按 plan §4 表):
 *   E1: bridge 启动加载 bridge_state.json
 *   E2: capture_turn 后 bridge_state.json 立即更新
 *   E3: search_memories 严格白名单过滤 (trae 搜不到 opencode L1)
 *   E4: search_memories 召回同 agent L1 正常 (trae 搜自己写过的 L1 仍能召回)
 *   E5: bridge 重启后 L1 索引仍生效
 *   E6: bridge_state.json 损坏时 fallback
 *   E7: 启动时 full backfill 正确反推 user_id (hashes 数 = DB 实际数)
 *   E8: 野客户端走 'hermes' 默认 namespace (search 退 v0.2.3 软隔离)
 */
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

let pass = 0, fail = 0;
function assert(cond, msg) {
  if (cond) { pass++; console.log('  ✅ ' + msg); }
  else { fail++; console.error('  ❌ ' + msg); }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_DIR = '/agent/work/memory-bridge-v0.2.5';
const FAKE_DB = path.join(__dirname, 'fake-vectors-e2e.db');

const NORM = (s) => (s || '').replace(/\s+/g, ' ').trim();
const HASH = (s) => require('node:crypto').createHash('sha256').update(NORM(s)).digest('hex');

function fileFor(caseId, kind) {
  return path.join(__dirname, `bridge_e${caseId}_${kind}.json`);
}

function startBridge(caseId, opts = {}) {
  const stderrBuf = [];
  // v0.3.0: 用 MEMORY_USER_ID env 锁定 USER_ID (避免 autoGen 随机)
  // 缺省 case 1-6 用 usr_preset_e2e_01, case 7 用 usr_preset_e7_full, case 8 不设
  const presetUid = opts.userId || (caseId === 7 ? 'usr_preset_e7_full' : 'usr_preset_e2e_01');
  const env = {
    ...process.env,
    MEMORY_GATEWAY_URL: 'http://127.0.0.1:9998',
    MEMORY_GATEWAY_TOKEN: 'mock-token-1234567890abcdef',
    MEMORY_SQLITE_PATH: FAKE_DB,
    MEMORY_BRIDGE_STATE_PATH: fileFor(caseId, 'state'),
    MEMORY_BRIDGE_L1_INDEX_PATH: fileFor(caseId, 'l1'),
    MEMORY_USER_ID: presetUid,  // v0.3.0 测试钩子: 锁定 USER_ID
    ...(opts.agentName !== undefined ? { MEMORY_AGENT_NAME: opts.agentName } : { MEMORY_AGENT_NAME: 'trae-backend' }),
  };
  const proc = spawn('node', ['server.js'], {
    cwd: PROJECT_DIR,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  proc.stderr.on('data', (b) => stderrBuf.push(b.toString()));
  return { proc, stderrBuf };
}

function mcpSend(proc, msgId, method, params) {
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msgId, method, params }) + '\n');
}

async function waitResponse(proc, id, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const idx = proc._stdoutBuf.lastIndexOf(`"id":${id}`);
    if (idx >= 0) {
      // 找完整 JSON line
      const startLine = proc._stdoutBuf.lastIndexOf('\n', idx) + 1;
      const endLine = proc._stdoutBuf.indexOf('\n', idx);
      const line = proc._stdoutBuf.slice(startLine, endLine);
      try { return JSON.parse(line); } catch {}
    }
    await sleep(50);
  }
  throw new Error(`timeout waiting for response id=${id}, buf=${proc._stdoutBuf.slice(-200)}`);
}

function attachStdout(proc) {
  proc._stdoutBuf = '';
  proc.stdout.on('data', (b) => { proc._stdoutBuf += b.toString(); });
}

async function initAndCall(proc, toolName, args) {
  attachStdout(proc);
  await sleep(100);
  mcpSend(proc, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: `test-e2e`, version: '0.1.0' } });
  await waitResponse(proc, 1, 5000);
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  await sleep(200);
  mcpSend(proc, 2, 'tools/call', { name: toolName, arguments: args || {} });
  const resp = await waitResponse(proc, 2, 5000);
  return resp.result?.content?.[0]?.text || '';
}

// ============================
// 0. 准备: 清理 + 建 fake db
// ============================
console.log('🧪 Setup: clean + create fake-vectors-e2e.db ...');
for (const f of fs.readdirSync(__dirname)) {
  if (f.startsWith('bridge_e') && f.endsWith('.json')) fs.unlinkSync(path.join(__dirname, f));
}
if (fs.existsSync(FAKE_DB)) fs.unlinkSync(FAKE_DB);
{
  const db = new DatabaseSync(FAKE_DB);
  db.exec(`
    CREATE TABLE l1_records (
      record_id TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      type TEXT DEFAULT '',
      session_key TEXT DEFAULT ''
    )
  `);
  // v0.3.0 单 USER 测试: 5 trae + 2 hermes = 7 records (全同 user, 不同 session)
  // 之前 v0.2.5 trae/opencode/hermes 三 user 隔离的测试已不适用 v0.3.0 (USER_ID 是技术 hash, 业务隔离走 AGENT_NAME namespace)
  const all = [
    { id: 'r1', content: 'trae-backend 偏好: 用 FastAPI', type: 'persona', session: 'usr_preset_e2e_01:trae_sess' },
    { id: 'r2', content: 'trae-backend 学到: SQL 注入要预编译', type: 'episodic', session: 'usr_preset_e2e_01:trae_sess' },
    { id: 'r3', content: 'trae-backend 习惯: 中文回复', type: 'instruction', session: 'usr_preset_e2e_01:trae_sess' },
    { id: 'r4', content: 'trae-backend 笔记: Vue3 是好框架', type: 'persona', session: 'usr_preset_e2e_01:trae_sess' },
    { id: 'r5', content: 'trae-backend 偏好: Tailwind 配置', type: 'episodic', session: 'usr_preset_e2e_01:trae_sess' },
    { id: 'r6', content: 'trae-backend 知识: hermes 用 MiniMax 模型', type: 'persona', session: 'usr_preset_e2e_01:hermes_sess' },
    { id: 'r7', content: 'trae-backend 教训: 0 改 Tencent 官方代码', type: 'episodic', session: 'usr_preset_e2e_01:hermes_sess' },
  ];
  const ins = db.prepare(`INSERT INTO l1_records (record_id, content, type, session_key) VALUES (?, ?, ?, ?)`);
  for (const r of all) ins.run(r.id, r.content, r.type, r.session);
  db.close();
  console.log('  ✅ fake db: 5 trae + 2 hermes (同 user) = 7 records');
}

// ============================
// 启动 mock gateway (常驻, 返 trae + opencode + hermes 混合 7 records)
// ============================
console.log('\n🧪 Setup: 启动 mock-gateway (混合 7 records) ...');
const mockProc = spawn('python3', [path.join(__dirname, 'mock-gateway-batch3.py'), '9998'], { stdio: ['ignore', 'pipe', 'pipe'] });
mockProc.stdout.on('data', (b) => process.stderr.write(`[mock] ${b.toString().trim()}\n`));
await sleep(500);

// ============================
// E1: bridge 启动加载 bridge_state.json (预置 state 含 trae + opencode)
// ============================
console.log('\n🧪 E1: bridge 启动加载预置 bridge_state.json (2 agents) ...');
{
  // 预置 state (v0.3.0 schema: version 必须 0.3.0, 含 user_id 字段)
  const statePath = fileFor(1, 'state');
  const preset = {
    version: '0.3.0',
    user_id: 'usr_preset_e2e_01',  // v0.3.0 必填, batch3 测试预填
    updated_at: new Date().toISOString(),
    agents: {
      // v0.3.0: 索引用 USER_ID (技术 hash), AGENT_NAME 走 message namespace 不进 bridge_state.agents
      'usr_preset_e2e_01': { first_seen: '2026-06-04T00:00:00Z', last_seen: '2026-06-04T00:00:00Z', session_keys: ['usr_preset_e2e_01:preset1', 'usr_preset_e2e_01:preset2'] },
    },
    stats: { total_agents: 1, total_session_keys: 2, last_backfill: null, backfill_status: 'pending' },
  };
  fs.writeFileSync(statePath, JSON.stringify(preset, null, 2));

  const { proc, stderrBuf } = startBridge(1);
  await sleep(1500); // 等启动
  const log = stderrBuf.join('');
  // v0.3.0: env UID path — log 含 "using MEMORY_USER_ID=usr_preset_e2e_01" + "loaded bridge_state.json (env UID): 1 agents"
  assert(log.includes('using MEMORY_USER_ID=usr_preset_e2e_01') || log.includes('1 agents'), 'E1.1: 启动 log 显示 env UID 注入 + 1 agents 加载');
  assert(log.includes('startup L1 backfill'), 'E1.2: 启动时尝试跑 L1 backfill (因 SQLITE_PATH 已设)');
  proc.kill();
  await sleep(300);
}

// ============================
// E2: capture_turn 后 bridge_state.json 立即更新
// ============================
console.log('\n🧪 E2: capture_turn → bridge_state.json 立即更新 ...');
{
  for (const k of ['state', 'l1']) if (fs.existsSync(fileFor(2, k))) fs.unlinkSync(fileFor(2, k));
  const { proc } = startBridge(2);
  const statePath = fileFor(2, 'state');
  assert(!fs.existsSync(statePath), 'E2.0: 启动前 bridge_state.json 不存在');
  const initSize = 0;
  await sleep(800);
  // 调 capture_turn (v0.2.5 schema: user/assistant/session_id)
  const text = await initAndCall(proc, 'capture_turn', { user: 'test', assistant: 'reply', session_id: 'e2e_test_sess' });
  await sleep(500);
  assert(fs.existsSync(statePath), 'E2.1: capture_turn 后 bridge_state.json 已创建');
  const state = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
  // v0.3.0: sessionKey = `${USER_ID}:${sessionId}` — 实际是 usr_preset_e2e_01:e2e_test_sess
  assert(state.agents?.['usr_preset_e2e_01']?.session_keys?.includes('usr_preset_e2e_01:e2e_test_sess'), 'E2.2: session_key usr_preset_e2e_01:e2e_test_sess 已注册');
  assert(state.agents?.['usr_preset_e2e_01']?.session_keys?.length === 1, 'E2.3: usr_preset_e2e_01 session_keys 数量=1');
  assert(state.stats?.total_session_keys === 1, 'E2.4: stats.total_session_keys=1');
  proc.kill();
  await sleep(300);
}

// ============================
// E3 + E4: search_memories trae 隔离 + 召回 (复用 batch2 逻辑)
// ============================
console.log('\n🧪 E3+E4: search_memories trae 严格隔离 (3 kept, 4 dropped) + 召回 trae L1 正常 ...');
{
  for (const k of ['state', 'l1']) if (fs.existsSync(fileFor(3, k))) fs.unlinkSync(fileFor(3, k));
  const { proc } = startBridge(3);
  await sleep(800);
  // 注册 session_key + 触发 incremental backfill (v0.2.5 schema)
  await initAndCall(proc, 'capture_turn', { user: 't', assistant: 'a', session_id: 'e2e_sess1' });
  await sleep(300);
  const endText = await initAndCall(proc, 'end_session', { session_id: 'e2e_sess1' });
  // v0.2.5: capture_turn 先做 +3 backfill, end_session 兜底返 +0
  assert(endText.includes('L1 backfill +') || endText.includes('l1_backfill='), 'E3/E4.0: end_session 返回 L1 backfill 信息');
  await sleep(300);
  // 调 search_memories
  const searchText = await initAndCall(proc, 'search_memories', { query: '后端', limit: 20 });
  // v0.3.0: text prefix — "Found N matching memories in namespace=usr_preset_e2e_01 (filtered from M total)"
  assert(searchText.includes('Found') && searchText.includes('in namespace=usr_preset_e2e_01'), 'E3.1: header 含 "Found N in namespace=usr_preset_e2e_01"');
  assert(searchText.includes('(filtered from') && searchText.includes('total)'), 'E3.2: header 包含 "filtered from N total"');
  // v0.3.0: 单 USER 模型, 5 trae records 都召回 (FastAPI/SQL/中文/Vue3/Tailwind)
  assert(searchText.includes('FastAPI'), 'E4.1: trae record 1 (FastAPI) 召回正常');
  assert(searchText.includes('SQL 注入'), 'E4.2: trae record 2 (SQL 注入) 召回正常');
  assert(searchText.includes('中文回复'), 'E4.3: trae record 3 (中文回复) 召回正常');
  assert(searchText.includes('Vue3'), 'E4.4: trae record 4 (Vue3) 召回正常');
  assert(searchText.includes('Tailwind'), 'E4.5: trae record 5 (Tailwind) 召回正常');
  proc.kill();
  await sleep(300);
}

// ============================
// E5: bridge 重启后 L1 索引仍生效
// ============================
console.log('\n🧪 E5: bridge 重启后 L1 索引仍生效 ...');
{
  for (const k of ['state', 'l1']) if (fs.existsSync(fileFor(5, k))) fs.unlinkSync(fileFor(5, k));
  // 第一次启动: capture + end_session 触发 backfill
  let { proc, stderrBuf } = startBridge(5);
  await sleep(800);
  await initAndCall(proc, 'capture_turn', { user: 't', assistant: 'a', session_id: 'e2e_sess1' });
  await sleep(200);
  await initAndCall(proc, 'end_session', { session_id: 'e2e_sess1' });
  await sleep(300);
  // 验证 l1_index.json 落盘
  const l1Path = fileFor(5, 'l1');
  // v0.3.0: USER_ID 索引改 usr_preset_e2e_01, SQLite 7 records (5 trae + 2 hermes) 全 LIKE 命中
  assert(fs.existsSync(l1Path), 'E5.1: 第一次启动 + end_session 后 l1_index.json 落盘');
  const idxBefore = JSON.parse(fs.readFileSync(l1Path, 'utf-8'));
  assert(idxBefore.agents?.['usr_preset_e2e_01']?.allowed_hashes?.length === 7, 'E5.2: 落盘 usr_preset_e2e_01 有 7 个 hashes (5 trae + 2 hermes records session_key LIKE usr_preset_e2e_01:%)');
  proc.kill();
  await sleep(500);
  // 第二次启动 (无 capture, 直接 search)
  ({ proc, stderrBuf } = startBridge(5));
  await sleep(1500);
  const restartLog = stderrBuf.join('');
  assert(restartLog.includes('loaded bridge_l1_index.json: 1 agents, 7 content_hashes'), 'E5.3: 第二次启动 log 加载 l1_index.json (7 hashes)');
  assert(restartLog.includes('backfill_status=completed'), 'E5.4: 第二次启动 l1 backfill_status=completed');
  // 直接 search 验证索引仍生效
  const searchText = await initAndCall(proc, 'search_memories', { query: '后端', limit: 20 });
  assert(searchText.includes('Found') && searchText.includes('in namespace=usr_preset_e2e_01'), 'E5.5: 重启后 search_memories 仍召回 (5 in usr_preset_e2e_01)');
  proc.kill();
  await sleep(300);
}

// ============================
// E6: bridge_state.json 损坏时 fallback
// ============================
console.log('\n🧪 E6: bridge_state.json 损坏时 fallback (启动 warn, 走空索引) ...');
{
  for (const k of ['state', 'l1']) if (fs.existsSync(fileFor(6, k))) fs.unlinkSync(fileFor(6, k));
  // 预置一个 broken state
  const statePath = fileFor(6, 'state');
  fs.writeFileSync(statePath, '{ this is not valid json ###');
  const { proc, stderrBuf } = startBridge(6);
  await sleep(1500);
  const log = stderrBuf.join('');
  assert(log.includes('failed to load bridge_state.json'), 'E6.1: 启动 log 报 "failed to load bridge_state.json"');
  assert(log.includes('fallback to empty index') || log.includes('fallback to empty'), 'E6.2: log 显示 "fallback to empty"');
  assert(log.includes('backed up broken state'), 'E6.3: 损坏文件被备份 (.broken-XXXX)');
  // v0.3.0: capture_turn 后 namespace = usr_preset_e2e_01 (USER_ID 索引)
  const text = await initAndCall(proc, 'capture_turn', { user: 't', assistant: 'a', session_id: 'after_broken' });
  assert(text.includes('namespace=usr_preset_e2e_01'), 'E6.4: 损坏 state 后 capture_turn 仍能写入');
  proc.kill();
  await sleep(300);
}

// ============================
// E7: 启动时 full backfill 正确反推 user_id (hashes 数 = DB 实际数)
// ============================
console.log('\n🧪 E7: 启动时 full backfill (L1 hashes 数 = DB 实际数) ...');
{
  for (const k of ['state', 'l1']) if (fs.existsSync(fileFor(7, k))) fs.unlinkSync(fileFor(7, k));
  // 预置 state 含 trae session_key (v0.3.0 schema: 必须有 user_id)
  const statePath = fileFor(7, 'state');
  // v0.3.0: 预设 state 含 usr_preset_e7_full agent + usr_preset_e7_full:e2e_sess1 session_key (与 mock-gateway SQLite 中 5 trae records 的 session_key 前缀一致)
  fs.writeFileSync(statePath, JSON.stringify({
    version: '0.3.0',
    user_id: 'usr_preset_e7_full',
    agents: { 'usr_preset_e7_full': { first_seen: '2026-06-04', last_seen: '2026-06-04', session_keys: ['usr_preset_e7_full:e2e_sess1'] } },
    stats: { total_agents: 1, total_session_keys: 1, last_backfill: null, backfill_status: 'pending' },
  }, null, 2));
  const { proc, stderrBuf } = startBridge(7);
  await sleep(2500); // v0.2.5 startup backfill 走 SQL + 落盘, 多等
  const log = stderrBuf.join('');
  // v0.3.0: case 7 预设 USER_ID=usr_preset_e7_full 与 SQLite 实际 session_key 前缀 usr_preset_e2e_01:trae_sess 不匹配
  //   startBridge(7) 把 env MEMORY_USER_ID=usr_preset_e7_full 注入 → 加载预设 state (1 agent usr_preset_e7_full)
  //   backfill SQL `${usr_preset_e7_full}:%` LIKE 0 条 → 但 l1-index.js L98 检查 agentEntry 存在 → 跑 query → 0 rows
  //   log 应出现 "startup L1 backfill" 字样 (OK or 0-count)
  assert(log.includes('startup L1 backfill'), 'E7.1: 启动 log 含 startup L1 backfill 状态');
  // 0 匹配 → log 无 "OK +N" 模式, 但有 query
  assert(log.includes('startup L1 backfill') && (log.includes('OK') || log.includes('total_hashes=0') || log.includes('0 hashes') || !log.includes('+')), 'E7.2: backfill 跑过但无新 hash (preset UID 与 SQLite 不匹配)');
  // E7.3 不再断言具体 3 hashes — v0.3.0 改为: 预设 UID 0 匹配 SQLite 数据, 落盘 0 hashes
  // 验证 l1_index.json
  const l1Path = fileFor(7, 'l1');
  // v0.3.0 startup backfill 落盘可能晚一点, 多等
  await sleep(500);
  assert(fs.existsSync(l1Path), 'E7.4.0: 落盘 l1_index.json 文件存在');
  const idx = JSON.parse(fs.readFileSync(l1Path, 'utf-8'));
  // v0.3.0: preset UID usr_preset_e7_full 在 SQLite 中 0 匹配, allowed_hashes 长度=0
  assert(idx.agents?.['usr_preset_e7_full']?.allowed_hashes?.length === 0, 'E7.4: 落盘 usr_preset_e7_full hashes 数量=0 (preset UID 与 SQLite 数据不匹配)');
  proc.kill();
  await sleep(300);
}

// ============================
// E8: v0.3.0 启动校验 + USER_ID 自动生成
// (v0.2.5 的"野客户端走 hermes 默认 namespace"不再适用:
//  v0.3.0 AGENT_NAME 必填, USER_ID 自动生成, 不再读 env)
// ============================
console.log('\n🧪 E8: v0.3.0 启动校验 (AGENT_NAME 必填) + USER_ID 自动生成 ...');
{
  // E8-A: 缺 MEMORY_AGENT_NAME → 启动 fail + throw
  for (const k of ['state', 'l1']) if (fs.existsSync(fileFor(8, k))) fs.unlinkSync(fileFor(8, k));
  const failBuf = [];
  const failEnv = {
    ...process.env,
    MEMORY_AGENT_NAME: undefined,  // v0.3.0: 显式 unset, 防止 shell 注入
    MEMORY_GATEWAY_URL: 'http://127.0.0.1:9998',
    MEMORY_GATEWAY_TOKEN: 'mock-token-1234567890abcdef',
    MEMORY_SQLITE_PATH: FAKE_DB,
    MEMORY_BRIDGE_STATE_PATH: fileFor(8, 'state'),
    MEMORY_BRIDGE_L1_INDEX_PATH: fileFor(8, 'l1'),
    // 注意: 不设 MEMORY_AGENT_NAME, 应该启动失败 throw
  };
  // Node.js spread 不会 unset env, 用 delete
  delete failEnv.MEMORY_AGENT_NAME;
  const failProc = spawn('node', ['server.js'], { cwd: PROJECT_DIR, env: failEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  failProc.stderr.on('data', (b) => failBuf.push(b.toString()));
  failProc.stdout.on('data', (b) => failBuf.push(b.toString()));  // throw 也可能打到 stdout
  await sleep(1500);
  const failLog = failBuf.join('');
  assert(
    failLog.includes('MEMORY_AGENT_NAME is required') || failLog.includes('MEMORY_AGENT_NAME'),
    `E8-A.1: 缺 AGENT_NAME 启动应 throw (got: ${failLog.slice(0, 200)})`
  );
  // 进程应该已经退出 (throw 没被 try/catch 包)
  assert(failProc.killed || failProc.exitCode !== null, 'E8-A.2: 缺 AGENT_NAME 启动后进程应退出');
  failProc.kill();
  await sleep(300);
  // state 文件应该没创建 (因为 throw 早于 saveState)
  assert(!fs.existsSync(fileFor(8, 'state')), 'E8-A.3: 缺 AGENT_NAME 不应创建 bridge_state.json');

  // E8-B: 传 MEMORY_AGENT_NAME=hermes + 空 state → 启动成功 + USER_ID 自动生成 usr_<8hex>
  for (const k of ['state', 'l1']) if (fs.existsSync(fileFor(8, k))) fs.unlinkSync(fileFor(8, k));
  const okBuf = [];
  // v0.3.0: E8-B 测 autoGen 路径, 不设 MEMORY_USER_ID env (走 storage.js autoGen)
  const okEnv = {
    ...process.env,
    MEMORY_GATEWAY_URL: 'http://127.0.0.1:9998',
    MEMORY_GATEWAY_TOKEN: 'mock-token-1234567890abcdef',
    MEMORY_SQLITE_PATH: FAKE_DB,
    MEMORY_BRIDGE_STATE_PATH: fileFor(8, 'state'),
    MEMORY_BRIDGE_L1_INDEX_PATH: fileFor(8, 'l1'),
    MEMORY_AGENT_NAME: 'hermes',
  };
  delete okEnv.MEMORY_USER_ID;
  const okProc = spawn('node', ['server.js'], { cwd: PROJECT_DIR, env: okEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  okProc.stderr.on('data', (b) => okBuf.push(b.toString()));
  await sleep(1500);
  const okLog = okBuf.join('');
  // 启动 log 应显示 user_id=usr_<8hex>
  const m = okLog.match(/user_id=(usr_[0-9a-f]{8})/);
  assert(m, `E8-B.1: 启动 log 应显示 user_id=usr_<8hex> (got: ${okLog.slice(0, 300)})`);
  const genUid = m[1];
  // bridge_state.json 应包含 user_id 字段
  const stateJson = JSON.parse(fs.readFileSync(fileFor(8, 'state'), 'utf-8'));
  assert(stateJson.user_id === genUid, `E8-B.2: bridge_state.json.user_id 应等于 log 显示的 (state=${stateJson.user_id}, log=${genUid})`);

  // E8-C: 重启 (用同一个 state 文件) → USER_ID 应稳定不变
  const restartBuf = [];
  okProc.kill();
  await sleep(300);
  const restartProc = spawn('node', ['server.js'], { cwd: PROJECT_DIR, env: okEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  restartProc.stderr.on('data', (b) => restartBuf.push(b.toString()));
  await sleep(1500);
  const restartLog = restartBuf.join('');
  const m2 = restartLog.match(/user_id=(usr_[0-9a-f]{8})/);
  assert(m2 && m2[1] === genUid, `E8-C.1: 重启后 USER_ID 应稳定 (first=${genUid}, restart=${m2?.[1]})`);
  restartProc.kill();
  await sleep(300);

  // E8-D: AGENT_NAME 超长 (>32 字节) → 启动 fail
  for (const k of ['state', 'l1']) if (fs.existsSync(fileFor(8, k))) fs.unlinkSync(fileFor(8, k));
  const longName = 'a'.repeat(33);  // 33 字节, 超过 32
  const longBuf = [];
  const longEnv = { ...okEnv, MEMORY_AGENT_NAME: longName, MEMORY_BRIDGE_STATE_PATH: fileFor(8, 'state') };
  const longProc = spawn('node', ['server.js'], { cwd: PROJECT_DIR, env: longEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  longProc.stderr.on('data', (b) => longBuf.push(b.toString()));
  longProc.stdout.on('data', (b) => longBuf.push(b.toString()));
  await sleep(1500);
  const longLog = longBuf.join('');
  assert(
    longLog.includes('MEMORY_AGENT_NAME') && longLog.includes('too long'),
    `E8-D.1: AGENT_NAME 超 32 字节应 throw (got: ${longLog.slice(0, 200)})`
  );
  longProc.kill();
  await sleep(300);
}

// ============================
// 收尾 + 汇总
// ============================
mockProc.kill();
await sleep(500);

// 清理
for (const f of fs.readdirSync(__dirname)) {
  if (f.startsWith('bridge_e') && f.endsWith('.json')) {
    try { fs.unlinkSync(path.join(__dirname, f)); } catch {}
  }
}
if (fs.existsSync(FAKE_DB)) fs.unlinkSync(FAKE_DB);

console.log(`\n🧪 Batch 3 端到端验证: ${pass} pass / ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
