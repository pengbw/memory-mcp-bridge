/**
 * 工具注册中心
 * v0.2.5 模块化重构
 *
 * v0.2.5 W1: 6 个现有工具 (search / recall / capture / end / health)
 * v0.2.5 W2: + send_message + read_messages (M2)
 * v0.2.5 W3: + search_scene_blocks (M3)
 */
import searchMemories from './search-memories.js';
import searchConversations from './search-conversations.js';
import recallContext from './recall-context.js';
import captureTurn from './capture-turn.js';
import endSession from './end-session.js';
import memoryHealth from './memory-health.js';
// W2 消息层 (C 方案双轨: 私信白名单 + 广播)
import sendMessage from './send-message.js';
import readMessages from './read-messages.js';
// W3 场景块 (L2 主题聚类, allowed_agents 白名单)
import searchSceneBlocks from './search-scene-blocks.js';
import registerScene from './register-scene.js';
import addToScene from './add-to-scene.js';
import joinSceneTool from './join-scene.js';
import listScenes from './list-scenes.js';

const allTools = [searchMemories, searchConversations, recallContext, captureTurn, endSession, memoryHealth, sendMessage, readMessages, searchSceneBlocks, registerScene, addToScene, joinSceneTool, listScenes];

export const toolDefinitions = allTools.map(t => t.tool);

export const toolHandlers = Object.fromEntries(allTools.map(t => [t.tool.name, t.handler]));

export const toolCount = allTools.length;
