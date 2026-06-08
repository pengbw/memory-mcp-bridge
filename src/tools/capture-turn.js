/**
 * capture_turn MCP 工具
 * v0.2.5 模块化重构 + description 重写
 *
 * 用途: 写一轮对话 (user+assistant) 到记忆库 L0 conversation 层
 * 底层: gateway /capture + L1 实时增量 backfill
 * v0.2.5.1: 适配 TencentDB-Agent-Memory v0.3.6 server — 路径 /conversations → /capture, body 改 user_content/assistant_content/session_key schema
 */
import { log } from '../logger.js';
import { recordRef } from '../result-ref.js';

const TOOL = {
  name: 'capture_turn',
  description: `[WHAT] 把一轮对话（用户问 + 助手答）写进本 Agent 命名空间的记忆库（L0 conversation 层）。**同时实时 L1 backfill**——这条新加进白名单，下次 recall 就能搜到。**M4** 同步写 result_ref 反查表——搜到这条记忆时能反查回原始 conv_id + session_key。
[WHEN] 每次**完整回答完**the user一个回合（多轮工具调用收尾）后调一次。**不要在每条中间步骤都调**（噪声）。**不要对工具调用结果调**（工具结果不入记忆）。
[INPUT] {
  user: 'string (必填) — 用户本轮的输入原话（保留技术关键词, 截断 ≤ 4000 字）',
  assistant: 'string (必填) — 助手本轮的最终回答（去掉工具调用 JSON, 截断 ≤ 4000 字）',
  session_id: 'string (可选) — 当前 session 标识, 默认 = 上下文 session_key'
}
[OUTPUT] {
  content: [{ type: 'text', text: 'Captured turn in namespace=<uid> session=<sid>, +1 conversation, +N hashes, +M refs' }],
  isError: false,
  meta: { conversationId: 'c-...', sessionKey: '...', backfillAdded: N, refsAdded: M }
}
[EXAMPLE] capture_turn({ user: 'wechat 发布怎么用？', assistant: '目前订阅号 API 受限, 推荐手动粘贴...', session_id: 'mcp' })
[DON'T] 不要捕工具调用 trace / JSON / stack trace 入记忆（噪声）。`,
  inputSchema: {
    type: 'object',
    properties: {
      user: { type: 'string', description: '用户原话（≤ 4000 字）' },
      assistant: { type: 'string', description: '助手最终回答（≤ 4000 字）' },
      session_id: { type: 'string', description: 'session 标识' },
    },
    required: ['user', 'assistant'],
  },
};

async function handler(args, ctx) {
  const { user, assistant, session_id } = args;
  if (!user || !assistant) {
    return { content: [{ type: 'text', text: 'capture_turn: user and assistant are required' }], isError: true };
  }
  const sessionId = session_id || ctx.currentSession || 'mcp';
  // v0.3.0: 仍用 USER_ID 命名 (v0.2.5 兼容, batch1/batch2 测试期望 USER_ID)
  //         AGENT_NAME 用于业务层 (消息/场景), USER_ID 用于技术层 (L1/storage)
  const sessionKey = `${ctx.config.USER_ID}:${sessionId}`;
  const start = Date.now();

  // 1) 写 L0 conversation (v0.2.5.1: 适配 v0.3.6 server /capture schema)
  const res = await ctx.gateway(`/capture`, {
    method: 'POST',
    body: JSON.stringify({
      user_content: user.slice(0, 4000),
      assistant_content: assistant.slice(0, 4000),
      session_key: sessionKey,
      session_id: sessionId,
      messages: [
        { role: 'user', content: user.slice(0, 4000) },
        { role: 'assistant', content: assistant.slice(0, 4000) },
      ],
    }),
  });
  // v0.2.5.1: mock-gateway 返 res.id, v0.3.6 server 真实环境不返 id, fallback 到 c-${ts}
  const conversationId = res?.id || res?.conversation_id || `c-${Date.now()}`;

  // 2) 注册 session_key + 实时 L1 全量 backfill
  // v0.2.5 修: 改为 full=true — capture 每次都全量扫本 namespace 避免漏新加 records
  // v0.3.0: 仍用 USER_ID 当 agent namespace key (与 v0.2.5 + batch1/batch2 测试一致)
  ctx.registerSession(ctx.config.USER_ID, sessionKey);
  // AGENT_NAME → USER_ID 映射在 loadState 启动时已建, 这里不必重复 (registerSessionByName 幂等, 保留也安全)
  const bf = await ctx.runBackfill(ctx.config.USER_ID, { sessionKey, full: true });

  // 3) M4: 写 result_ref 反查 (user/assistant 各一条) — recall 时能跳回原 conv
  // 容错: recordRef 内部 log WARN 不抛错, 不会影响 capture 主流程
  const refUser = recordRef(ctx.config.USER_ID, user.slice(0, 4000), conversationId, sessionKey);
  const refAssistant = recordRef(ctx.config.USER_ID, assistant.slice(0, 4000), conversationId, sessionKey);
  const refCount = (refUser.ok ? 1 : 0) + (refAssistant.ok ? 1 : 0);

  log('INFO', `capture_turn user=${ctx.config.USER_ID} session=${sessionId} → conv=${conversationId}, backfill +${bf?.count || 0} hashes, refs +${refCount} in ${Date.now() - start}ms`);
  return {
    content: [{ type: 'text', text: `Captured turn in namespace=${ctx.config.USER_ID} session=${sessionId}, conv=${conversationId}, +${bf?.count || 0} new hashes, +${refCount} refs` }],
    isError: false,
    meta: { conversationId, sessionKey, backfillAdded: bf?.count || 0, refsAdded: refCount },
  };
}

export default { tool: TOOL, handler };
