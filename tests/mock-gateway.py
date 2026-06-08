#!/usr/bin/env python3
"""Mock Gateway for v0.2.5 Batch 1 smoke test.

支持 v0.2.4 endpoint (/capture, /session/end, /recall, /search/memories, /search/conversations, /health)
+ v0.2.5 新 endpoint (/conversations 用于 capture_turn 通用接口).
"""
import json
import time
from http.server import HTTPServer, BaseHTTPRequestHandler
import sys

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
            return self._ok({"version": "0.3.6-mock-v0.2.5", "uptime": 200, "stores": {"vectorStore": True, "embeddingService": True}})

    def do_POST(self):
        # v0.2.4 endpoints (compat)
        if self.path == '/capture':
            return self._ok({"id": f"c-{int(time.time()*1000)}", "l0_recorded": 1, "scheduler_notified": True})
        if self.path == '/session/end':
            return self._ok({"flushed": True, "l1_distilled": 0})
        if self.path == '/recall':
            return self._ok({"context": "[mock-v0.2.5] no context", "strategy": "mock", "memory_count": 0})
        # v0.2.5 新 endpoint (通用 conversations 写接口)
        if self.path == '/conversations':
            return self._ok({"id": f"c-{int(time.time()*1000)}", "l0_recorded": 1, "scheduler_notified": True})
        # search endpoints
        if self.path == '/search/memories':
            return self._ok({"results": MIXED_L1_TEXT, "total": 5, "strategy": "hybrid"})
        if self.path == '/search/conversations':
            return self._ok({"results": "Found 0 matching message(s):\n", "total": 0})
        return self._ok({})

    def log_message(self, *args): pass


if __name__ == '__main__':
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 9999
    print(f"mock-gateway-v0.2.5 listening on 127.0.0.1:{port}", flush=True)
    print("READY", flush=True)
    HTTPServer(('127.0.0.1', port), MockHandler).serve_forever()
