#!/usr/bin/env python3
"""Mock Gateway for v0.2.4 Batch 3 E2E test.

返回 7 个混合 agent L1 records (3 trae + 2 opencode + 2 hermes),
与 fake-vectors-e2e.db (7 records) 完全对齐.
"""
import json
from http.server import HTTPServer, BaseHTTPRequestHandler
import sys

# 7 个 L1 records (mock 与 SQLite fake-vectors-e2e.db 一致: 5 trae + 2 hermes, 单 USER 测试)
MIXED_L1_TEXT = """Found 7 matching memories:

- **[persona]** (priority: 50) [scene: trae-pref] (score: 0.950)
  trae-backend 偏好: 用 FastAPI

- **[persona]** (priority: 50) [scene: trae-pref] (score: 0.900)
  trae-backend 学到: SQL 注入要预编译

- **[instruction]** (priority: 60) [scene: trae-instr] (score: 0.850)
  trae-backend 习惯: 中文回复

- **[persona]** (priority: 50) [scene: trae-pref] (score: 0.800)
  trae-backend 笔记: Vue3 是好框架

- **[episodic]** (priority: 30) [scene: trae-note] (score: 0.750)
  trae-backend 偏好: Tailwind 配置

- **[persona]** (priority: 50) [scene: hermes-knowledge] (score: 0.650)
  hermes 知识: hermes 用 MiniMax 模型

- **[episodic]** (priority: 30) [scene: hermes-lesson] (score: 0.600)
  hermes 教训: 0 改 Tencent 官方代码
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
            return self._ok({"version": "0.3.6-mock-batch3", "uptime": 300, "stores": {"vectorStore": True, "embeddingService": True}})

    def do_POST(self):
        if self.path == '/capture':
            return self._ok({"l0_recorded": 1, "scheduler_notified": True})
        if self.path == '/session/end':
            return self._ok({"flushed": True, "l1_distilled": 0})
        if self.path == '/recall':
            return self._ok({"context": "[mock-batch3] no context", "strategy": "mock", "memory_count": 0})
        if self.path == '/search/memories':
            return self._ok({"results": MIXED_L1_TEXT, "total": 7, "strategy": "hybrid"})
        if self.path == '/search/conversations':
            return self._ok({"results": "Found 0 matching message(s):\n", "total": 0})
        return self._ok({})

    def log_message(self, *args): pass


if __name__ == '__main__':
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 9999
    print(f"mock-gateway-batch3 listening on 127.0.0.1:{port}", flush=True)
    print("READY", flush=True)
    HTTPServer(('127.0.0.1', port), MockHandler).serve_forever()
