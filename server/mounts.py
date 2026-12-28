"""The mount helper (PLAN.md 2.1, 2.4): the only process that mounts.

It mounts every network library, host folder and the cache location, when
they are not plain container folders, under TARGET. TARGET is a shared bind,
so the theater container sees each mount live at /media/mounts/<id> and
reads, writes and publishes there as in any folder.

The theater asks over a private Unix socket:
  PUT /mounts   {"mounts": [{id, type, ...}]}  the mounts it wants; answers the state
  GET /mounts   the state: {id: {state: mounted | mounting | error, error}}
  GET /browse?path=/x  folders and drives on this computer, for the folder picker

The theater's adapters describe each mount. This helper forces ownership and
nosuid/nodev itself, and refuses system folders as host libraries.
It removes its mounts when it stops, and at start what an earlier run left.
"""

import http.server
import json
import os
import signal
import socketserver
import threading
import time
from urllib.parse import parse_qs, urlsplit
from mounting.browse import browse
from mounting.mount import mount, stop
from mounting.system import (
    PRIVATE,
    SOCKET,
    TARGET,
    applied,
    lock,
    mounted_at,
    mountinfo,
    retry_at,
    run,
    state,
    unmount,
    wake,
    wanted,
)


# Keep the mounts matching what the theater wants. A failed mount is tried
# again after 30 seconds; a mount whose process stopped is mounted again.
def reconcile():
    with lock:
        want = dict(wanted)
    for mount_id in list(applied):
        entry = applied[mount_id]
        dead = entry.get("process") and entry["process"].poll() is not None
        gone = not mounted_at(os.path.join(TARGET, mount_id))
        if want.get(mount_id) != entry["spec"] or dead or gone:
            stop(mount_id)
            if mount_id in want and (dead or gone):
                state[mount_id] = {"state": "error", "error": "The mount stopped; mounting again"}
    for mount_id, spec in want.items():
        if mount_id in applied or retry_at.get(mount_id, 0) > time.time():
            continue
        state[mount_id] = {"state": "mounting", "error": None}
        try:
            applied[mount_id] = {"spec": spec, "process": mount(mount_id, spec)}
            state[mount_id] = {"state": "mounted", "error": None}
            retry_at.pop(mount_id, None)
        except Exception as e:
            unmount(os.path.join(TARGET, mount_id))
            state[mount_id] = {"state": "error", "error": str(e) or e.__class__.__name__}
            retry_at[mount_id] = time.time() + 30
    for mount_id in list(state):
        if mount_id not in want:
            state.pop(mount_id, None)
            retry_at.pop(mount_id, None)


def loop():
    while True:
        try:
            reconcile()
        except Exception:
            pass
        wake.wait(5)
        wake.clear()


# TARGET at start (an earlier run's) and when stopping.
def clear():
    for m in sorted(mountinfo(), key=lambda m: -len(m["point"])):
        if m["point"].startswith(TARGET.rstrip("/") + "/"):
            unmount(m["point"])
    for name in os.listdir(TARGET):
        try:
            os.rmdir(os.path.join(TARGET, name))
        except OSError:
            pass


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"

    def log_message(self, *args):
        pass

    def reply(self, status, result):
        data = json.dumps(result).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        url = urlsplit(self.path)
        try:
            if url.path == "/mounts":
                return self.reply(200, state)
            if url.path == "/browse":
                return self.reply(200, browse(parse_qs(url.query).get("path", ["/"])[0]))
            self.reply(404, {"error": "Not found"})
        except Exception as e:
            self.reply(400, {"error": str(e)})

    def do_PUT(self):
        try:
            if urlsplit(self.path).path != "/mounts":
                return self.reply(404, {"error": "Not found"})
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))))
            want = {m.pop("id"): m for m in body.get("mounts", [])}
            with lock:
                wanted.clear()
                wanted.update(want)
            wake.set()
            self.reply(200, state)
        except Exception as e:
            self.reply(400, {"error": str(e)})


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


if __name__ == "__main__":
    os.makedirs(TARGET, exist_ok=True)
    os.makedirs(PRIVATE, exist_ok=True)
    os.chmod(PRIVATE, 0o700)
    try:
        run(["mount", "-t", "fusectl", "none", "/sys/fs/fuse/connections"])
    except OSError:
        pass
    clear()
    signal.signal(signal.SIGTERM, lambda *_: (clear(), os._exit(0)))
    threading.Thread(target=loop, daemon=True).start()
    try:
        os.unlink(SOCKET)
    except FileNotFoundError:
        pass
    with Server(SOCKET, Handler) as server:
        os.chmod(SOCKET, 0o666)
        server.serve_forever()
