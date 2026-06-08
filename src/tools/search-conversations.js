/**
 * search_conversations MCP 工具
 * v0.2.5 模块化重构 + description 重写
 *
 * 用途: 搜本 namespace 的历史原始对话（L0 conversation 层）
 * 底层: gateway /search/conversations → 字符串 → 客户端正则 fallback
 * v0.2.5.1: 适配 TencentDB-Agent-Memory v0.3.6 server — 去掉 user_id/namespace, 加 session_key
 */
import { log } from '../logger.js';

const TOOL = {
  name: 'search_conversations',
  description: `[WHAT] 搜索本 Agent 命名空间内可见的历史原始对话（L0 层：未结构化的用户问 + 助手答）。
[WHEN] 你需要翻"上次具体聊了什么""某关键词在哪一轮被提过"等历史细节时调用。**搜索范围限定本 namespace**，跨 agent 数据**不可见**。
[INPUT] {
  query: 'string (必填) — 搜索词（≤ 200 字）',
  limit: 'number (可选) — 返回条数上限（默认 10, max 50）',
  since: 'string (可选 ISO 8601) — 起始时间过滤, 如 "2026-05-01T00:00:00Z"'
}
[OUTPUT] {
  content: [{ type: 'text', text: 'Found N conversations:\\n\\n[<ts>] user: ...\\n[<ts>] assistant: ...' }],
  isError: false,
  meta: { count: N, parseMode: 'header-fallback' }
}
[EXAMPLE] search_conversations({ query: 'ICP 备案', limit: 5, since: '2026-05-01T00:00:00Z' })
[DON'T] 不要用这个查"结构化偏好/事实"（用 search_memories 更快更准）。`,
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: '搜索词（≤ 200 字）' },
      limit: { type: 'number', default: 10, minimum: 1, maximum: 50 },
      since: { type: 'string', description: 'ISO 8601 起始时间过滤' },
    },
    required: ['query'],
  },
};

async function handler(args, ctx) {
  const { query, limit = 10, since = null } = args;
  if (!query || typeof query !== 'string') {
    return { content: [{ type: 'text', text: 'search_conversations: query is required' }], isError: true };
  }
  const start = Date.now();
  const ns = ctx.namespaceKey(ctx.config.DEFAULT_SESSION);
  // v0.2.5.1: 适配 v0.3.6 server — user_id/namespace 不再由 client 传, 改用 session_key
  const res = await ctx.gateway(`/search/conversations`, {
    method: 'POST',
    body: JSON.stringify({ query, limit, session_key: ns, since }),
  });
  const raw = res?.text ?? res?.results ?? '';
  log('INFO', `search_conversations user=${ctx.config.USER_ID} query="${query}" → raw_size=${raw.length} in ${Date.now() - start}ms`);
  return { content: [{ type: 'text', text: raw }], isError: false, meta: { count: raw.includes('Found') ? -1 : 0, parseMode: 'passthrough' } };
}

export default { tool: TOOL, handler };
