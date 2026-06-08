#!/usr/bin/env node
/**
 * v0.2.5 单元测试 ≥ 20 case (A 方案)
 *
 * 覆盖: config / hash / l1-filter / backfill cooldown / sanitize / description 完整性
 * 不依赖 mock gateway，直接 import 模块 + 调函数 + 断言
 */
import assert from 'node:assert/strict';
import { loadConfig, namespaceKey, GATEWAY_URL, L1_DISABLE, setUSER_ID } from '../src/config.js';
import { hashContent, normalizeContent } from '../src/hash.js';
import { filterSearchResultsByL1 } from '../src/l1-filter.js';
import { l1Index, backfillL1FromSqlite } from '../src/l1-index.js';
import { sanitizeError } from '../src/sanitize.js';
import { toolDefinitions, toolHandlers, toolCount } from '../src/tools/index.js';

let pass = 0, fail = 0;
function test(name, fn) {
  try {
    fn();
    pass++; console.log(`  ✅ ${name}`);
  } catch (e) {
    fail++; console.error(`  ❌ ${name} — ${e.message}`);
  }
}

console.log('🧪 v0.2.5 单元测试套件 (A 方案)');
console.log('');

// === 1. config 解析 (3 case) ===
// v0.3.0: loadConfig() 依赖 USER_ID 已注入, 单元测试要手动 setUSER_ID
console.log('📦 1. config 解析');
test('C1: loadConfig 返对象', () => {
  setUSER_ID('usr_unittest');  // 模拟 storage.js loadState() 注入
  const c = loadConfig();
  assert(c && typeof c === 'object');
  assert(c.GATEWAY_URL === GATEWAY_URL);
  assert(c.USER_ID === 'usr_unittest');
  assert(c.AGENT_NAME === 'trae-backend');
});
test('C2: namespaceKey 拼 user_id 前缀', () => {
  setUSER_ID('usr_c2test');
  assert(namespaceKey('foo') === `usr_c2test:foo`);
});
test('C3: GATEWAY_URL default = http://127.0.0.1:8420', () => {
  setUSER_ID('usr_unittest');
  const c = loadConfig();
  // 可能被 env 覆盖，只验证格式
  assert(c.GATEWAY_URL.startsWith('http://') || c.GATEWAY_URL.startsWith('https://'));
});

// === 2. hash 工具 (5 case) ===
console.log('\n🔐 2. hash 工具');
const h1 = hashContent('hello world');
const h2 = hashContent('  hello   world  ');
const h3 = hashContent('hello world!');
test('H1: normalizeContent 折叠空白 + trim', () => {
  assert(normalizeContent('  a   b  ') === 'a b');
  assert(normalizeContent('') === '');
  assert(normalizeContent(null) === '');
});
test('H2: 相同内容 → 相同 hash (空白不敏感)', () => {
  assert(h1 === h2);
});
test('H3: 不同内容 → 不同 hash', () => {
  assert(h1 !== h3);
  assert(h1.length === 64); // SHA-256 hex
});
test('H4: hashContent 空字符串不抛错', () => {
  const h = hashContent('');
  assert(h && h.length === 64);
});
test('H5: hashContent 稳定 (同一输入多次调用结果一致)', () => {
  const a = hashContent('test content');
  const b = hashContent('test content');
  assert(a === b);
});

// === 3. l1-filter 模式 (5 case) ===
console.log('\n🔍 3. l1-filter 模式');
test('F1: empty 模式 (No matching 返原文)', () => {
  // F1 需要 l1Index.agents['test-user'] 存在才能走到 empty 分支
  l1Index.agents['test-user'] = { allowed_hashes: [hashContent('x')], last_backfill: '', backfill_status: 'completed', first_seen: '', last_seen: '', session_keys_snapshot: [] };
  const r = filterSearchResultsByL1('No matching memories found.', 'test-user');
  assert(r.mode === 'empty');
  assert(r.kept === 0);
  assert(r.dropped === 0);
});
test('F2: passthrough 模式 (空文本)', () => {
  const r = filterSearchResultsByL1('', 'test-user');
  assert(r.mode === 'passthrough');
});
test('F3: no-whitelist 模式 (用户无索引)', () => {
  // 清掉 l1Index.agents['no-such-user']
  const r = filterSearchResultsByL1('Found 3 matching memories:\n\n- **[a]**\n  content', 'no-such-user-xyz');
  assert(r.mode === 'no-whitelist');
});
test('F4: format-unknown 模式 (header 不匹配)', () => {
  l1Index.agents['test-user-fmt'] = { allowed_hashes: [hashContent('test')], last_backfill: '', backfill_status: 'completed', first_seen: '', last_seen: '', session_keys_snapshot: [] };
  const r = filterSearchResultsByL1('random text without header', 'test-user-fmt');
  assert(r.mode === 'format-unknown');
});
test('F5: filtered 模式 (有索引 + 有匹配)', () => {
  const knownContent = 'known-content-for-test-' + Date.now();
  l1Index.agents['test-user-filtered'] = { allowed_hashes: [hashContent(knownContent)], last_backfill: '', backfill_status: 'completed', first_seen: '', last_seen: '', session_keys_snapshot: [] };
  const input = `Found 5 matching memories:\n\n- **[persona]**\n  ${knownContent}\n\n- **[other]**\n  other content\n`;
  const r = filterSearchResultsByL1(input, 'test-user-filtered');
  assert(r.mode === 'filtered', `expected filtered got ${r.mode}`);
  assert(r.kept === 1);
  assert(r.dropped === 1);
  assert(r.text.includes(knownContent));
  assert(r.text.includes('Found 1 matching memories in namespace=test-user-filtered'));
});

// === 4. backfill cooldown (3 case) ===
console.log('\n⏱️  4. backfill cooldown');
test('B1: cooldownMs 内跳过', () => {
  l1Index.agents['cooldown-user'] = { allowed_hashes: [], last_backfill: new Date().toISOString(), backfill_status: 'completed', first_seen: '', last_seen: '', session_keys_snapshot: [] };
  const r = backfillL1FromSqlite('cooldown-user', { cooldownMs: 60_000 });
  assert(r.ok === true);
  assert(r.skipped && r.skipped.includes('cooldown'));
  assert(r.count === 0);
});
test('B2: cooldownMs=0 不跳过', () => {
  l1Index.agents['cooldown-user-2'] = { allowed_hashes: [], last_backfill: null, backfill_status: 'pending', first_seen: '', last_seen: '', session_keys_snapshot: [] };
  // 没 SQLITE_PATH 应该返 error (no-skipped)
  const r = backfillL1FromSqlite('cooldown-user-2', { cooldownMs: 0 });
  // 没有 SQLITE_PATH 会返 ok=false, error="MEMORY_SQLITE_PATH not set"
  // 但 cooldownMs=0 时不应进入 cooldown 分支
  assert(!r.skipped || !r.skipped.includes('cooldown'));
});
test('B3: 没 last_backfill 时不触发 cooldown', () => {
  l1Index.agents['cooldown-user-3'] = { allowed_hashes: [], last_backfill: null, backfill_status: 'pending', first_seen: '', last_seen: '', session_keys_snapshot: [] };
  const r = backfillL1FromSqlite('cooldown-user-3', { cooldownMs: 60_000 });
  // 没 last_backfill → 不进 cooldown 分支 → 继续执行（仍会因 SQLITE_PATH 缺失返 error）
  assert(!r.skipped || !r.skipped.includes('cooldown'));
});

// === 5. sanitizeError (4 case) ===
console.log('\n🛡️  5. sanitizeError');
test('S1: 隐藏 Bearer token', () => {
  const out = sanitizeError('failed: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload');
  assert(!out.includes('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'));
  assert(out.includes('Bearer ***'));
});
test('S2: 隐藏 authorization 头', () => {
  const out = sanitizeError('error: authorization: abc123def456ghi789');
  assert(!out.includes('abc123def456ghi789'));
  assert(out.includes('authorization: ***') || out.includes('authorization=***'));
});
test('S3: 隐藏 token=xxx', () => {
  const out = sanitizeError('failed with token=secret1234567890abc');
  assert(!out.includes('secret1234567890abc'));
  assert(out.includes('token=***'));
});
test('S4: 隐藏 api_key / apikey', () => {
  const out1 = sanitizeError('api_key=my_super_secret_key_12345');
  const out2 = sanitizeError('apikey=another_secret_key_67890');
  assert(out1.includes('api_key=***'));
  assert(out2.includes('apikey=***'));
});

// === 6. description 完整性 (6 case) ===
console.log('\n📝 6. description 完整性 (6 工具)');
const REQUIRED_TAGS = ['[WHAT]', '[WHEN]', '[INPUT]', '[OUTPUT]', '[EXAMPLE]', '[DON\'T]'];
for (const t of toolDefinitions) {
  test(`D1.${t.name}: description 包含全部 6 标签`, () => {
    for (const tag of REQUIRED_TAGS) {
      assert(t.description.includes(tag), `missing tag: ${tag} in ${t.name}`);
    }
  });
}

// === 7. toolHandlers 注册 (1 case) ===
console.log('\n🛠️  7. toolHandlers 注册');
test('R1: 13 个 handler 都是函数 (v0.2.5: 6 基础 + 2 消息 + 5 scene_blocks)', () => {
  assert(toolCount === 13);
  for (const t of toolDefinitions) {
    assert(typeof toolHandlers[t.name] === 'function', `${t.name} handler not a function`);
  }
});

// === 总结 ===
console.log(`\n🧪 单元测试结果: ${pass} pass / ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
