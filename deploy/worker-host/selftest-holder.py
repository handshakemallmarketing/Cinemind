#!/usr/bin/env python3
"""CM-009 (CM-R40) kernel enforcement self-test holder. Run it INSIDE a fresh network namespace:  unshare -n python3 selftest-holder.py <ruleset.nft>
It brings loopback up, listens on a set of test addresses (the whole 127.0.0.0/8 is local), loads the ruleset exactly as rendered for production
(with 127.0.0.x test addresses), prints READY and its pid, then waits for a line on stdin. Another process enters this namespace with nsenter and probes.
This tests the REAL Linux packet filter with the PRODUCTION rules; it is not a test of a cloud host, a provider network or an external route."""
import socket, fcntl, struct, subprocess, sys, threading, os
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
ifr = struct.pack('16sH14s', b'lo', 0, b'')
fl = struct.unpack('16sH14s', fcntl.ioctl(s, 0x8913, ifr))[1]
fcntl.ioctl(s, 0x8914, struct.pack('16sH14s', b'lo', fl | 1, b''))
def listen(addr, port):
    l = socket.socket(); l.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); l.bind((addr, port)); l.listen(16)
    def loop():
        while True:
            try: c, _ = l.accept(); c.close()
            except Exception: return
    threading.Thread(target=loop, daemon=True).start()
for a, p in [("127.0.0.2", 443), ("127.0.0.2", 8443), ("127.0.0.2", 22), ("127.0.0.3", 443), ("127.0.0.4", 443), ("127.0.0.5", 53), ("127.0.0.6", 3128), ("127.0.0.1", 9999), ("127.0.0.4", 22)]:
    listen(a, p)
r = subprocess.run(["nft", "-f", sys.argv[1]], capture_output=True, text=True)
if r.returncode != 0: print("NFT_FAILED", r.stderr, flush=True); sys.exit(1)
print("READY", os.getpid(), flush=True)
for line in sys.stdin:
    cmd = line.strip()
    if cmd == "flush": subprocess.run(["nft", "flush", "ruleset"]); print("FLUSHED", flush=True)
    elif cmd == "hash": print(subprocess.run("nft -s list ruleset | sha256sum | cut -d' ' -f1", shell=True, capture_output=True, text=True).stdout.strip(), flush=True)
    elif cmd == "quit": break
