# TCP redirect proxy for the Dofus game socket (WinDivert/pydivert).
#
# The game server is a raw IP, so there is nothing to rewrite in a hosts file. Instead:
#   * client → server packets are retargeted to 127.0.0.1:5555 (our listener)
#   * our listener replies as 127.0.0.1:5555 and the src is rewritten back to the real server,
#     so the client's socket keeps believing it talks to the server
#
# The proxy terminates TCP on both legs, which is what makes injection trivial: our server-side
# socket is a plain socket, and anything we write on it arrives as if the client had sent it.
#
# Run elevated (WinDivert needs a driver):
#   python scripts/live-re/proxy.py --game 54.229.21.174:5555
#
# Control channel (127.0.0.1:5599):
#   GET  /status          active connections + counters
#   GET  /types           per-type message counts seen from the server
#   POST /inject          body = hex of a COMPLETE frame (length prefix included), sent to the game
#   POST /inject-body     body = {type, body_hex} and builds the Any envelope itself

import argparse
import binascii
import collections
import json
import socket
import struct
import sys
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer

import pydivert

UPSTREAM_BIND = 5556
LISTEN_PORT = 5555
CONTROL_PORT = 5599
TYPE_PREFIX = b"type.ankama.com/"

counters = collections.Counter()
state = {"upstream": 0, "downstream": 0, "injected": 0, "connections": []}
# client ephemeral port → game server IP of that flow (the address the client believes in)
peers = {}
# rolling taps for the agent: {seq, t, type, hex}
c2s_log = collections.deque(maxlen=200)
s2c_log = collections.deque(maxlen=600)
tap_seq = 0
lock = threading.Lock()


def log(msg):
    # The console codepage cannot encode every character we print (e.g. arrows); a raise here used
    # to kill the accept thread, so encoding failures must never escape.
    try:
        print(f"[proxy] {msg}", flush=True)
    except Exception:
        try:
            print(f"[proxy] {str(msg).encode('ascii', 'replace').decode()}", flush=True)
        except Exception:
            pass


# ── varint / framing helpers (mirror of packages/protocol) ────────────────
def read_varint(buf, off):
    shift = 0
    value = 0
    while off < len(buf):
        b = buf[off]
        off += 1
        value |= (b & 0x7F) << shift
        if not b & 0x80:
            return value, off
        shift += 7
        if shift > 28:
            return None, off
    return None, off


def write_varint(n):
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        out.append(b | (0x80 if n else 0))
        if not n:
            return bytes(out)


def frames(buf):
    out = []
    off = 0
    while off < len(buf):
        n, off = read_varint(buf, off)
        if n is None or n == 0 or off + n > len(buf):
            break
        out.append(buf[off : off + n])
        off += n
    return out


def envelope(type_name: str, body: bytes) -> bytes:
    url = TYPE_PREFIX + type_name.encode()
    any_msg = b"\x0a" + write_varint(len(url)) + url + b"\x12" + write_varint(len(body)) + body
    env = b"\x08" + write_varint(1 << 64)  # seq = -1 (10-byte varint of 2^64)
    env = b"\x08" + b"\xff" * 9 + b"\x01" + b"\x12" + write_varint(len(any_msg)) + any_msg
    payload = b"\x12" + write_varint(len(env)) + env
    return write_varint(len(payload)) + payload


def type_of(frame: bytes):
    i = frame.find(TYPE_PREFIX)
    if i < 0:
        return None
    j = i + len(TYPE_PREFIX)
    return frame[j : j + 3].decode("latin1", "replace")


# ── connection handling ───────────────────────────────────────────────────
def body_of(frame: bytes):
    """Strip the env/Any wrapper: body = Any field 2, type = Any field 1."""
    i = frame.find(TYPE_PREFIX)
    if i < 0:
        return None, None
    t = frame[i + len(TYPE_PREFIX) : i + len(TYPE_PREFIX) + 3].decode("latin1", "replace")
    # the Any body follows the type url as field 2 (0x12 <len> <body>)
    j = i + len(TYPE_PREFIX) + 3
    if j >= len(frame) or frame[j] != 0x12:
        return t, b""
    n, off = read_varint(frame, j + 1)
    if n is None:
        return t, b""
    return t, frame[off : off + n]


def pump_upstream(conn, upstream):
    """client → server, recording requests as they pass"""
    try:
        while True:
            data = conn.recv(65536)
            if not data:
                break
            upstream.sendall(data)
            with lock:
                state["upstream"] += len(data)
            for f in frames(data):
                t, b = body_of(f)
                if t:
                    with lock:
                        tap_seq += 1
                        c2s_log.append({"seq": tap_seq, "t": time.time(), "type": t, "hex": b.hex()})
    except OSError:
        pass
    finally:
        try:
            upstream.shutdown(socket.SHUT_WR)
        except OSError:
            pass
        try:
            upstream.close()
        except OSError:
            pass


def pump_downstream(conn, upstream):
    """server → client, passing frames through to the control log"""
    try:
        while True:
            data = upstream.recv(65536)
            if not data:
                break
            for f in frames(data):
                t, b = body_of(f)
                if t:
                    with lock:
                        counters[t] += 1
                        tap_seq += 1
                        s2c_log.append({"seq": tap_seq, "t": time.time(), "type": t, "hex": b.hex()})
            conn.sendall(data)
            with lock:
                state["downstream"] += len(data)
    except OSError:
        pass
    finally:
        try:
            conn.shutdown(socket.SHUT_WR)
        except OSError:
            pass


def accept_loop(game_host, game_port):
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("0.0.0.0", LISTEN_PORT))
    srv.listen(4)
    log(f"listening on 0.0.0.0:{LISTEN_PORT} (server learned per flow)")
    while True:
        try:
            conn, peer = srv.accept()
        except OSError as err:
            log(f"accept failed: {err}")
            time.sleep(0.5)
            continue
        conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        with lock:
            target = peers.get(peer[1]) or state.get("discovered") or game_host
        upstream = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        # A fixed source port keeps our own outbound packets out of the redirect filter. The port is
        # reused immediately (SO_REUSEADDR) and the socket is closed hard (SO_LINGER 0), otherwise the
        # second connection fails with WinError 10048 while the previous socket sits in TIME_WAIT.
        upstream.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        upstream.setsockopt(
            socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0)
        )
        for attempt in range(20):
            try:
                upstream.bind(("0.0.0.0", UPSTREAM_BIND))
                break
            except OSError as err:
                if attempt == 19:
                    log(f"cannot bind upstream source port {UPSTREAM_BIND}: {err}")
                else:
                    time.sleep(0.15)
        upstream.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        try:
            upstream.connect((target, game_port))
        except OSError as err:
            log(f"upstream connect to {target}:{game_port} failed: {err}")
            conn.close()
            continue
        except Exception as err:
            log(f"upstream connect crashed: {err}")
            conn.close()
            continue
        log(f"connection from {peer[0]}:{peer[1]} → {target}:{game_port}")
        with lock:
            if "upstream" not in state["connections"]:
                state["connections"].append("upstream")
            state["sock"] = upstream
        threading.Thread(target=pump_upstream, args=(conn, upstream), daemon=True).start()
        threading.Thread(target=pump_downstream, args=(conn, upstream), daemon=True).start()


def send_to_game(frame: bytes) -> bool:
    with lock:
        sock = state.get("sock")
        if not sock:
            return False
    try:
        sock.sendall(frame)
        with lock:
            state["injected"] += 1
        return True
    except OSError as err:
        log(f"inject failed: {err}")
        return False


# ── control channel ───────────────────────────────────────────────────────
class Handler(BaseHTTPRequestHandler):
    def _json(self, code, obj):
        raw = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        # Build the body under the lock, write it outside: a slow control client must never stall
        # the packet loop.
        if self.path == "/status":
            with lock:
                body = {k: v for k, v in state.items() if k != "sock"}
            return self._json(200, body)
        if self.path == "/types":
            with lock:
                body = dict(counters)
            return self._json(200, body)
        if self.path.startswith("/c2s") or self.path.startswith("/s2c"):
            after = 0
            if "?after=" in self.path:
                try:
                    after = int(self.path.split("?after=")[1])
                except ValueError:
                    after = 0
            buf = c2s_log if self.path.startswith("/c2s") else s2c_log
            with lock:
                body = {"log": [e for e in buf if e["seq"] > after], "next": tap_seq}
            return self._json(200, body)
        self._json(404, {"error": "not found"})

    def do_POST(self):
        n = int(self.headers.get("content-length") or 0)
        raw = self.rfile.read(n).decode("utf8", "replace")
        if self.path == "/inject":
            frame = binascii.unhexlify(raw.strip())
            self._json(200 if send_to_game(frame) else 409, {"sent": len(frame)})
        elif self.path == "/inject-body":
            spec = json.loads(raw)
            frame = envelope(spec["type"], binascii.unhexlify(spec["body_hex"]))
            self._json(200 if send_to_game(frame) else 409, {"sent": len(frame), "frame_hex": frame.hex()})
        else:
            self._json(404, {"error": "not found"})

    def log_message(self, *_):
        pass


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--game", default="54.229.21.174:5555")
    ap.add_argument("--client", default="", help="client LAN IP; auto-detected from the redirect if empty")
    args = ap.parse_args()
    host, port = args.game.rsplit(":", 1)
    port = int(port)

    threading.Thread(target=accept_loop, args=(host, port), daemon=True).start()
    threading.Thread(
        target=lambda: HTTPServer(("127.0.0.1", CONTROL_PORT), Handler).serve_forever(), daemon=True
    ).start()

    # Leg 1: client → game (exclude our own loopback leg, which already targets 127.0.0.1).
    # Leg 2: our replies (src 127.0.0.1:5555) → back to the client with the real server as src.
    flt = (
        f"(tcp and ip.DstAddr == {host} and tcp.DstPort == {port} and ip.SrcAddr != 127.0.0.1) or "
        f"(tcp and ip.SrcAddr == 127.0.0.1 and tcp.SrcPort == {port} and ip.DstAddr != 127.0.0.1)"
    )
    # Leg 1: client → any server :5555, excluding our own outbound (fixed sport 5556) and any reply.
    #   The packet is retargeted at the machine's own LAN address: 127.0.0.1 arriving on a physical
    #   interface is dropped by Windows, the LAN IP is not.
    # Leg 2: our replies (sport 5555, not aimed at the upstream port) get the real server as source.
    flt = (
        "(tcp and tcp.DstPort == 5555 and tcp.SrcPort != 5556 and tcp.SrcPort != 5555) or "
        f"(tcp and tcp.SrcPort == 5555 and tcp.DstPort != {UPSTREAM_BIND})"
    )
    log(f"filter: {flt}")
    while True:
        try:
            with pydivert.WinDivert(flt) as w:
                for packet in w:
                    try:
                        if packet.dst_port == 5555 and packet.src_port != 5555:
                        # client → game: remember the real server, aim the packet at ourselves
                            with lock:
                                peers[packet.src_port] = packet.dst_addr
                            if not state.get("discovered"):
                                state["discovered"] = packet.dst_addr
                                log(f"game server for this session: {packet.dst_addr}")
                            packet.dst_addr = packet.src_addr
                        else:
                            # our reply → client: restore the server as source address
                            with lock:
                                server = peers.get(packet.dst_port)
                            if not server:
                                w.send(packet)
                                continue
                            packet.src_addr = server
                        packet.recalculate_checksums()
                        w.send(packet)
                    except Exception as err:  # never let one packet kill the relay
                        log(f"packet error: {err}")
        except Exception as err:
            log(f"HANDLE died ({err}); restarting in 1s")
            time.sleep(1)


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    main()
