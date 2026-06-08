#!/usr/bin/env node
/**
 * v0.2.5 W4 M4 result_ref 单元 + E2E 测试 (≥ 8 case)
 *
 * 覆盖: recordRef / lookupRef / lookupRefsBatch / getRefStats + l1-filter refs 返回 + search-memories ↳ 行附加
 * 异常路径占 70% (T-RR-3..8)
 * 不依赖真实 gateway, 用 mock ctx.gateway
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// === 临时环境 (必须在 import src/ 前设) ===
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-test-'));
process.env.MEMORY_SQLITE_PATH = path.join(TMP_DIR, 'test.db');
process.env.MEMORY_BRIDGE_STATE_PATH = path.join(TMP_DIR, 'bridge_state.json');
process.env.MEMORY_BRIDGE_L1_INDEX_PATH = path.join(TMP_DIR, 'bridge_l1_index.json');

// === 导入被测模块 ===
const { l1Index } = await import('../src/l1-index.js');
const { hashContent } = await import('../src/hash.js');
const { filterSearchResultsByL1 } = await import('../src/l1-filter.js');
const { recordRef, lookupRef, lookupRefsBatch, getRefStats } = await import('../src/result-ref.js');
const { toolDefinitions, toolHandlers } = await import('../src/tools/index.js');

let pass = 0, fail = 0;
function test(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') return r.then(() => { pass++; console.log(`  ✅ ${name}`); }, e => { fail++; console.error(`  ❌ ${name} — ${e.message}`); });
    pass++; console.log(`  ✅ ${name}`);
  } catch (e) {
    fail++; console.error(`  ❌ ${name} — ${e.message}`);
  }
}

console.log('🧪 v0.2.5 W4 M4 result_ref 单元 + E2E 测试');
console.log('');

// === 1. recordRef 基础 (3 case) ===
console.log('📦 1. recordRef 基础');
test('T-RR-1: recordRef happy — 写一条 ref 后能查回来', () => {
  // 重置 l1Index.agents[uid]
  l1Index.agents['rr-test-user'] = { allowed_hashes: [], backfill_status: 'pending', last_backfill: null, first_seen: '', last_seen: '', session_keys_snapshot: [], result_refs: {} };
  const r1 = recordRef('rr-test-user', 'test content 1', 'c-1001', 'rr-test-user:mcp');
  assert.equal(r1.ok, true);
  assert.equal(r1.hash, hashContent('test content 1'));
  assert.equal(r1.ref.conv_id, 'c-1001');
  assert.equal(r1.ref.session_key, 'rr-test-user:mcp');
  assert.ok(r1.ref.captured_at);
  // 查回来
  const r2 = lookupRef('rr-test-user', 'test content 1');
  assert.equal(r2.hash, r1.hash);
  assert.equal(r2.ref.conv_id, 'c-1001');
  assert.equal(r2.ref.session_key, 'rr-test-user:mcp');
});

test('T-RR-2: 相同 content 不同 conv_id — 后写覆盖前写 (内容 hash 一致, ref 更新)', () => {
  recordRef('rr-test-user', 'dup content', 'c-A', 'rr-test-user:mcp');
  const before = lookupRef('rr-test-user', 'dup content');
  recordRef('rr-test-user', 'dup content', 'c-B', 'rr-test-user:mcp');
  const after = lookupRef('rr-test-user', 'dup content');
  assert.equal(before.ref.conv_id, 'c-A');
  assert.equal(after.ref.conv_id, 'c-B');
  // 同一 hash 在 result_refs 仍是 1 条 (不重复)
  const stats = getRefStats('rr-test-user');
  assert.ok(stats.count >= 1, `count=${stats.count}`);
});

test('T-RR-3: 容错 — 入参缺失 / 异常不抛错', () => {
  // 缺失 userId
  const r1 = recordRef('', 'content', 'c-X', 'sess');
  assert.equal(r1.ok, false);
  // 缺失 content
  const r2 = recordRef('rr-test-user', '', 'c-X', 'sess');
  assert.equal(r2.ok, false);
  // lookup 不存在 user 不抛错
  const r3 = lookupRef('not-exist-user', 'content');
  assert.equal(r3.hash, null);
  assert.equal(r3.ref, null);
});

// === 2. FIFO 50 条裁剪 (1 case) ===
console.log('\n📦 2. FIFO 裁剪');
test('T-RR-4: 写 60 条 ref — 仅保留最新 50 条 (LRU FIFO)', () => {
  l1Index.agents['rr-fifo-user'] = { allowed_hashes: [], backfill_status: 'pending', last_backfill: null, first_seen: '', last_seen: '', session_keys_snapshot: [], result_refs: {} };
  for (let i = 0; i < 60; i++) {
    recordRef('rr-fifo-user', `fifo-content-${i}`, `c-${i}`, 'sess');
  }
  const stats = getRefStats('rr-fifo-user');
  assert.equal(stats.count, 50);
  assert.equal(stats.max, 50);
  // 前 10 条 (fifo-content-0..9) 已被淘汰, 查不到
  const earlyRef = lookupRef('rr-fifo-user', 'fifo-content-0');
  assert.equal(earlyRef.ref, null, 'fifo-content-0 应当被淘汰');
  // 第 11 条 (fifo-content-10) 还在
  const keptRef = lookupRef('rr-fifo-user', 'fifo-content-10');
  assert.ok(keptRef.ref, 'fifo-content-10 应当保留');
  assert.equal(keptRef.ref.conv_id, 'c-10');
});

// === 3. l1-filter refs 返回 (2 case) ===
console.log('\n📦 3. l1-filter refs 返回');
test('T-RR-5: l1-filter kept block 附带 ref (refsOut[hash] = ref 对象)', () => {
  l1Index.agents['rr-l1-user'] = { allowed_hashes: [], backfill_status: 'pending', last_backfill: null, first_seen: '', last_seen: '', session_keys_snapshot: [], result_refs: {} };
  const c1 = 'content-A';
  const c2 = 'content-B';
  const h1 = hashContent(c1);
  const h2 = hashContent(c2);
  // 白名单只放 c1
  l1Index.agents['rr-l1-user'].allowed_hashes = [h1];
  // result_refs 放 c1 + c2
  recordRef('rr-l1-user', c1, 'c-1001', 'rr-l1-user:mcp');
  recordRef('rr-l1-user', c2, 'c-1002', 'rr-l1-user:mcp');

  const text = `Found 2 matching memories:\n\n- **[episodic] (score: 0.5)\n  ${c1}\n\n- **[episodic] (score: 0.4)\n  ${c2}`;
  const r = filterSearchResultsByL1(text, 'rr-l1-user');
  assert.equal(r.mode, 'filtered');
  assert.equal(r.kept, 1);
  assert.equal(r.dropped, 1);
  // c1 进了 ref map, c2 没进 (被过滤掉)
  assert.ok(r.refs[h1], 'c1 的 ref 应当存在');
  assert.equal(r.refs[h1].conv_id, 'c-1001');
  assert.equal(r.refs[h2], undefined, 'c2 (被过滤) 不应在 refs map');
});

test('T-RR-6: l1-filter 老 l1_index 无 result_refs 字段 — 不抛错, refs map 是 null-only 或空', () => {
  // 模拟老 l1_index 加载: agents[uid] 没 result_refs 字段
  l1Index.agents['rr-legacy-user'] = { allowed_hashes: [hashContent('legacy-c')], backfill_status: 'completed', last_backfill: '', first_seen: '', last_seen: '', session_keys_snapshot: [] };
  // 不写 result_refs 字段 (模拟 v0.2.4 老数据)
  const text = `Found 1 matching memories:\n\n- **[episodic] (score: 0.5)\n  legacy-c`;
  const r = filterSearchResultsByL1(text, 'rr-legacy-user');
  assert.equal(r.mode, 'filtered');
  assert.equal(r.kept, 1);
  // 应当不抛错; refs map 中所有 ref 都是 null (无 result_refs 字段 → 查不到)
  for (const ref of Object.values(r.refs)) {
    assert.equal(ref, null, '所有 ref 应当是 null (老数据未跟踪)');
  }
});

// === 4. search-memories ↳ 行附加 (2 case) ===
console.log('\n📦 4. search-memories ↳ 行附加 (E2E + mock gateway)');
async function testAsync(name, fn) {
  try { await fn(); pass++; console.log(`  ✅ ${name}`); }
  catch (e) { fail++; console.error(`  ❌ ${name} — ${e.message}`); }
}

await testAsync('T-RR-7: E2E — capture_turn 后 search_memories 召回末尾附 ↳ 行', async () => {
  // 准备 l1Index: 一个 user, 3 条 allowed_hashes + 3 条 refs
  const uid = 'rr-e2e-user';
  l1Index.agents[uid] = { allowed_hashes: [], backfill_status: 'completed', last_backfill: '', first_seen: '', last_seen: '', session_keys_snapshot: [], result_refs: {} };
  // mock gateway: 返 2 条 memory, 内容与下面 capture 一致
  const c1 = '记忆内容 alpha';
  const c2 = '记忆内容 beta';
  l1Index.agents[uid].allowed_hashes = [hashContent(c1), hashContent(c2)];
  recordRef(uid, c1, 'c-e2e-001', `${uid}:mcp`);
  recordRef(uid, c2, 'c-e2e-002', `${uid}:mcp`);

  const mockText = `Found 2 matching memories:\n\n- **[episodic] (score: 0.5)\n  ${c1}\n\n- **[episodic] (score: 0.4)\n  ${c2}`;
  const ctx = {
    config: { USER_ID: uid, DEFAULT_SESSION: 'mcp' },
    namespaceKey: (k) => `${uid}:${k}`,
    gateway: async () => ({ text: mockText }),
  };

  const r = await toolHandlers['search_memories']({ query: '记忆', limit: 5 }, ctx);
  assert.equal(r.meta.kept, 2);
  assert.equal(r.meta.refsAttached, 2);
  // ↳ 行应当出现
  assert.ok(r.content[0].text.includes('↳ conv=c-e2e-001'), '应当有 c-001 的 ↳ 行');
  assert.ok(r.content[0].text.includes('↳ conv=c-e2e-002'), '应当有 c-002 的 ↳ 行');
  assert.ok(r.content[0].text.includes(`session=${uid}:mcp`));
  // 截断: captured_at 是 ISO 时间戳
  assert.ok(r.content[0].text.match(/captured=\d{4}-\d{2}-\d{2}T/));
});

await testAsync('T-RR-8: E2E — ref 缺失 (混合老数据) — 不附 ↳ 行不报错', async () => {
  const uid = 'rr-mixed-user';
  // 模拟: 白名单里 2 条 hash, 但 result_refs 只有 1 条 (另一条是 v0.2.4 老数据)
  const c1 = 'tracked content';
  const c2 = 'untracked legacy content';
  l1Index.agents[uid] = {
    allowed_hashes: [hashContent(c1), hashContent(c2)],
    backfill_status: 'completed',
    last_backfill: '',
    first_seen: '',
    last_seen: '',
    session_keys_snapshot: [],
    result_refs: {}, // 只放 c1
  };
  recordRef(uid, c1, 'c-mix-001', `${uid}:mcp`);
  // c2 故意不 recordRef (模拟老 v0.2.4 数据)

  const mockText = `Found 2 matching memories:\n\n- **[episodic] (score: 0.5)\n  ${c1}\n\n- **[episodic] (score: 0.4)\n  ${c2}`;
  const ctx = {
    config: { USER_ID: uid, DEFAULT_SESSION: 'mcp' },
    namespaceKey: (k) => `${uid}:${k}`,
    gateway: async () => ({ text: mockText }),
  };

  const r = await toolHandlers['search_memories']({ query: 'content', limit: 5 }, ctx);
  assert.equal(r.meta.kept, 2);
  // 仅 c1 附 ↳ 行 (1 条)
  assert.equal(r.meta.refsAttached, 1);
  assert.ok(r.content[0].text.includes('↳ conv=c-mix-001'));
  assert.ok(!r.content[0].text.includes('c-mix-002')); // c2 没有 ref
});

// === 5. 描述完整性 (1 case) ===
console.log('\n📦 5. 描述完整性');
test('T-RR-9: tool description 包含 M4 关键词', () => {
  const sm = toolDefinitions.find(t => t.name === 'search_memories');
  const ct = toolDefinitions.find(t => t.name === 'capture_turn');
  assert.ok(sm.description.includes('M4'), 'search_memories description 应提 M4');
  assert.ok(sm.description.includes('result_ref'), 'search_memories description 应提 result_ref');
  assert.ok(sm.description.includes('↳'), 'search_memories description 应举 ↳ 例');
  assert.ok(ct.description.includes('M4'), 'capture_turn description 应提 M4');
  assert.ok(ct.description.includes('result_ref'), 'capture_turn description 应提 result_ref');
});

// === 6. lookupRefsBatch (1 case) ===
console.log('\n📦 6. lookupRefsBatch');
test('T-RR-10: 批量查 — 混合有/无 ref, 不存在的 user 返空 Map', () => {
  const uid = 'rr-batch-user';
  l1Index.agents[uid] = { allowed_hashes: [], backfill_status: 'completed', last_backfill: '', first_seen: '', last_seen: '', session_keys_snapshot: [], result_refs: {} };
  recordRef(uid, 'batch-c1', 'c-b1', 'sess');
  // 'batch-c2' 故意不 recordRef
  const m = lookupRefsBatch(uid, ['batch-c1', 'batch-c2']);
  assert.equal(m.size, 2);
  assert.ok(m.get(hashContent('batch-c1')));
  assert.equal(m.get(hashContent('batch-c1')).conv_id, 'c-b1');
  assert.equal(m.get(hashContent('batch-c2')), null);
  // 不存在 user
  const empty = lookupRefsBatch('rr-no-such-user', ['x', 'y']);
  assert.equal(empty.size, 0);
});

console.log(`\n📊 结果: ${pass} pass / ${fail} fail / ${pass + fail} total`);
process.exit(fail > 0 ? 1 : 0);
