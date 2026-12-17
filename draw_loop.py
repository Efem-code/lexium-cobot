"""Replay a Draw-tab G-code file on the Lexium Cobot, optionally forever.

Plays the pen path as straight-line moves (pen down = Z0, up = Z5) mapped onto
the real paper by an ANCHOR pose you teach once: jog the pen tip to the
drawing's origin corner (where G-code X0 Y0 should land), touching the paper,
and read the TCP pose (x,y,z,rx,ry,rz) from the app. Pass that as --anchor.
G-code X,Y are added to the anchor X,Y; pen-up lifts by --lift; the anchor's
orientation is kept throughout (paper assumed flat, parallel to the base XY).

Before moving the real arm it checks every point against the arm's kinematics
and refuses if any are out of reach (use --force to skip the check).

    python3 draw_loop.py guillevin-logo.gcode --host 192.168.10.94 \
        --anchor 280,-40,33,180,0,0 --lift 5 --speed 60 --cycles 1

--cycles 0 = forever (Ctrl+C or the hardware E-stop stops it). Run one cycle
first and watch it before looping. Keep the E-stop in reach.
"""
from __future__ import annotations

import argparse
import math
import sys
import time

sys.path.insert(0, ".")           # run from the repo root
from cobot.sdk import Robot, CobotError  # noqa: E402

PEN_DOWN = 0.01                    # Z <= this (mm) counts as pen-down in the G-code


def parse_gcode(path, arc_seg=2.0):
    """Return [(x, y, pen_down_bool), ...] in drawing mm, arcs flattened."""
    x = y = 0.0
    z = 5.0
    ops = []
    for raw in open(path):
        ln = raw.strip()
        if not ln or ln.startswith("("):
            continue
        w = {}                                   # parse G-code words: letter -> number
        for tok in ln.replace("\t", " ").split():
            if tok and tok[0].isalpha():
                try:
                    w[tok[0].upper()] = float(tok[1:])
                except ValueError:
                    w[tok[0].upper()] = None
        g = int(w["G"]) if "G" in w and w["G"] is not None else None
        nx = w.get("X", x) if "X" in w else x
        ny = w.get("Y", y) if "Y" in w else y
        if "Z" in w and w["Z"] is not None:
            z = w["Z"]
        pen = z <= PEN_DOWN
        if g in (0, 1):
            ops.append((nx, ny, pen))
            x, y = nx, ny
        elif g in (2, 3):                       # arc to (nx,ny), center at (x+I, y+J)
            cx, cy = x + w.get("I", 0.0), y + w.get("J", 0.0)
            r = math.hypot(x - cx, y - cy)
            a0 = math.atan2(y - cy, x - cx)
            a1 = math.atan2(ny - cy, nx - cx)
            cw = (g == 2)
            if cw and a1 >= a0:
                a1 -= 2 * math.pi
            if not cw and a1 <= a0:
                a1 += 2 * math.pi
            n = max(2, int(abs(a1 - a0) * r / arc_seg))
            for k in range(1, n + 1):
                a = a0 + (a1 - a0) * k / n
                ops.append((cx + r * math.cos(a), cy + r * math.sin(a), pen))
            x, y = nx, ny
    return ops


def build_poses(ops, anchor, lift, rot_deg):
    """Map drawing ops to base-frame TCP poses: [(pose6, pen_down), ...]."""
    ax, ay, az, arx, ary, arz = anchor
    ca, sa = math.cos(math.radians(rot_deg)), math.sin(math.radians(rot_deg))
    out = []
    for dx, dy, pen in ops:
        rx, ry = dx * ca - dy * sa, dx * sa + dy * ca      # optional in-plane rotation
        z = az if pen else az + lift
        out.append(([ax + rx, ay + ry, z, arx, ary, arz], pen))
    return out


def unreachable(poses, model="LXMRL03"):
    """Indices of poses the arm can't reach (IK fails or hits a joint limit)."""
    from cobot import kinematics as K
    arm = K.Arm(model)
    seed = list(K.HOME)
    bad = []
    for i, (p, _) in enumerate(poses):
        try:
            q = arm.ik(p, seed)
            if not K.within_limits(q):
                bad.append(i)
                continue
            seed = q
        except Exception:
            bad.append(i)
    return bad


def run(poses, robot, speed, cycles, pause):
    n = 0
    try:
        while cycles == 0 or n < cycles:
            n += 1
            print(f"[cycle {n}] drawing {len(poses)} points", flush=True)
            for p, _pen in poses:
                robot.move_linear(p, speed=speed)
            if pause:
                time.sleep(pause)
    except (ConnectionError, CobotError) as e:
        raise SystemExit(f"\nstopped mid-draw: {e}\n"
                         "the controller rejected a move or dropped the link - most often an "
                         "out-of-reach / near-singularity pose. Reposition the paper closer to "
                         "the base, or reduce the drawing size, and retry.")
    print(f"done ({n} cycle(s))")


def _main():
    ap = argparse.ArgumentParser()
    ap.add_argument("gcode")
    ap.add_argument("--anchor", required=True,
                    help="pen-down TCP pose at drawing origin: x,y,z,rx,ry,rz (mm,deg), "
                         "or 'here' to use the arm's current pose (jog the pen to the start first)")
    ap.add_argument("--host", help="connect directly to the real cobot IP (needs sole access)")
    ap.add_argument("--bridge", help="drive through the running app instead, e.g. "
                                     "http://127.0.0.1:8765 (keeps ONE cobot connection; app must "
                                     "already be connected to the cobot)")
    ap.add_argument("--pin", help="app PIN for --bridge")
    ap.add_argument("--model", default="LXMRL03", help="arm model for the reach check")
    ap.add_argument("--lift", type=float, default=5.0, help="pen-up height above the paper, mm")
    ap.add_argument("--speed", type=float, default=50.0,
                    help="linear speed mm/s (the app's real-mode speed override still scales this, "
                         "and starts at 10%% on every connect)")
    ap.add_argument("--rotate", type=float, default=0.0, help="rotate the drawing in-plane, deg")
    ap.add_argument("--cycles", type=int, default=1, help="0 = forever")
    ap.add_argument("--pause", type=float, default=0.0, help="seconds between cycles")
    ap.add_argument("--force", action="store_true", help="skip the reach check")
    a = ap.parse_args()
    ops = parse_gcode(a.gcode)
    if not ops:
        raise SystemExit("no pen moves found in the G-code")

    # connect: through the app (--bridge: one shared cobot connection), direct (--host), or sim
    if a.bridge:
        robot = Robot.bridge(a.bridge, a.pin)
        print(f"driving through the app at {a.bridge} (single cobot connection; app limits apply)")
    elif a.host:
        robot = Robot.connect(a.host)
    else:
        robot = Robot.simulator(powered=True)
        print("(no --host/--bridge: running in the built-in simulator)")

    try:
        robot.arm(True)                                     # arm first: real cobot is read-only until armed
        for ready, act in ((robot.state.get("powered"), robot.power_on),    # skip if already on
                           (robot.state.get("enabled"), robot.enable)):
            if not ready:
                try:
                    act()
                except CobotError as e:                     # tolerate "already powered/enabled"
                    if "power off" not in str(e) and "already" not in str(e).lower():
                        raise

        if a.anchor.strip().lower() == "here":
            anchor = [round(float(v), 2) for v in robot.pose]   # draw from where the pen is right now
            print(f"anchor = current pen pose {anchor}")
        else:
            anchor = [float(v) for v in a.anchor.split(",")]
            assert len(anchor) == 6, "--anchor needs x,y,z,rx,ry,rz or 'here'"

        poses = build_poses(ops, anchor, a.lift, a.rotate)
        xs = [p[0] for p, _ in poses]
        ys = [p[1] for p, _ in poses]
        print(f"drawing spans base X {min(xs):.0f}..{max(xs):.0f} mm, Y {min(ys):.0f}..{max(ys):.0f} mm")

        if (a.host or a.bridge) and not a.force:
            bad = unreachable(poses, a.model)
            if bad:
                raise SystemExit(
                    f"{len(bad)}/{len(poses)} points are out of the {a.model}'s reach with this anchor.\n"
                    f"The drawing reaches X {max(xs):.0f} mm (the L03 reaches ~475 mm, less when low/extended).\n"
                    "Move the paper nearer the base, regenerate with a smaller --width-mm, or --force.")

        run(poses, robot, a.speed, a.cycles, a.pause)
    finally:
        robot.close()


if __name__ == "__main__":
    _main()
