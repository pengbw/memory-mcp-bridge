#!/usr/bin/env python3
"""Mock Gateway for v0.2.4 Batch 2 smoke test.

返回混合 agent 的 L1 records (3 trae-backend + 2 opencode-frontend),
按 gateway formatSearchResponse 真实文本格式.
"""
import json
from http.server import HTTPServer, BaseHTTPRequestHandler
import sys

# 5 个 L1 records (混合 trae-backend + opencode-frontend)
# 注意: 完全按 memory-search.ts formatSearchResponse 格式:
#   lines.push(`- **[${item.type}]**${priorityStr}${sceneStr}${scoreStr}`);
#   lines.push(`  ${item.content}`);
MIXED_L1_TEXT = """Found 5 matching memories:

- **[persona]** (priority: 50) [scene: trae-pref] (score: 0.950)
  trae-backend 偏好: 用 FastAPI

- **[persona]** (priority: 50) [scene: trae-pref] (score: 0.900)
  trae-backend 学到: SQL 注入要预编译

- **[instruction]** (priority: 60) [scene: trae-instr] (score: 0.850)
  trae-backend 习惯: 中文回复

- **[persona]** (priority: 50) [scene: opencode-pref] (score: 0.750)
  opencode-frontend 偏好: 用 Vue3 Composition API

- **[episodic]** (priority: 30) [scene: opencode-note] (score: 0.700)
  opencode-frontend 笔记: Tailwind 配置很绕
"""

EMPTY_L1_TEXT = "No matching memories found."


class MockHandler(BaseHTTPRequestHandler):
    def _ok(self, payload):
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.end_headers()
        self.wfile.write(json.dumps(payload).encode())

    def do_GET(self):
        if self.path == '/health':
            return self._ok({"version": "0.3.6-mock-batch2", "uptime": 200, "stores": {"vectorStore": True, "embeddingService": True}})

    def do_POST(self):
        if self.path == '/capture':
            return self._ok({"l0_recorded": 1, "scheduler_notified": True})
        if self.path == '/session/end':
            return self._ok({"flushed": True, "l1_distilled": 0})
        if self.path == '/recall':
            return self._ok({"context": "[mock-batch2] no context", "strategy": "mock", "memory_count": 0})
        if self.path == '/search/memories':
            return self._ok({"results": MIXED_L1_TEXT, "total": 5, "strategy": "hybrid"})
        if self.path == '/search/conversations':
            return self._ok({"results": "Found 0 matching message(s):\n", "total": 0})
        return self._ok({})

    def log_message(self, *args): pass


if __name__ == '__main__':
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 9999
    print(f"mock-gateway-batch2 listening on 127.0.0.1:{port}", flush=True)
    print("READY", flush=True)
    HTTPServer(('127.0.0.1', port), MockHandler).serve_forever()
