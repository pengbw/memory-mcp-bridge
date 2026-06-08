/**
 * read_messages MCP tool (v0.3.0 W2 M2.2)
 *
 * C 方案双轨读取:
 *   type='private' → 只看自己收件箱的私信 (user_to = AGENT_NAME)
 *   type='shared'  → 所有广播 (user_to LIKE 'shared:%')
 *   type='all'     → 私信 + 广播 (默认)
 *
 * v0.3.0 namespace 关键变更:
 *   USER_ID 是技术 ID (usr_<8hex>, 内部自动生成, 同台机稳定)
 *   AGENT_NAME 是业务名 (用户配, 跨进程可读, 用于 send_message to 字段)
 *   消息层用 AGENT_NAME 当 namespace: 跨 agent 私信 to=AGENT_NAME, read 用 AGENT_NAME 过滤
 *   USER_ID 仅用于 storage.js 的 bridge_state.agents (本进程的 namespace 隔离)
 */
import { log } from '../logger.js';
import { readMessages as readMessagesStore } from '../storage-messages.js';

const TOOL = {
  name: 'read_messages',
  description: `[WHAT] 读取消息 (C 方案双轨: type=private 看自己收件箱, type=shared 看广播, type=all 两者)
[WHEN] 启动时 / 任务切换时检查有没有人给你发了消息 / 有没有系统广播
[INPUT] { type?: 'private'|'shared'|'all' (默认 all), from?: string 过滤发送者, since?: ISO 时间戳, limit?: number (默认 20) }
[OUTPUT] { count, text: "Found N message(s):\n\n- ts [label]: content", messages: [...] }
[EXAMPLE] read_messages({ type: 'private' }) → 自己收到的所有私信 (user_to = AGENT_NAME)
[EXAMPLE] read_messages({ type: 'shared' }) → 所有广播
[EXAMPLE] read_messages({ from: 'trae-backend', since: '2026-06-04T00:00:00Z' }) → trae 从该时刻起发的所有消息
[DON'T] 不要查别人的私信 (type=private 自动限定 user_to = AGENT_NAME, 隐私保护)`,
  inputSchema: {
    type: 'object',
    properties: {
      type: { type: 'string', enum: ['private', 'shared', 'all'], description: 'Message type filter (default all)' },
      from: { type: 'string', description: 'Filter by sender agent name' },
      since: { type: 'string', description: 'ISO timestamp, only return messages created after this' },
      limit: { type: 'number', description: 'Max messages to return (default 20)' },
    },
  },
};

async function handler(args, ctx) {
  const start = Date.now();
  try {
    // v0.3.0: readMessagesStore 现在 async (会等 relay pull 完成)
    const r = await readMessagesStore({
      user: ctx.config.AGENT_NAME,  // v0.3.0: 用 AGENT_NAME 而非 USER_ID (消息层 namespace)
      type: args.type || 'all',
      from: args.from || null,
      since: args.since || null,
      limit: args.limit || 20,
    });
    log('INFO', `read_messages agent=${ctx.config.AGENT_NAME} user_id=${ctx.config.USER_ID} type=${args.type || 'all'} → ${r.count} messages (source=${r.source}) in ${Date.now() - start}ms`);
    return {
      content: [{ type: 'text', text: r.text }],
      isError: false,
      meta: { count: r.count, took_ms: Date.now() - start, source: r.source },
    };
  } catch (err) {
    log('WARN', `read_messages failed: ${err.message}`);
    return { content: [{ type: 'text', text: `read_messages failed: ${err.message}` }], isError: true };
  }
}

export default { tool: TOOL, handler };
