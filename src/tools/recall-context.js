/**
 * recall_context MCP 工具
 * v0.2.5 模块化重构 + description 重写
 *
 * 用途: 会话开始时一次拉取本 namespace 的相关记忆 + 优先做 L1 backfill
 * 底层: gateway /search/memories + /search/conversations 并行 + L1 硬过滤 + 命名空间隔离
 * v0.2.5.1: 适配 TencentDB-Agent-Memory v0.3.6 server — 两个 search 端点 body schema 对齐
 */
import { log } from '../logger.js';
import { filterSearchResultsByL1 } from '../l1-filter.js';

const TOOL = {
  name: 'recall_context',
  description: `[WHAT] 会话开始时**必须调一次**：预取与当前任务相关的记忆上下文（结构化 L1 记忆 + 最近原始对话 L0）。**同时触发本 namespace 的 L1 backfill**（如果白名单未建）。
[WHEN] **每次新会话的第一件事**——在响应the user任何消息前调一次，让本 Agent 立刻"记起"the user + 上一轮上下文。也用于"我现在应该知道什么"的自检。
[INPUT] {
  topic: 'string (可选) — 当前任务主题/关键词, 用于聚焦召回（默认 "general"）',
  max_conversations: 'number (可选) — 拉多少条最近对话（默认 5, max 20）'
}
[OUTPUT] {
  content: [{
    type: 'text',
    text: '# Memory Recall\\n\\n## L1 Structured Memories (namespace=<uid>)\\n<memories>\\n\\n## Recent Conversations\\n<conversations>\\n\\n*recalled in N ms, mode=<filtered|passthrough>*'
  }],
  isError: false,
  meta: { backfillTriggered: bool, backfillAdded: N, memoriesKept: N, conversationsCount: N }
}
[EXAMPLE] recall_context({ topic: 'ICP 备案 域名 SSL', max_conversations: 10 })
[DON'T] 不要在会话中段反复调（费 token + 干扰 recall）。每会话**首次**必调。`,
  inputSchema: {
    type: 'object',
    properties: {
      topic: { type: 'string', default: 'general', description: '当前任务主题/关键词' },
      max_conversations: { type: 'number', default: 5, minimum: 1, maximum: 20 },
    },
  },
};

async function handler(args, ctx) {
  const { topic = 'general', max_conversations = 5 } = args;
  const start = Date.now();
  const ns = ctx.namespaceKey(ctx.config.DEFAULT_SESSION);

  // 1) 触发 L1 backfill（如果白名单未建）
  let backfillTriggered = false, backfillAdded = 0;
  if (ctx.shouldBackfillOnRecall?.(ctx.config.USER_ID)) {
    const bf = await ctx.runBackfill(ctx.config.USER_ID, { full: true });
    backfillTriggered = true;
    backfillAdded = bf?.count || 0;
  }

  // 2) 并行拉 L1 + L0 (v0.2.5.1: 适配 v0.3.6 server body schema)
  const [memRes, convRes] = await Promise.all([
    ctx.gateway(`/search/memories`, {
      method: 'POST',
      body: JSON.stringify({ query: topic, limit: 10, scene: ns }),
    }),
    ctx.gateway(`/search/conversations`, {
      method: 'POST',
      body: JSON.stringify({ query: topic, limit: max_conversations, session_key: ns }),
    }),
  ]);

  // 兼容 mock 返 results 字段 + 真实 gateway 返 text 字段
  const memText = memRes?.text ?? memRes?.results ?? 'No matching memories found';
  const convText = convRes?.text ?? convRes?.results ?? 'No matching conversations found';
  const filtered = filterSearchResultsByL1(memText, ctx.config.USER_ID);

  const out = `# Memory Recall (user_id=${ctx.config.USER_ID}, topic="${topic}")\n\n## L1 Structured Memories (namespace=${ctx.config.USER_ID})\n${filtered.text}\n\n## Recent Conversations\n${convText}\n\n*recalled in ${Date.now() - start}ms, backfill=${backfillTriggered ? `+${backfillAdded} hashes` : 'skipped'}, mode=${filtered.mode}*`;

  log('INFO', `recall_context user=${ctx.config.USER_ID} topic="${topic}" → kept=${filtered.kept} dropped=${filtered.dropped} backfill_added=${backfillAdded} in ${Date.now() - start}ms`);
  return {
    content: [{ type: 'text', text: out }],
    isError: false,
    meta: { backfillTriggered, backfillAdded, memoriesKept: filtered.kept, conversationsCount: max_conversations },
  };
}

export default { tool: TOOL, handler };
