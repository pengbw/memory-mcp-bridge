# v0.2.5 实施计划

## 范围（23 项 = M1.0 重构 4 + M1 hotfix 8 + M2 消息 3 + M3 L2 桥 4 + M4 回溯 4）

### M1.0 模块化重构（4 项）
- 拆 `src/` 框架（config/logger/storage/l1-index/l1-filter/hash）
- 拆 `src/tools/` 9 文件 + 重写 description（清晰模板）
- 写 server.js 入口（~50 行）
- 跑回归 90/90 不破

### M1 hotfix 优化（8 项）
1. `gateway()` 10s timeout
2. 启动 backfill 去重
3. `end_session` backfill 去重
4. `recall_context` client filter
5. 删除 query 污染
6. `search_conversations` 正则降级
7. 错误信息脱敏
8. 补单元测试（≥ 20 case）

### M2 消息服务（3 项）
9. `send_message` 工具（写共享区 + L1 索引）
10. `read_messages` 工具（pull-based 拉最新）
11. 共享 namespace 机制（白名单 OR `shared:%`）

### M3 L2 scene_blocks 桥接（4 项）
12. `search_scene_blocks` MCP 工具
13. SQLite scene_blocks 查询 + client filter
14. bridge_state 索引扩展（L2 索引）
15. M3 E2E 测试

### M4 双向可回溯（4 项）
16. L1 record schema 加 `result_ref` 字段（SQLite ALTER）
17. `capture_turn` / `end_session` 写 `result_ref`
18. `search_memories` 召回结果格式加 `result_ref` 行
19. M4 E2E 测试

## 验证矩阵

| 维度 | v0.2.4 | v0.2.5 |
|---|---|---|
| 回归（Batch 1-3） | 90/90 | 90/90（不破） |
| M1 单元测试 | — | ≥ 20/20 |
| M2 消息 E2E | — | ≥ 10/10 |
| M3 L2 桥 E2E | — | ≥ 6/6 |
| M4 回溯 E2E | — | ≥ 4/4 |
| **总计** | 90/90 | **≥ 130/130** |

## 节奏（4 周，批次化验证推进）

| 周 | 模块 | 里程碑 | 验证 |
|---|---|---|---|
| W1 | M1.0 重构 + M1 hotfix 8 项 | 8 项全过 | ≥ 20/20 单元测试 + 90/90 回归 |
| W2 | M2 消息服务 3 项 | 3 项全过 | ≥ 10/10 E2E |
| W3 | M3 L2 桥接 4 项 | 4 项全过 | ≥ 6/6 E2E |
| W4 | M4 双向可回溯 4 项 + 收尾 | **v0.2.5 完工** | **130/130 ✅** |

## MCP 工具 description 模板（让 AI 立马明白）

```
[WHAT] 1 句功能
[WHEN] 何时调用
[INPUT] 参数: { key: '类型 — 含义（示例）' }
[OUTPUT] 返回结构
[EXAMPLE] 典型调用
[DON'T] 反例（什么场景不要用）
```

## 不做（保持版本边界）
- P2 锦上添花（描述精简/JSDoc/日志结构化）→ v0.2.6
- L3 Persona 画像桥接 → v0.2.6+
- Mermaid Canvas 短期任务线 → v0.3.0
