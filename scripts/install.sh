#!/usr/bin/env bash
# memory-bridge 一键安装脚本 (the user测试用)
# 作用: cd 到解压目录 → npm install → 复制 .env.template → .env
# 跑法: bash install.sh

set -euo pipefail

# 切到脚本所在目录的父目录（即 memory-bridge-v0.2.5/）
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
cd "$PROJECT_DIR"

echo "📦 memory-bridge v0.2.5 安装"
echo "   目录: $PROJECT_DIR"
echo ""

# 1. Node 检查
echo "▶ 检查 Node 版本..."
NODE_VER=$(node -v 2>/dev/null || echo "未安装")
echo "   Node: $NODE_VER"
if [[ "$NODE_VER" == "未安装" ]]; then
  echo "❌ Node 未安装。请先装 Node >= 18: https://nodejs.org"
  exit 1
fi
echo "   ✅ Node OK"

# 2. 装依赖
echo ""
echo "▶ 装依赖 (npm install)..."
npm install
echo "   ✅ 依赖装完"

# 3. 复制 .env.template → .env
echo ""
echo "▶ 配 .env..."
if [[ ! -f .env ]]; then
  cp .env.template .env
  echo "   ✅ 已创建 .env（请编辑填入真实 token）"
else
  echo "   ⚠️  .env 已存在，跳过（不会覆盖）"
fi

# 4. 提示下一步
echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "✅ 安装完成"
echo ""
echo "下一步:"
echo "  1. 编辑 .env 填入真实 MEMORY_GATEWAY_TOKEN (向the maintainer要)"
echo "  2. 跑测试: bash scripts/test.sh"
echo "  3. 接入 Agent: 把 server.js 路径填到 Trae/OpenCode/Cursor MCP 配置"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
