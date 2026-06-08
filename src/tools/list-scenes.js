/**
 * list_scenes MCP tool (v0.2.5 W3 M3.2 配套)
 *
 * 列出当前 agent 可访问的所有 scene (json_each 高效过滤)
 */
import { log } from '../logger.js';
import { listScenes as listScenesStore } from '../storage-scene-blocks.js';

const TOOL = {
  name: 'list_scenes',
  description: `[WHAT] 列出当前 agent 可访问的所有 scene (allowed_agents 包含 caller)
[WHEN] 想知道"我有哪些 scene" / 启动时盘点所有主题
[INPUT] { limit?: number (默认 20, max 200) }
[OUTPUT] { count, text: "Found N scene(s) accessible by 'X':\n\n- name (ts, by owner, agents: [...]): desc", scenes: [...] }
[EXAMPLE] list_scenes() → 当前 agent 所有 scene
[EXAMPLE] list_scenes({ limit: 5 }) → 最近 5 个
[DON'T] 不会返别人私有的 scene (json_each 过滤)`,
  inputSchema: {
    type: 'object',
    properties: {
      limit: { type: 'number', description: 'Max scenes to return (default 20, max 200)' },
    },
  },
};

async function handler(args, ctx) {
  const start = Date.now();
  try {
    const r = listScenesStore({ user: ctx.config.USER_ID, limit: args.limit || 20 });
    log('INFO', `list_scenes user=${ctx.config.USER_ID} → ${r.count} scenes in ${Date.now() - start}ms`);
    return { content: [{ type: 'text', text: r.text }], isError: false, meta: { count: r.count, took_ms: Date.now() - start } };
  } catch (err) {
    log('WARN', `list_scenes failed: ${err.message}`);
    return { content: [{ type: 'text', text: `list_scenes failed: ${err.message}` }], isError: true };
  }
}

export default { tool: TOOL, handler };
