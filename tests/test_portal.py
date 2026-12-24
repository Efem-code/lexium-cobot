"""Remote customer portal: invite-link logins, a private simulator per customer,
and the guardrail that a remote/customer login can never reach the physical arm.

Run:  python -m tests.test_portal     (from the lexium-cobot folder)
"""
import http.cookiejar
import json
import os
import sys
import tempfile
import threading
import time
import urllib.request

sys.path.insert(0, ".")
os.environ["LEXIUM_COBOT_HOME"] = tempfile.mkdtemp(prefix="cobot-test-")

from cobot.simpool import CapacityError, SimPool  # noqa: E402
from cobot.web import Handler, serve  # noqa: E402

fails = []


def check(name, cond, info=""):
    print(("PASS " if cond else "FAIL ") + name + (f"  [{info}]" if info else ""))
    if not cond:
        fails.append(name)


# ---------------------------------------------------------------- SimPool unit
pool = SimPool(cap=2, idle_timeout=1, model="LXMRL03")
a = pool.get("a@x.com")
b = pool.get("b@x.com")
check("pool: two customers get different ports", a.ports != b.ports, (a.ports["cmd"], b.ports["cmd"]))
check("pool: same user reuses one instance", pool.get("a@x.com") is a)
try:
    pool.get("c@x.com")
    check("pool: cap is enforced", False)
except CapacityError:
    check("pool: cap is enforced", True)
pool.drop("a@x.com")
c = pool.get("c@x.com")  # a slot freed up
check("pool: a dropped instance frees a slot", c is not None)
pool.stop_all()

# ---------------------------------------------------------------- the portal HTTP server
# one admin, seeded 'invited' (no password) - exactly how cli.py --portal starts out
accounts = [{"user": "admin@demo.com", "name": "Admin", "admin": True,
             "invite": "ADMINTOKEN", "invite_exp": time.time() + 3600}]
saved = {"v": None}
sim_pool = SimPool(cap=8, idle_timeout=600, model="LXMRL03")
httpd = serve("127.0.0.1", 0, require_pin=True, accounts=accounts,
              save_accounts=lambda ac: saved.update(v=ac), sim_pool=sim_pool)
port = httpd.server_address[1]
threading.Thread(target=httpd.serve_forever, daemon=True).start()
url = f"http://127.0.0.1:{port}"


def client():
    return urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))


def call(op, method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    rq = urllib.request.Request(url + path, data, {"Content-Type": "application/json"}, method=method)
    try:
        return json.loads(op.open(rq, timeout=5).read() or b"{}")
    except urllib.error.HTTPError as e:
        return json.loads(e.read() or b"{}")


def joints(op):
    """State's joints, waiting out the brief moment a freshly-spun sim takes to stream."""
    for _ in range(40):
        st = call(op, "GET", "/api/state")
        if st.get("joints"):
            return st["joints"]
        time.sleep(0.1)
    return st.get("joints")


# locked out until signed in
anon = client()
check("locked: anonymous /api/state is 401", call(anon, "GET", "/api/state").get("error") == "Please sign in")
check("auth: need_user advertised", call(anon, "GET", "/api/auth").get("need_user") is True)

# admin claims the seeded invite and sets a password
admin = client()
check("invite/info resolves the admin invite", call(admin, "GET", "/api/invite/info?t=ADMINTOKEN").get("email") == "admin@demo.com")
check("invite/set rejects a short password",
      call(admin, "POST", "/api/invite/set", {"t": "ADMINTOKEN", "password": "short"}).get("ok") is False)
check("admin sets password via invite", call(admin, "POST", "/api/invite/set", {"t": "ADMINTOKEN", "password": "adminpass1"}).get("ok") is True)
check("admin invite is single-use", call(admin, "GET", "/api/invite/info?t=ADMINTOKEN").get("ok") is False)
check("admin is a remote (sim-only) session", call(admin, "GET", "/api/auth").get("remote") is True)

# admin invites a customer -> gets a link, NOT a password
add = call(admin, "POST", "/api/admin/add", {"email": "cust1@demo.com", "name": "One"})
check("admin/add returns an invite link, no password", add.get("ok") and add.get("invite", "").startswith("/invite?t=") and "password" not in add, add)
tok1 = add["invite"].split("t=")[1]

cust1 = client()
check("customer sets own password via invite", call(cust1, "POST", "/api/invite/set", {"t": tok1, "password": "custpass1"}).get("ok") is True)
st1 = call(cust1, "GET", "/api/state")
check("customer lands on their own connected simulator", st1.get("connected") and st1.get("mode") == "sim", (st1.get("mode"), st1.get("connected")))

# GUARDRAIL: a customer can never select the real arm
forced = call(cust1, "POST", "/api/connect", {"mode": "real", "host": "10.5.5.100"})
check("guardrail: /api/connect to a real arm stays on the sim", forced.get("mode") == "sim" and forced.get("host") == "127.0.0.1", forced)
check("guardrail: the real scanner is blocked for customers",
      call(cust1, "POST", "/api/tim/connect", {"host": "10.0.0.9"}).get("errorCode") == "403")
check("guardrail: the real camera is blocked for customers",
      call(cust1, "POST", "/api/cam/connect", {"host": "10.0.0.9"}).get("errorCode") == "403")
check("guardrail: sharing to the LAN is blocked for customers",
      call(cust1, "POST", "/api/share", {"on": True}).get("errorCode") == "403")
check("guardrail: the admin page is admin-only", call(cust1, "GET", "/api/admin/data").get("error") == "admin only")

# ISOLATION: move customer 1, a second customer is untouched
add2 = call(admin, "POST", "/api/admin/add", {"email": "cust2@demo.com"})
tok2 = add2["invite"].split("t=")[1]
cust2 = client()
call(cust2, "POST", "/api/invite/set", {"t": tok2, "password": "custpass2"})
j0_before = joints(cust2)[0]
call(cust1, "POST", "/api/arm", {"armed": True})
call(cust1, "POST", "/api/jog", {"coord": "joint", "axis": 0, "dir": 1, "speed": 30})
time.sleep(1.0)
call(cust1, "POST", "/api/jog/stop", {})
j0_c1 = joints(cust1)[0]
j0_c2 = joints(cust2)[0]
check("isolation: customer 1's arm moved", abs(j0_c1 - j0_before) > 1, (j0_before, j0_c1))
check("isolation: customer 2's arm is untouched", abs(j0_c2 - j0_before) < 0.01, (j0_before, j0_c2))

# admin sees who is active, and can revoke
data = call(admin, "GET", "/api/admin/data")
users = {u["user"]: u for u in data["users"]}
check("admin/data lists customers with status", users["cust1@demo.com"]["status"] == "active")
check("admin/data reports active sessions", {"cust1@demo.com", "cust2@demo.com"} <= {s["user"] for s in data["active"]},
      [s["user"] for s in data["active"]])
check("sign-in log is admin-only", call(cust1, "GET", "/api/access-log").get("error") == "admin only")
check("admin can read the sign-in log", isinstance(call(admin, "GET", "/api/access-log"), list))
check("admin revokes a customer", call(admin, "POST", "/api/admin/remove", {"email": "cust2@demo.com"}).get("ok") is True)
check("revoked customer's session is dead", call(cust2, "GET", "/api/state").get("error") == "Please sign in")
check("accounts were persisted out-of-process via save_accounts", saved["v"] is not None)

sim_pool.stop_all()
httpd.shutdown()

print("\n" + ("ALL PASSED" if not fails else f"FAILED: {fails}"))
sys.exit(1 if fails else 0)
