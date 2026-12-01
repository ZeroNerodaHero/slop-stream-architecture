import http.server
import os
import sys
import threading

FLAG = sys.argv[1]
TOKEN = sys.argv[2]
BIND = sys.argv[3] if len(sys.argv) > 3 else "127.0.0.1"
BODY = (sys.argv[4] if len(sys.argv) > 4 else "node-api").encode()
PORTS = tuple(int(p) for p in sys.argv[5].split(",")) if len(sys.argv) > 5 else ((4000,) if len(sys.argv) > 4 else (4000, 4300))


class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        port = self.server.server_address[1]
        if port == 4300 and self.headers.get("authorization") != f"Bearer {TOKEN}":
            self.send_response(401)
            self.end_headers()
            return
        down = os.path.exists(FLAG) or os.path.exists(f"{FLAG}-{port}")
        self.send_response(500 if down else 200)
        self.end_headers()
        if port == 4000:
            self.wfile.write(b'{"ok":true,"pages":false}' if os.path.exists(FLAG + "-nopages") else BODY)
        elif port == 4300:
            self.wfile.write(b'{"ok":true,"build":"oldbuild"}')
        else:
            self.wfile.write(BODY + b":" + str(port).encode())

    def log_message(self, *a):
        pass


class Server(http.server.ThreadingHTTPServer):
    def handle_error(self, request, client_address):
        pass


for p in PORTS:
    s = Server((BIND, p), H)
    threading.Thread(target=s.serve_forever, daemon=True).start()
threading.Event().wait()
