/**
 * bridge_state.json 管理（agent → session_keys 索引）
 * v0.2.5 模块化重构 — 从 server.js 拆出
 *
 * 持久化: bridge_state.json
 * 写入: atomic write (tmp + rename)
 * 损坏: 备份到 .broken-{ts} + fallback empty
 */
import fs from 'node:fs';
import { log } from './logger.js';
import { BRIDGE_STATE_PATH, VERSION, autoGenUSER_ID, setUSER_ID } from './config.js';

// v0.3.0: bridgeState 加 user_id 字段 (USER_ID 持久化)
// 第一次启动: loadState() 读不到 user_id → autoGenUSER_ID() 生成 → 写回 → 注入到 config.js
// 后续启动: loadState() 读 user_id → 直接注入到 config.js (同台机每次启动稳定)
//
// agent_names: AGENT_NAME → USER_ID 映射 (v0.3.0 message-bug fix)
//   私信白名单原本直接查 bridgeState.agents[AGENT_NAME], 但生产中 agents 是按 USER_ID
//   建索引的 (registerSession 调 registerSession(USER_ID, key)), 所以查不到, send_message
//   永远 not_found. 修法: capture_turn 时多调一次 registerSessionByName(AGENT_NAME, USER_ID)
//   把映射持久化, sendMessage 用 AGENT_NAME 查到 USER_ID 再去 agents 校验.
export let bridgeState = {
  version: VERSION,
  user_id: null,  // v0.3.0+ 持久化的自动生成 USER_ID (usr_<8hex> 格式)
  updated_at: '',
  agents: {},
  agent_names: {},  // { [AGENT_NAME]: USER_ID }
  stats: { total_agents: 0, total_session_keys: 0, last_backfill: null, backfill_status: 'pending' },
};

export function loadState() {
  // v0.3.0: 早校验 AGENT_NAME, 缺/超长时直接 throw, 不写 state 文件 (避免半成品 state 污染)
  // 之前 v0.2.5/0.2.5.1 顺序: loadState 先 autoGen + saveState, 后续 loadConfig 才校验 AGENT_NAME
  //   → 测试 E8-A.3 看到 "失败启动却产生 state 文件" 的副作用
  // 修法: 把校验提前到 loadState 顶部, 失败 throw, 后续 saveState 不会执行
  const agentName = process.env.MEMORY_AGENT_NAME;
  if (!agentName || agentName.length === 0) {
    throw new Error('MEMORY_AGENT_NAME env var is required (got empty/undefined)');
  }
  if (Buffer.byteLength(agentName, 'utf-8') > 32) {
    throw new Error(`MEMORY_AGENT_NAME env var is too long (${Buffer.byteLength(agentName, 'utf-8')} bytes > 32)`);
  }
  // v0.3.0 测试钩子: MEMORY_USER_ID env 允许测试注入固定 USER_ID (避免随机生成导致断言不稳)
  // 优先级: env > bridge_state.user_id > autoGen
  // 生产环境永远不设此 env, 走 autoGen 路径
  // 格式: usr_<4-16 hex | preset_<...> | 任何 url-safe 标识符> 长度 8-32 字符
  const envUid = process.env.MEMORY_USER_ID;
  if (envUid && /^usr_[A-Za-z0-9_]{4,28}$/.test(envUid)) {
    bridgeState.user_id = envUid;
    setUSER_ID(envUid);
    log('INFO', `using MEMORY_USER_ID=${envUid} (test env override)`);
    // 仍然读 state 文件 (加载 agents/session_keys) — 跳过 USER_ID autoGen 路径
    if (fs.existsSync(BRIDGE_STATE_PATH)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(BRIDGE_STATE_PATH, 'utf-8'));
        if (parsed && typeof parsed === 'object' && parsed.agents) {
          bridgeState.agents = parsed.agents;
          // FIX #3: env UID 路径也恢复 agent_names (之前漏 load 导致 disk 上其他 agent 映射丢失)
          if (parsed.agent_names && typeof parsed.agent_names === 'object') {
            bridgeState.agent_names = { ...parsed.agent_names };
          } else {
            bridgeState.agent_names = {};
          }
          // 现在 disk 数据已 merge 到 bridgeState, 再 apply 当前 env 的映射 (会 save 一次持久化)
          applyAgentNameMapping(envUid);
          bridgeState.stats = parsed.stats || bridgeState.stats;
          log('INFO', `loaded bridge_state.json (env UID): ${Object.keys(bridgeState.agents).length} agents, ${Object.values(bridgeState.agents).reduce((s, a) => s + (a.session_keys?.length || 0), 0)} session_keys, ${Object.keys(bridgeState.agent_names).length} agent_names`);
        } else {
          applyAgentNameMapping(envUid);
        }
      } catch (e) {
        // 损坏 state: 备份 + 走空 (与下面非 env 路径保持一致行为)
        log('WARN', `failed to load bridge_state.json (env path): ${e.message}, fallback to empty + backup`);
        const brokenPath = `${BRIDGE_STATE_PATH}.broken-${Date.now()}`;
        try { fs.copyFileSync(BRIDGE_STATE_PATH, brokenPath); fs.unlinkSync(BRIDGE_STATE_PATH); log('WARN', `backed up broken state to ${brokenPath}`); } catch (e2) { log('ERROR', `backup failed: ${e2.message}`); }
        bridgeState.agents = {};
        bridgeState.agent_names = {};
        applyAgentNameMapping(envUid);
      }
    } else {
      // state 文件不存在, apply 即可 (这会 create 新 state with user_id + agent_names)
      applyAgentNameMapping(envUid);
    }
    return;
  }
  try {
    if (!fs.existsSync(BRIDGE_STATE_PATH)) {
      log('WARN', `bridge_state.json not found at ${BRIDGE_STATE_PATH}, starting with empty index (建议首次部署跑 backfill 补历史数据)`);
      // v0.3.0: 不存在则生成 USER_ID 注入
      const newUid = autoGenUSER_ID();
      bridgeState.user_id = newUid;
      setUSER_ID(newUid);
      applyAgentNameMapping(newUid);  // v0.3.0: 启动即注册 AGENT_NAME → USER_ID 映射
      saveState();
      log('INFO', `auto-generated USER_ID=${newUid} (first boot), persisted to ${BRIDGE_STATE_PATH}`);
      return;
    }
    const raw = fs.readFileSync(BRIDGE_STATE_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      log('WARN', `bridge_state.json invalid JSON, fallback to empty index (no USER_ID migration)`);
      const newUid = autoGenUSER_ID();
      bridgeState.user_id = newUid;
      setUSER_ID(newUid);
      applyAgentNameMapping(newUid);  // v0.3.0: 启动即注册 AGENT_NAME → USER_ID 映射
      saveState();
      log('INFO', `auto-generated USER_ID=${newUid} (corrupted state recovery)`);
      return;
    }
    // v0.3.0 version check: v0.2.x 旧 state 没 user_id 字段 → 自动生成
    if (parsed.version !== VERSION) {
      log('WARN', `bridge_state.json version mismatch (got ${parsed?.version}), fallback to empty index`);
      const newUid = autoGenUSER_ID();
      bridgeState.user_id = newUid;
      setUSER_ID(newUid);
      applyAgentNameMapping(newUid);  // v0.3.0: 启动即注册 AGENT_NAME → USER_ID 映射
      saveState();
      log('INFO', `auto-generated USER_ID=${newUid} (version migration from ${parsed?.version} → ${VERSION})`);
      return;
    }
    bridgeState = parsed;
    // v0.3.0 message-bug fix: 兼容老 state 文件没 agent_names 字段的情况
    if (!bridgeState.agent_names || typeof bridgeState.agent_names !== 'object') {
      bridgeState.agent_names = {};
    }
    // v0.3.0: 注入 USER_ID (从持久化 state 读, 不再读 env)
    if (!bridgeState.user_id) {
      // 异常情况: 0.3.0+ 的 state 应该都有 user_id, 但防御一下
      const newUid = autoGenUSER_ID();
      bridgeState.user_id = newUid;
      saveState();
      log('WARN', `bridge_state.json missing user_id (corrupted?), auto-generated USER_ID=${newUid}`);
    }
    setUSER_ID(bridgeState.user_id);
    applyAgentNameMapping(bridgeState.user_id);  // v0.3.0: 启动即注册 AGENT_NAME → USER_ID 映射
    const totalKeys = Object.values(bridgeState.agents).reduce((sum, a) => sum + (a.session_keys?.length || 0), 0);
    log('INFO', `loaded bridge_state.json: user_id=${bridgeState.user_id}, ${Object.keys(bridgeState.agents).length} agents, ${totalKeys} session_keys, backfill_status=${bridgeState.stats?.backfill_status || 'unknown'}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log('WARN', `failed to load bridge_state.json (${msg}), fallback to empty index`);
    try {
      const backup = `${BRIDGE_STATE_PATH}.broken-${Date.now()}`;
      fs.copyFileSync(BRIDGE_STATE_PATH, backup);
      log('WARN', `backed up broken state to ${backup}`);
    } catch {}
    bridgeState = {
      version: VERSION,
      user_id: null,
      updated_at: '',
      agents: {},
      agent_names: {},
      stats: { total_agents: 0, total_session_keys: 0, last_backfill: null, backfill_status: 'pending' },
    };
    const newUid = autoGenUSER_ID();
    bridgeState.user_id = newUid;
    setUSER_ID(newUid);
    applyAgentNameMapping(newUid);  // v0.3.0: 启动即注册 AGENT_NAME → USER_ID 映射
    saveState();
    log('INFO', `auto-generated USER_ID=${newUid} (load failure recovery)`);
  }
}

export function saveState() {
  try {
    bridgeState.updated_at = new Date().toISOString();
    bridgeState.stats = {
      total_agents: Object.keys(bridgeState.agents).length,
      total_session_keys: Object.values(bridgeState.agents).reduce((s, a) => s + (a.session_keys?.length || 0), 0),
      last_backfill: bridgeState.stats?.last_backfill ?? null,
      backfill_status: bridgeState.stats?.backfill_status ?? 'pending',
    };
    const tmpPath = `${BRIDGE_STATE_PATH}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(bridgeState, null, 2), 'utf-8');
    fs.renameSync(tmpPath, BRIDGE_STATE_PATH);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log('WARN', `failed to save bridge_state.json (${msg}), index update lost on restart`);
  }
}

export function registerSession(userId, key) {
  if (!bridgeState.agents[userId]) {
    bridgeState.agents[userId] = {
      first_seen: new Date().toISOString(),
      last_seen: new Date().toISOString(),
      session_keys: [],
    };
  }
  const agent = bridgeState.agents[userId];
  agent.last_seen = new Date().toISOString();
  if (!agent.session_keys.includes(key)) {
    agent.session_keys.push(key);
    saveState();
    log('INFO', `registered session_key for agent=${userId}: ${key} (total: ${agent.session_keys.length})`);
  }
}

/**
 * v0.3.0 message-bug fix: 把 AGENT_NAME → USER_ID 映射写进 bridgeState.agent_names
 *
 * 调用方: capture_turn tool (在 registerSession 之后立即调一次)
 * 读方: storage-messages.sendMessage() 私信白名单 (AGENT_NAME 查 USER_ID, 再去 agents 校验)
 *
 * 边界:
 *   - 同 AGENT_NAME 多次 capture_turn (例如重连) → 映射幂等 (后写覆盖前写, 仍是同一对)
 *   - 同一 USER_ID 配多个 AGENT_NAME (不太可能) → 后写覆盖前写 (旧名字失去映射但 agents 还在)
 *   - 老 v0.3.0 state 没 agent_names 字段 → loadState 已兜底成 {}
 *
 * @param {string} agentName - 业务可读名 (e.g. 'frontend', 'backend')
 * @param {string} userId - 技术 USER_ID (e.g. 'usr_a3f8b2c1')
 */
export function registerSessionByName(agentName, userId) {
  if (!agentName || typeof agentName !== 'string') return;
  if (!userId || typeof userId !== 'string') return;
  if (bridgeState.agent_names[agentName] === userId) {
    // 幂等: 已经是这一对, 不重复写
    return;
  }
  const prev = bridgeState.agent_names[agentName];
  bridgeState.agent_names[agentName] = userId;
  saveState();
  if (prev && prev !== userId) {
    log('WARN', `agent_name '${agentName}' remapped: ${prev} → ${userId} (old mapping will be orphaned if that USER_ID had no other names)`);
  } else {
    log('INFO', `registered agent_name '${agentName}' → ${userId}`);
  }
}

/**
 * v0.3.0 message-bug fix: 用 AGENT_NAME 反查 USER_ID (给 sendMessage 白名单用)
 * @param {string} agentName
 * @returns {string|null} USER_ID 或 null (未注册)
 */
export function lookupUserIdByAgentName(agentName) {
  return bridgeState.agent_names?.[agentName] || null;
}

/**
 * v0.3.0 fix #1: 反向查 — 用 USER_ID 找 AGENT_NAME (给 scene 操作统一 namespace 用)
 *
 * 背景: scene 操作的 allowed_agents / user / owner 字段都按 AGENT_NAME 存,
 *       但 tool handler 调时可能传 USER_ID. 需要先反查 USER_ID 对应的 AGENT_NAME 才能
 *       跟 allowed_agents 匹配.
 *
 * 实现: O(n) 扫 agent_names 找 value === userId 的 key
 * 规模: agent_names 通常 < 100, 扫一遍可接受
 *
 * @param {string} userId
 * @returns {string|null} AGENT_NAME 或 null
 */
export function lookupAgentNameByUserId(userId) {
  if (!userId || !bridgeState.agent_names) return null;
  for (const [name, uid] of Object.entries(bridgeState.agent_names)) {
    if (uid === userId) return name;
  }
  return null;
}

/**
 * v0.3.0 message-bug fix (loadState 阶段): 在 USER_ID 注入后立即把当前 MEMORY_AGENT_NAME
 * 写到 agent_names 映射. 效果: 用户配完 MEMORY_AGENT_NAME 启动 bridge 即可被对端
 * send_message(to=AGENT_NAME) 命中白名单, 不必等第一次 capture_turn.
 *
 * 必须在 setUSER_ID(uid) 之后调, 内部复用 registerSessionByName (幂等, 多次调安全).
 *
 * 6 个调用点 (loadState 内):
 *   1. env UID path 注入 envUid 后
 *   2. 不存在 state 文件 → autoGen
 *   3. 损坏 JSON → autoGen (恢复)
 *   4. version mismatch → autoGen (迁移)
 *   5. 正常加载 → 持久化的 user_id (可能补生成)
 *   6. catch fallback → autoGen
 */
function applyAgentNameMapping(userId) {
  if (!userId) return;  // setUSER_ID 还没跑过, 跳过
  const agentName = process.env.MEMORY_AGENT_NAME;
  if (!agentName) return;  // loadState 顶部已校验必填, 这里只是防御
  registerSessionByName(agentName, userId);
}
