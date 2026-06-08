/**
 * search_scene_blocks MCP tool (v0.2.5 W3 M3.1)
 *
 * 召回整块 scene (L2 主题聚类, 不按关键词), 带 allowed_agents 白名单
 */
import { log } from '../logger.js';
import { searchSceneBlocks as searchSceneBlocksStore } from '../storage-scene-blocks.js';

const TOOL = {
  name: 'search_scene_blocks',
  description: `[WHAT] 召回整块 scene_block (L2 主题聚类层, 不按关键词, 直接返 scene 全部 items)
[WHEN] the user提到"这个项目" "之前那个事" "sirius 整体" 等主题级提问, 一次性捞出整块记忆
[INPUT] { scene_name: string 必填 (e.g. 'sirius-v1', 'wisdom-factory'), limit?: number (默认 20, max 200) }
[OUTPUT] { count, text: "Scene 'X' (N item(s)):\n\n- ts [type:ref] (by owner): content", items: [...] }
[EXAMPLE] search_scene_blocks({ scene_name: 'sirius-v1' }) → 整个 Sirius 项目所有 item 按时间倒序
[EXAMPLE] search_scene_blocks({ scene_name: 'wisdom-factory', limit: 5 }) → 最近 5 条智慧工厂相关
[DON'T] 不要按关键词搜 (用 search_memories); 不要查别人 scene (allowed_agents 越权返 'not accessible')`,
  inputSchema: {
    type: 'object',
    properties: {
      scene_name: { type: 'string', description: 'Scene name (e.g. "sirius-v1", "wisdom-factory")' },
      limit: { type: 'number', description: 'Max items to return (default 20, max 200)' },
    },
    required: ['scene_name'],
  },
};

async function handler(args, ctx) {
  const start = Date.now();
  try {
    const r = searchSceneBlocksStore({
      scene_name: args.scene_name,
      user: ctx.config.USER_ID,
      limit: args.limit || 20,
    });
    log('INFO', `search_scene_blocks user=${ctx.config.USER_ID} scene=${args.scene_name} → ${r.count} items in ${Date.now() - start}ms`);
    return { content: [{ type: 'text', text: r.text }], isError: false, meta: { count: r.count, took_ms: Date.now() - start } };
  } catch (err) {
    log('WARN', `search_scene_blocks failed: ${err.message}`);
    return { content: [{ type: 'text', text: `search_scene_blocks failed: ${err.message}` }], isError: true };
  }
}

export default { tool: TOOL, handler };
