/**
 * 消息层存储 (v0.2.5 W2 M2 消息)
 *
 * 表结构:
 *   messages(id, user_from, user_to, content, created_at, read_by, msg_type)
 *   msg_type: 'private' | 'shared'
 *
 * C 方案双轨:
 *   私信: user_to = '<agent_name>' (e.g. 'trae-backend'), 走白名单校验
 *   广播: user_to = 'shared:<room>' (e.g. 'shared:announcements'), 走限速
 */
import { DatabaseSync } from 'node:sqlite';
import { log } from './logger.js';
import { SQLITE_PATH } from './config.js';
import { bridgeState, lookupUserIdByAgentName } from './storage.js';
// v0.3.0 message-bug fix (方案 D): 跨机消息同步 (通过 relay)
import { pushMessage as relayPush, pullMessages as relayPull, relayUnconfigured } from './relay-client.js';

const MAX_CONTENT = 4000;
const SHARED_RATE_LIMIT_PER_MIN = 30;

let db = null;
function getDb() {
  if (db) return db;
  if (!SQLITE_PATH) throw new Error('MEMORY_SQLITE_PATH not set');
  db = new DatabaseSync(SQLITE_PATH, { readOnly: false });
  return db;
}

/** 关闭 db (测试或 server.js 退出时调) */
export function closeMessagesDb() {
  if (db) { try { db.close(); } catch {} db = null; }
}

/** 启动时 init messages 表 */
export function initMessagesTable() {
  if (!SQLITE_PATH) {
    log('WARN', 'MEMORY_SQLITE_PATH not set, messages table init skipped');
    return;
  }
  const d = getDb();
  // 注意: CREATE TABLE + CREATE INDEX 必须分两步 — 旧 schema (无 client_msg_id 列) 时,
  // 整个 batch 会因 CREATE INDEX 引用不存在的列而失败 + 整批回滚, 后续 ALTER 也跑不到.
  // 修法: 先单独 CREATE TABLE (不引新列), 再单独 ALTER 加列, 最后再 CREATE INDEX (此时列已存在)
  d.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_msg_id TEXT,
      user_from TEXT NOT NULL,
      user_to TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL,
      read_by TEXT DEFAULT '[]',
      msg_type TEXT DEFAULT 'private'
    );
  `);
  // 老 schema 升级: 加 client_msg_id 列 (必须在 CREATE INDEX 之前, 否则索引引不存在的列会失败)
  try {
    d.exec(`ALTER TABLE messages ADD COLUMN client_msg_id TEXT`);
    log('INFO', 'migrated messages table: added client_msg_id column');
  } catch (e) {
    if (!/duplicate column/i.test(String(e.message))) {
      log('WARN', `messages migration check: ${e.message}`);
    }
  }
  // 现在 client_msg_id 列一定存在, 可以建索引
  d.exec(`
    CREATE INDEX IF NOT EXISTS idx_messages_to ON messages(user_to, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_messages_from ON messages(user_from, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_messages_shared ON messages(user_to) WHERE msg_type = 'shared';
    CREATE INDEX IF NOT EXISTS idx_messages_client_id ON messages(client_msg_id);
  `);
  log('INFO', `messages table initialized at ${SQLITE_PATH}`);
}

/**
 * 发送消息
 * @param {string} from - sender agent
 * @param {string} to - recipient (agent name OR 'shared:<room>')
 * @param {string} content - message body (≤4000)
 * @returns {{ok: true, id: number, type: 'private'|'shared'}}
 * @throws {Error & { code: 'validation'|'rate_limit'|'not_found' }} — FIX #12: 错误带 code 便于 tool handler / 客户端分类
 */
export function sendMessage({ from, to, content }) {
  // FIX #12: 错误统一带 code, 让 send_message tool / 客户端能区分 (rate_limit 可重试, validation 不可, not_found 需先让对方注册)
  if (!from || typeof from !== 'string') throw Object.assign(new Error('from required'), { code: 'validation' });
  if (!to || typeof to !== 'string') throw Object.assign(new Error('to required'), { code: 'validation' });
  if (content === undefined || content === null) throw Object.assign(new Error('content required'), { code: 'validation' });
  if (typeof content !== 'string') throw Object.assign(new Error('content must be string'), { code: 'validation' });
  if (content.length === 0) throw Object.assign(new Error('content empty'), { code: 'validation' });
  if (content.length > MAX_CONTENT) throw Object.assign(new Error(`content too long (${content.length} > ${MAX_CONTENT})`), { code: 'validation' });

  const isShared = to.startsWith('shared:');
  const msgType = isShared ? 'shared' : 'private';

  if (isShared) {
    // 限速: 同一 sender 1 分钟内最多 30 条广播
    const d = getDb();
    const recent = d.prepare(
      `SELECT COUNT(*) as n FROM messages WHERE user_from = ? AND msg_type = 'shared' AND created_at > datetime('now', '-1 minute')`
    ).get(from);
    if (recent.n >= SHARED_RATE_LIMIT_PER_MIN) {
      throw Object.assign(
        new Error(`shared broadcast rate limit exceeded (${SHARED_RATE_LIMIT_PER_MIN}/min, you sent ${recent.n})`),
        { code: 'rate_limit', retry_after_ms: 60_000 }
      );
    }
  } else {
    // 私信: 不再做硬性白名单校验 (v0.3.0 message-bug fix #2)
    //
    // 背景: 之前用 bridgeState.agents[AGENT_NAME] (错的, agents 是按 USER_ID 索引)
    //       修成 lookupUserIdByAgentName → USER_ID → bridgeState.agents 校验
    //       但 v0.3.0 改成 per-process state, 每个进程只知道自己一个 AGENT_NAME,
    //       跨进程发信永远 not_found. 白名单校验在跨进程场景下没意义 (本进程不可能
    //       知道对端进程的 agents 条目, 真实存在性由对端 read_messages 自己过滤).
    //
    // 新策略: best-effort 提示, 不阻断
    //   - 收件人 AGENT_NAME 在本进程 agent_names 里 (本进程已知) → 静默
    //   - 不在 → log WARN 提醒 "对端可能未启动" (实际仍然写入, 对端 read 时若不存在就读不到)
    //   - 这样跨进程私信能用, 错配 AGENT_NAME 也能发 (只是没人收, 不会炸)
    const knownHere = lookupUserIdByAgentName(to);
    if (!knownHere) {
      log('WARN', `send_message: recipient '${to}' not in local agent_names registry (跨进程场景正常; 写入 SQLite 即可, 对端 read_messages 会过滤)`);
    }
  }

  // v0.3.0 message-bug fix (方案 D): 生成 client_msg_id, 走 relay 跨机同步
  const clientMsgId = crypto.randomUUID();
  const createdAt = new Date().toISOString();

  const d = getDb();
  let r;
  try {
    r = d.prepare(
      `INSERT INTO messages (client_msg_id, user_from, user_to, content, created_at, msg_type) VALUES (?, ?, ?, ?, ?, ?)`
    ).run(clientMsgId, from, to, content, createdAt, msgType);
  } catch (e) {
    // UNIQUE 冲突: 同 client_msg_id 之前已写过 (极罕见 — crypto.randomUUID 撞库) → 重读
    if (String(e.message).includes('UNIQUE')) {
      const existing = d.prepare(`SELECT id, created_at FROM messages WHERE client_msg_id = ?`).get(clientMsgId);
      if (existing) {
        log('INFO', `message dedup (local) ${clientMsgId.slice(0, 8)}... id=${existing.id}`);
        return { ok: true, id: existing.id, type: msgType, deduped: true };
      }
    }
    throw e;
  }

  log('INFO', `message ${r.lastInsertRowid} sent (${msgType}) ${from} → ${to} (${content.length} chars, client_msg_id=${clientMsgId.slice(0, 8)}...)`);

  // 异步 push 到 relay (best-effort: 失败仅 log, 不阻断 send 流程)
  if (!relayUnconfigured()) {
    relayPush({
      user_from: from,
      user_to: to,
      content,
      msg_type: msgType,
      client_msg_id: clientMsgId,
      created_at: createdAt,
    }).then(r => {
      if (r.deduped) log('INFO', `message ${clientMsgId.slice(0, 8)}... deduped at relay`);
    }).catch(err => {
      // 不 throw — send 端已经 ok (本地写入), 跨机同步失败下次 catch-up 会补
      log('WARN', `relay push failed for msg ${clientMsgId.slice(0, 8)}...: ${err.message} (本地写入仍 ok, 下次 read_messages pull 会 catch-up)`);
    });
  }

  return { ok: true, id: r.lastInsertRowid, type: msgType, client_msg_id: clientMsgId };
}

/**
 * 读取消息 (v0.3.0 改为 async 以支持 relay 跨机同步)
 *
 * 流程:
 *   1. 如果 relay 配置了, 先从 relay 拉增量 (since=本地最新 created_at), 写本地 cache
 *   2. 然后从本地读, 返回 (relay 不可达时仍能用本地 cache, 仅会少新消息)
 *   3. 跨机场景: 每次 read_messages 自动 catch-up
 *
 * @param {string} user - 当前 agent (用于 type=private 过滤)
 * @param {string} type - 'private' | 'shared' | 'all' (默认 all)
 * @param {string} [from] - 过滤发送者
 * @param {string} [since] - ISO 时间戳, 只返之后
 * @param {number} [limit] - 最多多少条 (默认 20)
 * @returns {Promise<{ok: true, count, text, messages, source: 'local'|'relay+local'|'relay_failed'}>}
 */
export async function readMessages({ user, type = 'all', from = null, since = null, limit = 20 }) {
  if (!user) throw new Error('user required');
  // FIX #5: limit 上限校验 (防 DoS / 内存爆)
  if (limit < 1 || limit > 200) throw new Error(`limit out of range (1-200), got ${limit}`);

  // === 1. (可选) 从 relay 拉增量, 写本地 cache ===
  let source = 'local';
  if (!relayUnconfigured()) {
    try {
      // 拿本地 messages 表里最大的 created_at 作为 since (跨 user 跨 type)
      const lastTs = getDb().prepare(`SELECT MAX(created_at) as ts FROM messages`).get().ts;
      const sinceIso = lastTs || '1970-01-01T00:00:00.000Z';
      const pulled = await relayPull(sinceIso, 500);
      if (pulled.count > 0) {
        const d = getDb();
        const ins = d.prepare(
          `INSERT OR IGNORE INTO messages (client_msg_id, user_from, user_to, content, created_at, msg_type) VALUES (?, ?, ?, ?, ?, ?)`
        );
        for (const m of pulled.messages) {
          // relay 老版本可能没 client_msg_id, 兜底生成
          ins.run(m.client_msg_id || `relay-legacy-${m.id}-${m.created_at}`, m.user_from, m.user_to, m.content, m.created_at, m.msg_type);
        }
        log('INFO', `read_messages: pulled ${pulled.count} from relay (since ${sinceIso}), merged into local cache`);
        source = 'relay+local';
      }
    } catch (err) {
      // relay 不可达 → 用本地 cache, 标记 source
      log('WARN', `read_messages: relay pull failed: ${err.message} (using local cache, may miss new cross-machine messages)`);
      source = 'relay_failed';
    }
  }

  // === 2. 从本地读 ===
  const d = getDb();
  let sql = `SELECT id, user_from, user_to, content, created_at, msg_type FROM messages WHERE 1=1`;
  const params = [];

  if (type === 'private') {
    sql += ` AND user_to = ? AND msg_type = 'private'`;
    params.push(user);
  } else if (type === 'shared') {
    sql += ` AND user_to LIKE 'shared:%' AND msg_type = 'shared'`;
  } else {
    sql += ` AND ((user_to = ? AND msg_type = 'private') OR msg_type = 'shared')`;
    params.push(user);
  }

  if (from) {
    sql += ` AND user_from = ?`;
    params.push(from);
  }
  if (since) {
    sql += ` AND created_at > ?`;
    params.push(since);
  }
  sql += ` ORDER BY created_at DESC LIMIT ?`;
  params.push(limit);

  const rows = d.prepare(sql).all(...params);

  if (rows.length === 0) {
    return { ok: true, count: 0, text: 'No messages.', messages: [], source };
  }

  const lines = rows.map(r => {
    const label = r.msg_type === 'shared' ? `[shared/${r.user_to}]` : `[private from ${r.user_from}]`;
    return `- ${r.created_at} ${label}: ${r.content}`;
  });
  const text = `Found ${rows.length} message(s):\n\n` + lines.join('\n');
  return { ok: true, count: rows.length, text, messages: rows, source };
}
