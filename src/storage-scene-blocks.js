/**
 * 场景块存储 (v0.2.5 W3 M3.1-3.3)
 *
 * 2 张表:
 *   scene_blocks(id, scene_name UNIQUE, description, allowed_agents JSON, created_by, created_at, updated_at)
 *   scene_block_items(id, scene_id FK, item_type, ref_id, content_snapshot, metadata JSON, created_by, created_at)
 *
 * 安全边界: allowed_agents 白名单 (json_each 参数化过滤) 防止跨 agent 越权
 */
import { DatabaseSync } from 'node:sqlite';
import { log } from './logger.js';
import { SQLITE_PATH } from './config.js';
import { bridgeState, lookupUserIdByAgentName, lookupAgentNameByUserId } from './storage.js';

const MAX_NAME = 64;
const MAX_CONTENT = 4000;
const SCENE_RATE_LIMIT_PER_MIN = 30;

let db = null;
function getDb() {
  if (db) return db;
  if (!SQLITE_PATH) throw new Error('MEMORY_SQLITE_PATH not set');
  db = new DatabaseSync(SQLITE_PATH, { readOnly: false });
  return db;
}

export function closeSceneDb() {
  if (db) { try { db.close(); } catch {} db = null; }
}

export function initSceneBlocksTable() {
  if (!SQLITE_PATH) {
    log('WARN', 'MEMORY_SQLITE_PATH not set, scene_blocks init skipped');
    return;
  }
  const d = getDb();
  d.exec(`
    CREATE TABLE IF NOT EXISTS scene_blocks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scene_name TEXT NOT NULL UNIQUE,
      description TEXT,
      allowed_agents TEXT NOT NULL DEFAULT '[]',
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_scene_blocks_name ON scene_blocks(scene_name);
    CREATE INDEX IF NOT EXISTS idx_scene_blocks_created_at ON scene_blocks(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_scene_blocks_agents ON scene_blocks(allowed_agents);

    CREATE TABLE IF NOT EXISTS scene_block_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scene_id INTEGER NOT NULL,
      item_type TEXT NOT NULL,
      ref_id TEXT,
      content_snapshot TEXT NOT NULL,
      metadata TEXT DEFAULT '{}',
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (scene_id) REFERENCES scene_blocks(id)
    );
    CREATE INDEX IF NOT EXISTS idx_scene_block_items_scene ON scene_block_items(scene_id, created_at DESC);
  `);
  log('INFO', `scene_blocks tables initialized at ${SQLITE_PATH}`);
}

/**
 * v0.3.0 修复: scene 操作统一用 AGENT_NAME namespace
 *
 * 背景: 之前 allowed_agents 存的是 AGENT_NAME 字符串 (e.g. 'alice'),
 *       但 tool handler 调 add_to_scene / search_scene_blocks 时传 ctx.config.USER_ID (e.g. 'usr_abc'),
 *       导致 user/owner 校验永远失败.
 *
 * 修法: helper 接受任意 identifier (USER_ID 或 AGENT_NAME), 优先按 USER_ID 反查成 AGENT_NAME,
 *       反查不到则原样返回 (当作 AGENT_NAME 用). 这样不论 caller 传啥, 都能正确匹配.
 *
 * 注意: 这只解决"本进程能看到的" agent 识别问题. 跨进程的 agent 仍然需要共享 agent_names
 *       或显式 sync — 见 storage.js registerSessionByName 文档.
 */
function _resolveAgentName(identifier) {
  if (!identifier || typeof identifier !== 'string') return identifier;
  // 反向: identifier 可能是 USER_ID, 反查成 AGENT_NAME
  const nameByUid = lookupAgentNameByUserId(identifier);
  if (nameByUid) return nameByUid;
  // 已是 AGENT_NAME 形式 (or 没找到映射) — 原样返
  return identifier;
}

/** 注册新 scene
 * @param {string} name - scene name (≤64 chars, UNIQUE)
 * @param {string} [description] - description (≤4000 chars)
 * @param {string} owner - 创建者 agent (必在 allowed_agents)
 * @param {string[]} [allowed_agents] - 白名单 (FIX #11: 之前 schema 声明但被忽略, 现已实现)
 *                                        默认 = [owner]; 非空数组; 重复 / 非 string 会被去重 + 过滤
 * @returns {{ok:true, id, scene_name, allowed_agents}}
 */
export function registerScene({ name, description = '', owner, allowed_agents = null }) {
  if (!name || typeof name !== 'string') throw new Error('name required');
  if (name.length > MAX_NAME) throw new Error(`name too long (${name.length} > ${MAX_NAME})`);
  if (typeof description !== 'string') throw new Error('description must be string');
  if (description.length > MAX_CONTENT) throw new Error(`description too long (${description.length} > ${MAX_CONTENT})`);
  if (!owner || typeof owner !== 'string') throw new Error('owner required');

  // FIX #1: owner / allowed_agents 统一存为 AGENT_NAME (避免与 USER_ID 混存导致查询失败)
  const ownerName = _resolveAgentName(owner);

  // FIX #11: 解析 allowed_agents (默认 [owner], 去重 + 过滤非 string, 保证 owner 在内)
  let agents;
  if (Array.isArray(allowed_agents) && allowed_agents.length > 0) {
    // 同样 resolve 每个元素为 AGENT_NAME
    agents = [...new Set(allowed_agents
      .filter(a => typeof a === 'string' && a.length > 0)
      .map(a => _resolveAgentName(a)))];
    if (agents.length === 0) throw new Error('allowed_agents must contain at least one non-empty string');
    if (!agents.includes(ownerName)) agents.push(ownerName);
  } else {
    agents = [ownerName];
  }

  // 限速 (按 ownerName 计, 跟之前语义一致)
  const d = getDb();
  const recent = d.prepare(
    `SELECT COUNT(*) as n FROM scene_blocks WHERE created_by = ? AND created_at > datetime('now', '-1 minute')`
  ).get(ownerName);
  if (recent.n >= SCENE_RATE_LIMIT_PER_MIN) {
    throw new Error(`scene register rate limit exceeded (${SCENE_RATE_LIMIT_PER_MIN}/min, you sent ${recent.n})`);
  }

  const now = new Date().toISOString();
  try {
    const r = d.prepare(
      `INSERT INTO scene_blocks (scene_name, description, allowed_agents, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`
    ).run(name, description, JSON.stringify(agents), ownerName, now, now);
    log('INFO', `scene ${r.lastInsertRowid} registered: ${name} by ${ownerName} (allowed_agents=[${agents.join(',')}])`);
    return { ok: true, id: r.lastInsertRowid, scene_name: name, allowed_agents: agents };
  } catch (e) {
    if (e.message.includes('UNIQUE')) throw new Error(`scene already exists: ${name}`);
    throw e;
  }
}

/** 当前 agent 加入 scene (把自己加进 allowed_agents) */
export function joinScene({ scene_name, agent }) {
  if (!scene_name || typeof scene_name !== 'string') throw new Error('scene_name required');
  if (!agent || typeof agent !== 'string') throw new Error('agent required');
  // FIX #1: agent 可能是 USER_ID — 统一存为 AGENT_NAME
  const agentName = _resolveAgentName(agent);
  const d = getDb();
  const row = d.prepare(`SELECT id, allowed_agents FROM scene_blocks WHERE scene_name = ?`).get(scene_name);
  if (!row) throw new Error(`scene not found: ${scene_name}`);
  const allowed = JSON.parse(row.allowed_agents);
  if (allowed.includes(agentName)) {
    return { ok: true, scene_name, allowed_agents: allowed, note: 'already in allowed_agents' };
  }
  allowed.push(agentName);
  const now = new Date().toISOString();
  d.prepare(`UPDATE scene_blocks SET allowed_agents = ?, updated_at = ? WHERE id = ?`)
    .run(JSON.stringify(allowed), now, row.id);
  log('INFO', `agent ${agentName} joined scene ${scene_name}`);
  return { ok: true, scene_name, allowed_agents: allowed, note: 'joined' };
}

/** 加 item 到 scene (owner 必须在 allowed_agents) */
export function addToScene({ scene_name, ref_id = null, item_type, content_snapshot, metadata = {}, owner }) {
  if (!scene_name || typeof scene_name !== 'string') throw new Error('scene_name required');
  if (!item_type || typeof item_type !== 'string') throw new Error('item_type required');
  if (content_snapshot === undefined || content_snapshot === null) throw new Error('content_snapshot required');
  if (typeof content_snapshot !== 'string') throw new Error('content_snapshot must be string');
  if (content_snapshot.length === 0) throw new Error('content_snapshot empty');
  if (content_snapshot.length > MAX_CONTENT) throw new Error(`content_snapshot too long (${content_snapshot.length} > ${MAX_CONTENT})`);
  if (!owner || typeof owner !== 'string') throw new Error('owner required');

  // FIX #1: owner 可能是 USER_ID 或 AGENT_NAME — 统一解析为 AGENT_NAME
  const ownerName = _resolveAgentName(owner);

  const d = getDb();
  const row = d.prepare(`SELECT id, allowed_agents FROM scene_blocks WHERE scene_name = ?`).get(scene_name);
  if (!row) throw new Error(`scene not found: ${scene_name}`);
  const allowed = JSON.parse(row.allowed_agents);
  if (!allowed.includes(ownerName)) {
    throw new Error(`not allowed: '${ownerName}' not in scene '${scene_name}' allowed_agents=[${allowed.join(',')}]`);
  }

  const r = d.prepare(
    `INSERT INTO scene_block_items (scene_id, item_type, ref_id, content_snapshot, metadata, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(row.id, item_type, ref_id, content_snapshot, JSON.stringify(metadata), ownerName, new Date().toISOString());
  return { ok: true, id: r.lastInsertRowid, scene_name, item_type };
}

/** 召回整块 scene (带 allowed_agents 校验, 越权返 'not accessible') */
export function searchSceneBlocks({ scene_name, user, limit = 20 }) {
  if (!scene_name || typeof scene_name !== 'string') throw new Error('scene_name required');
  if (!user || typeof user !== 'string') throw new Error('user required');
  if (limit < 1 || limit > 200) throw new Error(`limit out of range (1-200)`);

  // FIX #1: user 可能是 USER_ID 或 AGENT_NAME — 统一解析
  const userName = _resolveAgentName(user);

  const d = getDb();
  const row = d.prepare(`SELECT id, description, allowed_agents FROM scene_blocks WHERE scene_name = ?`).get(scene_name);
  if (!row) {
    return { ok: true, count: 0, text: `Scene '${scene_name}' not found.`, items: [] };
  }
  const allowed = JSON.parse(row.allowed_agents);
  if (!allowed.includes(userName)) {
    log('WARN', `agent ${userName} tried to access scene ${scene_name} (allowed: ${allowed.join(',')})`);
    return { ok: true, count: 0, text: `Scene '${scene_name}' not accessible by '${userName}' (privacy).`, items: [] };
  }
  const items = d.prepare(
    `SELECT id, item_type, ref_id, content_snapshot, created_by, created_at FROM scene_block_items WHERE scene_id = ? ORDER BY created_at DESC LIMIT ?`
  ).all(row.id, limit);

  if (items.length === 0) {
    return { ok: true, count: 0, text: `Scene '${scene_name}' is empty.`, items: [] };
  }
  const lines = items.map(i => {
    const ref = i.ref_id ? ` [${i.item_type}:${i.ref_id}]` : ` [${i.item_type}]`;
    return `- ${i.created_at}${ref} (by ${i.created_by}): ${i.content_snapshot}`;
  });
  const text = `Scene '${scene_name}' (${items.length} item(s)):\n\n` + lines.join('\n');
  return { ok: true, count: items.length, text, items };
}

/** 列出当前 user 可访问的所有 scene (json_each 高效过滤) */
export function listScenes({ user, limit = 20 }) {
  if (!user || typeof user !== 'string') throw new Error('user required');
  if (limit < 1 || limit > 200) throw new Error(`limit out of range (1-200)`);
  // FIX #1: user 可能是 USER_ID — 统一解析为 AGENT_NAME
  const userName = _resolveAgentName(user);

  const d = getDb();
  // 用 json_each 反向查: where allowed_agents JSON 数组包含 user
  // SQLite 3.38+ 支持 json_each; 兼容老版本: 在 JS 端过滤
  let visible;
  try {
    visible = d.prepare(
      `SELECT sb.id, sb.scene_name, sb.description, sb.allowed_agents, sb.created_by, sb.created_at, sb.updated_at
       FROM scene_blocks sb, json_each(sb.allowed_agents) je
       WHERE je.value = ?
       ORDER BY sb.updated_at DESC
       LIMIT ?`
    ).all(userName, limit);
  } catch (e) {
    // 兼容路径: 全表扫 + JS 过滤
    const all = d.prepare(
      `SELECT id, scene_name, description, allowed_agents, created_by, created_at, updated_at FROM scene_blocks ORDER BY updated_at DESC LIMIT ?`
    ).all(limit * 5);
    visible = all.filter(r => { try { return JSON.parse(r.allowed_agents).includes(userName); } catch { return false; } }).slice(0, limit);
  }
  if (visible.length === 0) return { ok: true, count: 0, text: 'No scenes accessible.', scenes: [] };
  const lines = visible.map(s => {
    const agents = JSON.parse(s.allowed_agents);
    return `- ${s.scene_name} (${s.created_at}, by ${s.created_by}, agents: [${agents.join(',')}]): ${s.description || '(no desc)'}`;
  });
  return { ok: true, count: visible.length, text: `Found ${visible.length} scene(s) accessible by '${user}':\n\n` + lines.join('\n'), scenes: visible };
}
