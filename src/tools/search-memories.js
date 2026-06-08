/**
 * search_memories MCP 工具
 * v0.2.5 模块化重构 + description 重写（清晰模板）
 *
 * 用途: 搜本 namespace 可见的 L1 长期结构化记忆
 * 底层: gateway /search/memories → 字符串 → L1 硬过滤（按本 agent 可见 hash 白名单）
 * v0.2.5.1: 适配 TencentDB-Agent-Memory v0.3.6 server — 去掉 user_id/namespace, 加可选 scene 字段
 */
import { log } from '../logger.js';
import { hashContent } from '../hash.js';
import { filterSearchResultsByL1 } from '../l1-filter.js';

const TOOL = {
  name: 'search_memories',
  description: `[WHAT] 搜索本 Agent 命名空间内可见的长期结构化记忆（L1 原子层：persona / episodic / instruction 三类）。**M4** 召回结果末尾附 result_ref 行（conv_id + session_key + captured_at）——点击可跳回原对话。
[WHEN] 你需要回忆the user是谁、过去决策、技术栈约束、跨 session 持续偏好时调用。**会话开始时**也应主动调一次 recall_context 拉相关上下文。
[INPUT] {
  query: 'string (必填) — 搜索词（≤ 200 字）',
  type: 'string (可选) — 限定类型: persona | episodic | instruction（默认不限）',
  limit: 'number (可选) — 返回条数上限（默认 10, max 50）'
}
[OUTPUT] {
  content: [{ type: 'text', text: 'Found N matching memories in namespace=<uid> (filtered from M total):\\n\\n- **[type]** ... <content>\\n  ↳ conv=c-... session=... captured=...' }],
  isError: false,
  meta: { kept: N, dropped: M-N, mode: 'filtered'|'no-whitelist'|'empty', refsAttached: K }
}
[EXAMPLE] search_memories({ query: 'the user技术栈偏好', type: 'episodic', limit: 5 })
[DON'T] 不要用这个查"上次对话具体聊了什么"（用 search_conversations）。不要查"the user现在让我做什么"（用 read_messages）。`,
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: '搜索词（≤ 200 字）' },
      type: { type: 'string', enum: ['persona', 'episodic', 'instruction'], description: '限定类型' },
      limit: { type: 'number', default: 10, minimum: 1, maximum: 50, description: '返回条数上限' },
    },
    required: ['query'],
  },
};

async function handler(args, ctx) {
  const { query, type, limit = 10 } = args;
  if (!query || typeof query !== 'string') {
    return { content: [{ type: 'text', text: 'search_memories: query is required' }], isError: true };
  }
  const start = Date.now();
  const ns = ctx.namespaceKey(ctx.config.DEFAULT_SESSION);
  // v0.2.5.1: 适配 v0.3.6 server — user_id/namespace 不再由 client 传 (server 端多租户隔离)
  const res = await ctx.gateway(`/search/memories`, {
    method: 'POST',
    body: JSON.stringify({ query, type: type || undefined, limit, scene: ns }),
  });
  // 兼容 mock 返 results 字段 + 真实 gateway 返 text 字段
  const raw = res?.text ?? res?.results ?? '';
  const filtered = filterSearchResultsByL1(raw, ctx.config.USER_ID);

  // M4: ↳ 回溯行已在 filterSearchResultsByL1 内逐 block 附加 (保证 ↳ 跟在对应 block 之后),
  //     此处不再做后处理, 直接用 filtered.text。

  log('INFO', `search_memories user=${ctx.config.USER_ID} query="${query}" → kept=${filtered.kept} dropped=${filtered.dropped} mode=${filtered.mode} refs=${filtered.refs ? Object.values(filtered.refs).filter(Boolean).length : 0} in ${Date.now() - start}ms`);
  return { content: [{ type: 'text', text: filtered.text }], isError: false, meta: { kept: filtered.kept, dropped: filtered.dropped, mode: filtered.mode, refsAttached: filtered.refs ? Object.values(filtered.refs).filter(Boolean).length : 0 } };
}

export default { tool: TOOL, handler };
