/**
 * join_scene MCP tool (v0.2.5 W3 M3.2 配套)
 *
 * 当前 agent 申请加入 scene (把自己加到 allowed_agents)
 */
import { log } from '../logger.js';
import { joinScene as joinSceneStore } from '../storage-scene-blocks.js';

const TOOL = {
  name: 'join_scene',
  description: `[WHAT] 当前 agent 加入 scene (把自己加到 allowed_agents, 之后可 read + add)
[WHEN] 收到别人发的"请 join 主题 X" / 主动想加入一个共享 scene / 跨 agent 协作
[INPUT] { scene_name: string 必填 }
[OUTPUT] { ok, scene_name, allowed_agents, note: 'joined'|'already in allowed_agents' }
[EXAMPLE] join_scene({ scene_name: 'team-shared' }) → 加入 team-shared
[DON'T] 当前 scene 必须是已 register 的; private scene 别人无法 join (创建者要显式调 join_scene 加对方)`,
  inputSchema: {
    type: 'object',
    properties: {
      scene_name: { type: 'string', description: 'Scene name to join' },
    },
    required: ['scene_name'],
  },
};

async function handler(args, ctx) {
  const start = Date.now();
  try {
    const r = joinSceneStore({ scene_name: args.scene_name, agent: ctx.config.USER_ID });
    return { content: [{ type: 'text', text: `Agent '${ctx.config.USER_ID}' ${r.note} scene '${r.scene_name}' (allowed_agents=[${r.allowed_agents.join(',')}])` }], isError: false, meta: { ...r, took_ms: Date.now() - start } };
  } catch (err) {
    log('WARN', `join_scene failed: ${err.message}`);
    return { content: [{ type: 'text', text: `join_scene failed: ${err.message}` }], isError: true };
  }
}

export default { tool: TOOL, handler };
