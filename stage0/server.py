"""ClipRead Stage 0 — 本地测试收集服务。

同时承担两个角色：
  1. 提供测试页 /index.html
  2. 接收 /report 上报，落盘为 JSON

用法: python server.py <port> <out.json>
"""
import json
import sys
import os
from http.server import BaseHTTPRequestHandler, HTTPServer

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
OUT = sys.argv[2] if len(sys.argv) > 2 else "report.json"
PAGE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "page", "index.html")


class Handler(BaseHTTPRequestHandler):
    def _send(self, code, body, ctype="text/html; charset=utf-8"):
        data = body if isinstance(body, bytes) else body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path in ("/", "/index.html"):
            with open(PAGE, "rb") as f:
                self._send(200, f.read())
        elif self.path.startswith("/") and ".." not in self.path:
            cand = os.path.join(os.path.dirname(PAGE), self.path.lstrip("/"))
            if os.path.isfile(cand):
                with open(cand, "rb") as f:
                    self._send(200, f.read())
                return
            self._send(404, "not found", "text/plain; charset=utf-8")
        else:
            self._send(404, "not found", "text/plain; charset=utf-8")

    def do_POST(self):
        if self.path != "/report":
            self._send(404, "not found", "text/plain; charset=utf-8")
            return
        n = int(self.headers.get("Content-Length", 0))
        raw = self.rfile.read(n)
        try:
            payload = json.loads(raw.decode("utf-8"))
        except Exception as e:
            self._send(400, str(e), "text/plain; charset=utf-8")
            return
        with open(OUT, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, indent=2)
        print("REPORT SAVED ->", OUT, flush=True)
        self._send(200, '{"ok":true}', "application/json")

    def log_message(self, fmt, *args):
        print("[http]", fmt % args, flush=True)


if __name__ == "__main__":
    HTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
