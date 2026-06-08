/**
 * L1 content-hash 索引 + SQLite backfill
 * v0.2.5 模块化重构 — 从 server.js 拆出
 *
 * 持久化: bridge_l1_index.json
 * 实现: bridge 直读 SQLite l1_records 表（read-only, WAL 不阻塞 gateway 写），
 *       按本 namespace 的 session_keys 白名单算出本 agent 可见的所有 content SHA-256。
 *       gateway 返字符串时，按 "- **[" 切块 → 抽 content → 算 hash → 白名单校验。
 * 0 改 Tencent / 0 改 gateway / 0 改 schema。仅 read。
 */
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { log } from './logger.js';
import { hashContent } from './hash.js';
import { L1_INDEX_PATH, VERSION, SQLITE_PATH } from './config.js';
import { bridgeState } from './storage.js';

// M4: agents[uid] 默认 schema 加 result_refs 字段 (向后兼容老 l1_index)
export let l1Index = {
  version: VERSION,
  updated_at: '',
  agents: {},
  stats: { total_agents: 0, total_hashes: 0, last_backfill: null, backfill_status: 'pending' },
};

export function loadL1Index() {
  try {
    if (!fs.existsSync(L1_INDEX_PATH)) {
      log('WARN', `bridge_l1_index.json not found at ${L1_INDEX_PATH}, starting with empty L1 hash index (L1 硬过滤退化为 v0.2.3 软隔离, 建议跑 backfill)`);
      return;
    }
    const raw = fs.readFileSync(L1_INDEX_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || parsed.version !== VERSION) {
      log('WARN', `bridge_l1_index.json version mismatch (got ${parsed?.version}), fallback to empty`);
      return;
    }
    l1Index = parsed;
    const totalHashes = Object.values(l1Index.agents).reduce((s, a) => s + (a.allowed_hashes?.length || 0), 0);
    log('INFO', `loaded bridge_l1_index.json: ${Object.keys(l1Index.agents).length} agents, ${totalHashes} content_hashes, backfill_status=${l1Index.stats?.backfill_status}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log('WARN', `failed to load bridge_l1_index.json (${msg}), fallback to empty`);
    try {
      const backup = `${L1_INDEX_PATH}.broken-${Date.now()}`;
      fs.copyFileSync(L1_INDEX_PATH, backup);
      log('WARN', `backed up broken L1 index to ${backup}`);
    } catch {}
    l1Index = { version: VERSION, updated_at: '', agents: {}, stats: { total_agents: 0, total_hashes: 0, last_backfill: null, backfill_status: 'pending' } };
  }
}

export function saveL1Index() {
  try {
    l1Index.updated_at = new Date().toISOString();
    l1Index.stats = {
      total_agents: Object.keys(l1Index.agents).length,
      total_hashes: Object.values(l1Index.agents).reduce((s, a) => s + (a.allowed_hashes?.length || 0), 0),
      last_backfill: l1Index.stats?.last_backfill ?? null,
      backfill_status: l1Index.stats?.backfill_status ?? 'pending',
    };
    const tmpPath = `${L1_INDEX_PATH}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(l1Index, null, 2), 'utf-8');
    fs.renameSync(tmpPath, L1_INDEX_PATH);
  } catch (err) {
    log('WARN', `failed to save bridge_l1_index.json (${err instanceof Error ? err.message : String(err)})`);
  }
}

/**
 * 从 SQLite l1_records 表 backfill 本 agent 可见的 content hash
 * @param {string} userId - agent namespace
 * @param {object} opts - { sessionKey?: string, full?: boolean, cooldownMs?: number }
 * @returns { ok, count, mode, error?, skipped? }
 *
 * M1.3 hotfix: cooldownMs 跳过（end_session 短时重复不去重扫）
 */
export function backfillL1FromSqlite(userId, opts = {}) {
  const { sessionKey = null, full = false, cooldownMs = 0 } = opts;
  const result = { ok: false, count: 0, mode: full ? 'full' : 'incremental', error: null };

  if (cooldownMs > 0) {
    const last = l1Index.agents[userId]?.last_backfill;
    if (last) {
      const age = Date.now() - new Date(last).getTime();
      if (age < cooldownMs) {
        result.ok = true;
        result.count = 0;
        result.skipped = `cooldown ${cooldownMs}ms (age=${Math.round(age/1000)}s)`;
        return result;
      }
    }
  }

  if (!SQLITE_PATH) { result.error = 'MEMORY_SQLITE_PATH not set, skip backfill'; return result; }
  if (!fs.existsSync(SQLITE_PATH)) { result.error = `SQLite not found at ${SQLITE_PATH}`; return result; }

  const agentEntry = bridgeState.agents[userId];
  if (!agentEntry || !agentEntry.session_keys || agentEntry.session_keys.length === 0) {
    result.error = `no session_keys registered for agent=${userId}, run capture_turn/end_session first`;
    return result;
  }

  let db;
  try { db = new DatabaseSync(SQLITE_PATH, { readOnly: true }); } catch (err) { result.error = `open SQLite failed: ${err.message}`; return result; }

  try {
    if (!l1Index.agents[userId]) {
      l1Index.agents[userId] = {
        first_seen: new Date().toISOString(),
        last_seen: new Date().toISOString(),
        allowed_hashes: [],
        backfill_status: 'pending',
        last_backfill: null,
        session_keys_snapshot: [...agentEntry.session_keys],
        result_refs: {}, // M4: 反查表, recordRef 时填
      };
    }
    const idx = l1Index.agents[userId];
    const hashSet = new Set(idx.allowed_hashes || []);
    const beforeCount = hashSet.size;

    const sql = full
      ? `SELECT content, session_key FROM l1_records WHERE session_key LIKE ?`
      : `SELECT content, session_key FROM l1_records WHERE session_key = ?`;
    const params = full ? [`${userId}:%`] : [sessionKey];

    const rows = db.prepare(sql).all(...params);
    for (const row of rows) {
      const h = hashContent(row.content);
      if (!hashSet.has(h)) hashSet.add(h);
    }
    idx.allowed_hashes = [...hashSet];
    idx.session_keys_snapshot = [...agentEntry.session_keys];
    idx.last_seen = new Date().toISOString();
    idx.last_backfill = new Date().toISOString();
    idx.backfill_status = 'completed';
    l1Index.stats.backfill_status = 'completed';
    l1Index.stats.last_backfill = idx.last_backfill;

    saveL1Index();
    result.ok = true;
    result.count = hashSet.size - beforeCount;
    return result;
  } catch (err) {
    result.error = `backfill query failed: ${err.message}`;
    if (l1Index.agents[userId]) l1Index.agents[userId].backfill_status = 'failed';
    saveL1Index();
    return result;
  } finally {
    try { db.close(); } catch {}
  }
}

/**
 * 启动时一次性全量 backfill（如果 SQLITE_PATH 已设 + bridge_state 已有 session_keys）
 * M1.2 hotfix: cooldown 30s 跳过（短时重启不去重扫 SQLite）
 */
export function startupBackfill(cfg) {
  if (!cfg.SQLITE_PATH || cfg.L1_DISABLE) return;
  const myEntry = bridgeState.agents[cfg.USER_ID];
  if (myEntry && myEntry.session_keys && myEntry.session_keys.length > 0) {
    const last = l1Index.agents[cfg.USER_ID]?.last_backfill;
    if (last) {
      const age = Date.now() - new Date(last).getTime();
      if (age < 30_000) {
        log('INFO', `startup L1 backfill skipped: cooldown 30s (last=${last}, age=${Math.round(age/1000)}s, total_hashes=${l1Index.agents[cfg.USER_ID]?.allowed_hashes.length || 0})`);
        return;
      }
    }
    const bf = backfillL1FromSqlite(cfg.USER_ID, { full: true });
    if (bf.ok) {
      log('INFO', `startup L1 backfill OK: +${bf.count} new hashes (mode=${bf.mode}, total=${l1Index.agents[cfg.USER_ID]?.allowed_hashes.length || 0})`);
    } else {
      log('WARN', `startup L1 backfill skipped: ${bf.error}`);
    }
  } else {
    log('INFO', `startup L1 backfill deferred: no session_keys yet for user_id=${cfg.USER_ID} (will run after first capture_turn/end_session)`);
  }
}
