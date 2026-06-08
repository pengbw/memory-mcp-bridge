/**
 * end_session MCP 工具
 * v0.2.5 模块化重构 + description 重写
 *
 * 用途: 标记当前 session 结束, 触发 L1 全量 backfill
 */
import { log } from '../logger.js';

const TOOL = {
  name: 'end_session',
  description: `[WHAT] 标记当前 session 结束, 触发**本 namespace 的 L1 全量 backfill**（把所有历史 conversation 的 content hash 算进白名单, 防止未来 recall 漏召）。
[WHEN] **每次 session 真正结束**（the user关掉 IDE / 明确说"今天先到这" / 长任务整体完成）调一次。**和 capture_turn 的区别**：capture_turn 是"每轮增量"，end_session 是"全量兜底"。
[INPUT] {
  session_id: 'string (可选) — 要结束的 session 标识, 默认 = 当前',
  reason: 'string (可选) — 结束原因, 默认 "user_done"'
}
[OUTPUT] {
  content: [{ type: 'text', text: 'Session <sid> ended, L1 backfill +N new hashes (total M)' }],
  isError: false,
  meta: { sessionKey: '...', backfillAdded: N, totalHashes: M }
}
[EXAMPLE] end_session({ session_id: 'mcp', reason: 'task_done' })
[DON'T] 不要在会话中段调（全量 backfill 费 SQLite 读, 只在真结束时调）。`,
  inputSchema: {
    type: 'object',
    properties: {
      session_id: { type: 'string', description: '要结束的 session 标识' },
      reason: { type: 'string', default: 'user_done' },
    },
  },
};

async function handler(args, ctx) {
  const { session_id, reason = 'user_done' } = args;
  const sessionId = session_id || ctx.currentSession || 'mcp';
  const sessionKey = `${ctx.config.USER_ID}:${sessionId}`;
  const start = Date.now();

  const bf = await ctx.runBackfill(ctx.config.USER_ID, { sessionKey, full: true });
  const totalHashes = ctx.l1Index.agents[ctx.config.USER_ID]?.allowed_hashes?.length || 0;

  log('INFO', `end_session user=${ctx.config.USER_ID} session=${sessionId} reason=${reason} → backfill +${bf?.count || 0} hashes, total=${totalHashes} in ${Date.now() - start}ms`);
  return {
    content: [{ type: 'text', text: `Session ${sessionId} ended (${reason}), L1 backfill +${bf?.count || 0} new hashes (total ${totalHashes})` }],
    isError: false,
    meta: { sessionKey, backfillAdded: bf?.count || 0, totalHashes, reason },
  };
}

export default { tool: TOOL, handler };
