#!/usr/bin/env node
/**
 * v0.2.4 Batch 1 smoke test (self-contained):
 * 1. 启动 mock-gateway.py (子进程)
 * 2. 启动 server.js (子进程, gateway 指向 mock)
 * 3. 发 MCP initialize + tools/call capture_turn + memory_health
 * 4. 验证 stderr 日志 + bridge_state.json 写入
 * 5. 关闭所有子进程
 */
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_DIR = '/agent/work/memory-bridge-v0.2.5';
const STATE_PATH = path.join(PROJECT_DIR, 'bridge_state.json');

// 清理上次状态
if (fs.existsSync(STATE_PATH)) fs.unlinkSync(STATE_PATH);

// 1. 启动 mock gateway
console.log('🧪 启动 mock-gateway.py :9999 ...');
const mockProc = spawn('python3', [path.join(__dirname, 'mock-gateway.py'), '9999'], { stdio: ['ignore', 'pipe', 'pipe'] });
mockProc.stdout.on('data', (b) => process.stderr.write(`[mock] ${b.toString().trim()}\n`));
await sleep(400);

// 2. 启动 server.js
console.log('🧪 启动 server.js, gateway=http://127.0.0.1:9999, user_id=trae-backend ...');
const stderrBuf = [];
const proc = spawn('node', ['server.js'], {
  cwd: PROJECT_DIR,
  env: {
    ...process.env,
    MEMORY_GATEWAY_URL: 'http://127.0.0.1:9999',
    MEMORY_AGENT_NAME: 'trae-backend',
    MEMORY_BRIDGE_STATE_PATH: STATE_PATH,
    MEMORY_GATEWAY_TOKEN: 'mock-token-1234567890abcdef',
  },
  stdio: ['pipe', 'pipe', 'pipe'],
});
proc.stderr.on('data', (b) => stderrBuf.push(b.toString()));
await sleep(800);

console.log('📋 启动后 stderr (前 5 行):');
stderrBuf.join('').split('\n').filter(l => l.trim()).slice(0, 5).forEach(l => console.log('  ' + l));

// 3. send initialize
const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0.0.1' } } };
proc.stdin.write(JSON.stringify(init) + '\n');
await sleep(400);
proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
await sleep(300);

// 4. tools/call capture_turn
console.log('🧪 调 capture_turn (session_id=batch1_test_001) ...');
const capture = { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'capture_turn', arguments: { user: 'test user msg', assistant: 'test asst reply', session_id: 'batch1_test_001' } } };
proc.stdin.write(JSON.stringify(capture) + '\n');
await sleep(1500);

// 5. tools/call capture_turn (第二个 key)
console.log('🧪 调 capture_turn (session_id=batch1_test_002) ...');
const capture2 = { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'capture_turn', arguments: { user: 'msg 2', assistant: 'reply 2', session_id: 'batch1_test_002' } } };
proc.stdin.write(JSON.stringify(capture2) + '\n');
await sleep(1000);

// 6. 重复 capture_turn (去重测试)
console.log('🧪 调 capture_turn 重复 (session_id=batch1_test_001) — 应去重 ...');
const capture3 = { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'capture_turn', arguments: { user: 'dup', assistant: 'dup', session_id: 'batch1_test_001' } } };
proc.stdin.write(JSON.stringify(capture3) + '\n');
await sleep(1000);

// 7. memory_health
console.log('🧪 调 memory_health ...');
const health = { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'memory_health', arguments: {} } };
proc.stdin.write(JSON.stringify(health) + '\n');
await sleep(800);

// 关闭
proc.kill();
mockProc.kill();
await sleep(300);

console.log('\n📋 完整 stderr (关键 INFO/WARN/ERR):');
const stderrLines = stderrBuf.join('').split('\n').filter(l => l.includes('INFO') || l.includes('WARN') || l.includes('ERR') || l.includes('registered'));
stderrLines.forEach(l => console.log('  ' + l));

// 验证 bridge_state.json
// v0.3.0 适配: USER_ID 自动生成 (us... <8hex>), agent 名字存 USER_ID 而非 trae-backend
console.log('\n📋 bridge_state.json 内容:');
let pass = 0, fail = 0;
if (fs.existsSync(STATE_PATH)) {
  const state = JSON.parse(fs.readFileSync(STATE_PATH, 'utf-8'));
  console.log(JSON.stringify(state, null, 2));

  if (state.version === '0.3.0') { pass++; console.log('✅ T1 version=0.3.0'); } else { fail++; console.log('❌ T1 version 错: ' + state.version); }
  // v0.3.0: USER_ID 自动生成 (从 state.user_id 读), agent 存在 state.agents[USER_ID]
  const myUid = state.user_id;  // 应该是 usr_<8hex>
  if (state.agents?.[myUid]) { pass++; console.log(`✅ T2 ${myUid} agent 存在 (USER_ID=AGENT_NAME=trae-backend)`); } else { fail++; console.log(`❌ T2 ${myUid} agent 不存在`); }
  const keys = state.agents?.[myUid]?.session_keys || [];
  if (keys.length === 2) { pass++; console.log(`✅ T3 session_keys 数量=2 (去重生效), keys: [${keys.join(', ')}]`); } else { fail++; console.log(`❌ T3 期望 2 个 key, 实际 ${keys.length}: [${keys.join(', ')}]`); }
  // v0.3.0 session_key 格式: ${USER_ID}:${session_id} (USER_ID 是自动生成的 usr_xxx)
  if (keys.includes(`${myUid}:batch1_test_001`) && keys.includes(`${myUid}:batch1_test_002`)) { pass++; console.log('✅ T4 session_key 包含期望值 (有 namespace 前缀)'); } else { fail++; console.log('❌ T4 session_key 错: ' + keys.join(',')); }
  if (state.stats?.backfill_status === 'pending') { pass++; console.log('✅ T5 backfill_status=pending (首次启动未跑 backfill)'); } else { fail++; console.log('❌ T5 backfill_status 错: ' + state.stats?.backfill_status); }
  if (state.updated_at) { pass++; console.log(`✅ T6 updated_at 已记录: ${state.updated_at}`); } else { fail++; console.log('❌ T6 updated_at 缺失'); }
  // v0.3.0 新增 T7: USER_ID 持久化字段
  if (state.user_id && /^usr_[0-9a-f]{8}$/.test(state.user_id)) { pass++; console.log(`✅ T7 USER_ID 自动生成且持久化: ${state.user_id}`); } else { fail++; console.log('❌ T7 USER_ID 错: ' + state.user_id); }
} else {
  fail++; console.log('❌ bridge_state.json 未创建');
}

console.log(`\n🧪 冒烟结果: ${pass} pass / ${fail} fail`);
process.exit(fail > 0 ? 1 : 0);
