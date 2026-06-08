/**
 * register_scene MCP tool (v0.2.5 W3 M3.2 配套)
 *
 * 显式创建 scene (allowed_agents 默认 = [owner], 单人私有)
 *
 * FIX #11: 之前 allowed_agents 参数被静默忽略, 现已实现。
 *          创建者 (owner) 会自动加入白名单, 即便调用方没传。
 */
import { log } from '../logger.js';
import { registerScene as registerSceneStore } from '../storage-scene-blocks.js';

const TOOL = {
  name: 'register_scene',
  description: `[WHAT] 显式注册一个 scene_block (主题聚类容器), allowed_agents 默认 = [caller] (单人私有)
[WHEN] 启动新项目 / 新主题前手动建一个 scene, 之后 add_to_scene 把相关记忆/消息归到这里
[INPUT] { name: string 必填 (≤64 chars, e.g. 'sirius-v1'), description?: string (≤4000), allowed_agents?: string[] (默认 [owner]) }
[OUTPUT] { ok, id, scene_name, allowed_agents }
[EXAMPLE] register_scene({ name: 'sirius-v1', description: 'Sirius 前端 v1.0 联调' }) → 单人私有 scene
[EXAMPLE] register_scene({ name: 'team-shared', description: '团队共享', allowed_agents: ['hermes', 'trae', 'opencode'] }) → 多人共享
[DON'T] 不要重复注册 (UNIQUE 约束); 不要把 name 当 description (name ≤64 chars)`,
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Scene name (≤64 chars, e.g. "sirius-v1")' },
      description: { type: 'string', description: 'Scene description (≤4000 chars)' },
      allowed_agents: { type: 'array', items: { type: 'string' }, description: 'Allowed agents (default = [owner]). Owner is always added automatically.' },
    },
    required: ['name'],
  },
};

async function handler(args, ctx) {
  const start = Date.now();
  try {
    const owner = ctx.config.USER_ID;
    // FIX #11: 透传 allowed_agents (去重 + owner 兜底由 storage-scene-blocks 处理)
    const r = registerSceneStore({
      name: args.name,
      description: args.description || '',
      owner,
      allowed_agents: Array.isArray(args.allowed_agents) ? args.allowed_agents : null,
    });
    return { content: [{ type: 'text', text: `Scene '${r.scene_name}' registered (id=${r.id}, allowed_agents=[${r.allowed_agents.join(',')}])` }], isError: false, meta: { ...r, took_ms: Date.now() - start } };
  } catch (err) {
    log('WARN', `register_scene failed: ${err.message}`);
    return { content: [{ type: 'text', text: `register_scene failed: ${err.message}` }], isError: true };
  }
}

export default { tool: TOOL, handler };
