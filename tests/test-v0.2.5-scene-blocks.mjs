#!/usr/bin/env node
/**
 * v0.2.5 W3 场景块单元测试 (L2 主题聚类, allowed_agents 白名单)
 *
 * 异常路径占 70% (T-SB-2,3,6,7,10,11,12)
 * 不依赖 mock gateway
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// === 临时环境 ===
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-test-'));
process.env.MEMORY_SQLITE_PATH = path.join(TMP_DIR, 'test.db');
process.env.MEMORY_BRIDGE_STATE_PATH = path.join(TMP_DIR, 'bridge_state.json');

// === 导入被测模块 ===
const { initSceneBlocksTable, registerScene, joinScene, addToScene, searchSceneBlocks, listScenes, closeSceneDb } = await import('../src/storage-scene-blocks.js');
const { toolDefinitions, toolHandlers, toolCount } = await import('../src/tools/index.js');

initSceneBlocksTable();

let pass = 0, fail = 0;
function test(name, fn) {
  try {
    fn();
    pass++; console.log(`  ✅ ${name}`);
  } catch (e) {
    fail++; console.error(`  ❌ ${name} — ${e.message}`);
  }
}

console.log('🧪 v0.2.5 W3 场景块单元测试 (L2 + allowed_agents)');
console.log('');

// === 1. happy path ===
console.log('📦 1. happy path: register → join → add → search → list');

test('T-SB-1: register_scene 成功 (allowed_agents 默认 [owner])', () => {
  const r = registerScene({ name: 'sirius-v1', description: 'Sirius 前端 v1.0 联调', owner: 'hermes' });
  assert.equal(r.ok, true);
  assert.equal(r.scene_name, 'sirius-v1');
  assert.deepEqual(r.allowed_agents, ['hermes']);
  assert.ok(r.id > 0);
});

test('T-SB-4: add_to_scene 成功 (owner 在 allowed_agents)', () => {
  const r = addToScene({ scene_name: 'sirius-v1', item_type: 'note', content_snapshot: 'v1.0 联调发现 9 个 bug', owner: 'hermes' });
  assert.equal(r.ok, true);
  assert.equal(r.item_type, 'note');
  assert.ok(r.id > 0);
});

test('T-SB-5: search_scene_blocks 召回整块 (owner 看自己的 scene)', () => {
  addToScene({ scene_name: 'sirius-v1', item_type: 'memory_ref', ref_id: 'm-123', content_snapshot: 'OCLI-22 根因', owner: 'hermes' });
  const r = searchSceneBlocks({ scene_name: 'sirius-v1', user: 'hermes' });
  assert.ok(r.count >= 2);
  assert.ok(r.text.includes('Scene \u0027sirius-v1\u0027'));
  assert.ok(r.text.includes('v1.0 联调发现 9 个 bug'));
  assert.ok(r.text.includes('OCLI-22 根因'));
  assert.ok(r.text.includes('[memory_ref:m-123]'));
});

test('T-SB-8: join_scene 后别的 agent 也能 search (跨 agent 共享)', () => {
  joinScene({ scene_name: 'sirius-v1', agent: 'trae-backend' });
  const r = searchSceneBlocks({ scene_name: 'sirius-v1', user: 'trae-backend' });
  assert.ok(r.count >= 2, `expected >=2, got ${r.count}`);
  assert.ok(r.text.includes('OCLI-22 根因'));
});

test('T-SB-9: list_scenes 返当前 user 可访问的所有 scene', () => {
  registerScene({ name: 'wisdom-factory', description: '智慧工厂', owner: 'trae-backend' });
  const r1 = listScenes({ user: 'trae-backend' });
  assert.ok(r1.count >= 2, `trae should see sirius-v1 (joined) + wisdom-factory, got ${r1.count}`);
  assert.ok(r1.text.includes('sirius-v1'));
  assert.ok(r1.text.includes('wisdom-factory'));
  const r2 = listScenes({ user: 'hermes' });
  assert.ok(r2.text.includes('sirius-v1'));
  assert.ok(!r2.text.includes('wisdom-factory'), 'hermes should not see wisdom-factory (not joined)');
});

// === 2. 异常路径 (70%) ===
console.log('📦 2. 异常路径');

test('T-SB-2: 重复 scene_name UNIQUE 抛错', () => {
  assert.throws(
    () => registerScene({ name: 'sirius-v1', owner: 'hermes' }),
    /scene already exists/
  );
});

test('T-SB-3: 必填字段缺失 (name/owner)', () => {
  assert.throws(() => registerScene({ owner: 'hermes' }), /name required/);
  assert.throws(() => registerScene({ name: 'x' }), /owner required/);
  assert.throws(() => addToScene({ scene_name: 'sirius-v1', owner: 'hermes' }), /item_type required/);
  assert.throws(() => addToScene({ scene_name: 'sirius-v1', item_type: 'note', owner: 'hermes' }), /content_snapshot required/);
  assert.throws(() => joinScene({ agent: 'hermes' }), /scene_name required/);
});

test('T-SB-6: search_scene_blocks 越权 → not accessible (allowed_agents 不含 user)', () => {
  registerScene({ name: 'private-scene', description: 'hermes 私有', owner: 'hermes' });
  const r = searchSceneBlocks({ scene_name: 'private-scene', user: 'opencode-frontend' });
  assert.equal(r.count, 0);
  assert.ok(r.text.includes('not accessible'));
});

test('T-SB-7: search_scene_blocks scene 不存在 → not found', () => {
  const r = searchSceneBlocks({ scene_name: 'nonexistent-scene', user: 'hermes' });
  assert.equal(r.count, 0);
  assert.ok(r.text.includes('not found'));
});

test('T-SB-10: list_scenes 越权 scene 不出现 (json_each 过滤)', () => {
  const r = listScenes({ user: 'opencode-frontend' });
  assert.ok(!r.text.includes('private-scene'));
  assert.ok(!r.text.includes('wisdom-factory'));
});

test('T-SB-11: shared 限速 (30/min) — 第 31 个 register_scene throw', () => {
  // 前面 hermes 已 register sirius-v1, trae-backend register wisdom-factory = 2 个
  for (let i = 0; i < 28; i++) {
    registerScene({ name: `bulk-${i}`, owner: 'hermes' });
  }
  assert.throws(
    () => registerScene({ name: 'over-limit', owner: 'hermes' }),
    /rate limit exceeded/
  );
});

test('T-SB-12: limit 边界 (1-200)', () => {
  assert.throws(() => searchSceneBlocks({ scene_name: 'sirius-v1', user: 'hermes', limit: 0 }), /limit out of range/);
  assert.throws(() => searchSceneBlocks({ scene_name: 'sirius-v1', user: 'hermes', limit: 201 }), /limit out of range/);
  assert.throws(() => listScenes({ user: 'hermes', limit: -1 }), /limit out of range/);
});

test('T-SB-13: content_snapshot 过长 (>4000) → throw', () => {
  assert.throws(
    () => addToScene({ scene_name: 'sirius-v1', item_type: 'note', content_snapshot: 'x'.repeat(4001), owner: 'hermes' }),
    /content_snapshot too long/
  );
});

test('T-SB-14: add_to_scene 越权 → not in allowed_agents', () => {
  assert.throws(
    () => addToScene({ scene_name: 'wisdom-factory', item_type: 'note', content_snapshot: '越权 add', owner: 'opencode-frontend' }),
    /not allowed: \u0027opencode-frontend\u0027 not in scene/
  );
});

// === 3. 工具注册 + description 完整性 ===
console.log('📦 3. 工具注册');

test('T-SB-15: toolDefinitions 含 5 个 W3 工具', () => {
  const names = toolDefinitions.map(t => t.name);
  for (const n of ['search_scene_blocks', 'register_scene', 'add_to_scene', 'join_scene', 'list_scenes']) {
    assert.ok(names.includes(n), `missing tool: ${n}`);
    assert.equal(typeof toolHandlers[n], 'function');
  }
  assert.ok(toolCount >= 13, `expected >=13 tools, got ${toolCount}`);
});

test('T-SB-16: search_scene_blocks description 完整 (6 段)', () => {
  const t = toolDefinitions.find(t => t.name === 'search_scene_blocks');
  for (const tag of ['[WHAT]', '[WHEN]', '[INPUT]', '[OUTPUT]', '[EXAMPLE]', '[DON\u0027T]']) {
    assert.ok(t.description.includes(tag), `missing ${tag}`);
  }
});

// === 4. v0.3.0 fix #1: scene 统一 AGENT_NAME namespace ===
// 之前 allowed_agents 存 AGENT_NAME 字符串, 但 tool handler 调时传 USER_ID → 越权/越界.
// 修法: storage-scene-blocks 加 _resolveAgentName, 接受 USER_ID 或 AGENT_NAME 自动 normalize.
console.log('\n📦 4. v0.3.0 fix #1: scene AGENT_NAME 统一 namespace');
const { bridgeState: sceneBridgeState, registerSession: sceneRegisterSession, registerSessionByName: sceneRegisterByName } = await import('../src/storage.js');

test('T-SB-17: scene 创建 (owner=USER_ID) → 内部存为 AGENT_NAME', () => {
  // 模拟两个 agent 进程
  sceneBridgeState.agents = {};
  sceneBridgeState.agent_names = {};
  sceneRegisterSession('usr_alice_id', 'usr_alice_id:mcp');
  sceneRegisterByName('alice', 'usr_alice_id');
  sceneRegisterSession('usr_bob_id', 'usr_bob_id:mcp');
  sceneRegisterByName('bob', 'usr_bob_id');

  // 关键: tool handler 传 owner=ctx.config.USER_ID (生产 add-to-scene.js:40 行为)
  const sc = registerScene({ name: 'shared-v1', owner: 'usr_alice_id', allowed_agents: ['usr_bob_id'] });
  // 存到 disk 的应该是 AGENT_NAME (alice, bob), 不是 USER_ID
  assert.deepEqual(sc.allowed_agents.sort(), ['alice', 'bob'], 'allowed_agents 应存 AGENT_NAME');
});

test('T-SB-18: 跨 owner 写 (USER_ID 形式) 命中 allowed_agents (之前 bug)', () => {
  // 上一 test 已建 scene shared-v1 with allowed_agents=[alice, bob]
  // bob 真实路径: add_to_scene 传 owner=ctx.config.USER_ID=usr_bob_id
  // 修复前: 永远 not allowed. 修复后: _resolveAgentName 解析为 'bob' 命中
  const item = addToScene({ scene_name: 'shared-v1', item_type: 'note', content_snapshot: 'hi from bob (USER_ID path)', owner: 'usr_bob_id' });
  assert.equal(item.ok, true);
});

test('T-SB-19: search_scene_blocks 跨 owner (USER_ID) 命中 (之前 bug)', () => {
  // 上一 test bob 已写, search 用 USER_ID 形式应能读到
  const r = searchSceneBlocks({ scene_name: 'shared-v1', user: 'usr_bob_id' });
  assert.ok(!r.text.includes('not accessible'), `bob 应能访问: ${r.text.slice(0, 80)}`);
  assert.ok(r.text.includes('hi from bob'), '应能搜到 bob 写的 item');
});

test('T-SB-20: owner 仍是 AGENT_NAME 时也工作 (兼容老调用)', () => {
  // add / search 用 AGENT_NAME 形式应跟 USER_ID 形式等价
  const r = searchSceneBlocks({ scene_name: 'shared-v1', user: 'alice' });
  assert.ok(!r.text.includes('not accessible'), `alice 应能访问 (AGENT_NAME 形式)`);
});

test('T-SB-21: 越权 (跟 allowed_agents 完全无关的 user) 仍正确拒绝', () => {
  // 注册一个 stranger, 应被拒
  sceneRegisterSession('usr_stranger', 'usr_stranger:mcp');
  sceneRegisterByName('stranger', 'usr_stranger');
  const r = searchSceneBlocks({ scene_name: 'shared-v1', user: 'stranger' });
  assert.ok(r.text.includes('not accessible'), `stranger 应被拒: ${r.text.slice(0, 80)}`);
});

test('T-SB-22: list_scenes 跨 user (USER_ID) 命中', () => {
  // 之前 listScenes 也用 user 直接查, 同样 fix
  const r = listScenes({ user: 'usr_bob_id' });
  // 至少 shared-v1 应在结果里 (bob 在 allowed_agents)
  const found = r.scenes.find(s => s.scene_name === 'shared-v1');
  assert.ok(found, 'bob 应能看到 shared-v1');
});

test('T-SB-23: join_scene 跨 agent (USER_ID) 工作', () => {
  // 新建 scene, 只有 alice, 然后 bob 用 USER_ID join
  const sc2 = registerScene({ name: 'joinable', owner: 'usr_alice_id' });
  assert.deepEqual(sc2.allowed_agents, ['alice']);
  const r = joinScene({ scene_name: 'joinable', agent: 'usr_bob_id' });
  assert.equal(r.note, 'joined');
  assert.ok(r.allowed_agents.includes('bob'), `bob 应在 allowed_agents: ${r.allowed_agents}`);
});

// === 清理 ===
closeSceneDb();
try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch {}

console.log('');
console.log(`🧪 单元测试结果: ${pass} pass / ${fail} fail`);
if (fail > 0) process.exit(1);
