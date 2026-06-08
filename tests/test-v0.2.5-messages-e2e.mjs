#!/usr/bin/env node
/**
 * v0.2.5 W2 消息层 E2E (C 方案双轨, 跨 agent)
 *
 * 启 3 个 server.js 子进程 (hermes / trae-backend / opencode-frontend) 共享同一 SQLite + bridge_state
 * E2E 路径: MCP 协议层 (stdin/stdout JSON-RPC) → server.js → tools/call send_message / read_messages → 本地 SQLite
 *
 * 注意: 消息层走本地 SQLite, 不经 gateway, 所以 mock-gateway 不需要改造
 */
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-msg-'));
const SQLITE_PATH = path.join(TMP_DIR, 'shared.db');  // SQLite 共享 (消息存一起)
const BRIDGE_STATE_HERMES = path.join(TMP_DIR, 'state-hermes.json');
const BRIDGE_STATE_TRAE = path.join(TMP_DIR, 'state-trae.json');
const BRIDGE_STATE_OPENCODE = path.join(TMP_DIR, 'state-opencode.json');
const BRIDGE_L1_HERMES = path.join(TMP_DIR, 'l1-hermes.json');
const BRIDGE_L1_TRAE = path.join(TMP_DIR, 'l1-trae.json');
const BRIDGE_L1_OPENCODE = path.join(TMP_DIR, 'l1-opencode.json');
const SERVER_PATH = path.resolve('server.js');

function statePathFor(uid) {
  return {
    hermes: BRIDGE_STATE_HERMES,
    'trae-backend': BRIDGE_STATE_TRAE,
    'opencode-frontend': BRIDGE_STATE_OPENCODE,
  }[uid];
}
function l1PathFor(uid) {
  return {
    hermes: BRIDGE_L1_HERMES,
    'trae-backend': BRIDGE_L1_TRAE,
    'opencode-frontend': BRIDGE_L1_OPENCODE,
  }[uid];
}

class AgentProcess {
  constructor(uid) {
    this.uid = uid;
    this.proc = spawn('node', [SERVER_PATH], {
      env: {
        ...process.env,
        MEMORY_AGENT_NAME: uid,
        MEMORY_SQLITE_PATH: SQLITE_PATH,
        MEMORY_BRIDGE_STATE_PATH: statePathFor(uid),  // v0.3.0: 每进程独立 state (USER_ID 独立)
        MEMORY_BRIDGE_L1_INDEX_PATH: l1PathFor(uid),
        MEMORY_GATEWAY_URL: 'http://127.0.0.1:65535',  // 不可达, 消息层不走 gateway
        MEMORY_L1_DISABLE: '1',  // 关 L1, 减少依赖
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc.stderr.on('data', () => {});  // 静音
    this.idCounter = 0;
    this.pending = new Map();
    this.proc.stdout.on('data', (chunk) => {
      const lines = chunk.toString().split('\n').filter(l => l.trim());
      for (const line of lines) {
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined && this.pending.has(msg.id)) {
            const { resolve, reject } = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            if (msg.error) reject(new Error(msg.error.message));
            else resolve(msg.result);
          }
        } catch {}
      }
    });
  }

  call(toolName, args, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const id = ++this.idCounter;
      this.pending.set(id, { resolve, reject });
      const req = { jsonrpc: '2.0', id, method: 'tools/call', params: { name: toolName, arguments: args || {} } };
      this.proc.stdin.write(JSON.stringify(req) + '\n');
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`timeout calling ${toolName} on ${this.uid}`));
        }
      }, timeoutMs);
    });
  }

  async init() {
    // initialize MCP
    await new Promise((resolve) => {
      const id = ++this.idCounter;
      this.pending.set(id, { resolve, reject: resolve });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'initialize', params: {} }) + '\n');
    });
    // 通知 initialized
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    // 调一次 capture_turn-style 操作让 agent 真正注册到 bridge_state
    await this.call('end_session', { session: 'agent_default' });
  }

  kill() { try { this.proc.kill(); } catch {} }
}

async function main() {
  // 预填 3 个 bridge_state.json (每进程独立), 让 hermes/trae/opencode 都已注册
  // v0.3.0 schema: 每进程独立的 user_id (autoGen 后再覆盖)
  for (const [uid, sp] of [['hermes', BRIDGE_STATE_HERMES], ['trae-backend', BRIDGE_STATE_TRAE], ['opencode-frontend', BRIDGE_STATE_OPENCODE]]) {
    const initState = {
      version: '0.3.0',
      user_id: `usr_${uid}_e2e`,  // 每进程独立的 user_id
      updated_at: new Date().toISOString(),
      agents: {
        'hermes': { session_keys: ['agent_default'], last_seen: new Date().toISOString() },
        'trae-backend': { session_keys: ['agent_default'], last_seen: new Date().toISOString() },
        'opencode-frontend': { session_keys: ['agent_default'], last_seen: new Date().toISOString() },
      },
      stats: { total_agents: 3, total_session_keys: 3, last_backfill: null, backfill_status: 'pending' },
    };
    fs.writeFileSync(sp, JSON.stringify(initState, null, 2));
  }

  console.log('🧪 W2 消息层 E2E 跨 agent (C 方案双轨)');
  console.log(`   tmp: ${TMP_DIR}`);
  console.log('');

  const hermes = new AgentProcess('hermes');
  const trae = new AgentProcess('trae-backend');
  const opencode = new AgentProcess('opencode-frontend');

  let pass = 0, fail = 0;
  async function test(name, fn) {
    try {
      await fn();
      pass++; console.log(`  ✅ ${name}`);
    } catch (e) {
      fail++; console.error(`  ❌ ${name} — ${e.message}`);
    }
  }

  // 启动 + 初始化 3 个 agent
  console.log('🚀 启动 3 个 server.js 子进程...');
  await Promise.all([hermes.init(), trae.init(), opencode.init()]);
  console.log('   3 agents ready\n');

  // === 1. happy path: 跨 agent 私信 ===
  console.log('📦 1. happy path: 跨 agent 私信');

  await test('E2E-MSG-1: hermes → trae 私信 → trae read_messages type=private 看到', async () => {
    const send = await hermes.call('send_message', { to: 'trae-backend', content: 'E2E-MSG-1-MARKER' });
    assert.equal(send.isError, false, `send: ${JSON.stringify(send)}`);
    assert.ok(send.content[0].text.includes('sent (private)'));
    const read = await trae.call('read_messages', { type: 'private' });
    assert.ok(read.content[0].text.includes('E2E-MSG-1-MARKER'), `expected marker in: ${read.content[0].text}`);
    assert.ok(read.content[0].text.includes('[private from hermes]'));
  });

  await test('E2E-MSG-2: trae → hermes 私信 → hermes read_messages 看到', async () => {
    const send = await trae.call('send_message', { to: 'hermes', content: 'E2E-MSG-2-MARKER' });
    assert.equal(send.isError, false);
    const read = await hermes.call('read_messages', { type: 'private' });
    assert.ok(read.content[0].text.includes('E2E-MSG-2-MARKER'));
  });

  await test('E2E-MSG-3: opencode 收件箱看不到 hermes 给 trae 的私信 (隔离)', async () => {
    const read = await opencode.call('read_messages', { type: 'private' });
    assert.ok(!read.content[0].text.includes('E2E-MSG-1-MARKER'), 'opencode should not see hermes→trae');
  });

  // === 2. happy path: 跨 agent 广播 ===
  console.log('📦 2. happy path: 跨 agent 广播');

  await test('E2E-MSG-4: hermes 发广播 → 所有 agent read_messages type=shared 都能看到', async () => {
    const send = await hermes.call('send_message', { to: 'shared:announcements', content: 'E2E-MSG-4-BROADCAST' });
    assert.equal(send.isError, false);
    assert.ok(send.content[0].text.includes('sent (shared)'));
    const readT = await trae.call('read_messages', { type: 'shared' });
    assert.ok(readT.content[0].text.includes('E2E-MSG-4-BROADCAST'), `trae: ${readT.content[0].text}`);
    assert.ok(readT.content[0].text.includes('[shared/shared:announcements]'));
    const readO = await opencode.call('read_messages', { type: 'shared' });
    assert.ok(readO.content[0].text.includes('E2E-MSG-4-BROADCAST'));
  });

  await test('E2E-MSG-5: read_messages type=private 不返广播 (隔离)', async () => {
    const read = await hermes.call('read_messages', { type: 'private' });
    assert.ok(!read.content[0].text.includes('E2E-MSG-4-BROADCAST'), `private should not show broadcast: ${read.content[0].text}`);
  });

  // === 3. 异常路径 ===
  console.log('📦 3. 异常路径');

  await test('E2E-MSG-6: 发给未注册 agent → isError', async () => {
    const r = await hermes.call('send_message', { to: 'unknown-agent', content: 'x' });
    assert.equal(r.isError, true);
    assert.ok(r.content[0].text.includes('recipient agent not found'));
  });

  await test('E2E-MSG-7: content 缺失 → isError', async () => {
    const r = await hermes.call('send_message', { to: 'trae-backend' });
    assert.equal(r.isError, true);
  });

  await test('E2E-MSG-8: content > 4000 → isError', async () => {
    const r = await hermes.call('send_message', { to: 'trae-backend', content: 'x'.repeat(4001) });
    assert.equal(r.isError, true);
    assert.ok(r.content[0].text.includes('content too long'));
  });

  await test('E2E-MSG-9: to 缺失 → isError', async () => {
    const r = await hermes.call('send_message', { content: 'hi' });
    assert.equal(r.isError, true);
  });

  await test('E2E-MSG-10: shared 限速 (30/min) — 第 31 条 broadcast isError', async () => {
    // 前面 hermes 已发 1 条广播 (E2E-MSG-4), 循环 29 条 = 30 条, 第 31 throw
    for (let i = 0; i < 29; i++) {
      const r = await hermes.call('send_message', { to: 'shared:announcements', content: `bulk-${i}` });
      assert.equal(r.isError, false, `bulk-${i} should succeed, got: ${JSON.stringify(r)}`);
    }
    const over = await hermes.call('send_message', { to: 'shared:announcements', content: 'over-limit' });
    assert.equal(over.isError, true);
    assert.ok(over.content[0].text.includes('rate limit exceeded'), `got: ${over.content[0].text}`);
  });

  // === 清理 ===
  hermes.kill();
  trae.kill();
  opencode.kill();
  // 等待子进程结束
  await new Promise(r => setTimeout(r, 200));
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch {}

  console.log('');
  console.log(`🧪 E2E 结果: ${pass} pass / ${fail} fail`);
  if (fail > 0) process.exit(1);
}

main().catch(e => { console.error('FATAL:', e); process.exit(1); });
