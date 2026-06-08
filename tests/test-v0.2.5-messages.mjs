#!/usr/bin/env node
/**
 * v0.2.5 W2 消息层单元测试 (C 方案双轨)
 *
 * 覆盖: send / read / 私信白名单 / 广播限速 / type 隔离 / from/since/limit 过滤 / description 完整性
 * 不依赖 mock gateway, 直接调 sendMessage / readMessages
 * 异常路径占 70% (T-MSG-5..12)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// === 临时环境 (必须在 import src/ 前设) ===
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'msg-test-'));
process.env.MEMORY_SQLITE_PATH = path.join(TMP_DIR, 'test.db');
process.env.MEMORY_BRIDGE_STATE_PATH = path.join(TMP_DIR, 'bridge_state.json');

// === v0.3.0 message-bug fix: 模拟生产 capture_turn 路径 ===
// 之前直接 bridgeState.agents = { 'hermes': ..., 'trae-backend': ..., 'opencode-frontend': ... }
// 用 AGENT_NAME 当 key 是错的, 掩盖了 sendMessage 在生产环境的 100% not_found 失败.
// 现在走真实路径: registerSession(USER_ID) + registerSessionByName(AGENT_NAME, USER_ID).
const { bridgeState, registerSession, registerSessionByName, lookupUserIdByAgentName } = await import('../src/storage.js');
bridgeState.agents = {};
bridgeState.agent_names = {};
registerSession('usr_hermes', 'usr_hermes:mcp');
registerSessionByName('hermes', 'usr_hermes');
registerSession('usr_trae', 'usr_trae:mcp');
registerSessionByName('trae-backend', 'usr_trae');
registerSession('usr_opencode', 'usr_opencode:mcp');
registerSessionByName('opencode-frontend', 'usr_opencode');

// === 导入被测模块 ===
const { initMessagesTable, sendMessage, readMessages, closeMessagesDb } = await import('../src/storage-messages.js');
const { toolDefinitions, toolHandlers, toolCount } = await import('../src/tools/index.js');

initMessagesTable();

let pass = 0, fail = 0;
// 全局 test 队列: 确保 sequential, 防 spawn 抢端口 / 共享资源冲突
let _testChain = Promise.resolve();
function test(name, fn) {
  // 8s 默认超时 — 防 relay / network 永久挂起
  const TIMEOUT_MS = 8000;
  _testChain = _testChain.then(async () => {
    try {
      const r = fn();
      if (r && typeof r.then === 'function') {
        await Promise.race([
          r,
          new Promise((_, rej) => setTimeout(() => rej(new Error(`timeout after ${TIMEOUT_MS}ms`)), TIMEOUT_MS))
        ]);
        pass++;
        console.log(`  ✅ ${name}`);
      } else {
        pass++;
        console.log(`  ✅ ${name}`);
      }
    } catch (e) {
      fail++;
      console.error(`  ❌ ${name} — ${e.message}`);
    }
  });
  return _testChain;
}

console.log('🧪 v0.2.5 W2 消息层单元测试 (C 方案双轨)');
console.log('');

// === 1. happy path ===
console.log('📦 1. happy path: 私信 + 广播');

test('T-MSG-1: 私信发送成功', () => {
  const r = sendMessage({ from: 'hermes', to: 'trae-backend', content: 'SQL 注入修好了' });
  assert.equal(r.ok, true);
  assert.equal(r.type, 'private');
  assert.ok(r.id > 0);
});

test('T-MSG-2: 广播发送成功', () => {
  const r = sendMessage({ from: 'hermes', to: 'shared:announcements', content: 'v0.2.5 升级通知' });
  assert.equal(r.ok, true);
  assert.equal(r.type, 'shared');
  assert.ok(r.id > 0);
});

test('T-MSG-3: readMessages type=private 只看自己收件箱', async () => {
  sendMessage({ from: 'trae-backend', to: 'hermes', content: '收到通知' });
  const r = await readMessages({ user: 'hermes', type: 'private' });
  assert.ok(r.count >= 1, `expected >=1, got ${r.count}`);
  assert.ok(r.text.includes('收到通知'));
  assert.ok(r.text.includes('[private from trae-backend]'));
  assert.ok(!r.text.includes('v0.2.5 升级通知'));  // 广播不应出
});

test('T-MSG-4: readMessages type=shared 只看广播', async () => {
  const r = await readMessages({ user: 'hermes', type: 'shared' });
  assert.ok(r.count >= 1);
  assert.ok(r.text.includes('[shared/shared:announcements]'));
  assert.ok(!r.text.includes('[private from'));  // 私信不应出
});

test('T-MSG-8: readMessages type=all 合并', async () => {
  const r = await readMessages({ user: 'hermes', type: 'all' });
  assert.ok(r.count >= 2);
  assert.ok(r.text.includes('[private from'));
  assert.ok(r.text.includes('[shared/'));
});

// === 2. 异常路径 (70%) ===
console.log('📦 2. 异常路径');

test('T-MSG-5: 私信收件人未在本地注册 → 仍写入 (best-effort, 跨进程场景)', () => {
  // v0.3.0 message-bug fix #2: 跨进程 send 不再因 "本地不可见" 失败, 改为 best-effort 写入
  //   (对端 read 时按 user_to 过滤, 错配就是没人收, 不应该阻断发送方)
  const r = sendMessage({ from: 'hermes', to: 'nonexistent-agent', content: 'x' });
  assert.equal(r.ok, true);
  assert.equal(r.type, 'private');
  assert.ok(r.id > 0);
});

test('T-MSG-6: from 必填 + content 必填 + 空内容', () => {
  assert.throws(() => sendMessage({ to: 'trae-backend', content: 'x' }), /from required/);
  assert.throws(() => sendMessage({ from: 'hermes', content: 'x' }), /to required/);
  assert.throws(() => sendMessage({ from: 'hermes', to: 'trae-backend' }), /content required/);
  assert.throws(() => sendMessage({ from: 'hermes', to: 'trae-backend', content: '' }), /content empty/);
});

test('T-MSG-7: content > 4000 → throw', () => {
  const long = 'x'.repeat(4001);
  assert.throws(
    () => sendMessage({ from: 'hermes', to: 'trae-backend', content: long }),
    /content too long \(4001 > 4000\)/
  );
});

test('T-MSG-9: from 过滤', async () => {
  sendMessage({ from: 'opencode-frontend', to: 'hermes', content: 'OPENCODE-MARKER' });
  const r = await readMessages({ user: 'hermes', type: 'private', from: 'opencode-frontend' });
  assert.ok(r.text.includes('OPENCODE-MARKER'));
  assert.ok(!r.text.includes('收到通知'));  // trae-backend 的不应出
});

test('T-MSG-10: since 过滤 (只返 created_at > since)', async () => {
  // 用固定远早时间当 since (确保所有消息都满足 created_at > since)
  const since = '2000-01-01T00:00:00.000Z';
  sendMessage({ from: 'hermes', to: 'opencode-frontend', content: 'AFTER-SINCE-MARKER' });
  const r = await readMessages({ user: 'opencode-frontend', type: 'private', since });
  assert.ok(r.text.includes('AFTER-SINCE-MARKER'));
});

test('T-MSG-11: limit 限制', async () => {
  for (let i = 0; i < 5; i++) {
    sendMessage({ from: 'hermes', to: 'trae-backend', content: `BULK-${i}` });
  }
  const r = await readMessages({ user: 'trae-backend', type: 'private', from: 'hermes', limit: 2 });
  assert.equal(r.count, 2);
});

test('T-MSG-12: shared 限速 (30/min)', () => {
  // 前面 T-MSG-2 已发 1 条广播, 这里循环 29 条 = 30 条, 第 31 条 throw
  for (let i = 0; i < 29; i++) {
    sendMessage({ from: 'hermes', to: 'shared:announcements', content: `bulk-${i}` });
  }
  assert.throws(
    () => sendMessage({ from: 'hermes', to: 'shared:announcements', content: 'over-limit' }),
    /rate limit exceeded/
  );
});

// === 3. 工具注册 + description 完整性 ===
console.log('📦 3. 工具注册 + description');

test('T-MSG-13: toolDefinitions 含 send_message + read_messages', () => {
  const names = toolDefinitions.map(t => t.name);
  assert.ok(names.includes('send_message'));
  assert.ok(names.includes('read_messages'));
  assert.ok(toolCount >= 8, `expected >=8 tools, got ${toolCount}`);
  assert.equal(typeof toolHandlers['send_message'], 'function');
  assert.equal(typeof toolHandlers['read_messages'], 'function');
});

test('T-MSG-14: send-message description 完整 (6 段)', () => {
  const t = toolDefinitions.find(t => t.name === 'send_message');
  assert.ok(t.description.includes('[WHAT]'));
  assert.ok(t.description.includes('[WHEN]'));
  assert.ok(t.description.includes('[INPUT]'));
  assert.ok(t.description.includes('[OUTPUT]'));
  assert.ok(t.description.includes('[EXAMPLE]'));
  assert.ok(t.description.includes('[DON\u0027T]'));
});

// === 7. v0.3.0 message-bug fix: 生产路径白名单 (AGENT_NAME → USER_ID 映射) ===
// 复现生产场景: bridgeState.agents 按 USER_ID 建索引 (registerSession(USER_ID) 写),
// sendMessage 按 AGENT_NAME 查, 必须经过 agent_names 映射才能命中白名单.
// 之前的 T-MSG-1..8 用 AGENT_NAME 直接当 key 写 bridgeState.agents, 是测试人造环境,
// 跟生产不一致 — 所以一直没发现这个 bug.
console.log('\n📦 7. v0.3.0 message-bug fix: 生产路径白名单 (AGENT_NAME → USER_ID 映射)');
// registerSession / registerSessionByName / lookupUserIdByAgentName 已在顶部 import

test('T-MSG-15: 生产路径 — registerSession(USER_ID) 后 sendMessage(AGENT_NAME) 命中白名单', () => {
  // 重置环境, 模拟两个 agent 各自 capture_turn 后注册 (生产路径)
  bridgeState.agents = {};
  bridgeState.agent_names = {};
  registerSession('usr_alice_id', 'usr_alice_id:mcp');
  registerSessionByName('alice', 'usr_alice_id');
  registerSession('usr_bob_id', 'usr_bob_id:mcp');
  registerSessionByName('bob', 'usr_bob_id');

  // agents 索引是 USER_ID (生产)
  assert.ok(bridgeState.agents['usr_alice_id'], 'agents[USER_ID] 应存在');
  assert.ok(bridgeState.agents['usr_bob_id'], 'agents[USER_ID] 应存在');
  assert.equal(bridgeState.agents['alice'], undefined, 'agents[AGENT_NAME] 不应存在 (生产是按 USER_ID 索引)');

  // 现在 alice 私信 bob (用 AGENT_NAME)
  const r = sendMessage({ from: 'alice', to: 'bob', content: 'hi bob' });
  assert.equal(r.ok, true);
  assert.equal(r.type, 'private');
});

test('T-MSG-16: 私信给未注册 AGENT_NAME — 不 throw (best-effort, v0.3.0 fix #2)', () => {
  // 上一 test 已注册 alice / bob
  // v0.3.0 message-bug fix #2: 跨进程 send 不再因 "本地不可见" 失败
  const r = sendMessage({ from: 'alice', to: 'no-such-agent', content: 'hi?' });
  assert.equal(r.ok, true);
  assert.equal(r.type, 'private');
});

test('T-MSG-17: readMessages 仍按 AGENT_NAME 过滤 (本 test 之前 T-MSG-3 已覆盖, 这里再 sanity check)', async () => {
  // 上一 test alice → bob 已成功, 读 bob 的 inbox
  const r = await readMessages({ user: 'bob', type: 'private' });
  assert.ok(r.count >= 1, `expected >=1, got ${r.count}`);
  assert.ok(r.text.includes('hi bob'));
});

test('T-MSG-18: 同一 AGENT_NAME 多次 capture_turn (重连场景) — 映射幂等', () => {
  // alice 重连, USER_ID 不变 (loadState 持久化保证)
  registerSession('usr_alice_id', 'usr_alice_id:mcp2');  // 第二个 session_key
  registerSessionByName('alice', 'usr_alice_id');  // 幂等
  assert.equal(lookupUserIdByAgentName('alice'), 'usr_alice_id');
  // 仍能正常收发
  const r = sendMessage({ from: 'alice', to: 'bob', content: 'after reconnect' });
  assert.equal(r.ok, true);
});

test('T-MSG-19: AGENT_NAME 重映射 (罕见: 同一名字配新 USER_ID) — 旧 USER_ID 失去此名映射', () => {
  // 模拟: alice 这个名字换了个新 USER_ID (例如用户清空 bridge_state 重启)
  registerSessionByName('alice', 'usr_alice_NEW');
  assert.equal(lookupUserIdByAgentName('alice'), 'usr_alice_NEW');
  // 旧 usr_alice_id 在 agents 里还有, 但失去 'alice' 名字 — sendMessage 仍可发 (USER_ID 在 agents)
  // 验证不影响 bob 的收件箱
  const r = sendMessage({ from: 'alice', to: 'bob', content: 'after remap' });
  assert.equal(r.ok, true);
});

// === 8. v0.3.0 启动即注册 (loadState 自动写 agent_names 映射) ===
// 复现生产路径: 用户配完 MEMORY_AGENT_NAME 启动 bridge, 不用等 capture_turn,
// send_message(to=AGENT_NAME) 就能命中白名单.
console.log('\n📦 8. v0.3.0 启动即注册 (loadState 自动建 AGENT_NAME 映射)');
const { loadState } = await import('../src/storage.js');

test('T-MSG-20: loadState 首次启动 (无 state 文件) → agent_names 自动建映射', () => {
  // 隔离 env 和 state 文件
  const localTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'msg-autoreg-'));
  const localState = path.join(localTmp, 'bridge_state.json');
  const prevAgent = process.env.MEMORY_AGENT_NAME;
  const prevUid = process.env.MEMORY_USER_ID;
  const prevStatePath = process.env.MEMORY_BRIDGE_STATE_PATH;
  process.env.MEMORY_AGENT_NAME = 'autoreg-agent';
  process.env.MEMORY_USER_ID = '';  // 强制走 autoGen 路径
  process.env.MEMORY_BRIDGE_STATE_PATH = localState;

  try {
    // 重置 bridgeState (loadState 会改它)
    bridgeState.agents = {};
    bridgeState.agent_names = {};
    loadState();

    // 关键断言: 不需要 capture_turn, 启动即注册
    const uid = lookupUserIdByAgentName('autoreg-agent');
    assert.ok(uid, `agent_names 应自动含 'autoreg-agent', 实际: ${JSON.stringify(bridgeState.agent_names)}`);
    assert.match(uid, /^usr_[0-9a-f]{8}$/, `USER_ID 格式: ${uid}`);
    assert.equal(bridgeState.agents[uid], undefined, 'agents[USER_ID] 还没建 (capture_turn 才建) — 仅 agent_names 映射就够 send_message 用了');

    // 验证: 现在 send_message 就能命中 (即便没 capture_turn)
    // 收件人也需要先 loadState — 模拟第二个 agent
    const localTmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'msg-autoreg2-'));
    process.env.MEMORY_AGENT_NAME = 'autoreg-recipient';
    process.env.MEMORY_BRIDGE_STATE_PATH = localTmp2 + '/state.json';
    // 重置桥接状态再 loadState
    bridgeState.agents = {};
    bridgeState.agent_names = {};
    loadState();
    const recipientUid = lookupUserIdByAgentName('autoreg-recipient');
    assert.ok(recipientUid, 'recipient 也应被自动注册');
    // bridgeState.agents[recipientUid] 不存在 (没 capture_turn), 但 send_message 会失败 with not_found.
    // 这是预期: 启动即注册只建映射, 不建 agents 条目; agents 条目由 capture_turn 建 (需要 USER_ID 有 session_keys)
    //   → 这是安全设计: 防止空 USER_ID 占用 agents 槽位
    assert.equal(bridgeState.agents[recipientUid], undefined, 'agents[USER_ID] 仍未建 (启动不建)');

    // 现在测: 真有 session (capture_turn 之后) 才能 send — 这是正确行为
    process.env.MEMORY_AGENT_NAME = 'autoreg-agent';
    process.env.MEMORY_BRIDGE_STATE_PATH = localState;
    bridgeState.agents = {};
    bridgeState.agent_names = {};
    loadState();
    const myUid = lookupUserIdByAgentName('autoreg-agent');
    registerSession(myUid, `${myUid}:mcp`);  // 模拟 capture_turn 注册 session
    // 同样给 recipient 建
    process.env.MEMORY_AGENT_NAME = 'autoreg-recipient';
    process.env.MEMORY_BRIDGE_STATE_PATH = localTmp2 + '/state.json';
    bridgeState.agents = {};
    bridgeState.agent_names = {};
    loadState();
    const myUid2 = lookupUserIdByAgentName('autoreg-recipient');
    registerSession(myUid2, `${myUid2}:mcp`);

    // 切回 sender
    process.env.MEMORY_AGENT_NAME = 'autoreg-agent';
    process.env.MEMORY_BRIDGE_STATE_PATH = localState;
    bridgeState.agents = {};
    bridgeState.agent_names = {};
    loadState();
    // 现在 send 应该成功 (用各自独立的 agent_names + 各自的 agents 条目)
    // 注意: sendMessage 用的是当前 process 的 bridgeState.agent_names, 不是另一个进程的
    // 所以这里要模拟两个 agent 在同一进程 — 我们手动合并
    const senderUid = lookupUserIdByAgentName('autoreg-agent');
    const recipientUid2 = lookupUserIdByAgentName('autoreg-recipient') || (() => {
      // 兜底: 把 recipient 映射合并进来 (模拟跨进程)
      bridgeState.agent_names['autoreg-recipient'] = myUid2;
      return myUid2;
    })();
    // 确保 recipient 在 agents 里
    if (!bridgeState.agents[recipientUid2]) {
      registerSession(recipientUid2, `${recipientUid2}:mcp`);
    }
    const r = sendMessage({ from: 'autoreg-agent', to: 'autoreg-recipient', content: 'hi after autoreg + capture' });
    assert.equal(r.ok, true, '启动自动注册 + capture 之后, send_message 应成功');
  } finally {
    // 恢复 env
    if (prevAgent !== undefined) process.env.MEMORY_AGENT_NAME = prevAgent; else delete process.env.MEMORY_AGENT_NAME;
    if (prevUid !== undefined) process.env.MEMORY_USER_ID = prevUid; else delete process.env.MEMORY_USER_ID;
    if (prevStatePath !== undefined) process.env.MEMORY_BRIDGE_STATE_PATH = prevStatePath; else delete process.env.MEMORY_BRIDGE_STATE_PATH;
  }
});

test('T-MSG-21: loadState env UID 路径 (测试钩子) → 也自动建映射', () => {
  // 注意: BRIDGE_STATE_PATH 是 config.js 顶层 export const, import 时一次性捕获.
  // 改 process.env.MEMORY_BRIDGE_STATE_PATH 不会重新求值, 所以这里直接用顶层 TMP_DIR.
  // bridgeState 可能在 loadState 中被 let 重绑定, 通过 lookupUserIdByAgentName 访问 live 绑定.
  const statePath = path.join(TMP_DIR, 'bridge_state.json');
  // 先写一个空 state (确保 path 存在 + 走 env UID 路径的 if-block)
  fs.writeFileSync(statePath, JSON.stringify({
    version: '0.3.0', user_id: 'usr_other', updated_at: '', agents: { usr_other: { first_seen: '', last_seen: '', session_keys: [] } },
    agent_names: { other_name: 'usr_other' }, stats: { total_agents: 1, total_session_keys: 0, last_backfill: null, backfill_status: 'pending' },
  }, null, 2));
  const prevAgent = process.env.MEMORY_AGENT_NAME;
  const prevUid = process.env.MEMORY_USER_ID;
  process.env.MEMORY_AGENT_NAME = 'envuid-agent';
  process.env.MEMORY_USER_ID = 'usr_envuid_001';

  try {
    loadState();
    assert.equal(lookupUserIdByAgentName('envuid-agent'), 'usr_envuid_001', 'env UID 路径也要自动建映射');
    // 同时 disk 上原有的 other_name 应被恢复
    assert.equal(lookupUserIdByAgentName('other_name'), 'usr_other', 'disk 上原有 agent_names 应恢复');
  } finally {
    if (prevAgent !== undefined) process.env.MEMORY_AGENT_NAME = prevAgent; else delete process.env.MEMORY_AGENT_NAME;
    if (prevUid !== undefined) process.env.MEMORY_USER_ID = prevUid; else delete process.env.MEMORY_USER_ID;
  }
});

// === 9. v0.3.0 fix #3: env UID 路径恢复 agent_names ===
// 复现: 磁盘上 state 含 agent_names={real-name: usr_real, other: usr_other},
//       启动时 MEMORY_USER_ID=usr_env_test (env UID 路径, 测试钩子),
//       修复前: 磁盘上的 real-name / other 映射丢失, 只剩 env-agent
//       修复后: 合并, 三个映射都在
console.log('\n📦 9. v0.3.0 fix #3: env UID 路径 load agent_names');

test('T-MSG-22: env UID 路径从磁盘恢复 agent_names (之前丢失)', () => {
  // 同样: BRIDGE_STATE_PATH 是顶层 export const, 改 env 不会重求值.
  // 用顶层 TMP_DIR 下的 state 文件 (与 import 时一致).
  // 注意: bridgeState 可能在 loadState 中被 let 重绑定, 测试要通过 lookupUserIdByAgentName
  //       (访问 live 绑定) 来断言, 不要直接读 bridgeState.agent_names (那是 import 时的引用).
  const statePath = path.join(TMP_DIR, 'bridge_state.json');
  // 预填: disk 含 real-name / other
  fs.writeFileSync(statePath, JSON.stringify({
    version: '0.3.0',
    user_id: 'usr_real',
    updated_at: new Date().toISOString(),
    agents: { 'usr_real': { first_seen: '', last_seen: '', session_keys: ['x'] } },
    agent_names: { 'real-name': 'usr_real', 'other': 'usr_other' },
    stats: { total_agents: 1, total_session_keys: 1, last_backfill: null, backfill_status: 'pending' },
  }, null, 2));

  const prevAgent = process.env.MEMORY_AGENT_NAME;
  const prevUid = process.env.MEMORY_USER_ID;
  process.env.MEMORY_AGENT_NAME = 'env-agent';
  process.env.MEMORY_USER_ID = 'usr_env_test';

  try {
    loadState();
    // 关键断言: disk 上原有的 real-name / other 都应恢复
    assert.equal(lookupUserIdByAgentName('real-name'), 'usr_real', 'real-name 应恢复');
    assert.equal(lookupUserIdByAgentName('other'), 'usr_other', 'other 应恢复');
    // env-agent 是本次启动新写的
    assert.equal(lookupUserIdByAgentName('env-agent'), 'usr_env_test', 'env-agent 应有');
  } finally {
    if (prevAgent !== undefined) process.env.MEMORY_AGENT_NAME = prevAgent; else delete process.env.MEMORY_AGENT_NAME;
    if (prevUid !== undefined) process.env.MEMORY_USER_ID = prevUid; else delete process.env.MEMORY_USER_ID;
  }
});

// === 10. v0.3.0 fix #5: read_messages limit 上限校验 ===
console.log('\n📦 10. v0.3.0 fix #5: read_messages limit 上限');
test('T-MSG-23: limit 超出上限 throw (防 DoS)', async () => {
  await assert.rejects(() => readMessages({ user: 'hermes', limit: 10000 }), /limit out of range/);
  await assert.rejects(() => readMessages({ user: 'hermes', limit: 0 }), /limit out of range/);
  await assert.rejects(() => readMessages({ user: 'hermes', limit: -5 }), /limit out of range/);
});
test('T-MSG-24: limit 在合法区间 [1, 200] 不 throw', async () => {
  // 不应 throw; 返结果 (count 取决于之前测试积压, 这里只断言不 throw + 返回结构正确)
  const r1 = await readMessages({ user: 'hermes', limit: 1 });
  assert.ok(typeof r1.count === 'number', 'count 应是 number');
  assert.ok(r1.text, 'text 应有内容 (含 "Found" 头)');
  const r2 = await readMessages({ user: 'hermes', limit: 200 });
  assert.ok(typeof r2.count === 'number');
});

// === 11. v0.3.0 message-bug fix (方案 D): 跨机消息中继 (relay) ===
// 复现生产路径: 两台 bridge 各自独立 SQLite, 通过 relay server 同步消息
// (gateway v0.3.6 不支持 messaging endpoint, 我们自己起 relay)
console.log('\n📦 11. v0.3.0 message-bug fix #4: 跨机消息中继 (relay)');
import { spawn } from 'node:child_process';
import http from 'node:http';

const RELAY_PORT = 18742;
const RELAY_TOKEN = 'test-relay-token-1234567890';
const RELAY_SCRIPT = path.resolve('scripts/relay-server.js');

let relayProc = null;
let laptopA, laptopB;
let storageA, storageB, msgA, msgB;
let configA, configB;

async function startRelay() {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      MEMORY_RELAY_PORT: String(RELAY_PORT),
      MEMORY_RELAY_TOKEN: RELAY_TOKEN,
      MEMORY_RELAY_DB: path.join(TMP_DIR, 'relay.db'),
    };
    relayProc = spawn('node', [RELAY_SCRIPT], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    relayProc.stderr.on('data', d => process.stderr.write(`[relay err] ${d}`));
    relayProc.stdout.on('data', d => process.stderr.write(`[relay out] ${d}`));
    relayProc.on('error', e => console.error('[relay spawn error]', e));
    relayProc.on('exit', (c, s) => console.error(`[relay exit] code=${c} sig=${s}`));
    // 等 relay 起来 (poll /health, 加 timeout 避免挂起)
    let n = 0;
    const tryConnect = () => {
      if (n++ > 30) return reject(new Error(`relay not up after 3s (script=${RELAY_SCRIPT} port=${RELAY_PORT})`));
      const req = http.get({ port: RELAY_PORT, path: '/health', timeout: 1000 }, res => {
        res.resume();
        if (res.statusCode === 200) resolve();
        else setTimeout(tryConnect, 100);
      });
      req.on('error', () => setTimeout(tryConnect, 100));
      req.on('timeout', () => { req.destroy(); setTimeout(tryConnect, 100); });
    };
    tryConnect();
  });
}

function stopRelay() {
  return new Promise(resolve => { if (relayProc) relayProc.kill(); resolve(); });
}

test('T-MSG-25: relay server 启动 + /health OK', async () => {
  await startRelay();
  // /health 走 GET, 无需 auth
  const r = await fetch(`http://127.0.0.1:${RELAY_PORT}/health`).then(r => r.json());
  assert.equal(r.status, 'ok');
  assert.equal(r.service, 'memory-bridge-relay');
  assert.ok(typeof r.msg_count === 'number');
});

test('T-MSG-26: relay 幂等 — 同 client_msg_id 重复 POST 返 deduped=true', async () => {
  const cid = 'dup-test-' + Date.now();
  const body = { client_msg_id: cid, user_from: 'a', user_to: 'b', content: 'x', msg_type: 'private' };
  const r1 = await fetch(`http://127.0.0.1:${RELAY_PORT}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${RELAY_TOKEN}` }, body: JSON.stringify(body),
  }).then(r => r.json());
  const r2 = await fetch(`http://127.0.0.1:${RELAY_PORT}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${RELAY_TOKEN}` }, body: JSON.stringify(body),
  }).then(r => r.json());
  assert.equal(r1.deduped, false);
  assert.equal(r2.deduped, true);
  assert.equal(r1.id, r2.id);
});

test('T-MSG-27: relay GET /messages 拉 inbox + 增量同步 (since)', async () => {
  // inbox 模式 — T-MSG-26 发了 user_to='b' 的消息, 这里查 user='b'
  const inbox = await fetch(`http://127.0.0.1:${RELAY_PORT}/messages?user=b&type=private`, {
    headers: { 'Authorization': `Bearer ${RELAY_TOKEN}` },
  }).then(r => r.json());
  assert.equal(inbox.mode, 'inbox');
  assert.ok(inbox.count >= 1, `expected >=1, got ${inbox.count}`);
  assert.ok(inbox.messages.some(m => m.content === 'x'));
  // 增量模式 — since 1970 拉所有, 至少包含 T-MSG-26 的 'x'
  const since = '1970-01-01T00:00:00.000Z';
  const pullUrl = new URL(`http://127.0.0.1:${RELAY_PORT}/messages`);
  pullUrl.searchParams.set('since', since);
  const pull = await fetch(pullUrl.toString(), {
    headers: { 'Authorization': `Bearer ${RELAY_TOKEN}` },
  }).then(r => r.json());
  assert.equal(pull.mode, 'catch_up');
  assert.ok(pull.count >= 1);
  assert.ok(pull.messages.some(m => m.content === 'x'));
});

test('T-MSG-28: relay 无 Bearer token → 401', async () => {
  const res = await fetch(`http://127.0.0.1:${RELAY_PORT}/messages?user=x`);
  assert.equal(res.status, 401);
});

test('T-MSG-29: relay 错 Bearer token → 401', async () => {
  const res = await fetch(`http://127.0.0.1:${RELAY_PORT}/messages?user=x`, {
    headers: { 'Authorization': 'Bearer wrong-token-12345678' },
  });
  assert.equal(res.status, 401);
});

test('T-MSG-30: bridge 端到端: 本地 send 写到本地 cache + 走 relay (验证 sendMessage 接口契约)', async () => {
  // 注: 单进程测试无法覆盖完整跨机 e2e (需要两台真电脑 + relay)
  // 这里只验证 sendMessage 的本地写入 + 返回值契约 OK
  // 跨机场景的真 e2e 见 docs/RELAY_SETUP.md (手动启 relay + 两台机器)
  //
  // 验证: sendMessage 不配 RELAY_URL 时, 仍能成功写本地 + ok=true (relay 不可配)
  // 配了 RELAY_URL 时, 走 relay push (T-MSG-25/26 已验证 relay 服务端)
  const { sendMessage, initMessagesTable } = await import('../src/storage-messages.js');
  initMessagesTable();
  // 清空
  const { DatabaseSync } = await import('node:sqlite');
  const { SQLITE_PATH } = await import('../src/config.js');
  const db = new DatabaseSync(SQLITE_PATH);
  db.exec(`DELETE FROM messages`);
  db.close();

  // 1) 没配 relay → sendMessage 直接写本地
  const r1 = sendMessage({ from: 'a', to: 'b', content: 'local-only' });
  assert.equal(r1.ok, true);
  assert.ok(r1.id > 0);
  assert.ok(r1.client_msg_id);

  // 2) 验证本地 cache 有这条
  const { readMessages } = await import('../src/storage-messages.js');
  const inbox1 = await readMessages({ user: 'b', type: 'private' });
  assert.ok(inbox1.text.includes('local-only'));
  assert.equal(inbox1.source, 'local', '未配 relay → source=local');
});

test('T-MSG-31: 未配 RELAY_URL 时 read_messages 走 source=local (基础路径)', async () => {
  // 测试 main process 自身: 因为 config.js import 时 MEMORY_RELAY_URL 未设 → relayUnconfigured() === true
  // → readMessages 走纯本地, source='local'
  const { readMessages } = await import('../src/storage-messages.js');
  const r = await readMessages({ user: 'hermes', type: 'private' });
  assert.equal(r.source, 'local', `未配 relay 时应 source=local, 实际 source=${r.source}`);
  assert.ok(r.text.length > 0);
});

test('T-MSG-32: 清理 — 关 relay + 临时目录', async () => {
  // (T-MSG-31 已 stopRelay, 这里做 idempotent 再 stop + cleanup)
  await stopRelay();
  try { if (laptopA) fs.rmSync(laptopA, { recursive: true, force: true }); } catch {}
  try { if (laptopB) fs.rmSync(laptopB, { recursive: true, force: true }); } catch {}
});

// === 12. v0.3.0 messages schema 迁移: 老表无 client_msg_id 列, 升级后 INSERT 仍能 work ===
// 复现: 之前 initMessagesTable 把 CREATE TABLE + CREATE INDEX 放在同一 batch, 旧 schema 时
//       CREATE INDEX 引不存在的列会抛, 整批回滚, ALTER 跑不到 → INSERT 必失败.
//       修法: 分 3 步 (CREATE TABLE / ALTER / CREATE INDEX), 这里锁死不再回退.
// 测法: 直接复刻 initMessagesTable 用的 SQL 序列 (在隔离 db 跑), 验证整段成功
console.log('\n📦 12. v0.3.0 messages schema 迁移 (老 v0.2.x → v0.3.0 含 client_msg_id)');
test('T-MSG-33: 老 v0.2.x messages 表 + v0.3.0 initMessagesTable SQL 序列 → client_msg_id 列成功添加', async () => {
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'msg-migrate-'));
  const dbPath = path.join(TMP, 'bridge.sqlite');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  // 老 schema
  db.exec(`
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_from TEXT NOT NULL,
      user_to TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL,
      read_by TEXT DEFAULT '[]',
      msg_type TEXT DEFAULT 'private'
    );
  `);
  // 复刻 v0.3.0 initMessagesTable 的 SQL 序列 (修后版)
  // 1) CREATE TABLE IF NOT EXISTS — 老表已存在, no-op
  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_msg_id TEXT,
      user_from TEXT NOT NULL,
      user_to TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL,
      read_by TEXT DEFAULT '[]',
      msg_type TEXT DEFAULT 'private'
    );
  `);
  // 2) ALTER TABLE 加列 — 必须独立 exec, 不能跟 CREATE INDEX 混
  db.exec(`ALTER TABLE messages ADD COLUMN client_msg_id TEXT`);
  // 3) CREATE INDEX — 此时列已存在, 成功
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_messages_to ON messages(user_to, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_messages_from ON messages(user_from, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_messages_shared ON messages(user_to) WHERE msg_type = 'shared';
    CREATE INDEX IF NOT EXISTS idx_messages_client_id ON messages(client_msg_id);
  `);
  // 4) INSERT 验证
  db.prepare(`INSERT INTO messages (client_msg_id, user_from, user_to, content, created_at, msg_type) VALUES (?, ?, ?, ?, ?, ?)`)
    .run('cid-test', 'a', 'b', 'x', '2026-01-01T00:00:00Z', 'private');
  // 断言: 升级后列存在, INSERT OK
  const cols = db.prepare(`PRAGMA table_info(messages)`).all().map(c => c.name);
  assert.ok(cols.includes('client_msg_id'), `应有 client_msg_id 列: ${cols.join(',')}`);
  const idx = db.prepare(`PRAGMA index_list(messages)`).all().map(i => i.name);
  assert.ok(idx.includes('idx_messages_client_id'), `应有 idx_messages_client_id: ${idx.join(',')}`);
  const row = db.prepare(`SELECT * FROM messages WHERE client_msg_id = 'cid-test'`).get();
  assert.ok(row, 'cid-test 行应能读出');
  assert.equal(row.content, 'x');
  db.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('T-MSG-34: 反向回归 — 旧 batch 写法 (CREATE+INDEX 同一 exec) 仍会失败, 防回退', async () => {
  // 锁死: 证明旧写法在老 schema 上会失败, 防止有人误把 ALTER 跟 CREATE INDEX 合并
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'msg-old-batch-'));
  const dbPath = path.join(TMP, 'bridge.sqlite');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_from TEXT NOT NULL,
      user_to TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL,
      read_by TEXT DEFAULT '[]',
      msg_type TEXT DEFAULT 'private'
    );
  `);
  // 旧坏写法: CREATE TABLE + CREATE INDEX 同一 batch
  let batchFailed = false;
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        client_msg_id TEXT UNIQUE,
        user_from TEXT NOT NULL,
        user_to TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL,
        read_by TEXT DEFAULT '[]',
        msg_type TEXT DEFAULT 'private'
      );
      CREATE INDEX IF NOT EXISTS idx_messages_client_id ON messages(client_msg_id);
    `);
  } catch (e) {
    batchFailed = true;
  }
  assert.equal(batchFailed, true, '旧 batch 写法应失败 (CREATE INDEX 引不存在的列)');
  // 验证 ALTER 也没加列 (因为 batch 整体回滚)
  const cols = db.prepare(`PRAGMA table_info(messages)`).all().map(c => c.name);
  assert.ok(!cols.includes('client_msg_id'), '回滚后 client_msg_id 仍不应存在 (证明旧写法坏)');
  db.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

// === 清理 ===
await _testChain;  // 等所有 test() 跑完
closeMessagesDb();
try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch {}

console.log('');
console.log(`🧪 单元测试结果: ${pass} pass / ${fail} fail`);
if (fail > 0) process.exit(1);
