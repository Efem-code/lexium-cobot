#!/usr/bin/env python3
"""Guillevin demo-room dashboard: serves the landing page, a live Devices
page, and a /api/devices status endpoint that TCP-probes each device."""
import base64
import hmac
import ipaddress
import json
import os
import select
import socket
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import quote

BASE = os.path.dirname(os.path.abspath(__file__))
PAGES = {"/": "index.html", "/devices": "devices.html", "/cameras": "cameras.html"}

# OctaVue / GSD NVR: channel main stream /chNN/0, sub stream /chNN/1 (Digest auth).
NVR_HOST = os.environ.get("NVR_HOST", "192.168.30.197")
NVR_CHANNELS = int(os.environ.get("NVR_CHANNELS", "8"))
NVR_CRED_FILE = os.environ.get("NVR_CRED_FILE", "/opt/camera-gateway/nvr.env")


def nvr_creds():
    """NVR user/pass from the environment, else the creds file (read directly
    in Python so any characters in the password are handled literally)."""
    user, pw = os.environ.get("NVR_USER", ""), os.environ.get("NVR_PASS", "")
    if user and pw:
        return user, pw
    vals = {}
    try:
        with open(NVR_CRED_FILE) as fh:
            for line in fh:
                line = line.strip()
                if line.startswith("export "):
                    line = line[7:]
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                v = v.rstrip("\r\n").strip()
                if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
                    v = v[1:-1]
                vals[k.strip()] = v
    except OSError:
        pass
    return vals.get("NVR_USER", ""), vals.get("NVR_PASS", "")


def rtsp_url(ch, sub=True):
    user, pw = nvr_creds()
    if not user or not pw:
        return None
    return (f"rtsp://{quote(user, safe='')}:{quote(pw, safe='')}"
            f"@{NVR_HOST}:554/ch{ch:02d}/{1 if sub else 0}")


# Named direct-RTSP cameras shown alongside any NVR channels. The SICK Visionary
# at .10.34 streams open MJPEG over RTSP (no credentials).
VISIONARY_RTSP = os.environ.get("VISIONARY_RTSP", "rtsp://192.168.10.34:554/video")
# .20.136 is the SICK sensingCam SEC110 (REST API confirmed); RTSP path is /live0.
SEC110_RTSP = os.environ.get("SEC110_RTSP", "rtsp://192.168.20.136:554/live0")
NAMED_CAMERAS = {}
if VISIONARY_RTSP:
    NAMED_CAMERAS["visionary"] = {"name": "SICK Visionary", "url": VISIONARY_RTSP}
if SEC110_RTSP:
    # SEC110 streams only once RTSP (/live0) or its auth-free JPEG API is enabled
    # on the camera itself; until then the tile reads 'No signal'.
    NAMED_CAMERAS["sec110"] = {"name": "SICK SEC110", "url": SEC110_RTSP}


def camera_list():
    """Cameras for /cameras: named direct-RTSP ones, plus NVR channels only when
    the NVR is credentialed (otherwise they'd all read 'No signal')."""
    cams = [{"id": cid, "name": c["name"]} for cid, c in NAMED_CAMERAS.items()]
    if os.environ.get("SHOW_NVR_CHANNELS") == "1" and all(nvr_creds()):
        cams += [{"id": str(ch), "name": f"Camera {ch}"} for ch in range(1, NVR_CHANNELS + 1)]
    return cams


def camera_url(cam_id, main=False):
    if cam_id in NAMED_CAMERAS:
        return NAMED_CAMERAS[cam_id]["url"]
    try:
        ch = int(cam_id)
    except ValueError:
        return None
    if ch < 1 or ch > NVR_CHANNELS:
        return None
    return rtsp_url(ch, sub=not main)


CTYPES = {
    ".html": "text/html; charset=utf-8",
    ".svg": "image/svg+xml",
    ".css": "text/css",
    ".js": "application/javascript",
    ".json": "application/json",
    ".png": "image/png",
}

# HTTP Basic auth for the whole dashboard, enabled when DASH_PASS is set (via the
# service EnvironmentFile). Unset = open. Used because the page is a public Funnel.
DASH_USER = os.environ.get("DASH_USER", "guillevin")
DASH_PASS = os.environ.get("DASH_PASS", "")

# Client IPs that skip the password: the trusted demo LAN, so wall displays / TVs
# (Android WebView can't show a login box and fails a 401) still load. The public
# funnel and tailnet arrive as 127.0.0.1 / 100.x and are NOT exempt -> stay gated.
TRUSTED_NETS = [ipaddress.ip_network(n.strip()) for n in
                os.environ.get("TRUSTED_NETS", "192.168.10.0/24,192.168.20.0/24").split(",") if n.strip()]


def _trusted_ip(ip):
    try:
        a = ipaddress.ip_address(ip)
        return any(a in n for n in TRUSTED_NETS)
    except ValueError:
        return False


# Per-tile links as (remote/funnel URL, local LAN URL). index.html carries these
# tokens; they are swapped per request so the demo-room TV (on the LAN) gets the
# direct LAN URL and off-site/funnel clients get the public URL. INOUT_KEY is read
# from the environment so it stays out of git.
INOUT_KEY = os.environ.get("INOUT_KEY", "")
_FUNNEL = "https://ubuntuserver.taild0a543.ts.net"
_LANCT = "http://192.168.10.210"
LINKS = {
    "__COBOT__":      (f"{_FUNNEL}:10000/", f"{_LANCT}:8765/"),
    "__WAREHOUSE__":  (f"{_FUNNEL}/",       f"{_LANCT}:5000/"),
    "__INOUT__":      (f"{_FUNNEL}/inout",  f"{_LANCT}:8081/?key={INOUT_KEY}"),
    "__BATTLECARD__": (f"{_FUNNEL}:8443/",  f"{_LANCT}:8090/"),
    "__SWITCHMAP__":  (f"{_LANCT}:8795/",   f"{_LANCT}:8795/"),            # LAN-only service
    "__RELAY__":      (f"{_LANCT}:8091/switchmap/tv", f"{_LANCT}:8091/switchmap/tv"),  # LAN-only
}


def load_devices():
    try:
        with open(os.path.join(BASE, "devices.json")) as fh:
            return json.load(fh)
    except Exception:
        return {"devices": []}


def _ping(ip, timeout=1):
    try:
        subprocess.run(
            ["ping", "-c", "1", "-W", str(timeout), ip],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=timeout + 1,
        )
    except Exception:
        pass


def _arp_present(ip):
    try:
        r = subprocess.run(
            ["ip", "neigh", "show", "to", ip],
            capture_output=True, text=True, timeout=2,
        )
        out = r.stdout.lower()
        return "lladdr" in out and "failed" not in out and "incomplete" not in out
    except Exception:
        return False


def probe(dev, timeout=1.0):
    """Online if a TCP service answers, else if the device is present on the
    L2 (ping warms the ARP cache; ARP resolves even when ICMP/TCP are blocked)."""
    ip, port = dev.get("ip"), dev.get("port")
    if not ip:
        return False
    if port:
        try:
            with socket.create_connection((ip, port), timeout=timeout):
                return True
        except OSError:
            pass
    _ping(ip, 1)
    return _arp_present(ip)


def status():
    cfg = load_devices()
    devs = cfg.get("devices", [])
    out = [None] * len(devs)

    def work(i, d):
        out[i] = {**d, "online": probe(d)}

    ts = [threading.Thread(target=work, args=(i, d)) for i, d in enumerate(devs)]
    for t in ts:
        t.start()
    for t in ts:
        t.join()
    return {"networks": cfg.get("networks", {}), "devices": out}


class Handler(BaseHTTPRequestHandler):
    def _send(self, code, body, ctype="text/html; charset=utf-8"):
        if isinstance(body, str):
            body = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _authed(self):
        if not DASH_PASS:
            return True
        if _trusted_ip(self.client_address[0]):
            return True
        hdr = self.headers.get("Authorization", "")
        if not hdr.startswith("Basic "):
            return False
        try:
            user, _, pw = base64.b64decode(hdr[6:]).decode("utf-8", "replace").partition(":")
        except Exception:
            return False
        return hmac.compare_digest(user, DASH_USER) and hmac.compare_digest(pw, DASH_PASS)

    def do_GET(self):
        if not self._authed():
            self.send_response(401)
            self.send_header("WWW-Authenticate", 'Basic realm="Guillevin demo dashboard"')
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        path = self.path.split("?", 1)[0]
        if path == "/api/devices":
            self._send(200, json.dumps(status()), "application/json")
            return
        if path == "/api/cameras":
            self._send(200, json.dumps(camera_list()), "application/json")
            return
        if path.startswith("/cam/"):
            self._stream_camera(path)
            return
        if path in PAGES:
            with open(os.path.join(BASE, PAGES[path]), "rb") as fh:
                body = fh.read()
            if PAGES[path] == "index.html":
                lan = _trusted_ip(self.client_address[0])
                html = body.decode("utf-8")
                for tok, (remote, local) in LINKS.items():
                    html = html.replace(tok, local if lan else remote)
                body = html.encode("utf-8")
            self._send(200, body)
            return
        safe = os.path.normpath(path).lstrip("/")
        cand = os.path.join(BASE, safe)
        if os.path.isfile(cand) and os.path.abspath(cand).startswith(BASE):
            ext = os.path.splitext(cand)[1].lower()
            with open(cand, "rb") as fh:
                self._send(200, fh.read(), CTYPES.get(ext, "application/octet-stream"))
            return
        self._send(404, "Not found", "text/plain")

    def _stream_camera(self, path):
        """Pull an RTSP channel with ffmpeg and relay it as MJPEG
        (multipart/x-mixed-replace) so a plain <img> can show it live."""
        parts = path.strip("/").split("/")          # cam / <id> [/ main]
        if len(parts) < 2 or not parts[1]:
            self._send(404, "bad camera", "text/plain"); return
        cam_id = parts[1]
        main = len(parts) > 2 and parts[2] == "main"
        url = camera_url(cam_id, main=main)
        if not url:
            self._send(404, "no such camera", "text/plain"); return
        cmd = ["ffmpeg", "-nostdin", "-loglevel", "error", "-rtsp_transport", "tcp",
               "-i", url, "-an", "-r", "10" if main else "8", "-q:v",
               "4" if main else "7", "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1"]
        try:
            proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        except Exception:
            self._send(500, "stream failed", "text/plain"); return
        try:
            # Wait briefly for the first bytes; a dead channel yields nothing.
            ready, _, _ = select.select([proc.stdout], [], [], 12)
            first = proc.stdout.read(65536) if ready else b""
            if not first:
                proc.kill()
                self._send(504, "no stream", "text/plain"); return
            self.send_response(200)
            self.send_header("Content-Type", "multipart/x-mixed-replace; boundary=frame")
            self.send_header("Cache-Control", "no-cache, no-store, private")
            self.send_header("Connection", "close")
            self.end_headers()
            buf = first
            while True:
                s = buf.find(b"\xff\xd8")
                e = buf.find(b"\xff\xd9", s + 2) if s >= 0 else -1
                while s >= 0 and e >= 0:
                    jpg = buf[s:e + 2]
                    buf = buf[e + 2:]
                    self.wfile.write(b"--frame\r\nContent-Type: image/jpeg\r\nContent-Length: "
                                     + str(len(jpg)).encode() + b"\r\n\r\n" + jpg + b"\r\n")
                    s = buf.find(b"\xff\xd8")
                    e = buf.find(b"\xff\xd9", s + 2) if s >= 0 else -1
                chunk = proc.stdout.read(65536)
                if not chunk:
                    break
                buf += chunk
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            try:
                proc.kill()
            except Exception:
                pass

    def log_message(self, *a):
        pass


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8099"))
    host = os.environ.get("DASH_HOST", "0.0.0.0")
    ThreadingHTTPServer((host, port), Handler).serve_forever()
