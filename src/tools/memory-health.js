/**
 * memory_health MCP 工具
 * v0.2.5 模块化重构 + description 重写
 *
 * 用途: 健康检查 + 索引状态报告
 */
import { log } from '../logger.js';
import { bridgeState } from '../storage.js';
import { l1Index } from '../l1-index.js';
import { SQLITE_PATH, L1_DISABLE } from '../config.js';

const TOOL = {
  name: 'memory_health',
  description: `[WHAT] 健康检查 + 索引状态报告（gateway 可达性 + bridge_state.json + bridge_l1_index.json + namespace 统计）。
[WHEN] **the user明确问"记忆系统现在状态如何"**时调。**或排障时**调（recall 突然召回率低 / 提示 namespace 错乱）。**不要在正常流程中调**。
[INPUT] {}
[OUTPUT] {
  content: [{ type: 'text', text: 'Memory Health:\n- version: 0.2.5\n- gateway: OK/FAIL\n- bridge_state: N agents / M keys\n- L1 index: K agents / L hashes (backfill: completed/pending)\n- current namespace: <uid> (default session)' }],
  isError: false,
  meta: { gateway: { ok: bool, status: N, latencyMs: N }, state: {...}, l1: {...} }
}
[EXAMPLE] memory_health()
[DON'T] 不要在每轮都调（费 gateway ping + 报告很长）。`,
  inputSchema: { type: 'object', properties: {} },
};

async function handler(args, ctx) {
  const start = Date.now();
  let gwOk = false, gwStatus = 0, gwLatency = 0;
  try {
    const r = await ctx.gateway('/health', { method: 'GET' }, { skipAuth: true });
    gwOk = !!r;
    // FIX #3: gateway() 在结果对象上挂的是 `_status` (上游真实 HTTP code), 不是 `status`
    // (后者只在响应 JSON 里有此字段时存在, 否则会被错误地默认为 200)。
    gwStatus = r?._status || 200;
    gwLatency = Date.now() - start;
  } catch (err) {
    gwStatus = err.status || 0;
  }

  // FIX #4: 直接用 ctx.config.USER_ID 字符串, 不再 import 旧的 USER_ID wrapper
  // (wrapper 依赖隐式 toPrimitive 转换, 容易踩坑, 改用 ctx.config 已注入的纯字符串)。
  const userId = ctx.config.USER_ID;
  const myAgent = bridgeState.agents[userId] || null;
  const myL1 = l1Index.agents[userId] || null;
  const totalAgents = Object.keys(bridgeState.agents).length;
  const totalKeys = Object.values(bridgeState.agents).reduce((s, a) => s + (a.session_keys?.length || 0), 0);
  const totalHashes = Object.values(l1Index.agents).reduce((s, a) => s + (a.allowed_hashes?.length || 0), 0);

  const lines = [
    `Memory Health:`,
    `- version: ${ctx.config.VERSION}`,
    `- gateway: ${gwOk ? `OK (${gwLatency}ms)` : `FAIL (status=${gwStatus})`} @ ${ctx.config.GATEWAY_URL}`,
    `- bridge_state: ${totalAgents} agents / ${totalKeys} session_keys`,
    `- L1 index: ${Object.keys(l1Index.agents).length} agents / ${totalHashes} hashes (backfill: ${l1Index.stats?.backfill_status || 'pending'})`,
    `- current namespace: ${userId} (default session)`,
    `- L1 mode: ${L1_DISABLE ? 'disabled (L1_DISABLE=1)' : 'enabled'}`,
    `- sqlite: ${SQLITE_PATH ? SQLITE_PATH : 'not configured'}`,
    `- my agent: ${myAgent ? `first_seen=${myAgent.first_seen}, keys=${myAgent.session_keys.length}` : 'not registered'}`,
    `- my L1: ${myL1 ? `hashes=${myL1.allowed_hashes.length}, status=${myL1.backfill_status}` : 'no whitelist yet'}`,
  ];
  const text = lines.join('\n');
  log('INFO', `memory_health user=${userId} → gateway=${gwOk ? 'OK' : 'FAIL'} state=${totalAgents}agents l1=${totalHashes}hashes`);
  return {
    content: [{ type: 'text', text }],
    isError: false,
    meta: { gateway: { ok: gwOk, status: gwStatus, latencyMs: gwLatency }, state: bridgeState, l1: l1Index },
  };
}

export default { tool: TOOL, handler };
