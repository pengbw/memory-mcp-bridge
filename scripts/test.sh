#!/usr/bin/env bash
# memory-bridge 一键测试脚本 (the user测试用)
# 作用: 跑 8 个测试套件，验证 151/151 全绿
# 跑法: bash test.sh

set -uo pipefail

# 切到项目根
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
cd "$PROJECT_DIR"

# 默认 L1 enabled (v0.2.4 老测试 + v0.2.5 units/result-ref/scene-blocks 都假设 L1 enabled)
# M2 messages-e2e 单独跑 (下面会覆盖这个变量)
export MEMORY_L1_DISABLE=0
export MEMORY_SQLITE_PATH="/tmp/memory-bridge-test.db"
export MEMORY_BRIDGE_STATE_PATH="/tmp/memory-bridge-test-state.json"

# 删旧的测试状态
rm -f "$MEMORY_SQLITE_PATH" "$MEMORY_BRIDGE_STATE_PATH"

echo "🧪 memory-bridge v0.2.5 全量测试"
echo "   SQLite: $MEMORY_SQLITE_PATH"
echo "   State:  $MEMORY_BRIDGE_STATE_PATH"
echo "   L1:     $MEMORY_L1_DISABLE"
echo ""

TOTAL_PASS=0
TOTAL_FAIL=0
SUITE_COUNT=0

run_suite() {
  local name="$1"
  local file="$2"
  SUITE_COUNT=$((SUITE_COUNT + 1))

  echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
  echo "▶ [$SUITE_COUNT] $name"
  echo "   file: tests/$file"
  echo ""

  if [[ ! -f "tests/$file" ]]; then
    echo "   ❌ 测试文件不存在"
    TOTAL_FAIL=$((TOTAL_FAIL + 1))
    return
  fi

  if node "tests/$file"; then
    TOTAL_PASS=$((TOTAL_PASS + 1))
    echo "   ✅ PASS"
  else
    TOTAL_FAIL=$((TOTAL_FAIL + 1))
    echo "   ❌ FAIL"
  fi
  echo ""
}

# 8 个测试套件
# M2 E2E 单独跑：关 L1 backfill (避免多个子进程同时跑 backfill 抢文件)
run_suite_e2e() {
  local name="$1"
  local file="$2"
  SUITE_COUNT=$((SUITE_COUNT + 1))
  echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
  echo "▶ [$SUITE_COUNT] $name (MEMORY_L1_DISABLE=1)"
  echo "   file: tests/$file"
  echo ""
  if [[ ! -f "tests/$file" ]]; then
    echo "   ❌ 测试文件不存在"
    TOTAL_FAIL=$((TOTAL_FAIL + 1))
    return
  fi
  if MEMORY_L1_DISABLE=1 node "tests/$file"; then
    TOTAL_PASS=$((TOTAL_PASS + 1))
    echo "   ✅ PASS"
  else
    TOTAL_FAIL=$((TOTAL_FAIL + 1))
    echo "   ❌ FAIL"
  fi
  echo ""
}

run_suite "W1 v0.2.4 老回归 (Batch 1)" "test-v0.2.4-batch1.mjs"
run_suite "W1 v0.2.4 哈希过滤 (Batch 2)" "test-v0.2.4-batch2.mjs"
run_suite "W1 v0.2.4 完整 E2E (Batch 3)" "test-v0.2.4-batch3.mjs"
run_suite "M1 模块化 + hotfix 单元测试" "test-v0.2.5-units.mjs"
run_suite "M2 消息层单元测试" "test-v0.2.5-messages.mjs"
run_suite_e2e "M2 消息层 E2E 跨 agent" "test-v0.2.5-messages-e2e.mjs"
run_suite "M3 场景块单元测试" "test-v0.2.5-scene-blocks.mjs"
run_suite "M4 result_ref 回溯锚点" "test-v0.2.5-result-ref.mjs"

echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "📊 测试总览"
echo "   套件: $SUITE_COUNT"
echo "   PASS: $TOTAL_PASS"
echo "   FAIL: $TOTAL_FAIL"
echo ""

if [[ $TOTAL_FAIL -eq 0 ]]; then
  echo "✅ 全部测试通过 (预期 8/8)"
  echo ""
  echo "🎉 memory-bridge v0.2.5 可上生产"
  exit 0
else
  echo "❌ 有测试失败，请看上面日志"
  exit 1
fi
