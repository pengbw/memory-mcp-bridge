/**
 * v0.3.0 message-bug fix (方案 D): 跨机消息中继客户端
 *
 * 背景: gateway v0.3.6 没有 messaging endpoint. 我们自己起一个轻量 relay (scripts/relay-server.js),
 *       两台 bridge 通过它同步 send_message / read_messages. 跨机场景下, 消息先 push 到 relay,
 *       再由对端 pull. 同机场景下也兼容 (relay 即"跨机版本的事实源").
 *
 * 设计:
 *   - pushMessage: POST /messages, 带 client_msg_id (UUID) 做幂等. 失败 throw 让 caller 决定
 *     是降级本地还是重试. sender 仍写本地 SQLite cache (保证离线可读)
 *   - pullMessages: GET /messages?since=<iso>, 返回 created_at > since 的所有新消息.
 *     增量同步, 用于 background pull
 *   - relayUnconfigured: !RELAY_URL — caller 走纯本地路径
 *
 * 不在这里处理本地 cache — 那是 storage-messages.js 的事. 这里只做 push/pull.
 *
 * 错误处理: 网络错误 / 5xx / 4xx → 抛带 code 的 Error, 让 caller 决定:
 *   - sendMessage: 失败 → 仍写本地 + 警告 (send 看起来 ok, 但元数据 isError=true 让 LLM 知道)
 *   - pullMessages: 失败 → log WARN, 继续用本地 cache
 */
import { randomUUID } from 'node:crypto';
import { log } from './logger.js';
import { RELAY_URL, RELAY_TOKEN, RELAY_TIMEOUT_MS } from './config.js';

export function relayUnconfigured() {
  return !RELAY_URL;
}

function _buildHeaders(extra) {
  const h = { 'Content-Type': 'application/json' };
  if (RELAY_TOKEN) h['Authorization'] = `Bearer ${RELAY_TOKEN}`;
  return { ...h, ...(extra || {}) };
}

function _withTimeout(ms) {
  const controller = new AbortController();
  const tid = setTimeout(() => controller.abort(), ms);
  return { controller, tid };
}

/**
 * Push 一条消息到 relay.
 * @param {{ user_from, user_to, content, msg_type? }} msg
 * @returns {Promise<{id, client_msg_id, deduped, created_at}>}
 * @throws Error on network / 4xx / 5xx (caller decides fallback)
 */
export async function pushMessage(msg) {
  if (relayUnconfigured()) throw Object.assign(new Error('relay unconfigured'), { code: 'unconfigured' });
  const body = {
    client_msg_id: msg.client_msg_id || randomUUID(),
    user_from: msg.user_from,
    user_to: msg.user_to,
    content: msg.content,
    msg_type: msg.msg_type || (msg.user_to && msg.user_to.startsWith('shared:') ? 'shared' : 'private'),
  };
  if (msg.created_at) body.created_at = msg.created_at;
  const { controller, tid } = _withTimeout(RELAY_TIMEOUT_MS);
  try {
    const res = await fetch(`${RELAY_URL.replace(/\/$/, '')}/messages`, {
      method: 'POST',
      headers: _buildHeaders(),
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw Object.assign(new Error(`relay ${res.status}: ${text || res.statusText}`), { code: 'http_error', status: res.status });
    }
    return await res.json();
  } catch (err) {
    if (err.name === 'AbortError') {
      throw Object.assign(new Error(`relay push timeout (${RELAY_TIMEOUT_MS}ms)`), { code: 'timeout' });
    }
    if (err.code) throw err;  // already wrapped
    throw Object.assign(new Error(`relay push network error: ${err.message}`), { code: 'network_error' });
  } finally {
    clearTimeout(tid);
  }
}

/**
 * Pull 增量消息 (created_at > since)
 * @param {string} since - ISO timestamp
 * @param {number} [limit] - 默认 100, max 500
 * @returns {Promise<{count, messages: Array, mode: 'catch_up'}>}
 */
export async function pullMessages(since, limit = 100) {
  if (relayUnconfigured()) throw Object.assign(new Error('relay unconfigured'), { code: 'unconfigured' });
  const u = new URL(`${RELAY_URL.replace(/\/$/, '')}/messages`);
  u.searchParams.set('since', since);
  u.searchParams.set('limit', String(Math.min(limit, 500)));
  const { controller, tid } = _withTimeout(RELAY_TIMEOUT_MS);
  try {
    const res = await fetch(u.toString(), {
      method: 'GET',
      headers: _buildHeaders(),
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw Object.assign(new Error(`relay ${res.status}: ${text || res.statusText}`), { code: 'http_error', status: res.status });
    }
    return await res.json();
  } catch (err) {
    if (err.name === 'AbortError') {
      throw Object.assign(new Error(`relay pull timeout (${RELAY_TIMEOUT_MS}ms)`), { code: 'timeout' });
    }
    if (err.code) throw err;
    throw Object.assign(new Error(`relay pull network error: ${err.message}`), { code: 'network_error' });
  } finally {
    clearTimeout(tid);
  }
}
