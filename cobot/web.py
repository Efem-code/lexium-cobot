"""Local web UI server for the PC controller (stdlib http.server).

GET  /                 UI
GET  /api/state        current status JSON
GET  /api/stream       Server-Sent Events, status at ~20 Hz
GET  /api/models       arm profiles
POST /api/connect      {host, mode, modbus_port, cmd_port, status_port, model}
POST /api/disconnect
POST /api/arm          {armed: bool}   (real hardware motion arming)
POST /api/cmd          {cmdName, ...}  raw JSON command passthrough
POST /api/jog          {coord, axis, dir, speed}
POST /api/jog/keepalive
POST /api/jog/stop
POST /api/stop
POST /api/ik           {pose, seed}
POST /api/model        {model}
POST /api/tim/connect  {host, port, proto}   SICK TiM 2D LiDAR (proto "auto", "A" or "B")
POST /api/tim/disconnect
GET  /api/tim/stream   Server-Sent Events: {state, scan} for every new scan (scan = null when none came in 1 s)
POST /api/cam/connect  {host, mode, fps, user, password, rtsp_path}   SICK SEC110 camera ("jpeg" or "rtsp")
POST /api/cam/disconnect
GET  /api/cam/status
GET  /api/cam/frame    newest JPEG
GET  /api/cam/live     the pictures as an MJPEG stream (multipart/x-mixed-replace), for an <img>
POST /api/cam/save     {name, meta}   keep the newest picture on this PC (<settings folder>/pictures)
"""
import hmac
import json
import os
import secrets
import socket
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from . import kinematics as K
from .driver import CobotDriver, to_json
from .sec import SecReader
from .settings import config_dir
from .simpool import CapacityError
from .tim import TimReader

STATIC = os.path.join(os.path.dirname(__file__), "static")
TYPES = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
         ".webmanifest": "application/manifest+json", ".png": "image/png", ".json": "application/json"}
OPEN_PATHS = {"/api/auth", "/api/login", "/api/invite/info", "/api/invite/set"}  # reachable without a session


_local_sims = []


def _ensure_local_sim(host, modbus_port, cmd_port, status_port, model):
    """Simulator picked in the page but none running (app started as 'ui', or the .exe in real-cobot use):
    start one here so Setup → Simulator → Connect always works."""
    if host not in ("127.0.0.1", "localhost", "::1"):
        return
    try:
        socket.create_connection(("127.0.0.1", cmd_port), timeout=0.5).close()
        return  # something already listens there
    except OSError:
        pass
    from .sim_server import VirtualController
    try:
        _local_sims.append(VirtualController("127.0.0.1", modbus_port, cmd_port, status_port, model).start(ready=True))
        time.sleep(0.3)
    except OSError:
        pass  # a port is taken: connect() reports the error


class Handler(BaseHTTPRequestHandler):
    driver: CobotDriver = None
    pin: str = ""                       # empty = no PIN (localhost-only use)
    require_pin: bool = False           # True: even localhost must present the PIN (reverse proxy / Tailscale Funnel)
    token: str = secrets.token_hex(16)  # session cookie value, new every run
    failures = {}                       # ip -> (count, last_time) for login throttling
    protocol_version = "HTTP/1.1"

    share = None                        # set by cli: share("status"|"on"|"off") -> dict
    tim = TimReader()                   # SICK TiM on the arm (Scan tab) - in-room/shared path only
    cam = SecReader()                   # SICK SEC110 camera on the arm (Camera view) - in-room/shared path only
    accounts = []                       # [{"user","name","admin","salt","iters","hash","invite",...}] logins
    sessions = {}                       # cobot_token -> {"user","name","admin","where","t"}
    access_log = []                     # recent sign-in events (capped, newest last)
    access_log_path = None              # also appended here as JSON lines
    save_accounts = None                # cli sets this to persist accounts to the settings file
    sim_pool = None                     # SimPool: a private simulator per logged-in customer (set by cli)

    def _local(self):
        return self.client_address[0] in ("127.0.0.1", "::1")

    def _authed(self):
        if not self.pin and not self.accounts:
            return True
        if self._local() and not self.require_pin:
            return True  # the PC itself; skipped when behind a proxy/funnel (--require-pin)
        for part in (self.headers.get("Cookie") or "").split(";"):
            k, _, v = part.strip().partition("=")
            if k == "cobot_token" and (v in self.sessions or
                                       (self.pin and hmac.compare_digest(v, self.token))):
                return True
        return False

    def _where(self):
        return self.headers.get("X-Forwarded-For", self.client_address[0]).split(",")[0].strip()

    INVITE_TTL = 7 * 86400  # seconds a one-time invite link stays valid

    @staticmethod
    def _invited(email, name="", admin=False, ttl=None):
        """A new, password-less account holding a one-time invite token.
        The customer opens /invite?t=<token> and sets their own password."""
        return {"user": email, "name": name, "admin": bool(admin),
                "invite": secrets.token_urlsafe(24),
                "invite_exp": time.time() + (Handler.INVITE_TTL if ttl is None else ttl)}

    @staticmethod
    def _set_password(acct, password):
        import hashlib
        salt = os.urandom(16).hex()
        acct["salt"] = salt
        acct["iters"] = 200000
        acct["hash"] = hashlib.pbkdf2_hmac("sha256", password.encode(),
                                           bytes.fromhex(salt), 200000).hex()
        acct.pop("invite", None)
        acct.pop("invite_exp", None)

    def _find_invite(self, tok):
        if not tok:
            return None
        for a in self.accounts:
            if a.get("invite") and hmac.compare_digest(a["invite"], tok):
                return a if a.get("invite_exp", 0) >= time.time() else None
        return None

    def _account(self, user, password):
        import hashlib
        for a in self.accounts:
            if a.get("user") == user and a.get("hash"):  # password-less (invited) accounts can't sign in
                h = hashlib.pbkdf2_hmac("sha256", password.encode(),
                                        bytes.fromhex(a["salt"]), a.get("iters", 200000)).hex()
                if hmac.compare_digest(h, a["hash"]):
                    return a
        return None

    def _query(self):
        from urllib.parse import parse_qs, urlparse
        return {k: v[0] for k, v in parse_qs(urlparse(self.path).query).items()}

    def _current(self):
        for part in (self.headers.get("Cookie") or "").split(";"):
            k, _, v = part.strip().partition("=")
            if k == "cobot_token":
                return self.sessions.get(v)
        return None

    def _is_admin(self):
        c = self._current()
        return bool(c and c.get("admin"))

    def _driver(self):
        """The CobotDriver this request should act on.

        Any signed-in account (customer OR admin) is pinned to its OWN private
        simulator and can never reach the shared, real-arm-capable driver.
        Everyone else - the in-room path (localhost / LAN / shared PIN) - uses
        the shared driver, which may be connected to the physical arm.
        """
        c = self._current()
        if c is not None and self.sim_pool is not None:
            return self.sim_pool.get(c["user"]).driver   # may raise CapacityError
        return self.driver

    def _persist(self):
        if self.save_accounts:
            self.save_accounts(self.accounts)

    def _log_access(self, user, result, name=""):
        e = {"time": time.strftime("%Y-%m-%d %H:%M:%S"), "where": self._where(),
             "device": (self.headers.get("User-Agent") or "")[:200],
             "user": user, "name": name, "result": result}
        self.access_log.append(e)
        del self.access_log[:-1000]
        if self.access_log_path:
            try:
                with open(self.access_log_path, "a") as f:
                    f.write(to_json(e) + "\n")
            except OSError:
                pass

    def _static(self, path):
        # /display = the same page in watch-only mode (app.js reads the path)
        rel = ("index.html" if path in ("", "/", "/display")
               else "admin.html" if path == "/admin"
               else "invite.html" if path == "/invite"
               else path.lstrip("/"))
        full = os.path.normpath(os.path.join(STATIC, rel))
        if not full.startswith(os.path.normpath(STATIC) + os.sep) or not os.path.isfile(full):
            return False
        ctype = TYPES.get(os.path.splitext(full)[1])
        if not ctype:
            return False
        with open(full, "rb") as f:
            self._send(200, f.read(), ctype)
        return True

    def log_message(self, *a):
        pass

    def _send(self, code, body, ctype="application/json"):
        data = body if isinstance(body, bytes) else body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _json(self, obj, code=200):
        self._send(code, to_json(obj))

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if not path.startswith("/api/"):
            if path == "/display/":   # keep relative asset URLs working
                self.send_response(301)
                self.send_header("Location", "/display")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            if self._static(path):
                return
            return self._send(404, "not found", "text/plain")
        if path == "/api/auth":
            return self._json({"need_pin": bool(self.pin or self.accounts),
                               "need_user": bool(self.accounts),
                               "remote": self._current() is not None,  # a logged-in account: private sim, no arm
                               "ok": self._authed()})
        if path == "/api/invite/info":   # open: the invite page reads this before sign-in
            a = self._find_invite(self._query().get("t", ""))
            if not a:
                return self._json({"ok": False, "error": "This invite link is invalid or has expired. "
                                                         "Ask your administrator for a new one."})
            return self._json({"ok": True, "email": a["user"], "name": a.get("name", "")})
        if not self._authed():
            return self._json({"error": "Please sign in" if self.accounts else "PIN required"}, 401)
        try:
            d = self._driver()
        except CapacityError as e:
            return self._json({"errorCode": "503", "errorMsg": str(e)}, 200)
        self.path = path
        if self.path == "/api/admin/data":
            if not self._is_admin():
                return self._json({"error": "admin only"}, 403)
            now = time.time()
            users = [{"user": a.get("user"), "name": a.get("name", ""), "admin": bool(a.get("admin")),
                      "status": "active" if a.get("hash") else "invited",
                      "invite": ("/invite?t=" + a["invite"])
                                if a.get("invite") and a.get("invite_exp", 0) >= now else None}
                     for a in self.accounts]
            return self._json({"users": users, "log": list(reversed(self.access_log)),
                               "active": self.sim_pool.active() if self.sim_pool else [],
                               "me": (self._current() or {}).get("user")})
        if self.path == "/api/share":
            return self._json(dict(self.share("status") if self.share else {"on": False, "available": False},
                                   local=self._local()))
        if self.path == "/api/state":
            return self._json(d.status())
        if self.path == "/api/models":
            return self._json(dict(profiles=K.PROFILES, limits=K.JOINT_LIMITS, home=K.HOME))
        if self.path.split("?")[0] == "/api/access-log":
            if not self._is_admin():
                return self._json({"error": "admin only"}, 403)
            log = list(reversed(self.access_log))
            if "view=html" in self.path:
                import html as _h
                rows = "".join("<tr>" + "".join(
                    f"<td>{_h.escape(str(e.get(k, '')))}</td>"
                    for k in ("time", "user", "name", "result", "where", "device")) + "</tr>" for e in log)
                page = ("<!doctype html><meta charset=utf-8><title>Access log</title>"
                        "<style>body{font:14px system-ui;background:#1d1e20;color:#ddd;padding:16px}"
                        "table{border-collapse:collapse;width:100%}td,th{border:1px solid #333;"
                        "padding:4px 8px;text-align:left;font-size:13px}th{background:#2a2c30}</style>"
                        "<h3>Sign-in log</h3><table><tr><th>Time</th><th>User</th><th>Name</th><th>Result</th>"
                        f"<th>From</th><th>Device</th></tr>{rows}</table>")
                return self._send(200, page, "text/html; charset=utf-8")
            return self._json(log)
        if self.path == "/api/stream":
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()
            self.close_connection = True
            try:
                while True:
                    self.wfile.write(("data: " + to_json(d.status()) + "\n\n").encode())
                    self.wfile.flush()
                    time.sleep(0.05)
            except OSError:
                return
        if self.path in ("/api/tim/stream", "/api/cam/status", "/api/cam/frame", "/api/cam/live") \
                and self._current() is not None:
            # the real SICK scanner/camera live on the in-room arm: never for remote sessions
            return self._json({"error": "not available for remote sessions"}, 403)
        if self.path == "/api/tim/stream":
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()
            self.close_connection = True
            seq = self.tim.seq
            try:
                while True:
                    sc = self.tim.wait_scan(seq, timeout=1.0)
                    if sc:
                        seq = sc["seq"]
                    self.wfile.write(("data: " + to_json({"state": self.tim.status(), "scan": sc}) + "\n\n").encode())
                    self.wfile.flush()
            except OSError:
                return
        if self.path == "/api/cam/status":
            return self._json(self.cam.status())
        if self.path == "/api/cam/frame":
            jpeg, _ = self.cam.frame(0, timeout=0)
            return self._send(200, jpeg, "image/jpeg") if jpeg else self._json({"error": "no picture yet"}, 404)
        if self.path == "/api/cam/live":
            self.send_response(200)
            self.send_header("Content-Type", "multipart/x-mixed-replace; boundary=frame")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()
            self.close_connection = True
            seq = 0
            try:
                while True:
                    jpeg, s = self.cam.frame(seq, timeout=2.0)
                    if not jpeg:
                        if not self.cam.thread:
                            return   # disconnected: end the stream (the page reconnects)
                        continue
                    seq = s
                    self.wfile.write(b"--frame\r\nContent-Type: image/jpeg\r\nContent-Length: " + str(len(jpeg)).encode() + b"\r\n\r\n" + jpeg + b"\r\n")
                    self.wfile.flush()
            except OSError:
                return
        self._send(404, '{"error":"not found"}')

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        try:
            body = json.loads(self.rfile.read(n) or b"{}")
        except json.JSONDecodeError:
            return self._json({"error": "bad json"}, 400)
        p = self.path.split("?", 1)[0]
        if p == "/api/login":
            return self._login(body)
        if p == "/api/invite/set":      # open: claim an invite and set a password
            return self._invite_set(body)
        if not self._authed():
            return self._json({"error": "Please sign in" if self.accounts else "PIN required"}, 401)
        acct_session = self._current()  # a logged-in account (customer or admin): sim-only, no arm
        if p.startswith("/api/admin/"):
            if not self._is_admin():
                return self._json({"error": "admin only"}, 403)
            me = (self._current() or {}).get("user", "")
            email = str(body.get("email", "")).strip().lower()
            if p == "/api/admin/add":
                if not email or "@" not in email:
                    return self._json({"error": "enter a valid email"}, 400)
                if any(a.get("user") == email for a in self.accounts):
                    return self._json({"error": "that email already exists"}, 400)
                acct = self._invited(email, str(body.get("name", "")), bool(body.get("admin")))
                self.accounts.append(acct); self._persist()
                self._log_access(me, "invited " + email)
                return self._json({"ok": True, "user": email, "invite": "/invite?t=" + acct["invite"]})
            if p == "/api/admin/reset":   # re-issue a one-time invite link (password reset by link)
                for a in self.accounts:
                    if a.get("user") == email:
                        a.pop("salt", None); a.pop("hash", None); a.pop("iters", None)
                        a["invite"] = secrets.token_urlsafe(24)
                        a["invite_exp"] = time.time() + self.INVITE_TTL
                        for t in [t for t, se in self.sessions.items() if se.get("user") == email]:
                            self.sessions.pop(t, None)
                        if self.sim_pool:
                            self.sim_pool.drop(email)
                        self._persist()
                        self._log_access(me, "re-invited " + email)
                        return self._json({"ok": True, "user": email, "invite": "/invite?t=" + a["invite"]})
                return self._json({"error": "no such user"}, 404)
            if p == "/api/admin/remove":
                if email == me:
                    return self._json({"error": "you cannot remove yourself"}, 400)
                self.accounts[:] = [a for a in self.accounts if a.get("user") != email]
                for t in [t for t, se in self.sessions.items() if se.get("user") == email]:
                    self.sessions.pop(t, None)
                if self.sim_pool:
                    self.sim_pool.drop(email)
                self._persist()
                self._log_access(me, "removed " + email)
                return self._json({"ok": True})
            if p == "/api/admin/setadmin":
                for a in self.accounts:
                    if a.get("user") == email:
                        a["admin"] = bool(body.get("admin")); self._persist()
                        return self._json({"ok": True})
                return self._json({"error": "no such user"}, 404)
            return self._json({"error": "not found"}, 404)
        # the physical arm and the in-room network devices are never for remote sessions
        if acct_session is not None and (p == "/api/share" or p.startswith("/api/tim/")
                                         or p.startswith("/api/cam/")):
            return self._json({"errorCode": "403", "errorMsg": "Not available for remote sessions"}, 200)
        try:
            d = self._driver()
        except CapacityError as e:
            return self._json({"errorCode": "503", "errorMsg": str(e)}, 200)
        try:
            if p == "/api/connect":
                if acct_session is not None:
                    # a customer is pinned to their own private simulator (already connected):
                    # ignore any host/mode in the request so the real arm can never be selected
                    return self._json(d.status())
                if body.get("mode", "sim") == "sim":
                    _ensure_local_sim(body.get("host", "127.0.0.1"), int(body.get("modbus_port", 502)),
                                      int(body.get("cmd_port", 10001)), int(body.get("status_port", 10000)),
                                      body.get("model") or "LXMRL03")
                r = d.connect(body.get("host", "127.0.0.1"), body.get("mode", "sim"),
                              int(body.get("modbus_port", 502)), int(body.get("cmd_port", 10001)),
                              int(body.get("status_port", 10000)), body.get("model"))
            elif p == "/api/disconnect":
                d.disconnect()
                r = {"ok": True}
            elif p == "/api/arm":
                d.motion_armed = bool(body.get("armed"))
                r = {"motion_armed": d.motion_armed}
            elif p == "/api/cmd":
                name = body.pop("cmdName")
                r = d.command(name, **body)
            elif p == "/api/share":
                # only someone at the PC itself may open (or close) the app to the network
                if not self._local():
                    return self._json({"errorCode": "403", "errorMsg": "Sharing can only be changed on the PC running the app"})
                if not self.share:
                    return self._json({"errorCode": "404", "errorMsg": "Restart the app with --lan to share it"})
                r = self.share("on" if body.get("on") else "off")
            elif p == "/api/limits":
                r = {"limits": d.set_limits(**body)}
            elif p == "/api/jog":
                r = d.jog_start(body["coord"], int(body["axis"]), int(body["dir"]),
                                float(body.get("speed", 10)))
            elif p == "/api/jog/keepalive":
                r = {"jogging": d.jog_keepalive()}
            elif p == "/api/jog/stop":
                r = d.jog_stop()
            elif p == "/api/stop":
                r = d.stop_all()
            elif p == "/api/ik":
                q = d.ik(body["pose"], body.get("seed") or d.status().get("joints") or K.HOME)
                r = {"joints": q, "ok": K.within_limits(q), "points": d.arm.joint_points(q)}
            elif p == "/api/fk":
                q = body["joints"]
                r = {"tcp": d.arm.fk(q), "points": d.arm.joint_points(q)}
            elif p == "/api/model":
                r = d.set_model(body["model"])
            elif p == "/api/tim/connect":
                r = self.tim.connect(body.get("host") or "192.168.0.1", int(body.get("port") or 2111), body.get("proto") or "auto")
            elif p == "/api/tim/disconnect":
                r = self.tim.disconnect()
            elif p == "/api/cam/connect":
                r = self.cam.connect(body.get("host") or "192.168.136.100", body.get("mode") or "jpeg", body.get("fps") or 5,
                                     body.get("user") or "", body.get("password") or "", body.get("rtsp_path") or "live0",
                                     int(body.get("rtsp_port") or 554))
            elif p == "/api/cam/disconnect":
                r = self.cam.disconnect()
            elif p == "/api/cam/save":
                r = self.cam.save(os.path.join(config_dir(), "pictures"), body.get("name") or "", body.get("meta"))
            else:
                return self._json({"error": "not found"}, 404)
            return self._json(r)
        except PermissionError as e:
            return self._json({"errorCode": "403", "errorMsg": str(e)}, 200)
        except Exception as e:
            return self._json({"errorCode": "500", "errorMsg": f"{type(e).__name__}: {e}"}, 200)


    def _login(self, body):
        ip = self.client_address[0]
        n, last = self.failures.get(ip, (0, 0))
        if n >= 5 and time.time() - last < 60:
            return self._json({"ok": False, "error": "Too many tries - wait a minute"}, 429)
        acct = None
        if self.accounts:
            acct = self._account(str(body.get("user", "")),
                                 str(body.get("password", body.get("pin", ""))))
            user = acct and acct.get("user")
        elif self.pin and hmac.compare_digest(str(body.get("pin", "")), self.pin):
            user = "pin"
        else:
            user = None
        if user:
            self.failures.pop(ip, None)
            token = secrets.token_hex(16)
            nm = (acct or {}).get("name", "")
            self.sessions[token] = {"user": user, "name": nm, "admin": bool((acct or {}).get("admin")),
                                    "where": self._where(), "t": time.time()}
            self._log_access(user, "signed in", nm)
            data = b'{"ok": true}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Set-Cookie", f"cobot_token={token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000")
            self.end_headers()
            return self.wfile.write(data)
        self.failures[ip] = (n + 1, time.time())
        self._log_access(str(body.get("user", "")) or "-", "failed")
        return self._json({"ok": False, "error": "Wrong username or password"
                           if self.accounts else "Wrong PIN"}, 403)

    def _invite_set(self, body):
        """Claim a one-time invite link: the customer sets their own password, then is signed in."""
        ip = self.client_address[0]
        a = self._find_invite(str(body.get("t", "")))
        if not a:
            return self._json({"ok": False, "error": "This invite link is invalid or has expired."}, 403)
        pw = str(body.get("password", ""))
        if len(pw) < 8:
            return self._json({"ok": False, "error": "Choose a password of at least 8 characters."}, 400)
        self._set_password(a, pw)
        self._persist()
        self.failures.pop(ip, None)
        token = secrets.token_hex(16)
        self.sessions[token] = {"user": a["user"], "name": a.get("name", ""),
                                "admin": bool(a.get("admin")), "where": self._where(), "t": time.time()}
        self._log_access(a["user"], "set password (invite)", a.get("name", ""))
        data = b'{"ok": true}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Set-Cookie", f"cobot_token={token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000")
        self.end_headers()
        return self.wfile.write(data)


def serve(host="127.0.0.1", port=8765, driver=None, pin="", require_pin=False,
          accounts=None, access_log_path=None, save_accounts=None, sim_pool=None):
    Handler.driver = driver or CobotDriver()
    Handler.pin = pin
    Handler.require_pin = require_pin
    Handler.accounts = accounts or []
    Handler.access_log_path = access_log_path
    Handler.save_accounts = staticmethod(save_accounts) if save_accounts else None
    Handler.sim_pool = sim_pool
    httpd = ThreadingHTTPServer((host, port), Handler)
    httpd.daemon_threads = True
    return httpd
