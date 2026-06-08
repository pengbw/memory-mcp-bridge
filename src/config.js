/**
 * 配置常量 + env 解析
 * v0.3.0 — USER_ID 自动生成 (storage.js loadState 注入), AGENT_NAME 必填
 *
 * 改动历史:
 *   v0.2.5: USER_ID 读 env || 'hermes', AGENT_NAME 不存在
 *   v0.3.0: USER_ID 不再读 env, 由 storage.js loadState() 注入 (从 bridgeState.user_id
 *           读, 缺则 autoGenUSER_ID() 生成 usr_<8hex> 并写回); AGENT_NAME 必填且 ≤32 字节
 */
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';

export const GATEWAY_URL = process.env.MEMORY_GATEWAY_URL || 'http://127.0.0.1:8420';
// v0.3.0: GATEWAY_TOKEN 优先级链 — 跳过平台脱敏占位符 '***' (某些 CI / 容器环境会把敏感 env 替换成 '***')
// 顺序: MEMORY_GATEWAY_TOKEN (用户显式) > TDAI_GATEWAY_API_KEY (server 端 env, v0.3.6 必存在)
//       > MEMORY_TENCENTDB_GATEWAY_API_KEY (兼容历史)
// 跳过空字符串 / '***' / 非 [A-Za-z0-9._+=] 字符 — 占位符 / 截断值都不该被 send
function _isUsableToken(v) {
  return typeof v === 'string' && v.length >= 16 && /^[A-Za-z0-9._+=\-]+$/.test(v) && v !== '***';
}
const _candidates = [process.env.MEMORY_GATEWAY_TOKEN, process.env.TDAI_GATEWAY_API_KEY, process.env.MEMORY_TENCENTDB_GATEWAY_API_KEY];
export const GATEWAY_TOKEN = _candidates.find(_isUsableToken) || '';
export const AGENT_NAME = process.env.MEMORY_AGENT_NAME || null;  // v0.3.0+ 必填, ≤32 字节 (utf-8)
export const BRIDGE_STATE_PATH = process.env.MEMORY_BRIDGE_STATE_PATH || path.join(process.cwd(), 'bridge_state.json');
// v0.3.0: SQLITE_PATH 默认 <cwd>/data/bridge.sqlite (跟 server.js 同级 data/ 目录, 跟 bridge_state.json 风格一致)
//         loadConfig() 启动时自动 mkdir -p data/, 免得用户首次跑报 ENOENT
export const SQLITE_PATH = process.env.MEMORY_SQLITE_PATH || path.join(process.cwd(), 'data', 'bridge.sqlite');
export const L1_INDEX_PATH = process.env.MEMORY_BRIDGE_L1_INDEX_PATH || path.join(path.dirname(BRIDGE_STATE_PATH), 'bridge_l1_index.json');
export const L1_DISABLE = process.env.MEMORY_L1_DISABLE === '1';
export const DEFAULT_SESSION = process.env.MEMORY_DEFAULT_SESSION || 'agent_default';
// v0.3.0 message-bug fix: 跨机消息中继 (方案 D — 本地中心节点)
//   gateway v0.3.6 不支持 messaging endpoint, 所以我们自己起 relay (scripts/relay-server.js).
//   配了这个 env, send_message / read_messages 会通过 relay 跨机同步; 不配则保留纯本地 (同机) 行为.
export const RELAY_URL = process.env.MEMORY_RELAY_URL || '';  // e.g. "http://192.168.1.10:8421"  (空 = 不启用)
export const RELAY_TOKEN = process.env.MEMORY_RELAY_TOKEN || '';  // 跟 relay 服务端一致
export const RELAY_TIMEOUT_MS = parseInt(process.env.MEMORY_RELAY_TIMEOUT_MS || '5000', 10);
export const VERSION = '0.3.0';

// ============================================================
// USER_ID: 自动生成, 由 storage.js loadState() 注入
// ============================================================
// 第一次启动: loadState() 读 bridgeState.user_id (不存在) → autoGenUSER_ID() 生成
//            usr_<8hex> 写到 bridgeState.user_id, 持久化到 bridge_state.json
// 后续启动: loadState() 读 bridgeState.user_id → 直接用 (同台机每次启动稳定)
// 跨多台机: 每台机独立生成自己的 USER_ID (技术 hash), 业务名 AGENT_NAME 是
//           用户可读的友好名, 用于跨 agent 私信 to 字段
// ============================================================
// FIX #4: 移除 v0.3.0 早期版的 String wrapper export (`USER_ID` 对象, 依赖
//         toPrimitive 隐式转换 — 在 V8 22.x 优化器下行为不稳)。
//         现在只有 _USER_ID_VAL 内部字符串, 由 loadConfig() 拷到 ctx.config.USER_ID。
//         调用方全部走 ctx.config.USER_ID (纯 string) 或 getUSER_ID() (function)。
// ============================================================
let _USER_ID_VAL = null;  // 内部字符串
export function setUSER_ID(v) {
  if (typeof v !== 'string' || !v.startsWith('usr_')) {
    throw new Error(`setUSER_ID: invalid USER_ID "${v}" (must be "usr_<hex>" format)`);
  }
  _USER_ID_VAL = v;
}
export function getUSER_ID() { return _USER_ID_VAL; }
export function autoGenUSER_ID() {
  return 'usr_' + crypto.randomBytes(4).toString('hex');
}

export const namespaceKey = (key) => `${_USER_ID_VAL || 'uninitialized'}:${key}`;

export function loadConfig() {
  // v0.3.0+ 强制校验: AGENT_NAME 必填 + ≤32 字节 (utf-8)
  if (!AGENT_NAME) {
    throw new Error(
      'MEMORY_AGENT_NAME is required (v0.3.0+). ' +
      'Set it in your MCP client env. e.g. MEMORY_AGENT_NAME=trae-backend. ' +
      'See README "Configuration" section.'
    );
  }
  const nameBytes = Buffer.byteLength(AGENT_NAME, 'utf8');
  if (nameBytes > 32) {
    throw new Error(
      `MEMORY_AGENT_NAME too long: ${nameBytes} bytes (max 32). Got: "${AGENT_NAME}". ` +
      'Use a short lowercase-with-dashes identifier, e.g. "trae-backend", "opencode-frontend", "hermes".'
    );
  }
  // USER_ID 必须在 loadState() 之后才能用 (server.js 启动顺序: loadState → loadConfig)
  if (!_USER_ID_VAL) {
    throw new Error(
      'USER_ID not initialized. This is a bridge bug: loadState() must run before loadConfig(). ' +
      'Check server.js startup order.'
    );
  }
  // v0.3.0: 自动建 data/ 目录 (SQLITE_PATH 默认 cwd/data/bridge.sqlite, 首次跑不报 ENOENT)
  if (SQLITE_PATH) {
    try {
      fs.mkdirSync(path.dirname(SQLITE_PATH), { recursive: true });
    } catch (e) {
      // mkdir 失败不致命 (例如权限), 让 initMessagesTable 自己报错
    }
  }
  return {
    GATEWAY_URL, GATEWAY_TOKEN, USER_ID: _USER_ID_VAL, AGENT_NAME,
    BRIDGE_STATE_PATH, SQLITE_PATH, L1_INDEX_PATH, L1_DISABLE,
    DEFAULT_SESSION, VERSION, namespaceKey,
  };
}
