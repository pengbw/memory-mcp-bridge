/**
 * memory-bridge-v0.3.0 入口
 *
 * 模块化重构: 配置/状态/索引/工具全部在 src/ 下
 * server.js 只做: 装配 ctx + MCP 协议 + 派发 tools/call
 *
 * v0.3.0 启动顺序 (关键! loadState 必须在 loadConfig 之前):
 *   loadState()         ← 注入 USER_ID (从 bridgeState.user_id 读, 缺则 autoGen)
 *   loadL1Index()       ← 读 bridge_l1_index.json
 *   loadConfig()        ← 现在 USER_ID 已经注入, 校验 AGENT_NAME 必填 + ≤32 字节
 *   startupBackfill(cfg) ← 启动时一次性全量 backfill
 *   listen stdio
 */
import { loadConfig, VERSION } from './src/config.js';
import { loadState, bridgeState, registerSession, registerSessionByName, lookupUserIdByAgentName } from './src/storage.js';
import { loadL1Index, l1Index, backfillL1FromSqlite, startupBackfill } from './src/l1-index.js';
import { initMessagesTable } from './src/storage-messages.js';
import { initSceneBlocksTable } from './src/storage-scene-blocks.js';
import { toolDefinitions, toolHandlers, toolCount } from './src/tools/index.js';
import { log } from './src/logger.js';
import { sanitizeError } from './src/sanitize.js';

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = { name: 'memory-mcp-bridge', version: VERSION };
const CAPABILITIES = { tools: {} };

// --- startup (v0.3.0 顺序: state → L1 → config → backfill) ---
loadState();
loadL1Index();
const cfg = loadConfig();  // 此时 USER_ID 已注入, AGENT_NAME 校验可生效
startupBackfill(cfg);
// FIX #4: 启动 init 失败不崩溃进程 (会污染 MCP client 端 broken pipe),
//         改用 try/catch + 友好错误 + 进程退出 (status=1) 让 client 知道是配置问题
try { initMessagesTable(); }
catch (err) {
  log('ERROR', `failed to init messages table at ${cfg.SQLITE_PATH}: ${err.message}`);
  log('ERROR', `check: (1) directory exists & writable, (2) no other process holding the file lock, (3) MEMORY_SQLITE_PATH env is correct`);
  process.exit(1);
}
try { initSceneBlocksTable(); }
catch (err) {
  log('ERROR', `failed to init scene_blocks table at ${cfg.SQLITE_PATH}: ${err.message}`);
  log('ERROR', `check: (1) directory exists & writable, (2) no other process holding the file lock, (3) MEMORY_SQLITE_PATH env is correct`);
  process.exit(1);
}

// --- gateway (M1.1 hotfix: 10s timeout) ---
async function gateway(pathname, opts = {}, extra = {}) {
  const controller = new AbortController();
  const tid = setTimeout(() => controller.abort(), 10000);
  try {
    const headers = { 'content-type': 'application/json' };
    if (cfg.GATEWAY_TOKEN && !extra.skipAuth) headers['authorization'] = `Bearer ${cfg.GATEWAY_TOKEN}`;
    const res = await fetch(`${cfg.GATEWAY_URL}${pathname}`, {
      method: opts.method || 'GET',
      headers,
      body: opts.body || undefined,
      signal: controller.signal,
    });
    if (!res.ok) {
      const err = new Error(`gateway ${res.status} ${pathname}`);
      err.status = res.status;
      err.pathname = pathname;
      throw err;
    }
    const text = await res.text();
    try { return { ...JSON.parse(text), _status: res.status, _text: text }; } catch { return { text, _status: res.status }; }
  } catch (err) {
    // M1.7: 抛出的 error message 必须 sanitize（不暴露 token）
    if (err instanceof Error && err.message) {
      err.message = sanitizeError(err.message);
    }
    throw err;
  } finally {
    clearTimeout(tid);
  }
}

// --- ctx (装配给 tool handlers) ---
const ctx = {
  config: cfg,
  userId: cfg.USER_ID,
  namespaceKey: cfg.namespaceKey,
  bridgeState,
  l1Index,
  gateway,
  registerSession: (uid, key) => registerSession(uid, key),
  // v0.3.0 message-bug fix: 让 tool handler 能维护 AGENT_NAME → USER_ID 映射
  registerSessionByName: (name, uid) => registerSessionByName(name, uid),
  lookupUserIdByAgentName: (name) => lookupUserIdByAgentName(name),
  runBackfill: async (uid, opts) => backfillL1FromSqlite(uid, opts),
  shouldBackfillOnRecall: (uid) => {
    const idx = l1Index.agents[uid];
    return !idx || !idx.allowed_hashes || idx.allowed_hashes.length === 0;
  },
  currentSession: 'mcp',
};

// --- MCP protocol over stdio ---
const MAX_STDIN_BUF = 1024 * 1024; // 1MB upper bound to prevent unbounded growth from malformed/no-newline streams
let buf = '';
process.stdin.setEncoding('utf-8');
process.stdin.on('data', async (chunk) => {
  if (buf.length + chunk.length > MAX_STDIN_BUF) {
    log('WARN', `stdin buffer exceeded ${MAX_STDIN_BUF} bytes, dropping accumulated state`);
    buf = '';
    return;
  }
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch (err) {
      // FIX #1: was `return;` which dropped every subsequent line in the same chunk
      // (and any buffered data, since we exited the whole data handler).
      // Use `continue` so a single bad line only skips itself.
      log('WARN', `stdin JSON parse failed: ${err.message}; skipping line`);
      continue;
    }
    if (msg.jsonrpc !== '2.0') continue;
    const { id, method, params } = msg;
    let result;
    try {
      if (method === 'initialize') result = { protocolVersion: PROTOCOL_VERSION, serverInfo: SERVER_INFO, capabilities: CAPABILITIES };
      else if (method === 'tools/list') result = { tools: toolDefinitions };
      else if (method === 'tools/call') {
        const h = toolHandlers[params?.name];
        if (!h) {
          // FIX #8: unknown tool is a client-side request error (-32602 invalid params),
          // not an internal server error (-32603). Clients can use this to retry/prompt-fix.
          throw Object.assign(new Error(`unknown tool: ${params?.name}`), { code: -32602 });
        }
        result = await h(params.arguments || {}, ctx);
      } else if (method === 'notifications/initialized' || method === 'ping') result = {};
      else {
        // FIX #8: unsupported method is -32601 (method not found), not -32603.
        throw Object.assign(new Error(`method not allowed: ${method}`), { code: -32601 });
      }
      if (id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
    } catch (err) {
      const code = typeof err?.code === 'number' ? err.code : -32603;
      const msg2 = err?.message || String(err);
      if (id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message: msg2 } }) + '\n');
    }
  }
});
process.stdin.on('end', () => process.exit(0));
log('INFO', `memory-bridge v${cfg.VERSION} ready: ${toolCount} tools, gateway=${cfg.GATEWAY_URL}, user=${cfg.USER_ID}, L1=${cfg.L1_DISABLE ? 'disabled' : 'enabled'}, token=${cfg.GATEWAY_TOKEN ? 'SET' : 'NONE'}`);
