"""Lexium Cobot simulator / controller launcher (the `lexium-cobot` command, run.py, the .exe).

  lexium-cobot                  simulator + controller UI (auto-connected to the sim)
  lexium-cobot sim              virtual cobot controller only (Modbus 502, or 1502 without admin
                                rights on Linux/macOS; JSON 10001/10000)
  lexium-cobot sim --public     ...listening on all interfaces (so a TM262 PLC can reach it)
  lexium-cobot ui               controller UI only (connect to a sim or real cobot from the page)
  lexium-cobot --lan            ...and let phones/iPads on the same Wi-Fi use it (PIN protected)
  lexium-cobot --lan --pin 4821 set your own PIN (remembered in the settings file)
  lexium-cobot ui --portal      remote customer portal: everyone signs in, each customer drives their
                                OWN private simulator (never the real arm); manage invites at /admin

Then open http://127.0.0.1:8765
"""
import argparse
import json
import os
import secrets
import socket
import threading
import time
import urllib.request
import webbrowser
from http.server import ThreadingHTTPServer

from . import __version__, settings
from .driver import CobotDriver
from .kinematics import PROFILES
from .sim_server import VirtualController
from .web import Handler, serve

# older checkouts kept the PIN next to run.py; picked up once and moved to the settings file
LEGACY_BRIDGE_FILE = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "bridge.json")


def bridge_settings(pin_arg):
    """PIN + login token persist across restarts so the iPad stays logged in."""
    cfg = settings.load().get("bridge") or {}
    if not cfg:
        try:
            with open(LEGACY_BRIDGE_FILE) as f:
                cfg = json.load(f)
        except (OSError, ValueError):
            cfg = {}
    if pin_arg:
        cfg["pin"] = pin_arg
    cfg.setdefault("pin", f"{secrets.randbelow(10**6):06d}")
    cfg.setdefault("token", secrets.token_hex(16))
    settings.update("bridge", cfg)
    return cfg


def lan_addresses():
    ips = set()
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ips.add(info[4][0])
    except OSError:
        pass
    try:  # the address used for the default route
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("10.255.255.255", 1))
        ips.add(s.getsockname()[0])
        s.close()
    except OSError:
        pass
    return sorted(ip for ip in ips if not ip.startswith("127."))


class Sharing:
    """'Share with phones & TVs' from the page: a second listener on all interfaces, PIN protected.
    Started on demand so Windows only asks about the firewall when someone actually shares."""

    def __init__(self, port, already_lan):
        self.port, self.lan, self.httpd = port, already_lan, None

    def __call__(self, action):
        if action == "on" and not self.on:
            cfg = bridge_settings(None)
            Handler.pin, Handler.token = cfg["pin"], cfg["token"]
            try:
                self.httpd = ThreadingHTTPServer(("0.0.0.0", self.port), Handler)
            except OSError as e:
                return {"errorCode": "500", "errorMsg": f"Couldn't open port {self.port} to the network ({e})"}
            self.httpd.daemon_threads = True
            threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
            settings.update("share", True)
            print(f"[ui] shared with phones/TVs: PIN {cfg['pin']}")
        elif action == "off" and self.httpd:
            self.httpd.shutdown()
            self.httpd.server_close()
            self.httpd = None
            settings.update("share", False)
            print("[ui] sharing off")
        return self.status()

    @property
    def on(self):
        return self.lan or self.httpd is not None

    def status(self):
        st = {"on": self.on, "available": True, "fixed": self.lan, "port": self.port}
        if self.on:
            st.update(pin=Handler.pin, addresses=lan_addresses())
        return st


def already_running(port):
    """True when this app already answers on the port (a second double-click on the exe)."""
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/auth", timeout=1.5) as r:
            return "need_pin" in json.loads(r.read() or b"{}")
    except (OSError, ValueError):
        return False


MODBUS_PORT = 502
MODBUS_FALLBACK_PORT = 1502


def start_sim(host, a):
    """Start the simulator and return the Modbus port it got.

    Linux and macOS only let root open ports below 1024, so when the user didn't pick a port
    and 502 is refused, the simulator uses 1502 instead (point a PLC at that port)."""
    port = MODBUS_PORT if a.modbus_port is None else a.modbus_port
    try:
        VirtualController(host, port, a.cmd_port, a.status_port, a.model).start(ready=True)
        return port
    except PermissionError:
        if a.modbus_port is not None:
            raise
    print(f"[sim] this OS doesn't allow port {MODBUS_PORT} without admin rights: "
          f"using Modbus port {MODBUS_FALLBACK_PORT} instead")
    VirtualController(host, MODBUS_FALLBACK_PORT, a.cmd_port, a.status_port,
                      a.model).start(ready=True)
    return MODBUS_FALLBACK_PORT


def _seed_admin(accounts, email, save):
    """Make sure the portal has an admin. A brand-new admin starts 'invited' (no password set):
    print its one-time setup link so the first admin can choose their own password - no password
    is ever generated for them or handled by anyone else."""
    email = (email or "").strip().lower()
    if email and not any(a.get("user") == email for a in accounts):
        accounts.append({"user": email, "name": "Admin", "admin": True,
                         "invite": secrets.token_urlsafe(24), "invite_exp": time.time() + 30 * 86400})
        save(accounts)
    for a in accounts:
        if a.get("admin") and a.get("invite") and a.get("invite_exp", 0) >= time.time():
            print(f"\n  [auth] Admin {a['user']} has not set a password yet.")
            print("         One-time setup link (open it on the portal URL to choose a password):")
            print(f"             /invite?t={a['invite']}\n")
    return accounts


def main(argv=None):
    ap = argparse.ArgumentParser(prog="lexium-cobot", description=__doc__,
                                 formatter_class=argparse.RawTextHelpFormatter)
    ap.add_argument("what", nargs="?", default="all", choices=["all", "sim", "ui"])
    ap.add_argument("--public", action="store_true", help="sim listens on 0.0.0.0 (for PLC/other PCs)")
    ap.add_argument("--model", default="LXMRL03", choices=list(PROFILES))
    ap.add_argument("--modbus-port", type=int, default=None,
                    help=f"simulator Modbus TCP port (default {MODBUS_PORT}; "
                         f"{MODBUS_FALLBACK_PORT} when the OS won't allow {MODBUS_PORT})")
    ap.add_argument("--cmd-port", type=int, default=10001)
    ap.add_argument("--status-port", type=int, default=10000)
    ap.add_argument("--ui-port", type=int, default=8765)
    ap.add_argument("--no-browser", action="store_true")
    ap.add_argument("--lan", action="store_true", help="serve the UI to phones/tablets on the network (PIN required)")
    ap.add_argument("--pin", help="PIN for --lan (default: random, saved in the settings file)")
    ap.add_argument("--require-pin", action="store_true", help="require the PIN even for localhost (use behind a reverse proxy / Tailscale Funnel, where all traffic appears local)")
    ap.add_argument("--portal", action="store_true",
                    help="remote customer portal: everyone signs in, each customer drives their OWN private "
                         "simulator (never the real arm), and the /admin page manages invites (implies --require-pin)")
    ap.add_argument("--admin-email", default="faraz.manji@guillevin.com",
                    help="email seeded as the portal admin, invited on first run (--portal)")
    ap.add_argument("--sim-cap", type=int, default=16, help="most private customer simulators at once (--portal)")
    ap.add_argument("--idle-timeout", type=int, default=1800,
                    help="seconds before an idle customer simulator is reclaimed (--portal)")
    ap.add_argument("--version", action="version", version=f"lexium-cobot {__version__}")
    a = ap.parse_args(argv)

    print(f"Lexium Cobot {__version__}  (settings: {settings.path()})")
    if a.what in ("all", "ui") and already_running(a.ui_port):
        url = f"http://127.0.0.1:{a.ui_port}"
        print(f"Already running: opening {url}")
        if not a.no_browser:
            webbrowser.open(url)
        return
    if a.what in ("all", "sim"):
        host = "0.0.0.0" if a.public else "127.0.0.1"
        try:
            a.modbus_port = start_sim(host, a)
        except OSError as e:
            raise SystemExit(f"[sim] can't open the simulator ports ({e}). Is the app already running? "
                             "Close it, or start with: lexium-cobot ui")
        print(f"[sim] virtual Lexium Cobot ({a.model}) on {host}: Modbus TCP {a.modbus_port}, "
              f"JSON cmd {a.cmd_port}, status {a.status_port}")

    if a.what in ("all", "ui"):
        drv = CobotDriver()
        if a.what == "all":
            time.sleep(0.3)
            drv.connect("127.0.0.1", "sim", a.modbus_port, a.cmd_port, a.status_port, a.model)
        def _save_accts(accts):
            data = settings.load(); data.setdefault("bridge", {})["accounts"] = accts; settings.save(data)

        pin = ""
        accounts = []
        sim_pool = None
        want_net = a.lan or a.portal   # bind to the network for LAN sharing or the portal
        if want_net:
            accounts = (settings.load().get("bridge") or {}).get("accounts", [])
        if a.portal:
            a.require_pin = True        # behind the funnel every request looks local: force the login
            accounts = _seed_admin(accounts, a.admin_email, _save_accts)
            from .simpool import SimPool
            sim_pool = SimPool(cap=a.sim_cap, idle_timeout=a.idle_timeout, model=a.model)
        elif a.lan:
            cfg = bridge_settings(a.pin)
            pin, Handler.token = cfg["pin"], cfg["token"]
        try:
            httpd = serve("0.0.0.0" if want_net else "127.0.0.1", a.ui_port, drv, pin,
                          require_pin=a.require_pin, accounts=accounts,
                          access_log_path=settings.config_dir() + "/access.log",
                          save_accounts=_save_accts, sim_pool=sim_pool)
        except OSError as e:
            raise SystemExit(f"[ui] port {a.ui_port} is busy ({e}). Is the app already open? "
                             f"Use the open window, or start with --ui-port 8766")
        url = f"http://127.0.0.1:{a.ui_port}"
        print(f"[ui] controller UI at {url}")
        Handler.share = Sharing(a.ui_port, a.lan)
        if not a.lan and not a.portal and settings.load().get("share"):
            Handler.share("on")   # shared last time: keep phones and TVs working after a restart
        if a.portal:
            print("\n  Remote customer portal: everyone signs in; each customer drives their OWN private simulator.")
            print(f"  Admin page: {url}/admin   (admin: {a.admin_email})")
            print("  Put this behind the Tailscale Funnel so customers reach it from outside the LAN.\n")
        elif a.lan:
            print("\n  Phones / iPads on the same Wi-Fi: open one of these, then Share > Add to Home Screen")
            for ip in lan_addresses():
                print(f"      http://{ip}:{a.ui_port}")
            print(f"\n  PIN: {pin}      (change with --pin NNNN)\n")
        if not a.no_browser:
            threading.Timer(0.8, lambda: webbrowser.open(url)).start()
        print("  Close this window (or press Ctrl+C) to stop.")
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass
    else:
        try:
            while True:
                time.sleep(1)
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
