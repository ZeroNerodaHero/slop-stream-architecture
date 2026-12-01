import base64
import os
import socket
import struct
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from ws_echo import read_frame


def connect(port, path):
    s = socket.create_connection(("127.0.0.1", port), timeout=5)
    key = base64.b64encode(os.urandom(16)).decode()
    s.sendall(f"GET {path} HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n".encode())
    f = s.makefile("rb")
    status = f.readline().decode()
    while f.readline().strip():
        pass
    if " 101 " not in status:
        raise SystemExit(f"{path}: {status.strip()}")
    return s, f


def send(s, text):
    data = text.encode()
    mask = os.urandom(4)
    body = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
    s.sendall(bytes([0x81, 0x80 | len(data)]) + mask + body)


def alive(s, f):
    try:
        send(s, "ping")
        op, data = read_frame(f)
        return op == 1 and data == b"ping"
    except (OSError, struct.error):
        return False


def main():
    port, flag = int(sys.argv[1]), sys.argv[2]
    paths = sys.argv[3:]
    socks = {p: connect(port, p) for p in paths}
    print(" ".join("alive" if alive(*socks[p]) else "closed" for p in paths), flush=True)
    while not os.path.exists(flag):
        time.sleep(0.2)
    print(" ".join("alive" if alive(*socks[p]) else "closed" for p in paths), flush=True)


if __name__ == "__main__":
    main()
