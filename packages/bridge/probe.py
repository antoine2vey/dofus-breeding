#!/usr/bin/env python3
"""
probe.py — scriptable client for the dofus-native plugin.

The plugin (injected into Dofus.exe) exposes a TCP JSON-RPC line protocol on
127.0.0.1:47777. This script is the "call game functions from outside" demo:
anything that can open a socket can drive the game.

Usage:
    python probe.py ping
    python probe.py readprices
    python probe.py classinfo Core.UILogic.TradeCenter.Sell.AuctionHouseSell
    python probe.py call Core.UILogic.TradeCenter.Sell.AuctionHouseSell UpdateTax
    python probe.py call <klass> <method> '[arg1, arg2, ...]'

As a library:
    import probe
    probe.rpc({"cmd": "readprices"})
"""

import json
import socket
import sys

HOST, PORT = "127.0.0.1", 47777
TIMEOUT = 20.0


def rpc(cmd: dict, timeout: float = TIMEOUT) -> dict:
    """Send one JSON command, return the parsed response."""
    with socket.create_connection((HOST, PORT), timeout=timeout) as s:
        s.sendall((json.dumps(cmd) + "\n").encode("utf-8"))
        buf = b""
        while not buf.endswith(b"\n"):
            chunk = s.recv(4096)
            if not chunk:
                break
            buf += chunk
    return json.loads(buf.decode("utf-8"))


def main() -> None:
    if len(sys.argv) < 2:
        print(__doc__)
        return
    cmd = sys.argv[1]
    if cmd == "ping":
        r = rpc({"cmd": "ping"})
    elif cmd == "readprices":
        r = rpc({"cmd": "readprices"})
    elif cmd == "classinfo":
        r = rpc({"cmd": "classinfo", "klass": sys.argv[2]})
    elif cmd == "call":
        args = json.loads(sys.argv[4]) if len(sys.argv) > 4 else []
        r = rpc({"cmd": "call", "klass": sys.argv[2], "method": sys.argv[3], "args": args})
    else:
        print(f"unknown command: {cmd}")
        return
    print(json.dumps(r, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
