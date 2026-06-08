# 跨机消息中继 (方案 D) 部署指南

## 为什么需要这个

TencentDB-Agent-Memory gateway v0.3.6 **不提供 messaging endpoint**（无 `/messages`、`/inbox` 等）。
当两台电脑上的 bridge 想互发私信时，gateway 帮不上忙。

为支持跨机通信，bridge 自带一个轻量 relay server（`scripts/relay-server.js`）。
它只是把 v0.2.4 就在的本地 SQLite 消息表，搬到了一个独立进程，
两台电脑都连这个进程，从而实现"两台电脑→同一份消息事实源"。

```
┌─────────────────┐                        ┌──────────────────┐
│ 电脑 A (trae)   │                        │ 电脑 B (opencode) │
│                 │                        │                  │
│ ┌─────────────┐ │                        │ ┌──────────────┐ │
│ │ bridge MCP  │ │                        │ │ bridge MCP   │ │
│ │ server.js   │ │                        │ │ server.js    │ │
│ └──────┬──────┘ │                        │ └──────┬───────┘ │
│   本地 SQLite    │                        │  本地 SQLite    │
│   (cache)       │                        │  (cache)        │
└────────┬────────┘                        └───────┬──────────┘
         │      POST/GET  ┌─────────────┐         │
         └───────────────▶│   RELAY     │◀────────┘
                            │  39.106.130.127:8421
                            │  (或局域网其他机器)
                            └─────────────┘
```

## 部署步骤

### 1. 在一台稳定机器上启 relay

**位置选择**：
- 你已经有一台腾讯云机器跑 gateway (`39.106.130.127:8420`)，可以直接复用同一台
- 或者家里某台 24/7 开的机器（需有公网 IP 或内网穿透）

**启动命令**：

```bash
# 在 relay 机器上:
cd /path/to/memory-bridge-v0.3.0

# 必备环境变量:
export MEMORY_RELAY_PORT=8421                            # 避开 gateway 8420
export MEMORY_RELAY_TOKEN='<自己挑一个 16+ 字符的 secret>'  # 跟 bridge 共享
export MEMORY_RELAY_DB=/var/lib/memory-bridge/relay.sqlite  # 持久化路径

# 后台跑 (systemd / pm2 / nohup 任选):
nohup node scripts/relay-server.js > /var/log/memory-relay.log 2>&1 &
```

**健康检查**：

```bash
curl http://<relay-host>:8421/health
# {"status":"ok","service":"memory-bridge-relay","version":"0.3.0","uptime_sec":1234,"msg_count":0}
```

**未设 token 的风险**：`relay-server.js` 会在启动时 WARN，但路由仍然开放。
**生产环境务必设 token**，并在客户端也配上。

### 2. 在两台电脑的 MCP 配置里加 4 行

#### trae-config.json (电脑 A)
```json
{
  "mcpServers": {
    "memory": {
      "command": "node",
      "args": ["__SERVER_JS_PATH__"],
      "env": {
        "MEMORY_GATEWAY_URL": "http://39.106.130.127:8420",
        "MEMORY_GATEWAY_TOKEN": "<你的 gateway token>",
        "MEMORY_AGENT_NAME": "trae-backend",
        "MEMORY_DEFAULT_SESSION": "trae_default",
        "MEMORY_RELAY_URL": "http://39.106.130.127:8421",
        "MEMORY_RELAY_TOKEN": "<跟 relay 服务端一致>"
      }
    }
  }
}
```

#### opencode-config.json (电脑 B)
```json
{
  "mcpServers": {
    "memory": {
      "command": "node",
      "args": ["__SERVER_JS_PATH__"],
      "env": {
        "MEMORY_GATEWAY_URL": "http://39.106.130.127:8420",
        "MEMORY_GATEWAY_TOKEN": "<你的 gateway token>",
        "MEMORY_AGENT_NAME": "opencode-frontend",
        "MEMORY_DEFAULT_SESSION": "opencode_default",
        "MEMORY_RELAY_URL": "http://39.106.130.127:8421",
        "MEMORY_RELAY_TOKEN": "<跟 relay 服务端一致>"
      }
    }
  }
}
```

### 3. 重启两台 IDE / bridge 进程

让两台机器的 bridge 重新加载配置。

### 4. 验证跨机通信

在电脑 A 的 trae 里：
```
send_message({ to: 'opencode-frontend', content: 'hello from A' })
```

在电脑 B 的 opencode 里：
```
read_messages({ type: 'private' })
```

应该看到消息。

## 行为说明

### send_message
1. **本地写**：先写本机 SQLite cache（`MEMORY_SQLITE_PATH` 下的 `messages` 表）
2. **异步推 relay**：`fetch POST /messages` 到 `MEMORY_RELAY_URL`，带 `client_msg_id` (UUID) 做幂等
3. **失败不阻断**：relay 不可达 → log WARN → 本地写入仍 ok

返回结果示例：
```json
{ "ok": true, "id": 42, "type": "private", "client_msg_id": "982a7b94-..." }
```

### read_messages
1. **本地读**：先查本机 SQLite cache
2. **异步拉增量**：`fetch GET /messages?since=<本地最新 created_at>`，合并到本地
3. **失败降级**：relay 不可达 → log WARN → 仍返本地 cache（可能漏新消息）

返回结果示例（meta 多了 `source`）：
```json
{
  "content": [{ "type": "text", "text": "Found 1 message(s):\n\n- ..." }],
  "isError": false,
  "meta": { "count": 1, "source": "relay+local" }
}
```

`source` 取值：
- `"local"` — 未配 `MEMORY_RELAY_URL`（纯本地模式）
- `"relay+local"` — 配了且 relay 拉到了新消息
- `"relay_failed"` — 配了但 relay 不可达，**降级用本地**

## 故障排查

| 症状 | 可能原因 | 排查 |
|---|---|---|
| 两台电脑都看不到对方消息 | relay 没启 / token 不一致 | `curl http://relay:8421/health` + 检查两侧 `MEMORY_RELAY_TOKEN` |
| 一台看不到另一台 | 一侧没设 `MEMORY_RELAY_URL` | 检查 config + 重启 bridge |
| 消息延迟数小时才到 | relay pull 失败 | 查 bridge stderr `[memory-bridge] relay pull failed: ...` |
| 重复消息 | `client_msg_id` 冲突（UUID 几乎不会撞） | 查 relay 日志 `deduped: true` 应大多数；偶发可忽略 |
| 离线发送后再上线 | 离线时 send 只写本地；下次 read 会 pull relay 历史 | 这是设计行为，不算 bug |

## 安全注意

- `MEMORY_RELAY_TOKEN` 跟 `MEMORY_GATEWAY_TOKEN` **同等级别的 secret**，别 commit 到 git
- relay 监听 `0.0.0.0:8421`（公网可达），务必设 token
- relay 持久化消息到 `MEMORY_RELAY_DB`，**不限保留期**，定期清理旧消息：

```sql
-- 在 relay 机器上:
sqlite3 /var/lib/memory-bridge/relay.sqlite \
  "DELETE FROM messages WHERE created_at < datetime('now', '-30 days');"
```

## 进阶: 高可用

如果 relay 挂了，两个 bridge 都降级到本地 cache，新消息会丢失（除非重启时 pull）。
要做高可用：

1. **多 relay**：暂时不支持（bridge 只配一个）。要做需要改 relay-client 加 retry/queue
2. **数据持久化**：relay 本身用 SQLite atomic write (tmp + rename)，进程崩了不损坏数据
3. **备份**：定期 `cp relay.sqlite backup-$(date).sqlite`

## 不启 relay 也能用

如果两台电脑**不需要**跨机消息（只用 capture_turn 走 gateway 共享记忆），不设 `MEMORY_RELAY_URL` 即可。
- `send_message` / `read_messages` 仍能用，**仅限同机进程**
- 跨机场景改用 `capture_turn` 把消息标 `[for:AGENT_NAME]`，对端 `search_memories` 搜
