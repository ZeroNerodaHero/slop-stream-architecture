import http.server
import os
import sys
import threading

FLAG = sys.argv[1]
TOKEN = sys.argv[2]


class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        port = self.server.server_address[1]
        if port == 4300 and self.headers.get("authorization") != f"Bearer {TOKEN}":
            self.send_response(401)
            self.end_headers()
            return
        down = os.path.exists(FLAG)
        self.send_response(500 if down else 200)
        self.end_headers()
        self.wfile.write(b"node-api" if port == 4000 else b"ok")

    def log_message(self, *a):
        pass


for p in (4000, 4300):
    s = http.server.ThreadingHTTPServer(("127.0.0.1", p), H)
    threading.Thread(target=s.serve_forever, daemon=True).start()
threading.Event().wait()
