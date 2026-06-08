/**
 * add_to_scene MCP tool (v0.2.5 W3 M3.2 配套)
 *
 * 加 item 到 scene (caller 必须在 allowed_agents, 否则报越权)
 */
import { log } from '../logger.js';
import { addToScene as addToSceneStore } from '../storage-scene-blocks.js';

const TOOL = {
  name: 'add_to_scene',
  description: `[WHAT] 加一条 item (记忆/消息/便签) 到 scene_block
[WHEN] capture_turn / send_message 之后, 想把这条归到某个主题 scene; 或手动写笔记归档
[INPUT] { scene_name: string 必填, item_type: 'memory_ref'|'message_ref'|'note' 必填, ref_id?: string, content_snapshot: string 必填 (≤4000), metadata?: object }
[OUTPUT] { ok, id, scene_name, item_type }
[EXAMPLE] add_to_scene({ scene_name: 'sirius-v1', item_type: 'memory_ref', ref_id: 'm-123', content_snapshot: 'OCLI-22 根因 = v9 run_id 未定义' })
[EXAMPLE] add_to_scene({ scene_name: 'sirius-v1', item_type: 'note', content_snapshot: '今天 v1.0 联调完成, 发现 9 个 bug' })
[DON'T] caller 不在 allowed_agents 会抛越权错 (private scene 保护); content_snapshot 不能空 / >4000`,
  inputSchema: {
    type: 'object',
    properties: {
      scene_name: { type: 'string', description: 'Target scene name' },
      item_type: { type: 'string', enum: ['memory_ref', 'message_ref', 'note'], description: 'Item type' },
      ref_id: { type: 'string', description: 'Reference ID (memory hash, message id, etc.)' },
      content_snapshot: { type: 'string', description: 'Content snapshot (≤4000 chars)' },
      metadata: { type: 'object', description: 'Optional metadata (JSON-serializable)' },
    },
    required: ['scene_name', 'item_type', 'content_snapshot'],
  },
};

async function handler(args, ctx) {
  const start = Date.now();
  try {
    const r = addToSceneStore({
      scene_name: args.scene_name,
      item_type: args.item_type,
      ref_id: args.ref_id || null,
      content_snapshot: args.content_snapshot,
      metadata: args.metadata || {},
      owner: ctx.config.USER_ID,
    });
    return { content: [{ type: 'text', text: `Added item ${r.id} (${r.item_type}) to scene '${r.scene_name}'` }], isError: false, meta: { ...r, took_ms: Date.now() - start } };
  } catch (err) {
    log('WARN', `add_to_scene failed: ${err.message}`);
    return { content: [{ type: 'text', text: `add_to_scene failed: ${err.message}` }], isError: true };
  }
}

export default { tool: TOOL, handler };
