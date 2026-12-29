#!/usr/bin/env python3
"""FlowGrid server. Standard library only.

    bash flowgrid.sh start       # background, survives a closed terminal
    python3 server.py            # foreground, http://127.0.0.1:8790

The browser does the FCS parsing, gating and drawing. This server only
lists directories, hands out .fcs files by path, and stores the workspace.
"""
import argparse
import json
import mimetypes
import os
import re
import secrets
import shutil
import sys
import tempfile
import threading
import time
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

HERE = os.path.dirname(os.path.abspath(__file__))
STATIC = os.path.join(HERE, "static")
STATE_DIR = os.path.join(os.path.expanduser("~"), ".flowgrid")
WORKSPACE = os.path.join(STATE_DIR, "workspace.json")
BACKUPS = os.path.join(STATE_DIR, "backups")
TMP_DIR = os.path.join(STATE_DIR, "tmp")
SESSION_NAME = "session.flowgrid.json"
PKG = "@pkg/"            # prefix of paths inside a packaged session; replaced by the unpack folder
PACKAGES = {}            # token -> (zip path, download name); each is served once, then deleted
PKG_LOCK = threading.Lock()
MAX_DEPTH = 6
MAX_FILES = 5000


def norm(path):
    return os.path.abspath(os.path.expanduser(path or "~"))


def is_fcs(name):
    return name.lower().endswith(".fcs")


def list_dir(path):
    path = norm(path)
    dirs, fcs = [], []
    with os.scandir(path) as it:
        for e in it:
            if e.name.startswith("."):
                continue
            try:
                if e.is_dir():
                    dirs.append(e.name)
                elif is_fcs(e.name):
                    fcs.append(e.name)
            except OSError:
                pass
    dirs.sort(key=str.lower)
    fcs.sort(key=str.lower)
    return {"path": path, "parent": os.path.dirname(path), "dirs": dirs, "nfcs": len(fcs), "fcs": fcs[:5000]}


def scan(path, depth=0, budget=None):
    """Tree of a folder, keeping only branches that contain .fcs files."""
    if budget is None:
        budget = [MAX_FILES]
    node = {"name": os.path.basename(path) or path, "path": path, "dirs": [], "files": []}
    try:
        entries = sorted(os.scandir(path), key=lambda e: e.name.lower())
    except OSError:
        return node
    for e in entries:
        if e.name.startswith(".") or budget[0] <= 0:
            continue
        try:
            if e.is_dir():
                if depth < MAX_DEPTH:
                    sub = scan(e.path, depth + 1, budget)
                    if sub["dirs"] or sub["files"]:
                        node["dirs"].append(sub)
            elif is_fcs(e.name):
                budget[0] -= 1
                node["files"].append({"name": e.name, "path": e.path, "size": e.stat().st_size})
        except OSError:
            pass
    return node


def fcs_params(path):
    """Parameter names ($PnN) from an FCS file's TEXT segment, without reading the data."""
    with open(path, "rb") as f:
        head = f.read(58)
        if head[:3] != b"FCS":
            raise ValueError("Not an FCS file: " + path)
        ts, te = int(head[10:18]), int(head[18:26])
        f.seek(ts)
        text = f.read(te - ts + 1).decode("latin-1")
    d, toks, cur, i = text[0], [], "", 1
    while i < len(text):
        c = text[i]
        if c == d:
            if i + 1 < len(text) and text[i + 1] == d:
                cur += c
                i += 2
                continue
            toks.append(cur)
            cur = ""
        else:
            cur += c
        i += 1
    if cur:
        toks.append(cur)
    kv = {toks[j].strip().upper(): toks[j + 1].strip() for j in range(0, len(toks) - 1, 2)}
    n = int(kv.get("$PAR", "0"))
    return [kv.get("$P%dN" % k, "P%d" % k) for k in range(1, n + 1)]


def files_under(folder):
    out = []

    def walk(n):
        out.extend(f["path"] for f in n["files"])
        for d in n["dirs"]:
            walk(d)
    walk(scan(norm(folder)))
    return out


def build_package(req):
    """Zip the session and every .fcs file under the session's folders. Returns (token, size)."""
    folders = req.get("folders") or []
    for f in folders:
        if not re.fullmatch(r"data/[^/\\]+", f.get("arc", "")) or f["arc"].endswith((".", " ")):
            raise ValueError("Bad folder name in package: %r" % f.get("arc"))
        if not os.path.isdir(norm(f.get("path"))):
            raise ValueError("Folder not found: " + str(f.get("path")))
    os.makedirs(TMP_DIR, exist_ok=True)
    fd, path = tempfile.mkstemp(suffix=".zip", dir=TMP_DIR)
    os.close(fd)
    try:
        with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED, compresslevel=1) as z:
            z.writestr(SESSION_NAME, json.dumps(req["session"], indent=1))
            for f in folders:
                root = norm(f["path"])
                for fp in files_under(root):
                    z.write(fp, f["arc"] + "/" + os.path.relpath(fp, root).replace(os.sep, "/"))
    except Exception:
        os.unlink(path)
        raise
    name = re.sub(r"[^\w.\- ]+", "_", req.get("name") or "FlowGrid analysis").strip() or "FlowGrid analysis"
    token = secrets.token_urlsafe(16)
    with PKG_LOCK:
        PACKAGES[token] = (path, name + ".zip")
    return token, os.path.getsize(path)


def unpack(zpath, dest):
    """Extract a FlowGrid package into dest (must be new or empty). Returns the session dict."""
    dest = norm(dest)
    if os.path.exists(dest) and (not os.path.isdir(dest) or os.listdir(dest)):
        raise FileExistsError("The folder %s already exists and is not empty. Choose another folder." % dest)
    with zipfile.ZipFile(zpath) as z:
        names = z.namelist()
        if SESSION_NAME not in names:
            raise ValueError("This .zip is not a FlowGrid package (it has no %s)." % SESSION_NAME)
        session = json.loads(z.read(SESSION_NAME))
        members = []
        for n in names:
            if n == SESSION_NAME or n.endswith("/"):
                continue
            parts = n.split("/")
            # Only .fcs files under data/, with no absolute paths or ".." that could escape dest.
            if parts[0] != "data" or not is_fcs(n) or any(p in ("", ".", "..") for p in parts) or "\\" in n:
                continue
            members.append(n)
        os.makedirs(dest, exist_ok=True)
        for n in members:
            out = os.path.join(dest, *n.split("/"))
            if not os.path.abspath(out).startswith(dest + os.sep):
                continue
            os.makedirs(os.path.dirname(out), exist_ok=True)
            with z.open(n) as src, open(out, "wb") as dst:
                shutil.copyfileobj(src, dst, 1 << 20)
    return session, dest, len(members)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def send_bytes(self, body, ctype, status=200):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def send_json(self, obj, status=200):
        self.send_bytes(json.dumps(obj).encode(), "application/json", status)

    def fail(self, status, msg):
        self.send_json({"error": msg}, status)

    def do_GET(self):
        u = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        try:
            if u.path == "/api/ls":
                return self.send_json(list_dir(q.get("path")))
            if u.path == "/api/scan":
                path = norm(q.get("path"))
                if not os.path.isdir(path):
                    return self.fail(404, "Not a folder: " + path)
                return self.send_json(scan(path))
            if u.path == "/api/fcs":
                path = norm(q.get("path"))
                if not is_fcs(path) or not os.path.isfile(path):
                    return self.fail(404, "Not an .fcs file: " + path)
                with open(path, "rb") as f:
                    return self.send_bytes(f.read(), "application/octet-stream")
            if u.path == "/api/params":
                path = norm(q.get("path"))
                if not is_fcs(path) or not os.path.isfile(path):
                    return self.fail(404, "Not an .fcs file: " + path)
                return self.send_json({"names": fcs_params(path)})
            if u.path.startswith("/api/package/"):
                with PKG_LOCK:
                    item = PACKAGES.pop(u.path[len("/api/package/"):], None)
                if not item:
                    return self.fail(404, "This package link has expired. Save it again.")
                path, name = item
                try:
                    self.send_response(200)
                    self.send_header("Content-Type", "application/zip")
                    self.send_header("Content-Length", str(os.path.getsize(path)))
                    self.send_header("Content-Disposition", "attachment; filename=\"%s\"" % name.replace('"', ""))
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    with open(path, "rb") as f:
                        shutil.copyfileobj(f, self.wfile, 1 << 20)
                finally:
                    os.unlink(path)
                return
            if u.path == "/api/workspace":
                if os.path.isfile(WORKSPACE):
                    with open(WORKSPACE, "rb") as f:
                        return self.send_bytes(f.read(), "application/json")
                return self.send_json({})
            rel = "index.html" if u.path == "/" else u.path.lstrip("/")
            full = os.path.abspath(os.path.join(STATIC, rel))
            if not full.startswith(STATIC + os.sep) or not os.path.isfile(full):
                return self.fail(404, "Not found")
            with open(full, "rb") as f:
                ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
                return self.send_bytes(f.read(), ctype)
        except PermissionError:
            self.fail(403, "Permission denied")
        except FileNotFoundError:
            self.fail(404, "Not found")
        except Exception as e:  # keep the server alive
            self.fail(500, str(e))

    def do_PUT(self):
        if urlparse(self.path).path != "/api/workspace":
            return self.fail(404, "Not found")
        try:
            n = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(n)
            json.loads(body)
            os.makedirs(STATE_DIR, exist_ok=True)
            tmp = WORKSPACE + ".tmp"
            with open(tmp, "wb") as f:
                f.write(body)
            os.replace(tmp, WORKSPACE)
            self.send_json({"ok": True})
        except Exception as e:
            self.fail(400, str(e))


    def read_body_json(self):
        n = int(self.headers.get("Content-Length", "0"))
        return json.loads(self.rfile.read(n) or b"{}")

    def do_POST(self):
        u = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        try:
            if u.path == "/api/package/info":
                out = {"files": 0, "bytes": 0, "missing": []}
                for p in self.read_body_json().get("folders", []):
                    if not os.path.isdir(norm(p)):
                        out["missing"].append(p)
                        continue
                    for fp in files_under(p):
                        out["files"] += 1
                        out["bytes"] += os.path.getsize(fp)
                return self.send_json(out)
            if u.path == "/api/package":
                token, size = build_package(self.read_body_json())
                return self.send_json({"token": token, "bytes": size})
            if u.path == "/api/backup":
                body = self.read_body_json()
                os.makedirs(BACKUPS, exist_ok=True)
                path = os.path.join(BACKUPS, "workspace-%s.json" % time.strftime("%Y%m%d-%H%M%S"))
                with open(path, "w") as f:
                    json.dump(body, f)
                return self.send_json({"path": path})
            if u.path == "/api/unpack":
                if not q.get("dest"):
                    return self.fail(400, "Choose a folder to put the data in.")
                n = int(self.headers.get("Content-Length", "0"))
                os.makedirs(TMP_DIR, exist_ok=True)
                with tempfile.NamedTemporaryFile(dir=TMP_DIR, suffix=".zip") as tmp:
                    left = n
                    while left > 0:
                        chunk = self.rfile.read(min(left, 1 << 20))
                        if not chunk:
                            break
                        tmp.write(chunk)
                        left -= len(chunk)
                    tmp.flush()
                    if not zipfile.is_zipfile(tmp.name):
                        return self.fail(400, "This file is not a .zip archive.")
                    session, dest, count = unpack(tmp.name, q["dest"])
                return self.send_json({"session": session, "dest": dest, "files": count, "prefix": PKG})
            return self.fail(404, "Not found")
        except FileExistsError as e:
            self.fail(409, str(e))
        except PermissionError as e:
            self.fail(403, "Permission denied: " + str(e.filename or e))
        except Exception as e:
            self.fail(400, str(e))


def main():
    ap = argparse.ArgumentParser(description="FlowGrid flow cytometry viewer")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8790)
    a = ap.parse_args()
    try:
        srv = ThreadingHTTPServer((a.host, a.port), Handler)
    except OSError as e:
        sys.exit("Cannot listen on %s:%d (%s). Another program may be using the port; "
                 "choose another with --port or FLOWGRID_PORT." % (a.host, a.port, e.strerror))
    print("FlowGrid running at http://%s:%d  (Ctrl+C to stop)" % (a.host, a.port))
    if a.host not in ("127.0.0.1", "localhost"):
        print("Note: anyone who can reach this address can list folders and read .fcs files.",
              file=sys.stderr)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
