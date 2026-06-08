/**
 * M4 result_ref 反查表（v0.2.5）
 *
 * 用途: 搜到一条 L1 记忆时，能反查 "这条记忆是哪一轮 capture_turn 写进来的"。
 *       给the user一个"看到记忆就能跳回原对话"的能力。
 *
 * 落点: 持久化到 bridge_l1_index.json 的 agents[uid].result_refs 字段
 *       (和 allowed_hashes 同一文件, 不引新持久层)
 *       { [content_hash]: { conv_id, session_key, captured_at } }
 *
 * 不动 gateway schema / 不动 SQLite l1_records (bridge 没 ALTER 权限)
 *
 * 容错 (M4 全场景):
 *   - 加载老 l1_index 无 result_refs 字段 → 默认空对象 (向后兼容 v0.2.4)
 *   - agents[uid] 不存在 → 容错创建 (符合 loadState 风格)
 *   - conv_id 缺失 (mock 模式) → fallback 'c-${ts}'
 *   - 写入失败 → log WARN 不抛错 (recall 链路不能因 ref 写失败而失败)
 *   - 查询时 hash 不在 refs → 返 null (search 链路不附 ↳ 行)
 *
 * FIFO 上限: MAX_REFS=50 (防止 l1_index 文件膨胀, 裁剪最老插入的条目)
 */
import { log } from './logger.js';
import { hashContent } from './hash.js';
import { l1Index } from './l1-index.js';
import { L1_INDEX_PATH, VERSION } from './config.js';

const MAX_REFS = 50;

function ensureAgentEntry(userId) {
  if (!l1Index.agents[userId]) {
    l1Index.agents[userId] = {
      first_seen: new Date().toISOString(),
      last_seen: new Date().toISOString(),
      allowed_hashes: [],
      backfill_status: 'pending',
      last_backfill: null,
      session_keys_snapshot: [],
      result_refs: {},
    };
  }
  if (!l1Index.agents[userId].result_refs || typeof l1Index.agents[userId].result_refs !== 'object') {
    l1Index.agents[userId].result_refs = {};
  }
  return l1Index.agents[userId];
}

/**
 * 写入一条 ref（capture_turn / end_session 调用）
 * @param {string} userId
 * @param {string} content - 当时 capture 的原文 (会和 l1_filter hash 算法一致)
 * @param {string} convId - gateway /conversations 返的 id (或 fallback)
 * @param {string} sessionKey - `<uid>:<sid>` 形式
 * @returns { ok, hash, ref? } - 失败返回 { ok:false, error }
 */
export function recordRef(userId, content, convId, sessionKey) {
  try {
    if (!userId || !content) return { ok: false, error: 'userId/content required' };
    const entry = ensureAgentEntry(userId);
    const hash = hashContent(content);
    const ref = {
      conv_id: convId || `c-${Date.now()}`,
      session_key: sessionKey || 'unknown',
      captured_at: new Date().toISOString(),
    };
    entry.result_refs[hash] = ref;
    // FIFO: 超 MAX_REFS 按 inserted-order 删最老 (Object key 顺序 = 插入顺序 in V8)
    const keys = Object.keys(entry.result_refs);
    if (keys.length > MAX_REFS) {
      const overflow = keys.length - MAX_REFS;
      for (let i = 0; i < overflow; i++) {
        delete entry.result_refs[keys[i]];
      }
    }
    return { ok: true, hash, ref };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log('WARN', `recordRef failed for user=${userId}: ${msg}`);
    return { ok: false, error: msg };
  }
}

/**
 * 查询单条 ref
 * @param {string} userId
 * @param {string} content
 * @returns { hash, ref? } - 无 ref 时 ref=null (search 链路据此决定是否附 ↳ 行)
 */
export function lookupRef(userId, content) {
  try {
    if (!userId || !content) return { hash: null, ref: null };
    const entry = l1Index.agents[userId];
    if (!entry || !entry.result_refs) return { hash: null, ref: null };
    const hash = hashContent(content);
    return { hash, ref: entry.result_refs[hash] || null };
  } catch {
    return { hash: null, ref: null };
  }
}

/**
 * 批量查询（search_memories 召回 N 条时一次过）
 * @param {string} userId
 * @param {string[]} contents - 召回的 content 数组
 * @returns { Map<hash, ref|null> }
 */
export function lookupRefsBatch(userId, contents) {
  const out = new Map();
  try {
    const entry = l1Index.agents[userId];
    if (!entry || !entry.result_refs) return out;
    for (const c of contents) {
      const h = hashContent(c);
      out.set(h, entry.result_refs[h] || null);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log('WARN', `lookupRefsBatch failed for user=${userId}: ${msg}`);
  }
  return out;
}

/**
 * 统计某 agent 的 ref 数 (测试 / 报告用)
 */
export function getRefStats(userId) {
  const entry = l1Index.agents[userId];
  if (!entry || !entry.result_refs) return { count: 0, max: MAX_REFS };
  return { count: Object.keys(entry.result_refs).length, max: MAX_REFS };
}
