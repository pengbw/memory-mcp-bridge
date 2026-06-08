#!/usr/bin/env node
/**
 * memory-bridge-v0.3.0 messaging relay server (方案 D)
 *
 * 目的: 让两台电脑的 bridge 通过这个 relay 共享 send_message / read_messages.
 *      gateway v0.3.6 没有 messaging endpoint, 所以我们自己起一个轻量服务.
 *
 * 架构:
 *   - Node.js 原生 http + node:sqlite (跟 bridge 同样的依赖栈, 零额外依赖)
 *   - Bearer token 鉴权 (跟 gateway v0.3.6 一致风格, 复用 constant-time 比对)
 *   - 消息 schema 跟 bridge storage-messages.js 对齐: messages(id, user_from, user_to, content, created_at, read_by, msg_type)
 *   - 增量同步用 since=<iso-ts> 拉取 client_msg_id > since 的新消息
 *   - 用 client_msg_id 做幂等 (双写 / 重试不会产生重复行)
 *
 * 端口: 8421 (避开 gateway 8420)
 * 路径: /messages, /messages?since=, /health
 *
 * 启动:
 *   node scripts/relay-server.js
 *   MEMORY_RELAY_PORT=8421 MEMORY_RELAY_TOKEN=xxx node scripts/relay-server.js
 *
 * 数据:
 *   默认 <cwd>/data/relay.sqlite (跟 bridge 同结构)
 */
import http from 'node:http';
import { URL } from 'node:url';
import { timingSafeEqual, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import fs from 'node:fs';

const PORT = parseInt(process.env.MEMORY_RELAY_PORT || '8421', 10);
const HOST = process.env.MEMORY_RELAY_HOST || '0.0.0.0';
const TOKEN = process.env.MEMORY_RELAY_TOKEN || '';
const DB_PATH = process.env.MEMORY_RELAY_DB || path.join(process.cwd(), 'data', 'relay.sqlite');
const MAX_CONTENT = 4000;

const TAG = '[memory-relay]';
function log(level, ...args) {
  process.stderr.write(`[${new Date().toISOString()}] [${level}] ${TAG} ${args.join(' ')}\n`);
}

// === DB init ===
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec(`
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_msg_id TEXT NOT NULL UNIQUE,
    user_from TEXT NOT NULL,
    user_to TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL,
    msg_type TEXT NOT NULL DEFAULT 'private'
  );
  CREATE INDEX IF NOT EXISTS idx_messages_to ON messages(user_to, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_messages_from ON messages(user_from, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_messages_shared ON messages(user_to) WHERE msg_type = 'shared';
`);

// === Auth ===
function safeEqual(a, b) {
  const ab = Buffer.from(a, 'utf-8');
  const bb = Buffer.from(b, 'utf-8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}
function checkAuth(req, res) {
  if (!TOKEN) {
    log('WARN', 'MEMORY_RELAY_TOKEN is NOT set — all routes are OPEN. Set token before exposing beyond loopback.');
    return true;
  }
  const header = req.headers['authorization'];
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized: missing Bearer token' }));
    return false;
  }
  const provided = header.slice('Bearer '.length).trim();
  if (!provided || !safeEqual(provided, TOKEN)) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized: invalid token' }));
    return false;
  }
  return true;
}

// === Body parser ===
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}')); }
      catch (e) { reject(new Error('Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, body) {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(json),
  });
  res.end(json);
}

// === Handlers ===

/**
 * POST /messages
 * Body: { client_msg_id, user_from, user_to, content, msg_type?, created_at? }
 *  - client_msg_id: client-generated UUID, 用于幂等
 *  - 已存在同 client_msg_id → 返回原记录 (200), 不重复写
 *  - msg_type: 'private' | 'shared', 默认 'private'
 *  - user_to 以 'shared:' 开头 → msg_type 自动 = 'shared'
 * Returns: { id, client_msg_id, deduped: bool, created_at }
 */
async function handlePostMessage(req, res) {
  const body = await readJsonBody(req);
  const { client_msg_id, user_from, user_to, content } = body;
  const msg_type = body.msg_type || (user_to && user_to.startsWith('shared:') ? 'shared' : 'private');

  if (!client_msg_id || typeof client_msg_id !== 'string') {
    sendJson(res, 400, { error: 'client_msg_id required (string)' });
    return;
  }
  if (!user_from || typeof user_from !== 'string') {
    sendJson(res, 400, { error: 'user_from required (string)' });
    return;
  }
  if (!user_to || typeof user_to !== 'string') {
    sendJson(res, 400, { error: 'user_to required (string)' });
    return;
  }
  if (!content || typeof content !== 'string') {
    sendJson(res, 400, { error: 'content required (string)' });
    return;
  }
  if (content.length === 0) {
    sendJson(res, 400, { error: 'content empty' });
    return;
  }
  if (content.length > MAX_CONTENT) {
    sendJson(res, 400, { error: `content too long (${content.length} > ${MAX_CONTENT})` });
    return;
  }
  if (!['private', 'shared'].includes(msg_type)) {
    sendJson(res, 400, { error: `msg_type must be 'private' or 'shared', got '${msg_type}'` });
    return;
  }

  // 幂等: 查已存在
  const existing = db.prepare(`SELECT id, created_at FROM messages WHERE client_msg_id = ?`).get(client_msg_id);
  if (existing) {
    sendJson(res, 200, { id: existing.id, client_msg_id, deduped: true, created_at: existing.created_at });
    return;
  }

  const created_at = body.created_at || new Date().toISOString();
  try {
    const r = db.prepare(
      `INSERT INTO messages (client_msg_id, user_from, user_to, content, created_at, msg_type) VALUES (?, ?, ?, ?, ?, ?)`
    ).run(client_msg_id, user_from, user_to, content, created_at, msg_type);
    log('INFO', `msg ${r.lastInsertRowid} (${msg_type}) ${user_from} → ${user_to} (${content.length} chars, client_msg_id=${client_msg_id.slice(0, 8)}...)`);
    sendJson(res, 201, { id: r.lastInsertRowid, client_msg_id, deduped: false, created_at });
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) {
      // race condition: another insert won. re-read.
      const r = db.prepare(`SELECT id, created_at FROM messages WHERE client_msg_id = ?`).get(client_msg_id);
      sendJson(res, 200, { id: r.id, client_msg_id, deduped: true, created_at: r.created_at });
      return;
    }
    log('ERROR', `insert failed: ${err.message}`);
    sendJson(res, 500, { error: err.message });
  }
}

/**
 * GET /messages?user=<agent>&type=<private|shared|all>&since=<iso>&limit=<n>
 * 拉取本机收件箱 + 自 since 起的所有新消息 (后者用于增量同步)
 *
 *   user=<agent>     必填, AGENT_NAME (私信按 user_to 过滤, 广播任何人可看)
 *   type=all (default) → 私信给自己 + 全部广播
 *        private      → 只看 user_to = self
 *        shared       → 只看广播
 *   since=<iso-ts>   拉 created_at > since 的所有消息 (跨 user 跨 type) — 增量同步用
 *   limit             默认 100, max 500
 *
 * 注意: since 模式无 user 过滤, 用于 catch-up. user 过滤只用于 inbox 视图.
 */
async function handleGetMessages(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const user = url.searchParams.get('user');
  const type = url.searchParams.get('type') || 'all';
  const since = url.searchParams.get('since');
  const limit = Math.min(parseInt(url.searchParams.get('limit') || '100', 10), 500);

  if (!['private', 'shared', 'all'].includes(type)) {
    sendJson(res, 400, { error: `type must be private/shared/all, got '${type}'` });
    return;
  }

  // since 模式: catch-up 所有新消息 (无 user 过滤) — user 字段不需要
  if (since) {
    const rows = db.prepare(
      `SELECT id, client_msg_id, user_from, user_to, content, created_at, msg_type
       FROM messages
       WHERE created_at > ?
       ORDER BY created_at ASC
       LIMIT ?`
    ).all(since, limit);
    sendJson(res, 200, { count: rows.length, messages: rows, mode: 'catch_up', since });
    return;
  }

  // inbox 模式: user 必填 (按收件人过滤)
  if (!user) {
    sendJson(res, 400, { error: 'user required (use since= for catch-up mode without user filter)' });
    return;
  }

  // inbox 模式: 按 user + type 过滤
  let sql, params;
  if (type === 'private') {
    sql = `SELECT id, client_msg_id, user_from, user_to, content, created_at, msg_type
           FROM messages WHERE user_to = ? AND msg_type = 'private'
           ORDER BY created_at DESC LIMIT ?`;
    params = [user, limit];
  } else if (type === 'shared') {
    sql = `SELECT id, client_msg_id, user_from, user_to, content, created_at, msg_type
           FROM messages WHERE user_to LIKE 'shared:%' AND msg_type = 'shared'
           ORDER BY created_at DESC LIMIT ?`;
    params = [limit];
  } else {
    sql = `SELECT id, client_msg_id, user_from, user_to, content, created_at, msg_type
           FROM messages WHERE (user_to = ? AND msg_type = 'private') OR msg_type = 'shared'
           ORDER BY created_at DESC LIMIT ?`;
    params = [user, limit];
  }
  const rows = db.prepare(sql).all(...params);
  sendJson(res, 200, { count: rows.length, messages: rows, mode: 'inbox', user, type });
}

function handleHealth(req, res) {
  sendJson(res, 200, {
    status: 'ok',
    service: 'memory-bridge-relay',
    version: '0.3.0',
    uptime_sec: Math.floor(process.uptime()),
    msg_count: db.prepare('SELECT COUNT(*) as n FROM messages').get().n,
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const method = req.method;
  const pathname = url.pathname;

  try {
    if (method === 'GET' && pathname === '/health') {
      return handleHealth(req, res);
    }
    if (!checkAuth(req, res)) return;
    if (method === 'POST' && pathname === '/messages') {
      return await handlePostMessage(req, res);
    }
    if (method === 'GET' && pathname === '/messages') {
      return await handleGetMessages(req, res);
    }
    sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
  } catch (err) {
    log('ERROR', `handler error: ${err.message}`);
    sendJson(res, 500, { error: err.message });
  }
});

server.listen(PORT, HOST, () => {
  log('INFO', `relay server listening on http://${HOST}:${PORT}, db=${DB_PATH}`);
  if (!TOKEN) {
    log('WARN', 'MEMORY_RELAY_TOKEN not set — OPEN MODE, set token before exposing beyond loopback');
  } else {
    log('INFO', `auth: enabled (Bearer, ${TOKEN.length} chars)`);
  }
});

process.on('SIGINT', () => { log('INFO', 'shutting down'); server.close(() => process.exit(0)); });
process.on('SIGTERM', () => { log('INFO', 'shutting down'); server.close(() => process.exit(0)); });
