"""Per-customer simulator instances for the remote customer portal.

Each logged-in customer drives their OWN virtual cobot, fully isolated from
every other customer and from the single physical arm in the demo room. A
:class:`SimPool` hands out one :class:`VirtualController` + :class:`CobotDriver`
per customer (keyed by account email), allocates private loopback ports for it,
reclaims instances that have gone idle, and caps how many run at once.

The physical arm is never reachable through this pool: a pool instance only ever
connects its driver to its own loopback simulator. The web layer pins every
authenticated account to this pool, so a remote/customer login can never touch
the shared, real-arm-capable driver.
"""
import socket
import threading
import time

from .driver import CobotDriver
from .sim_server import VirtualController


class CapacityError(RuntimeError):
    """Raised when the pool is full and no idle instance can be reclaimed."""


def _free_port():
    """Ask the OS for an unused loopback TCP port."""
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]
    finally:
        s.close()


class _Instance:
    def __init__(self, user, model):
        self.user = user
        self.model = model
        self.created = self.last = time.time()
        mb, cmd, st = _free_port(), _free_port(), _free_port()
        self.ports = {"modbus": mb, "cmd": cmd, "status": st}
        # own simulator on loopback, powered on so Connect works at once
        self.vc = VirtualController("127.0.0.1", mb, cmd, st, model).start(ready=True)
        time.sleep(0.3)
        self.driver = CobotDriver()
        self.driver.connect("127.0.0.1", "sim", mb, cmd, st, model)

    def stop(self):
        try:
            self.driver.disconnect()
        except Exception:
            pass
        try:
            self.vc.stop()
        except Exception:
            pass


class SimPool:
    """A bounded set of private simulators, one per customer email."""

    def __init__(self, cap=16, idle_timeout=1800, model="LXMRL03"):
        self.cap = max(1, int(cap))
        self.idle_timeout = int(idle_timeout)
        self.model = model
        self._by_user = {}
        self._lock = threading.RLock()
        t = threading.Thread(target=self._reap_loop, daemon=True, name="sim-pool-reaper")
        t.start()

    def get(self, user, model=None):
        """Return this customer's private driver host object, creating it on first use.

        Raises :class:`CapacityError` if the pool is full of still-active sessions.
        """
        with self._lock:
            inst = self._by_user.get(user)
            if inst is not None:
                inst.last = time.time()
                return inst
            self._evict_idle_locked()
            if len(self._by_user) >= self.cap:
                raise CapacityError(
                    f"The demo is at capacity ({self.cap} active sessions). Please try again shortly.")
            inst = _Instance(user, model or self.model)
            self._by_user[user] = inst
            return inst

    def drop(self, user):
        with self._lock:
            inst = self._by_user.pop(user, None)
        if inst:
            inst.stop()

    def active(self):
        """A privacy-safe snapshot for the admin page: who is active and how long idle."""
        now = time.time()
        with self._lock:
            return [{"user": i.user,
                     "idle_s": int(now - i.last),
                     "up_s": int(now - i.created)}
                    for i in sorted(self._by_user.values(), key=lambda x: x.created)]

    def _evict_idle_locked(self):
        now = time.time()
        for user in [u for u, i in self._by_user.items() if now - i.last > self.idle_timeout]:
            inst = self._by_user.pop(user, None)
            if inst:
                inst.stop()

    def _reap_loop(self):
        while True:
            time.sleep(30)
            with self._lock:
                self._evict_idle_locked()

    def stop_all(self):
        with self._lock:
            insts = list(self._by_user.values())
            self._by_user.clear()
        for i in insts:
            i.stop()
