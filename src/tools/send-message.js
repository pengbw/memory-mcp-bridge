/**
 * send_message MCP tool (v0.3.0 W2 M2.1)
 *
 * C 方案双轨:
 *   to='<agent_name>' → 私信 (白名单校验: 收件人必须已 capture_turn 注册)
 *   to='shared:<room>' → 广播 (限速 30/min)
 *
 * v0.3.0 namespace 关键变更:
 *   from 字段存 AGENT_NAME (业务名, 跨 agent 可读)
 *   to 字段是 AGENT_NAME 字符串 (用户传啥存啥)
 *   与 read_messages 对称: 消息层用 AGENT_NAME 当 namespace
 *
 * FIX #12: 错误带 code (validation / rate_limit / not_found) + retry_after_ms,
 *          让客户端 (LLM) 能区分可重试 (rate_limit) 与不可重试 (validation / not_found),
 *          错误文本也带 [RATE LIMIT] / [NOT FOUND] / [VALIDATION] 前缀便于人读。
 */
import { log } from '../logger.js';
import { sendMessage as sendMessageStore } from '../storage-messages.js';

const TOOL = {
  name: 'send_message',
  description: `[WHAT] 跨 agent 消息发送 (C 方案双轨: 私信走白名单, 广播走 shared:<room>)
[WHEN] 需要跨 agent 协作: 私信 (如 "trae 修好 SQL 注入, 告诉 opencode") 或广播 (如 "系统升级通知")
[INPUT] { to: string 必填 (AGENT_NAME 或 'shared:<room>'), content: string 必填 (≤4000) }
[OUTPUT] { id, type: 'private'|'shared' } 或 isError=true (含 code: validation|rate_limit|not_found)
[EXAMPLE] send_message({ to: 'opencode-frontend', content: 'SQL 注入修好了' }) → {id: 1, type: 'private'}
[EXAMPLE] send_message({ to: 'shared:announcements', content: '系统升级到 v0.3.0' }) → {id: 2, type: 'shared'}
[DON'T] 不要 to='*' 泛广播 (C 方案无此模式); 私信 to 必须是已注册 agent (recipient must capture_turn first)`,
  inputSchema: {
    type: 'object',
    properties: {
      to: { type: 'string', description: "Recipient agent name (AGENT_NAME, e.g. 'opencode-frontend') OR 'shared:<room>' (e.g. 'shared:announcements')" },
      content: { type: 'string', description: 'Message body, max 4000 chars' },
    },
    required: ['to', 'content'],
  },
};

async function handler(args, ctx) {
  const start = Date.now();
  try {
    const r = sendMessageStore({ from: ctx.config.AGENT_NAME, to: args.to, content: args.content });
    return {
      content: [{ type: 'text', text: `Message ${r.id} sent (${r.type}) → ${args.to}` }],
      isError: false,
      meta: { ...r, took_ms: Date.now() - start },
    };
  } catch (err) {
    log('WARN', `send_message failed [${err.code || 'unknown'}]: ${err.message}`);
    // FIX #12: 错误 meta 带 code + retry_after_ms, 文本加 [CODE] 前缀
    const code = err.code || 'unknown';
    const codeTag = code === 'rate_limit' ? '[RATE LIMIT]' : code === 'not_found' ? '[NOT FOUND]' : code === 'validation' ? '[VALIDATION]' : '[ERROR]';
    return {
      content: [{ type: 'text', text: `send_message failed ${codeTag}: ${err.message}` }],
      isError: true,
      meta: { code, retry_after_ms: err.retry_after_ms || null, recipient: err.recipient || null },
    };
  }
  // 注: v0.3.0 修 message-bug fix #2 之后, 跨进程 send_message 不再因 "收件人本地不可见" 失败.
  //     isError 路径只覆盖 rate_limit / validation (见 storage-messages.js throw 的 code).
}

export default { tool: TOOL, handler };
