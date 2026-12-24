// Lexium Cobot controller UI. Runs in two modes:
//  * bridge: served by the Python app (run.py), talks to /api/* over HTTP
//  * demo:   static hosting (GitHub Pages / ?demo), simulator runs in this page (sim.js)
"use strict";
const $ = id => document.getElementById(id);
const DEMO = new URLSearchParams(location.search).has("demo") || location.hostname.endsWith("github.io") || location.protocol === "file:";
if (DEMO) document.body.classList.add("demo");
// display page (/display or ?display): watch only, for TVs and shared screens
const DISPLAY = /\/display\/?$/.test(location.pathname) || new URLSearchParams(location.search).has("display");
if (DISPLAY) document.body.classList.add("display");
const viewAllowed = (path, body) => body === undefined || ["/api/fk", "/api/ik"].includes(path) ||
  (path === "/api/cmd" && /^(get_|kine_)/.test(body.cmdName || ""));

let S = {};                 // latest status
let profiles = {}, limits = [], HOME = [];
let mode = "sim", frame = "base";
let ghost = null;           // {points, joints} preview
let target = null;          // {pose, ok}
let waypoints = [];
let sliderDirty = false;
try { waypoints = JSON.parse(localStorage.getItem("waypoints") || "[]"); } catch (_) {}

// ------------------------------------------------------------ transport
const HttpTransport = {
  async call(path, body) {
    const r = await fetch(path, body === undefined ? {} : {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)});
    if (r.status === 401) { showPin(); return {errorCode: "401", errorMsg: "PIN required"}; }
    return r.json();
  },
  subscribe(cb) {
    // Live state comes over Server-Sent Events. Some reverse proxies (e.g. a
    // Tailscale Funnel in front of the remote portal) buffer a streaming
    // response, so the EventSource opens but never delivers a message. When
    // that happens - or the stream errors repeatedly - fall back to polling
    // /api/state, which works through any proxy.
    let es = null, poll = null, watchdog = null, sseFails = 0;
    const stopPoll = () => { if (poll) { clearInterval(poll); poll = null; } };
    const startPoll = () => {
      if (poll) return;
      if (es) { try { es.close(); } catch (_) {} es = null; }
      const tick = () => fetch("api/state").then(r => r.ok ? r.json() : Promise.reject(r.status))
        .then(cb).catch(() => cb({connected: false, bridge_down: true}));
      tick();
      poll = setInterval(tick, 300);
    };
    const open = () => {
      es = new EventSource("api/stream");
      watchdog = setTimeout(startPoll, 4000);   // nothing arrived: a proxy is buffering the stream
      es.onmessage = ev => { clearTimeout(watchdog); sseFails = 0; stopPoll(); cb(JSON.parse(ev.data)); };
      es.onerror = () => {
        clearTimeout(watchdog);
        try { es.close(); } catch (_) {}
        cb({connected: false, bridge_down: true});
        if (++sseFails >= 3) startPoll(); else setTimeout(open, 2000);
      };
    };
    open();
  },
};
const T = DEMO ? new CobotSim.LocalTransport() : HttpTransport;

async function api(path, body) {
  // the display page only ever reads: every command that could change or move the cobot is dropped here
  if (DISPLAY && !viewAllowed(path, body)) return {errorCode: "view", errorMsg: "view-only display"};
  let j;
  try { j = await T.call(DEMO ? path : path.replace(/^\//, ""), body); }
  catch (e) { toast("Bridge not reachable: " + e.message); return {errorCode: "net", errorMsg: e.message}; }
  if (j && j.errorCode && j.errorCode !== "0" && j.errorCode !== 0 && j.errorCode !== "401") toast(j.errorMsg || ("error " + j.errorCode));
  return j;
}
const cmd = (name, extra = {}) => api("/api/cmd", Object.assign({cmdName: name}, extra));
// ------------------------------------------------------------ features + one mover at a time
// Features can be switched off in Setup (hidden, and they can't move the arm). Drawing, waypoint play, a script
// and live drag each own the arm while they run: jog, Go buttons and the other features wait until it ends.
const FEAT = {draw: true, scan: false, live: true, gripper: true, script: true, programs: true};
try { Object.assign(FEAT, JSON.parse(localStorage.getItem("features") || "{}")); } catch (_) {}
const RUN = {owner: null};
const OWNER = {draw: "A drawing", scan: "A scan pass", play: "Waypoint play", script: "A script", live: "Live drag"};
function busy(name) {
  if (RUN.owner && RUN.owner !== name) { toast(`${OWNER[RUN.owner]} is running: stop it first${RUN.owner === "live" ? " (Live drag button)" : " (STOP)"}`); return true; }
  if (typeof P !== "undefined" && P.state === "running") { toast("A program is running on the cobot: stop it first"); return true; }
  return false;
}
const claim = name => busy(name) ? false : (RUN.owner = name, true);
const release = name => { if (RUN.owner === name) RUN.owner = null; };
// stops and failures the page decides on itself (shown in Data → Bridge log next to the bridge's entries)
const pageLog = [];
let blogHtml = "";
function note(text) {
  const d = new Date(), p = n => String(n).padStart(2, "0");
  pageLog.push(`${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, "0")}  [page] ${text}`);
  if (pageLog.length > 100) pageLog.shift();
}
function toast(msg) { const t = $("toast"); t.textContent = msg; t.style.display = "block"; clearTimeout(t._h); t._h = setTimeout(() => t.style.display = "none", 3500); }

// ------------------------------------------------------------ PIN (bridge only)
let needUser = false;
function showPin() {
  $("pin").classList.add("show");
  if (needUser) { $("userIn").style.display = "block"; $("pinIn").placeholder = "password"; $("pinIn").inputMode = "text"; $("pinHint").textContent = "Sign in"; }
  setTimeout(() => (needUser ? $("userIn") : $("pinIn")).focus(), 50);
}
$("pinGo").onclick = async () => {
  const body = needUser ? {user: $("userIn").value, password: $("pinIn").value} : {pin: $("pinIn").value};
  const r = await fetch("api/login", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)}).then(r => r.json()).catch(() => ({}));
  if (r.ok) { $("pin").classList.remove("show"); location.reload(); }
  else $("pinErr").textContent = r.error || (needUser ? "Wrong username or password" : "Wrong PIN");
};
for (const _id of ["pinIn", "userIn"]) $(_id).addEventListener("keydown", e => { if (e.key === "Enter") $("pinGo").onclick(); });

// ------------------------------------------------------------ tabs (phones)
$("tabs").addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b) return;
  document.querySelectorAll("#tabs button").forEach(x => x.classList.toggle("sel", x === b));
  document.querySelectorAll(".card[data-tab]").forEach(c => c.classList.toggle("show", c.dataset.tab === b.dataset.tab));
  // the same choice made in code (e.g. "send to Script") also picks the desktop side tab
  const m = {setup: ["conn"], robot: ["robot"], data: ["live", "io"], jog: ["jog"], points: ["points"], draw: ["draw"], scan: ["scan"], script: ["script"]}[b.dataset.tab];
  if (m && typeof stabPick === "function") m.forEach(stabPick);
});

// ------------------------------------------------------------ side tabs (desktop)
// Each side column gets its own row of tabs built from its [data-stab] cards and sections, so the long columns show
// one thing at a time. Phones keep the bottom tab bar instead (body.stabs is only set when that bar is hidden).
const STAB = {sel: {}};
try { STAB.sel = JSON.parse(localStorage.getItem("stab") || "{}"); } catch (_) {}
function stabOn(bar) {
  const side = bar.parentElement, names = [];
  for (const el of side.querySelectorAll("[data-stab-label]")) {
    const f = el.dataset.stabFeat;
    if (f && typeof FEAT !== "undefined" && FEAT[f] === false) continue;
    if (el.closest(".no-demo") && document.body.classList.contains("demo")) continue;
    names.push([el.dataset.stab, el.dataset.stabLabel]);
  }
  return names;
}
function stabRefresh() {
  document.body.classList.toggle("stabs", getComputedStyle($("tabs")).display === "none");
  for (const bar of document.querySelectorAll(".stabbar")) {
    const names = stabOn(bar);
    let cur = STAB.sel[bar.id];
    if (!names.some(([n]) => n === cur)) cur = names.length ? names[0][0] : null;
    const html = names.map(([n, l]) => `<button data-s="${n}"${n === cur ? ' class="sel"' : ""}>${l}</button>`).join("");
    if (bar.innerHTML !== html) bar.innerHTML = html;
    for (const el of bar.parentElement.querySelectorAll("[data-stab]")) {
      const match = el.dataset.stab === cur || !!el.querySelector(`[data-stab="${cur}"]`);
      el.classList.toggle("stab-off", !match);
    }
    // a card that only holds sections (Cobot setup) shows when one of them is picked
    for (const card of bar.parentElement.querySelectorAll(".card:not([data-stab])"))
      if (card.querySelector("[data-stab]")) card.classList.toggle("stab-off", !card.querySelector(`[data-stab="${cur}"]`));
  }
}
function stabPick(name) {
  for (const bar of document.querySelectorAll(".stabbar"))
    if (bar.parentElement.querySelector(`[data-stab="${name}"]`)) { STAB.sel[bar.id] = name; }
  try { localStorage.setItem("stab", JSON.stringify(STAB.sel)); } catch (_) {}
  stabRefresh();
}
document.addEventListener("click", e => { const b = e.target.closest(".stabbar button[data-s]"); if (b) stabPick(b.dataset.s); });
window.addEventListener("resize", stabRefresh);

// ------------------------------------------------------------ build UI
const JN = ["J1", "J2", "J3", "J4", "J5", "J6"], CN = ["X", "Y", "Z", "RX", "RY", "RZ"];
function holdButton(btn, start) {
  // Hold-to-run: jog while pressed, keepalive every 100 ms, stop on release.
  btn.classList.add("hold");
  let timer = null, active = false;
  const stop = () => { if (!active) return; active = false; btn.classList.remove("held"); clearInterval(timer); api("/api/jog/stop", {}); };
  btn.addEventListener("pointerdown", async e => {
    e.preventDefault();
    if (busy()) return;
    try { btn.setPointerCapture(e.pointerId); } catch (_) {}
    active = true; btn.classList.add("held");
    if (navigator.vibrate) navigator.vibrate(15);
    const r = await start();
    if (!active) { api("/api/jog/stop", {}); return; }
    if (r && r.errorCode && r.errorCode !== "0") { stop(); return; }
    timer = setInterval(() => api("/api/jog/keepalive", {}), 100);
  });
  ["pointerup", "pointercancel", "lostpointercapture"].forEach(ev => btn.addEventListener(ev, stop));
  btn.addEventListener("contextmenu", e => e.preventDefault());
  window.addEventListener("blur", stop);
  document.addEventListener("visibilitychange", () => { if (document.hidden) stop(); });
}
function buildJog() {
  const J = $("joints");
  JN.forEach((n, i) => {
    const d = document.createElement("div"); d.className = "jog";
    d.innerHTML = `<span class="n">${n}</span><span class="v mono" id="jv${i}">—</span><button>−</button><button>+</button><input type="range" id="js${i}" step="0.5">`;
    J.appendChild(d);
    const [bm, bp] = d.querySelectorAll("button");
    holdButton(bm, () => api("/api/jog", {coord: "joint", axis: i, dir: -1, speed: +$("jspd").value}));
    holdButton(bp, () => api("/api/jog", {coord: "joint", axis: i, dir: +1, speed: +$("jspd").value}));
    d.querySelector("input").addEventListener("input", () => { sliderDirty = true; previewJoints(sliderJoints()); });
  });
  const C = $("cart");
  CN.forEach((n, i) => {
    const d = document.createElement("div"); d.className = "jog";
    d.innerHTML = `<span class="n">${n}</span><span class="v mono" id="cv${i}">—</span><button>−</button><button>+</button>`;
    C.appendChild(d);
    const [bm, bp] = d.querySelectorAll("button");
    const sp = () => i < 3 ? +$("cspd").value : +$("rspd").value;
    holdButton(bm, () => api("/api/jog", {coord: frame, axis: i, dir: -1, speed: sp()}));
    holdButton(bp, () => api("/api/jog", {coord: frame, axis: i, dir: +1, speed: sp()}));
  });
  for (let k = 0; k < 16; k++) {
    const o = document.createElement("div"); o.textContent = k; o.id = "do" + k; $("dout").appendChild(o);
    o.onclick = () => cmd("set_digital_output", {type: 0, index: k, value: (S.dout && S.dout[k]) ? 0 : 1});
    const n = document.createElement("div"); n.textContent = k; n.id = "di" + k; $("din").appendChild(n);
    n.onclick = () => { if (S.mode !== "real") cmd("sim_set_din", {index: k, value: (S.din && S.din[k]) ? 0 : 1}); };
  }
}
const sliderJoints = () => JN.map((_, i) => +$("js" + i).value);
function syncSliders() { if (!S.joints) return; S.joints.forEach((v, i) => $("js" + i).value = v); sliderDirty = false; ghost = null; }
async function previewJoints(q) { const r = await api("/api/fk", {joints: q}); if (r.points) ghost = {points: r.points, joints: q}; }
const jspeed = () => +$("jspd").value * 2;

// ------------------------------------------------------------ buttons
function seg(a, b, cb) { a.onclick = () => { a.classList.add("sel"); b.classList.remove("sel"); cb(0); }; b.onclick = () => { b.classList.add("sel"); a.classList.remove("sel"); cb(1); }; }
seg($("mSim"), $("mReal"), v => {
  mode = v ? "real" : "sim"; $("realArm").style.display = v ? "block" : "none";
  if (!v) $("host").value = "127.0.0.1"; else if ($("host").value === "127.0.0.1") $("host").value = "10.5.5.100";
});
seg($("fBase"), $("fTool"), v => frame = v ? "tool" : "base");
$("btnConnect").onclick = async () => {
  const [c, s] = $("pcs").value.split("/").map(Number);
  await api("/api/connect", {host: $("host").value.trim(), mode, modbus_port: +$("pmb").value, cmd_port: c || 10001, status_port: s || 10000, model: $("model").value});
  setTimeout(syncSliders, 400);
};
$("btnDisconnect").onclick = () => api("/api/disconnect", {});
// Demo -> bridge. A secure (https) page can't fetch from a plain-http LAN address,
// so we navigate to the bridge, which serves the same app.
try { $("bridgeAddr").value = localStorage.getItem("bridgeAddr") || ""; } catch (_) {}
$("goLive").onclick = () => {
  let a = $("bridgeAddr").value.trim(); if (!a) { toast("Enter the bridge address shown on the PC"); return; }
  if (!/^https?:\/\//.test(a)) a = "http://" + a;
  if (!/:\d+/.test(a.replace(/^https?:\/\//, ""))) a += ":8765";
  try { localStorage.setItem("bridgeAddr", $("bridgeAddr").value.trim()); } catch (_) {}
  location.href = a + "/";
};
$("arm").onchange = e => {
  if (e.target.checked && !confirm("Arm motion on the REAL cobot?\n\nThe arm will move when you jog or send moves. Make sure the area is clear and the E-stop is in reach.")) { e.target.checked = false; return; }
  api("/api/arm", {armed: e.target.checked});
};
$("model").onchange = () => api("/api/model", {model: $("model").value});
$("modelDemo").onchange = () => api("/api/model", {model: $("modelDemo").value});
// STOP ends whatever is running (drawing, play, script, live drag) as well as the motion
function stopAll() {
  note("STOP pressed");
  api("/api/stop", {});
  playing = false; if (scRun) scRun.aborted = true; setLive(false);
  if (typeof JOB !== "undefined" && JOB.active) JOB.active = false;
  if (typeof TIMJOB !== "undefined" && TIMJOB.active) TIMJOB.active = false;
}
$("btnStop").onclick = stopAll;
$("bPower").onclick = () => cmd("power_on");
$("bPowerOff").onclick = () => cmd("power_off");
$("bEnable").onclick = () => cmd("enable_robot");
$("bDisable").onclick = () => cmd("disable_robot");
$("bClear").onclick = () => cmd("clear_error");
$("bHome").onclick = () => {
  if (busy()) return;
  if (S.mode === "real" && !confirm(`Move the REAL arm to the home pose?

All joints move at once, at ${S.speed_override ?? "?"}% speed. Make sure the path is clear.`)) return;
  cmd("joint_move", {relFlag: 0, jointPosition: HOME, speed: jspeed(), accel: 100});
};
$("bEstop").onclick = () => cmd("sim_estop", {on: !S.estop});
$("bColl").onclick = () => cmd("sim_protective_stop");
$("bResetSim").onclick = () => cmd("clear_error");
$("bSrc").onclick = () => cmd("sim_control_source", {source: S.control_source === "remote" ? "local" : "remote"});
$("bSliders").onclick = () => { if (busy()) return; cmd("joint_move", {relFlag: 0, jointPosition: sliderJoints(), speed: jspeed(), accel: 100}); sliderDirty = false; ghost = null; };
$("bSync").onclick = syncSliders;
for (const [sl, lab] of [["speed", "speedV"], ["speed2", "speedV2"]]) {
  $(sl).oninput = e => { $(lab).textContent = e.target.value + "%"; };
  $(sl).onchange = e => cmd("set_rapidrate", {rapid_rate: e.target.value / 100});
}
$("bTeach").onclick = () => { if (!S.joints) return; waypoints.push({joints: [...S.joints], tcp: [...S.tcp]}); drawWps(); };
$("bPlay").onclick = playWps;
$("tCancel").onclick = () => { target = null; ghost = null; $("targetBar").classList.remove("show"); };
$("tLin").onclick = async () => { if (!target || busy()) return; await cmd("moveL", {relFlag: 0, cartPosition: target.pose, speed: +$("cspd").value * 2, accel: 500}); $("tCancel").onclick(); };
$("tJnt").onclick = async () => { if (!target || !ghost || busy()) return; await cmd("joint_move", {relFlag: 0, jointPosition: ghost.joints, speed: jspeed(), accel: 100}); $("tCancel").onclick(); };

// ------------------------------------------------------------ gripper (digital outputs), usable as waypoint steps
const GRIP = {close: 0, open: -1, wait: 0.5, model: "egpc40"};   // open -1 = single output: Close DO off opens it
try { Object.assign(GRIP, JSON.parse(localStorage.getItem("gripper") || "{}")); } catch (_) {}
for (const id of ["gClose", "gOpen"])
  $(id).innerHTML = (id === "gOpen" ? `<option value="-1">none</option>` : "") + Array.from({length: 16}, (_, k) => `<option value="${k}">DO ${k}</option>`).join("");
function showGrip() { $("gClose").value = GRIP.close; $("gOpen").value = GRIP.open; $("gWait").value = GRIP.wait; $("gModel").value = GRIP.model || ""; }
function saveGrip() {
  GRIP.close = +$("gClose").value; GRIP.open = +$("gOpen").value; GRIP.wait = Math.max(0, +$("gWait").value || 0); GRIP.model = $("gModel").value;
  if (GRIP.open === GRIP.close) { GRIP.open = -1; toast("Open DO can't be the same as Close DO: set to none"); }
  showGrip(); try { localStorage.setItem("gripper", JSON.stringify(GRIP)); } catch (_) {}
  drawWps();
}
showGrip();
for (const id of ["gClose", "gOpen", "gWait", "gModel"]) $(id).onchange = saveGrip;
// simulator only: tool slot 1 at the jaw tips + the gripper's weight, so moves and the TCP ball match the model
$("gSimTool").onclick = async () => {
  const G = GRIPPERS[GRIP.model];
  if (!G) { toast("Pick a simulator gripper first"); return; }
  if (S.mode === "real") { toast("Simulator only: set the real cobot's tool and payload in Setup"); return; }
  const rs = [await cmd("set_tool_offsets", {id: 1, tooloffset: [0, 0, G.length, 0, 0, 0], name: "EGP-C 40"}),
              await cmd("set_tool_id", {tool_id: 1}),
              await cmd("set_payload", {mass: G.mass, centroid: [0, 0, G.com]})];
  readCfg().catch(() => {});
  toast(rs.every(okR) ? `Simulator: tool 1 = ${G.name} ${G.pen ? "pen tip" : "jaw tips"} (Z ${G.length} mm), payload ${G.mass} kg` : "Simulator didn't accept: " + (rs.find(r => !okR(r)).errorMsg || "error"));
};
const setDo = (i, v) => cmd("set_digital_output", {type: 0, index: i, value: v ? 1 : 0});
async function gripStep(close) {
  let r = await setDo(GRIP.close, close);
  if (r.errorCode === "0" && GRIP.open >= 0) r = await setDo(GRIP.open, !close);
  if (r.errorCode !== "0") { toast("Gripper: " + (r.errorMsg || "output not set")); return r; }
  if (GRIP.wait) await sleep(GRIP.wait * 1000);
  return r;
}
const gripLabel = close => `${close ? "Close" : "Open"} gripper · DO ${GRIP.close} ${close ? "on" : "off"}` + (GRIP.open >= 0 ? `, DO ${GRIP.open} ${close ? "off" : "on"}` : "");
$("bGripClose").onclick = () => { waypoints.push({grip: "close"}); drawWps(); };
$("bGripOpen").onclick = () => { waypoints.push({grip: "open"}); drawWps(); };
$("gTestClose").onclick = () => gripStep(true);
$("gTestOpen").onclick = () => gripStep(false);

function drawWps() {
  try { localStorage.setItem("waypoints", JSON.stringify(waypoints)); } catch (_) {}
  const W = $("wps"); if (!waypoints.length) { W.textContent = "No waypoints yet."; return; }
  let n = 0;
  W.innerHTML = ""; waypoints.forEach((w, i) => {
    const d = document.createElement("div"); d.className = "wp" + (w.grip ? " grip" : "");
    const mv = w.move === "L" ? "L" : "J";
    const up = i ? `<button title="Move up">▲</button>` : "";
    d.innerHTML = w.grip
      ? `<span class="mono" title="${gripLabel(w.grip === "close")}">${w.grip === "close" ? "✊ Close" : "✋ Open"} gripper</span><span class="row">${up}<button>Go</button><button>✕</button></span>`
      : `<span class="mono">P${++n} ${w.tcp.slice(0, 3).map(v => v.toFixed(0)).join(", ")}</span><span class="row">${up}<button class="mv ${mv}" title="J = joint move, L = straight line">${mv}</button><button>Go</button><button>✕</button></span>`;
    const b = [...d.querySelectorAll("button")];
    if (i) b.shift().onclick = () => { [waypoints[i - 1], waypoints[i]] = [waypoints[i], waypoints[i - 1]]; drawWps(); };
    if (!w.grip) b.shift().onclick = () => { w.move = mv === "L" ? "J" : "L"; drawWps(); };
    b[0].onclick = () => !busy() && (!w.grip || FEAT.gripper) && wpMove(w);
    b[1].onclick = () => { waypoints.splice(i, 1); drawWps(); };
    W.appendChild(d);
  });
}
const lspeed = () => +$("cspd").value * 2;
const wpMove = w => w.grip ? gripStep(w.grip === "close") : w.move === "L"
  ? cmd("moveL", {relFlag: 0, cartPosition: w.tcp, speed: lspeed(), accel: 500})
  : cmd("joint_move", {relFlag: 0, jointPosition: w.joints, speed: jspeed(), accel: 100});
let playing = false;
try { $("loop").checked = localStorage.getItem("loop") === "1"; $("dwell").value = localStorage.getItem("dwell") || "0"; } catch (_) {}
$("loop").onchange = e => { try { localStorage.setItem("loop", e.target.checked ? "1" : "0"); } catch (_) {} };
$("dwell").onchange = e => { try { localStorage.setItem("dwell", e.target.value); } catch (_) {} };
const sleep = ms => new Promise(res => setTimeout(res, ms));
async function playWps() {
  if (playing) { playing = false; $("bPlay").textContent = "Play"; api("/api/stop", {}); return; }
  if (!waypoints.length || !claim("play")) return;
  playing = true; $("bPlay").textContent = "Stop play";
  let cycle = 0;
  // Loop is re-read every cycle, so unticking it finishes the current cycle and stops.
  do {
    cycle++; $("cycles").textContent = "cycle " + cycle;
    for (const w of waypoints) {
      if (!playing) break;
      if (w.grip && !FEAT.gripper) continue;   // gripper switched off in Setup
      const r = await wpMove(w);
      if (r.errorCode !== "0") { playing = false; note("waypoint play stopped: move refused: " + (r.errorMsg || r.errorCode)); break; }
      if (w.grip) continue;   // its own wait already ran; the pause is between moves
      await sleep(250);
      // the real cobot's "in position" comes from its status stream: if that drops, stop rather than wait forever
      let lost = 0;
      while (playing && S.inpos === false) {
        lost = S.mode === "real" && !S.stream_ok ? lost + 50 : 0;
        if (lost > 3000) { playing = false; api("/api/stop", {}); toast("Play stopped: lost the status feed from the cobot"); note("waypoint play stopped: lost the status feed"); break; }
        await sleep(50);
      }
      // stop the loop on any fault (e-stop, protective stop, disabled)
      if (S.estop || S.protective_stop || S.enabled === false) { playing = false; toast("Play stopped: robot not ready"); note(`waypoint play stopped: E-stop ${!!S.estop}, protective stop ${!!S.protective_stop}, enabled ${S.enabled}`); break; }
      const dwell = Math.max(0, +$("dwell").value || 0);
      if (playing && dwell) await sleep(dwell * 1000);
    }
  } while (playing && $("loop").checked);
  playing = false; release("play"); $("bPlay").textContent = "Play";
}

// ------------------------------------------------------------ cobot setup (payload, tool, user frame)
// Every write is read back from the cobot, so the page reports whether it really took.
const CFG = {tools: [], users: [], toolId: null, userId: null, key: null};
const near = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, k) => Math.abs(v - b[k]) < 1e-3);
const okR = r => r && (r.errorCode === "0" || r.errorCode === 0);
function numOf(id) { const v = parseFloat($(id).value); if (!isFinite(v)) throw new Error("Enter a number in every field"); return v; }
for (const [box, p] of [["toolOff", "to"], ["userOff", "uo"]])
  $(box).innerHTML = CN.map((n, i) => `<label class="f">${n} ${i < 3 ? "mm" : "°"}<input id="${p}${i}" inputmode="decimal"></label>`).join("");
function slotOptions(sel, list, active, zero) {
  const cur = sel.value;
  sel.innerHTML = list.map((o, i) => `<option value="${i}">${i}${i === 0 ? " · " + zero : ""}${i === active ? " (active)" : ""}` +
    `${i && o.some(v => v) ? " · " + o.slice(0, 3).map(v => (+v).toFixed(1)).join(", ") : ""}</option>`).join("");
  sel.value = cur !== "" && +cur < list.length ? cur : String(active ?? 0);
}
function showSlot(p, list, i) { (list[i] || [0, 0, 0, 0, 0, 0]).forEach((v, k) => $(p + k).value = +(+v).toFixed(3)); }
function cfgMsg(t, good) { $("cfgMsg").innerHTML = t; $("cfgMsg").className = "note" + (good ? " ok-msg" : ""); }
async function readCfg() {
  const [pl, to, uo, cs, gd] = await Promise.all(["get_payload", "get_tool_offsets", "get_user_offsets", "get_clsn_sensitivity", "get_data"].map(n => cmd(n)));
  if (okR(pl)) { $("plM").value = pl.mass; ["plX", "plY", "plZ"].forEach((id, k) => $(id).value = pl.centroid[k]); }
  if (okR(to)) CFG.tools = to.tool_offsets;
  if (okR(uo)) CFG.users = uo.user_offsets;
  if (okR(gd)) { CFG.toolId = gd.current_tool_id ?? null; CFG.userId = gd.current_user_id ?? null; }
  $("toolAct").textContent = CFG.toolId ?? "—"; $("userAct").textContent = CFG.userId ?? "—";
  $("clsn").textContent = okR(cs) ? "level " + cs.sensitivityLevel : "—";
  slotOptions($("toolSlot"), CFG.tools, CFG.toolId, "flange"); showSlot("to", CFG.tools, +$("toolSlot").value);
  slotOptions($("userSlot"), CFG.users, CFG.userId, "base"); showSlot("uo", CFG.users, +$("userSlot").value);
  return {pl, to, uo, gd};
}
async function writeCfg(label, name, fields, confirmed) {
  if (S.mode === "real" && !confirm(`Change ${label} on the REAL cobot?`)) return;
  const r = await cmd(name, fields);
  if (!okR(r)) { cfgMsg(`<b>${label}</b>: not changed. ${r.errorMsg || ""}`); return; }
  const after = await readCfg();
  if (confirmed(after)) cfgMsg(`<b>${label}</b>: applied and confirmed by the cobot.`, true);
  else cfgMsg(`<b>${label}</b>: the cobot accepted the command but the value didn't change. Use Cobot Expert for this one.`);
}
const offsets = p => CN.map((_, k) => numOf(p + k));
const guard = fn => async () => { try { await fn(); } catch (e) { cfgMsg(e.message); } };
$("cfgRead").onclick = guard(async () => { await readCfg(); cfgMsg("Read from the cobot.", true); });
$("toolSlot").onchange = () => showSlot("to", CFG.tools, +$("toolSlot").value);
$("userSlot").onchange = () => showSlot("uo", CFG.users, +$("userSlot").value);
$("plSet").onclick = guard(() => {
  const mass = numOf("plM"), centroid = ["plX", "plY", "plZ"].map(numOf);
  return writeCfg(`payload ${mass} kg`, "set_payload", {mass, centroid},
    a => okR(a.pl) && Math.abs(a.pl.mass - mass) < 1e-3 && near(a.pl.centroid, centroid));
});
$("toolSet").onclick = guard(() => {
  const id = +$("toolSlot").value, off = offsets("to");
  if (id === 0) throw new Error("Slot 0 is the bare flange; pick slot 1-10");
  return writeCfg(`tool slot ${id}`, "set_tool_offsets", {id, tooloffset: off, name: "tool" + id}, a => okR(a.to) && near(a.to.tool_offsets[id], off));
});
$("toolUse").onclick = guard(() => {
  const id = +$("toolSlot").value;
  return writeCfg(`active tool → ${id}`, "set_tool_id", {tool_id: id}, a => okR(a.gd) && a.gd.current_tool_id === id);
});
$("userSet").onclick = guard(() => {
  const id = +$("userSlot").value, off = offsets("uo");
  if (id === 0) throw new Error("Slot 0 is the robot base; pick slot 1-10");
  // "userffset" is JAKA's own spelling of the field
  return writeCfg(`user frame ${id}`, "set_user_offsets", {id, userffset: off, name: "user" + id}, a => okR(a.uo) && near(a.uo.user_offsets[id], off));
});
$("userUse").onclick = guard(() => {
  const id = +$("userSlot").value;
  return writeCfg(`active user frame → ${id}`, "set_user_id", {user_frame_id: id}, a => okR(a.gd) && a.gd.current_user_id === id);
});

function showLimits() {
  const L = S.limits || {};
  for (const [id, k] of [["limZ", "z_min"], ["limJ", "joint_speed_max"], ["limL", "linear_speed_max"]])
    if (L[k] != null && document.activeElement !== $(id)) $(id).value = L[k];
}
// ------------------------------------------------------------ share with phones & TVs (bridge only)
function showShare(s) {
  if (!s || !s.available) { $("shareBtn").disabled = true; $("shareState").textContent = "start the app with --lan to share"; return; }
  $("shareBtn").textContent = s.on ? "Stop sharing" : "Share with phones & TVs";
  $("shareBtn").disabled = !s.local || !!s.fixed;
  $("shareState").textContent = s.on ? "on" : "off";
  const urls = (s.addresses || []).map(ip => `http://${ip}:${s.port}`);
  $("shareInfo").innerHTML = !s.on ? "Lets other devices on the same network open this page (PIN protected). Windows may ask to allow the app through the firewall: choose Allow."
    : `PIN <b style="color:var(--text);font-size:15px">${s.pin}</b><br>` +
      urls.map(u => `Controller: <a href="${u}" target="_blank">${u}</a> · TV / display: <a href="${u}/display" target="_blank">${u}/display</a>`).join("<br>") +
      (s.local ? "" : "<br>Change sharing on the PC running the app.");
}
async function loadShare() { if (!DEMO) showShare(await api("/api/share").catch(() => null)); }
$("shareBtn").onclick = async () => {
  const on = $("shareBtn").textContent.startsWith("Share");
  const r = await api("/api/share", {on});
  if (r && r.available) showShare({...r, local: true});
};
loadShare();

$("limSet").onclick = guard(async () => {
  const body = {z_min: numOf("limZ"), joint_speed_max: numOf("limJ"), linear_speed_max: numOf("limL")};
  if (body.joint_speed_max <= 0 || body.linear_speed_max <= 0) throw new Error("Speed limits must be above 0");
  const r = await api("/api/limits", body);
  if (r && r.limits) { S.limits = r.limits; showLimits(); cfgMsg("Bridge limits saved.", true); }
});

// ------------------------------------------------------------ TCP calibration (4+ poses touching one point)
// For each pose: R_i t + p_i = P  ->  [R_i  -I] [t; P] = -p_i, solved by least squares.
// t = tool offset in the flange frame, P = the touched point in the base frame.
let tcpPoses = [];
function solveLin(A, b) {   // Gaussian elimination with partial pivoting
  const n = A.length, M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-9) throw new Error("singular");
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) if (r !== c) { const f = M[r][c] / M[c][c]; for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k]; }
  }
  return M.map((r, i) => r[n] / r[i]);
}
function calibrateTcp(jointsList, model) {
  const arm = new CobotSim.Arm(model);   // bare flange (tool = 0)
  const F = jointsList.map(q => arm.frames(q)[6]);
  const N = Array.from({length: 6}, () => [0, 0, 0, 0, 0, 0]), v = [0, 0, 0, 0, 0, 0];
  for (const T of F) for (let r = 0; r < 3; r++) {
    const row = [T[r][0], T[r][1], T[r][2], r === 0 ? -1 : 0, r === 1 ? -1 : 0, r === 2 ? -1 : 0], rhs = -T[r][3];
    for (let i = 0; i < 6; i++) { v[i] += row[i] * rhs; for (let j = 0; j < 6; j++) N[i][j] += row[i] * row[j]; }
  }
  const u = solveLin(N, v), t = u.slice(0, 3), P = u.slice(3);
  const errs = F.map(T => Math.hypot(...[0, 1, 2].map(r => T[r][0] * t[0] + T[r][1] * t[1] + T[r][2] * t[2] + T[r][3] - P[r])));
  return {t, P, maxErr: Math.max(...errs), rmsErr: Math.sqrt(errs.reduce((s, e) => s + e * e, 0) / errs.length)};
}
const tcpBtn = () => { $("tcpRec").textContent = `Record pose (${tcpPoses.length})`; };
$("tcpRec").onclick = () => {
  if (!S.joints) { toast("No live joint data"); return; }
  tcpPoses.push(S.joints.slice()); tcpBtn();
  $("tcpMsg").textContent = tcpPoses.length < 4 ? `${4 - tcpPoses.length} more pose(s) needed; change the angle a lot each time.` : "Enough poses: press Calculate (more poses = better).";
};
$("tcpReset").onclick = () => { tcpPoses = []; tcpBtn(); $("tcpMsg").textContent = ""; };
$("tcpCalc").onclick = () => {
  if (tcpPoses.length < 4) { $("tcpMsg").textContent = "Record at least 4 poses first."; return; }
  let r;
  try { r = calibrateTcp(tcpPoses, S.model || "LXMRL03"); }
  catch (_) { $("tcpMsg").textContent = "Can't solve: the poses are too similar. Tilt the tool much more between poses."; return; }
  const good = r.maxErr < 1.5;
  r.t.forEach((v, k) => $("to" + k).value = +v.toFixed(2));
  for (let k = 3; k < 6; k++) if ($("to" + k).value === "") $("to" + k).value = 0;
  $("tcpMsg").innerHTML = `Tool point X ${r.t[0].toFixed(2)}, Y ${r.t[1].toFixed(2)}, Z ${r.t[2].toFixed(2)} mm from the flange · ` +
    `fit error ${r.rmsErr.toFixed(2)} mm (worst ${r.maxErr.toFixed(2)})` + (good ? " ✓ Filled in above; pick a slot and press Save slot." :
    " ✗ Too large: the tip didn't stay on one point, or the poses are too similar. Reset and try again.");
};

// ------------------------------------------------------------ data recording (CSV)
let rec = null;   // {rows, t0}
$("blogSave").onclick = () => download(`bridge-log-${stamp()}.txt`, [...(S.bridge_log || []), ...pageLog].sort().join("\n"), "text/plain");
$("recBtn").onclick = () => {
  if (rec && rec.on) { rec.on = false; $("recBtn").textContent = "● Record"; $("recBtn").classList.remove("on"); $("recSave").disabled = !rec.rows.length; return; }
  rec = {on: true, rows: [], t0: Date.now()}; $("recBtn").textContent = "■ Stop"; $("recBtn").classList.add("on"); $("recSave").disabled = true;
};
function recSample() {
  if (!rec || !rec.on || !S.joints) return;
  const bits = a => (a || []).slice(0, 16).map(v => v ? 1 : 0).join("");
  rec.rows.push([((Date.now() - rec.t0) / 1000).toFixed(3), ...S.joints.map(v => v.toFixed(3)), ...(S.tcp || []).map(v => v.toFixed(3)),
    ...(S.joint_speed || []).map(v => v.toFixed(2)), S.enabled ? 1 : 0, S.inpos ? 1 : 0, bits(S.din), bits(S.dout)]);
  if (rec.rows.length >= 200000) $("recBtn").onclick();   // ~3 h at 20 Hz
  $("recMsg").textContent = `Recording: ${rec.rows.length} samples, ${((Date.now() - rec.t0) / 1000).toFixed(0)} s`;
}
$("recSave").onclick = () => {
  if (!rec || !rec.rows.length) return;
  const head = ["t_s", ...JN.map(n => n + "_deg"), "x_mm", "y_mm", "z_mm", "rx_deg", "ry_deg", "rz_deg", ...JN.map(n => n + "_deg_s"), "enabled", "inpos", "din0_15", "dout0_15"];
  download(`cobot-recording-${stamp()}.csv`, [head, ...rec.rows].map(r => r.join(",")).join("\n") + "\n", "text/csv");
};

// ------------------------------------------------------------ programs stored on the cobot
let progNames = [], P = {state: null}, progPolled = 0;
try { progNames = JSON.parse(localStorage.getItem("progNames") || "[]"); } catch (_) {}
function drawProgNames() { $("progNames").innerHTML = progNames.map(n => `<option value="${n.replace(/[&"<]/g, c => ({"&": "&amp;", '"': "&quot;", "<": "&lt;"})[c])}">`).join(""); }
drawProgNames();
const quiet = name => T.call(DEMO ? "/api/cmd" : "api/cmd", {cmdName: name}).catch(() => ({}));  // polling: no toasts
async function pollProg(force) {
  if (!S.connected || S.bridge_down || document.hidden) return;
  // poll every 1.5 s while a program runs, otherwise every 5 s
  if (!force && P.state === "idle" && Date.now() - progPolled < 5000) return;
  progPolled = Date.now();
  const [ld, st, ln] = await Promise.all(["get_loaded_program", "get_program_state", "get_current_line"].map(quiet));
  P = {loaded: okR(ld) ? ld.programName : null, state: okR(st) ? st.programState : null, line: okR(ln) ? ln.current_line : null};
  $("progLoaded").textContent = P.loaded || "none"; $("progState").textContent = P.state || "—"; $("progLine").textContent = P.line ?? "—";
  $("progRun").disabled = !(P.loaded && P.state === "idle");
  $("progPause").disabled = P.state !== "running";
  $("progResume").disabled = P.state !== "paused";
}
setInterval(pollProg, 1500);
$("progLoad").onclick = async () => {
  const n = $("progName").value.trim(); if (!n) { toast("Type a program name"); return; }
  if (okR(await cmd("load_program", {programName: n}))) {
    progNames = [n, ...progNames.filter(x => x !== n)].slice(0, 12);
    try { localStorage.setItem("progNames", JSON.stringify(progNames)); } catch (_) {}
    drawProgNames();
  }
  pollProg(true);
};
$("progRun").onclick = async () => {
  if (busy()) return;
  if (S.mode === "real" && !confirm(`Run "${P.loaded}" on the REAL cobot?\n\nIt runs at the speeds saved in the program: this page's speed limit doesn't apply. Keep the E-stop in reach.`)) return;
  await cmd("play_program"); pollProg(true);
};
$("progPause").onclick = async () => { await cmd("pause_program"); pollProg(true); };
$("progResume").onclick = async () => {
  if (busy()) return;
  if (S.mode === "real" && !confirm(`Resume "${P.loaded}" on the REAL cobot?`)) return;
  await cmd("resume_program"); pollProg(true);
};
$("progStop").onclick = async () => { await cmd("stop_program"); pollProg(true); };

// ------------------------------------------------------------ waypoint files
function download(name, text, type) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], {type})); a.download = name;
  document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
}
const stamp = () => new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
$("wpExport").onclick = () => {
  if (!waypoints.length) { toast("No waypoints to export"); return; }
  download(`waypoints-${stamp()}.json`, JSON.stringify({format: "lexium-cobot-waypoints", version: 1, model: S.model,
    loop: $("loop").checked, pause_s: +$("dwell").value || 0, gripper: {...GRIP}, points: waypoints}, null, 2), "application/json");
};
$("wpImport").onclick = () => $("wpFile").click();
$("wpFile").onchange = async e => {
  const f = e.target.files[0]; e.target.value = ""; if (!f) return;
  try {
    const j = JSON.parse(await f.text()), pts = Array.isArray(j) ? j : j.points;
    const isGrip = p => p.grip === "open" || p.grip === "close";
    if (!Array.isArray(pts) || !pts.every(p => isGrip(p) || (Array.isArray(p.joints) && p.joints.length === 6 && Array.isArray(p.tcp))))
      throw new Error("not a waypoint file");
    if (waypoints.length && !confirm(`Replace the ${waypoints.length} current waypoints with ${pts.length} from ${f.name}?`)) return;
    waypoints = pts.map(p => isGrip(p) ? {grip: p.grip} : ({joints: p.joints.map(Number), tcp: p.tcp.map(Number), move: p.move === "L" ? "L" : "J"}));
    if (j.loop != null) $("loop").checked = !!j.loop;
    if (j.pause_s != null) $("dwell").value = j.pause_s;
    if (j.gripper) { Object.assign(GRIP, j.gripper); showGrip(); saveGrip(); }
    drawWps(); toast(`Loaded ${waypoints.length} waypoints`);
  } catch (err) { toast("Import failed: " + err.message); }
};
$("wpClear").onclick = () => { if (waypoints.length && confirm("Delete all waypoints?")) { waypoints = []; drawWps(); } };

// ------------------------------------------------------------ scripting (JavaScript, same names as the Python SDK)
const r1 = v => +(+v).toFixed(2);
function wpScript() {
  if (!waypoints.length) return "// teach some waypoints first\n";
  const lines = ["// generated from waypoints: edit freely", "await robot.speed(" + (S.speed_override ?? Math.round(S.speed_ratio || 100)) + ");", "",
    "const loops = " + ($("loop").checked ? "5" : "1") + ";", "for (let n = 1; n <= loops; n++) {"];
  let n = 0;
  waypoints.forEach(w => {
    if (w.grip) {
      const close = w.grip === "close", outs = [`await robot.set_do(${GRIP.close}, ${close});`];
      if (GRIP.open >= 0) outs.push(`await robot.set_do(${GRIP.open}, ${!close});`);
      if (GRIP.wait) outs.push(`await sleep(${GRIP.wait});`);
      lines.push(`  ${outs.join(" ")}   // ${close ? "close" : "open"} gripper`);
      return;
    }
    lines.push(w.move === "L"
      ? `  await robot.move_linear([${w.tcp.map(r1).join(", ")}], {speed: ${lspeed()}});   // P${++n}`
      : `  await robot.move_joint([${w.joints.map(r1).join(", ")}], {speed: ${jspeed()}});   // P${++n}`);
    const d = +$("dwell").value || 0;
    if (d) lines.push(`  await sleep(${d});`);
  });
  lines.push("  log(`cycle ${n} of ${loops}`);", "}", "await robot.home();");
  return lines.join("\n") + "\n";
}
const SC_EXAMPLES = {
  "Square in the air": `// a 100 mm square, 50 mm below the current tool height
await robot.speed(30);
const [x, y, z] = robot.pose;
for (const [dx, dy] of [[100, 0], [100, 100], [0, 100], [0, 0]]) {
  await robot.move_linear({x: x + dx, y: y + dy, z: z - 50}, {speed: 150});
  log("corner", robot.pose.slice(0, 3).map(v => v.toFixed(1)).join(", "));
}
`,
  "Pick and place": `// DO0 = gripper (1 = closed), DI0 = part present. Teach your own poses.
const PICK  = [400, -150, 150, 180, 0, 0];
const PLACE = [400,  150, 150, 180, 0, 0];
const above = (p, dz = 80) => [p[0], p[1], p[2] + dz, p[3], p[4], p[5]];
await robot.speed(30);
for (let n = 1; n <= 3; n++) {
  // await robot.wait_di(0, true, 30);   // uncomment on the real cobot
  await robot.move_pose(above(PICK));
  await robot.set_do(0, false);
  await robot.move_linear(PICK, {speed: 80});
  await robot.set_do(0, true); await sleep(0.3);
  await robot.move_linear(above(PICK));
  await robot.move_pose(above(PLACE));
  await robot.move_linear(PLACE, {speed: 80});
  await robot.set_do(0, false); await sleep(0.3);
  await robot.move_linear(above(PLACE));
  log("cycle", n, "done");
}
await robot.home();
`,
  "Joint wave": `// wiggle the wrist joints from the current pose
await robot.speed(40);
const q = robot.joints;
for (let i = 0; i < 3; i++) {
  await robot.move_joint([0, 0, 0, 15, 15, 30], {relative: true, speed: 60});
  await robot.move_joint([0, 0, 0, -15, -15, -30], {relative: true, speed: 60});
}
await robot.move_joint(q);
`,
  "Wait for an input": `// waits (up to 60 s) for DI0, then blinks DO1 three times
log("waiting for DI0...");
await robot.wait_di(0, true, 60);
for (let i = 0; i < 3; i++) { await robot.set_do(1, true); await sleep(0.5); await robot.set_do(1, false); await sleep(0.5); }
log("done");
`,
};
const SC_DOC = `robot.joints / robot.pose / robot.state      current joints, TCP pose [x,y,z,rx,ry,rz], full status
await robot.move_joint([j1..j6], {speed, accel, relative})      joint move, waits until stopped
await robot.move_linear([x,y,z,rx,ry,rz] or {z: 200}, {speed, accel, relative})   straight line
await robot.move_pose([x,y,z,rx,ry,rz], {speed})   reach a pose with a joint move
await robot.home()      await robot.stop()      await robot.speed(percent)
await robot.power_on() / power_off() / enable() / disable() / clear_error()
await robot.set_do(i, true)    robot.do(i)    robot.di(i)    await robot.wait_di(i, true, timeout_s)
await robot.set_payload(kg, [x,y,z])    await robot.use_tool(slot)
await robot.run_program(name)    await robot.program_state()
P[0].joints / P[0].tcp      your waypoints        await sleep(seconds)      log(...)
Add {wait: false} to a move to continue straight away. Stop aborts at the next command.
Same names as the Python SDK (cobot/sdk.py).`;
for (const k of Object.keys(SC_EXAMPLES)) $("scExample").insertAdjacentHTML("beforeend", `<option>${k}</option>`);
$("scExample").insertAdjacentHTML("beforeend", "<option>From waypoints</option>");
try { $("scCode").value = localStorage.getItem("script") || SC_EXAMPLES["Square in the air"]; } catch (_) { $("scCode").value = SC_EXAMPLES["Square in the air"]; }
$("scCode").addEventListener("input", () => { try { localStorage.setItem("script", $("scCode").value); } catch (_) {} });
$("scCode").addEventListener("keydown", e => {   // Tab indents instead of leaving the editor
  if (e.key !== "Tab") return; e.preventDefault();
  const t = e.target, a = t.selectionStart; t.setRangeText("  ", a, t.selectionEnd, "end");
});
$("scExample").onchange = e => {
  const k = e.target.value; e.target.value = ""; if (!k) return;
  if ($("scCode").value.trim() && !confirm("Replace the current script?")) return;
  $("scCode").value = k === "From waypoints" ? wpScript() : SC_EXAMPLES[k];
  $("scCode").dispatchEvent(new Event("input"));
};
$("wpToScript").onclick = () => {
  if ($("scCode").value.trim() && !confirm("Replace the current script with one made from the waypoints?")) return;
  $("scCode").value = wpScript(); $("scCode").dispatchEvent(new Event("input"));
  const tab = document.querySelector('#tabs button[data-tab="script"]'); if (getComputedStyle($("tabs")).display !== "none") tab.click();
  toast("Script made from waypoints: see the Script card");
};
$("scHelp").onclick = () => { $("scDoc").textContent = SC_DOC; $("scDoc").style.display = $("scDoc").style.display === "none" ? "block" : "none"; };
$("scSave").onclick = () => download(`cobot-script-${stamp()}.js`, $("scCode").value, "text/javascript");
$("scOpen").onclick = () => $("scFile").click();
$("scFile").onchange = async e => {
  const f = e.target.files[0]; e.target.value = ""; if (!f) return;
  $("scCode").value = await f.text(); $("scCode").dispatchEvent(new Event("input")); toast("Opened " + f.name);
};

function scLog(cls, ...a) {
  const d = document.createElement("div"); if (cls) d.className = cls;
  d.textContent = a.map(v => typeof v === "object" ? JSON.stringify(v) : String(v)).join(" ");
  $("scOut").appendChild(d); $("scOut").scrollTop = 1e9;
}
let scRun = null;   // {aborted}
function makeRobot(run) {
  const live = () => { if (run.aborted) throw new Error("stopped"); };
  const call = async (name, f = {}) => {
    live();
    const r = await cmd(name, f);
    if (!okR(r)) throw new Error(`${name}: ${r.errorMsg || r.errorCode}`);
    return r;
  };
  const opt = (o, k, d) => (o && o[k] != null ? o[k] : d);
  const settle = async (timeout = 120) => {
    await sleep(250);
    const t0 = Date.now(); let still = 0;
    while (true) {
      live();
      if (S.estop) throw new Error("emergency stop");
      if (S.protective_stop) throw new Error("protective stop (collision?)");
      if (S.errcode) throw new Error(`controller error ${S.errcode}: ${S.errmsg || ""}`);
      still = S.inpos ? still + 1 : 0;
      if (still >= 2) return;
      if (Date.now() - t0 > timeout * 1000) throw new Error("move did not finish in time");
      await sleep(50);
    }
  };
  const AX = ["x", "y", "z", "rx", "ry", "rz"];
  const robot = {
    get state() { return S; }, get joints() { return (S.joints || []).slice(); }, get pose() { return (S.tcp || []).slice(); },
    power_on: () => call("power_on"), power_off: () => call("power_off"), enable: () => call("enable_robot"),
    disable: () => call("disable_robot"), clear_error: () => call("clear_error"),
    stop: () => api("/api/stop", {}),
    speed: pct => call("set_rapidrate", {rapid_rate: Math.max(1, Math.min(100, pct)) / 100}),
    wait_until_stopped: settle,
    async move_joint(q, o = {}) {
      await call("joint_move", {relFlag: o.relative ? 1 : 0, jointPosition: q.map(Number), speed: opt(o, "speed", 30), accel: opt(o, "accel", 100)});
      if (opt(o, "wait", true)) await settle();
    },
    async move_linear(p, o = {}) {
      if (!Array.isArray(p)) { const base = o.relative ? [0, 0, 0, 0, 0, 0] : robot.pose; p = AX.map((a, i) => p[a] != null ? +p[a] : base[i]); }
      await call("moveL", {relFlag: o.relative ? 1 : 0, cartPosition: p.map(Number), speed: opt(o, "speed", 100), accel: opt(o, "accel", 500)});
      if (opt(o, "wait", true)) await settle();
    },
    async move_pose(p, o = {}) {
      live();
      const r = await api("/api/ik", {pose: p.map(Number), seed: robot.joints});
      if (!r.joints || r.ok === false) throw new Error("pose is out of reach");
      await robot.move_joint(r.joints, o);
    },
    home: (o = {}) => robot.move_joint(HOME, o),
    set_do: (i, v = true) => call("set_digital_output", {type: 0, index: i, value: v ? 1 : 0}),
    do: i => !!(S.dout || [])[i], di: i => !!(S.din || [])[i],
    async wait_di(i, v = true, timeout = null) {
      const t0 = Date.now();
      while (robot.di(i) !== !!v) {
        live();
        if (timeout != null && Date.now() - t0 > timeout * 1000) throw new Error(`DI${i} did not become ${v ? 1 : 0} within ${timeout} s`);
        await sleep(20);
      }
    },
    set_payload: (kg, c = [0, 0, 0]) => call("set_payload", {mass: +kg, centroid: c.map(Number)}),
    use_tool: n => call("set_tool_id", {tool_id: +n}),
    async run_program(name) { if (name) await call("load_program", {programName: name}); await call("play_program"); },
    program_state: async () => (await call("get_program_state")).programState,
    command: call,
  };
  return robot;
}
$("scRun").onclick = async () => {
  if (scRun) { toast("A script is already running"); return; }
  if (S.mode === "real" && !confirm("Run this script on the REAL cobot?\n\nThe bridge limits and speed limit apply. Keep the E-stop in reach.")) return;
  if (!claim("script")) return;
  const run = scRun = {aborted: false};
  $("scOut").innerHTML = ""; $("scRun").disabled = true;
  const Async = Object.getPrototypeOf(async function () {}).constructor;
  const t0 = Date.now();
  try {
    const fn = new Async("robot", "sleep", "log", "P", $("scCode").value);
    await fn(makeRobot(run), async s => { const end = Date.now() + s * 1000; while (Date.now() < end) { if (run.aborted) throw new Error("stopped"); await sleep(Math.min(50, end - Date.now())); } },
      (...a) => scLog("", ...a), waypoints.filter(w => !w.grip).map(w => ({...w})));
    scLog("", `✓ finished in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  } catch (e) {
    scLog("e", (run.aborted ? "■ " : "✗ ") + e.message);
    if (!run.aborted) api("/api/stop", {});
  } finally { scRun = null; $("scRun").disabled = false; release("script"); }
};
$("scStop").onclick = () => { if (scRun) scRun.aborted = true; api("/api/stop", {}); };

// ------------------------------------------------------------ status rendering
let shownMode = null;
function pill(id, cls, txt) { const p = $(id); p.className = "pill " + cls; if (txt) p.textContent = txt; }
let logHtml = "";
function render() {
  const P = S.ports || {};
  pill("pMode", S.connected ? "ok" : "bad", S.mode === "demo" ? "DEMO" : S.connected ? (S.mode === "sim" ? "SIMULATOR" : "REAL " + S.host) : (S.bridge_down ? "bridge offline" : "offline"));
  // Modbus is optional on the real cobot when the (TLS) status stream is up
  pill("pModbus", S.modbus_ok ? "ok" : (S.connected && !S.stream_ok ? "bad" : ""), "Modbus " + (P.modbus || 502));
  pill("pCmd", S.cmd_ok ? "ok" : "", "Cmd " + (P.cmd || 10001) + (S.tls ? " TLS" : ""));
  pill("pStream", S.stream_ok ? "ok" : "", "Status " + (P.status || 10000) + (S.tls ? " TLS" : ""));
  pill("pArm", S.motion_armed ? "ok" : "warn", S.motion_armed ? "motion enabled" : "read-only");
  $("connErr").textContent = S.last_error || "";
  $("simTools").style.display = S.mode === "real" ? "none" : "block";
  // follow the bridge when it connected itself (e.g. ipad.py auto-connects to the real cobot)
  if ((S.mode === "real" || S.mode === "sim") && S.mode !== shownMode) {
    shownMode = S.mode; $(S.mode === "real" ? "mReal" : "mSim").onclick();
    if (S.host) $("host").value = S.host;
  }
  if (document.activeElement !== $("arm")) $("arm").checked = !!S.motion_armed;
  // read the cobot's setup + program state once per connection
  const cfgKey = S.connected && !S.bridge_down && (S.joints || S.mode === "demo") ? `${S.mode}|${S.host}` : null;
  if (cfgKey && cfgKey !== CFG.key) { CFG.key = cfgKey; readCfg().catch(() => {}); pollProg(true); showLimits(); }
  if (!cfgKey) CFG.key = null;
  const L =[["Power", S.powered, "on"], ["Enabled", S.enabled, "on"], ["E-stop", S.estop, "red"], ["Prot. stop", S.protective_stop, "red"],
             ["Soft limit", S.on_soft_limit, "amber"], ["In position", S.inpos, "on"], ["Jogging", S.jogging, "amber"]];
  // the real controller doesn't report a control source; only the simulator models it
  if (S.mode !== "real") L.push(["Remote ctl", S.control_source === "remote", "on"]);
  $("lights").innerHTML = L.map(([n, v, c]) => `<div class="light"><span class="dot ${v ? c : ""}"></span>${n}</div>`).join("") +
    `<div class="light" style="grid-column:1/-1">Mode: <b style="color:var(--text)">${S.motion_mode || "—"}</b>${S.errcode ? ` · <b style="color:var(--bad)">Err ${S.errcode}${S.errmsg ? ": " + S.errmsg : ""}</b>` : ""}</div>`;
  $("bEstop").textContent = S.estop ? "Release E-stop" : "E-stop";
  $("bSrc").textContent = "Control: " + (S.control_source === "remote" ? "Remote" : "Local");
  if (S.joints) {
    S.joints.forEach((v, i) => { $("jv" + i).textContent = v.toFixed(2) + "°"; if (!sliderDirty && document.activeElement !== $("js" + i)) $("js" + i).value = v; });
    S.tcp.forEach((v, i) => $("cv" + i).textContent = v.toFixed(i < 3 ? 1 : 2) + (i < 3 ? "" : "°"));
    $("live").innerHTML = "<tr><th></th><th>°/s</th><th>A</th><th>°C</th><th>V</th></tr>" + JN.map((n, i) =>
      `<tr><td>${n}</td><td>${S.joint_speed[i].toFixed(1)}</td><td>${S.joint_current[i].toFixed(2)}</td><td>${S.joint_temp[i]}</td><td>${S.joint_voltage[i]}</td></tr>`).join("");
    // real cobot: its own override stays at 100% (it ignores set_rapidrate); the bridge's limit is what applies
    const spd = S.mode === "real" && S.speed_override != null ? `speed limit ${S.speed_override}%` : `speed ${S.speed_ratio.toFixed(0)}%`;
    $("cab").textContent = `${S.cab_temp.toFixed(1)} °C · ${S.cab_power.toFixed(0)} W · ${spd}`;
    for (let k = 0; k < 16; k++) { $("do" + k).classList.toggle("on", !!(S.dout && S.dout[k])); $("di" + k).classList.toggle("on", !!(S.din && S.din[k])); }
    // real cobot: the bridge enforces the limit (the cobot's own override stays at 100%)
    const eff = Math.round(S.mode === "real" && S.speed_override != null ? S.speed_override : S.speed_ratio);
    for (const [sl, lab] of [["speed", "speedV"], ["speed2", "speedV2"]])
      if (document.activeElement !== $(sl)) { $(sl).value = eff; $(lab).textContent = eff + "%"; }
  }
  // bridge log + the page's own stop reasons (drawing, live drag, play), newest first
  const blog = [...(S.bridge_log || []), ...pageLog].sort().reverse();
  const bh = blog.map(l => `<div${/FAILED|ERROR|refused|stopped|dead-man|lost/.test(l) ? ' style="color:#ffb4b6"' : ""}>${String(l).replace(/</g, "&lt;")}</div>`).join("");
  if (bh !== blogHtml) $("blog").innerHTML = blogHtml = bh;
  if (S.log) { const lh = S.log.slice().reverse().map(l => `<div>${String(l).replace(/</g, "&lt;")}</div>`).join(""); if (lh !== logHtml) $("log").innerHTML = logHtml = lh; }
  for (const sel of ["model", "modelDemo"])
    if (S.model && $(sel).value !== S.model && document.activeElement !== $(sel)) $(sel).value = S.model;
  if (S.model && S.model !== fittedModel && profiles[S.model]) fitCamera(profiles[S.model].reach);
  if (DISPLAY) renderDisplay();
}
let dispHtml = "";
function renderDisplay() {
  const L = (n, v, c) => `<span class="light"><span class="dot ${v ? c : ""}"></span>${n}</span>`;
  const f = (v, d) => v == null ? "—" : (+v).toFixed(d);
  const live = S.connected && !S.bridge_down && S.joints;
  const spd = S.mode === "real" && S.speed_override != null ? S.speed_override : S.speed_ratio;
  const prog = P.loaded ? `Program <b>${P.loaded}</b> · ${P.state || "—"}${P.state === "running" || P.state === "paused" ? ` · line <b>${P.line ?? "—"}</b>` : ""}` : "";
  const html = `<img src="guillevin-logo.png" alt="Guillevin">
    <span class="pill ${S.connected ? "ok" : "bad"}">${S.mode === "real" ? "REAL COBOT" : S.mode === "demo" ? "DEMO" : S.mode === "sim" ? "SIMULATOR" : "OFFLINE"}</span>
    <span class="grp">${L("Power", S.powered, "on")}${L("Enabled", S.enabled, "on")}${L("Moving", S.inpos === false, "amber")}${L("E-stop", S.estop, "red")}${L("Prot. stop", S.protective_stop, "red")}</span>
    ${live ? `<span class="v">J ${S.joints.map(v => `<b>${f(v, 1)}°</b>`).join(" ")}</span>
    <span class="v">X <b>${f(S.tcp[0], 0)}</b> Y <b>${f(S.tcp[1], 0)}</b> Z <b>${f(S.tcp[2], 0)}</b> mm</span>
    <span class="v">Speed <b>${spd == null ? "—" : Math.round(spd) + "%"}</b></span>` : ""}
    ${prog ? `<span class="v">${prog}</span>` : ""}
    <span class="tag">view only</span>`;
  if (html !== dispHtml) { $("dispBar").innerHTML = dispHtml = html; }
  // big banner for the things people across the room need to see
  const fault = S.estop ? "E-STOP" : S.protective_stop ? "PROTECTIVE STOP" : S.errcode ? `ERROR ${S.errcode}${S.errmsg ? ": " + S.errmsg : ""}` : "";
  const b = $("dispBanner");
  b.textContent = fault; b.classList.toggle("show", !!fault);
  b.style.background = fault ? "var(--bad)" : "";
}

// ------------------------------------------------------------ 3D view (canvas, no libraries)
const cv = $("cv");
let ctx = cv.getContext("2d");   // let: views.js draws the scene into its own canvases (simulated camera) with the same code
const cam = {yaw: -2.2, pitch: 0.38, dist: 1750, tx: -220, ty: -60, tz: 330};
let fittedModel = null;
function fitCamera(reach) {
  fittedModel = S.model;
  const narrow = cv.clientWidth < 500 ? 1.3 : (cv.clientWidth < 1000 ? 0.7 : 1);
  Object.assign(cam, {dist: reach * 2.15 * narrow, tx: -reach * 0.27, ty: -reach * 0.07, tz: reach * 0.4});
}
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]], add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]], mul = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2], cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = a => mul(a, 1 / Math.hypot(...a));
function camBasis() {
  const cp = Math.cos(cam.pitch), eye = [cam.tx + cam.dist * cp * Math.cos(cam.yaw), cam.ty + cam.dist * cp * Math.sin(cam.yaw), cam.tz + cam.dist * Math.sin(cam.pitch)];
  const f = norm(sub([cam.tx, cam.ty, cam.tz], eye)), r = norm(cross(f, [0, 0, 1])), u = cross(r, f);
  return {eye, f, r, u};
}
let B, W, H, F;
function proj(p) { const d = sub(p, B.eye), z = dot(d, B.f); if (z < 10) return null; return [W / 2 + dot(d, B.r) * F / z, H / 2 - dot(d, B.u) * F / z, z]; }
const rayDir = (sx, sy) => norm(add(B.f, add(mul(B.r, (sx - W / 2) / F), mul(B.u, (H / 2 - sy) / F))));
function rayPlaneZ(sx, sy, z0) { const dir = rayDir(sx, sy); if (Math.abs(dir[2]) < 1e-6) return null; const t = (z0 - B.eye[2]) / dir[2]; return t > 0 ? add(B.eye, mul(dir, t)) : null; }
function rayVertical(sx, sy, p) { const n = norm([B.f[0], B.f[1], 0]), dir = rayDir(sx, sy), den = dot(dir, n); if (Math.abs(den) < 1e-6) return null; return add(B.eye, mul(dir, dot(sub(p, B.eye), n) / den)); }
function rpyR(rx, ry, rz) {
  rx *= Math.PI / 180; ry *= Math.PI / 180; rz *= Math.PI / 180;
  const cx = Math.cos(rx), sx = Math.sin(rx), cy = Math.cos(ry), sy = Math.sin(ry), cz = Math.cos(rz), sz = Math.sin(rz);
  return [[cz * cy, cz * sy * sx - sz * cx, cz * sy * cx + sz * sx], [sz * cy, sz * sy * sx + cz * cx, sz * sy * cx - cz * sx], [-sy, cy * sx, cy * cx]];
}
function line(a, b, color, w) { const A = proj(a), Bp = proj(b); if (!A || !Bp) return; ctx.strokeStyle = color; ctx.lineWidth = w; ctx.beginPath(); ctx.moveTo(A[0], A[1]); ctx.lineTo(Bp[0], Bp[1]); ctx.stroke(); }
// Arm colours, after the real Lexium Cobot: silver links, green joint housings, silver end caps.
const PAINT = {
  grey: ["#eef1f4", "#b9c0c8", "#7d8893"], green: ["#8fe89c", "#3dcd58", "#1f8a36"], cap: ["#ffffff", "#d9dee3", "#9aa4ae"],
  ghost: ["#a9cfff", "#5d9bf0", "#2f6bc0"],
};
// One shaded cylinder from p0 to p1. capAt: 0 or 1 puts a silver end cap on that end.
function cyl(p0, p1, r, paint, capAt) {
  const A = proj(p0), Bq = proj(p1); if (!A || !Bq) return;
  const ax = norm(sub(p1, p0)), ang = Math.atan2(Bq[1] - A[1], Bq[0] - A[0]);
  const ends = [[p0, A], [p1, Bq]].map(([p, P]) => {
    const R = r * F / P[2], k = Math.abs(dot(ax, norm(sub(p, B.eye))));
    return {P, R, rMinor: Math.max(R * k, 0.5)};
  });
  const nx = -Math.sin(ang), ny = Math.cos(ang), R0 = ends[0].R, R1 = ends[1].R;
  // Lit like a painted metal tube: sample the surface normal across the silhouette (t = -1..1),
  // diffuse + Blinn highlight from LIGHT, so the bright stripe sits on the side facing the light.
  const midp = mul(add(p0, p1), .5), toEye = norm(sub(B.eye, midp));
  let s3 = cross(ax, toEye); s3 = Math.hypot(...s3) > 1e-6 ? norm(s3) : B.r;
  const front = norm(sub(toEye, mul(ax, dot(toEye, ax))));
  const Sp = proj(add(p0, s3)), flip = Sp && ((Sp[0] - A[0]) * nx + (Sp[1] - A[1]) * ny) < 0 ? -1 : 1;
  const base = hexRgb(paint[1]), H = norm(add(KEY, toEye));
  const g = ctx.createLinearGradient(A[0] - nx * R0, A[1] - ny * R0, A[0] + nx * R0, A[1] + ny * R0);
  for (let k = 0; k <= 10; k++) {
    const t = (k / 5 - 1) * flip, N = add(mul(s3, t), mul(front, Math.sqrt(Math.max(0, 1 - t * t))));
    g.addColorStop(k / 10, shade(base, N, H));
  }
  ctx.fillStyle = g; ctx.beginPath();
  ctx.moveTo(A[0] + nx * R0, A[1] + ny * R0); ctx.lineTo(Bq[0] + nx * R1, Bq[1] + ny * R1);
  ctx.lineTo(Bq[0] - nx * R1, Bq[1] - ny * R1); ctx.lineTo(A[0] - nx * R0, A[1] - ny * R0); ctx.closePath(); ctx.fill();
  ctx.strokeStyle = "rgba(0,0,0,.28)"; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(A[0] + nx * R0, A[1] + ny * R0); ctx.lineTo(Bq[0] + nx * R1, Bq[1] + ny * R1);
  ctx.moveTo(A[0] - nx * R0, A[1] - ny * R0); ctx.lineTo(Bq[0] - nx * R1, Bq[1] - ny * R1); ctx.stroke();
  // draw the end facing the camera last so it sits on top
  const facing = dot(ax, B.f) > 0 ? 0 : 1;
  for (const e of [1 - facing, facing]) {
    const {P, R, rMinor} = ends[e], n = mul(ax, e ? 1 : -1);
    const isCap = e === capAt && paint !== PAINT.ghost, col = isCap ? hexRgb(PAINT.cap[1]) : base;
    ctx.fillStyle = shade(col, n, H, e === facing ? 1 : .8);
    ctx.beginPath(); ctx.ellipse(P[0], P[1], rMinor, R, ang, 0, 7); ctx.fill();
    if (e !== facing) continue;
    ctx.strokeStyle = "rgba(0,0,0,.3)"; ctx.stroke();
    if (isCap) {   // the real arm's silver caps have a recessed centre ring
      ctx.strokeStyle = "rgba(0,0,0,.22)"; ctx.lineWidth = Math.max(1, R * .06);
      ctx.beginPath(); ctx.ellipse(P[0], P[1], rMinor * .62, R * .62, ang, 0, 7); ctx.stroke();
      ctx.fillStyle = shade(hexRgb(PAINT.cap[2]), n, H); ctx.beginPath(); ctx.ellipse(P[0], P[1], rMinor * .22, R * .22, ang, 0, 7); ctx.fill();
      ctx.lineWidth = 1;
    }
  }
}
const LIGHT = norm([.35, -.5, .8]);   // casts the table shadow
let KEY = LIGHT;                         // shading light: follows the camera (upper left, in front) so the arm always reads well
const hexRgb = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
// ambient + diffuse + specular on an [r,g,b] paint colour; returns a CSS colour
function shade(rgb, N, H, dim = 1) {
  const d = Math.max(0, dot(N, KEY)), sp = Math.pow(Math.max(0, dot(N, H)), 40) * .5;
  const k = (.45 + .65 * d) * dim;
  return `rgb(${rgb.map(c => Math.min(255, Math.round(c * k + 255 * sp))).join(",")})`;
}
// pts = [base, J2, J3, J3 after side step, J4, J5, flange, tcp] (see kinematics.joint_points)
function drawArm(pts, alpha, ghostMode, withGripper) {
  if (!pts || pts.length !== 8) return;
  const {parts, fl} = armParts(pts, ghostMode, withGripper);
  parts.sort((a, b) => { const pa = proj(mul(add(a[0], a[1]), .5)), pb = proj(mul(add(b[0], b[1]), .5)); return (pb ? pb[2] : 0) - (pa ? pa[2] : 0); });
  ctx.globalAlpha = alpha;
  for (const [p0, p1, r, paint, capAt] of parts) cyl(p0, p1, r, paint, capAt);
  ctx.globalAlpha = 1;
  if (withGripper && showGripper()) drawGripper(fl, alpha);
}
// soft shadow of the arm (and gripper) on the table, cast along LIGHT
const shCv = document.createElement("canvas"), shCtx = shCv.getContext("2d");
function drawShadow(pts, zt, withGripper) {
  if (!pts || pts.length !== 8) return;
  const dpr = window.devicePixelRatio || 1;
  if (shCv.width !== cv.width || shCv.height !== cv.height) { shCv.width = cv.width; shCv.height = cv.height; }
  shCtx.setTransform(dpr, 0, 0, dpr, 0, 0); shCtx.clearRect(0, 0, W, H);
  const onTable = p => sub(p, mul(LIGHT, (p[2] - zt) / LIGHT[2]));
  const {parts, fl} = armParts(pts, false, withGripper);
  if (withGripper && showGripper()) { const G = GRIPPERS[GRIP.model]; parts.push([fl, add(fl, mul(norm(sub(fl, pts[5])), G.length)), G.body[0] / 2]); }
  shCtx.strokeStyle = "#000"; shCtx.lineCap = "round";
  try { shCtx.filter = "blur(5px)"; } catch (_) {}
  for (const [p0, p1, r] of parts) {
    const a = proj(onTable(p0)), b = proj(onTable(p1)); if (!a || !b) continue;
    shCtx.lineWidth = 2 * r * F / ((a[2] + b[2]) / 2);
    shCtx.beginPath(); shCtx.moveTo(a[0], a[1]); shCtx.lineTo(b[0], b[1]); shCtx.stroke();
  }
  shCtx.filter = "none";
  ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = .26; ctx.drawImage(shCv, 0, 0); ctx.restore();
}
function armParts(pts, ghostMode, withGripper) {
  const [base, sh, el, st, w1, w2, fl, tcp] = pts;
  const s = Math.min(1.8, Math.max(1, ((profiles[S.model] && profiles[S.model].reach) || 626) / 626));
  const at = (p, dir, d) => add(p, mul(dir, d * s));
  const len = v => Math.hypot(...v), dirOr = (v, fb) => len(v) > 1e-6 ? norm(v) : fb;
  const up = [0, 0, 1], side = dirOr(sub(st, el), [0, 1, 0]);   // joint axis of J2/J3/J4
  const z5 = dirOr(sub(w2, w1), up), z6 = dirOr(sub(fl, w2), up);
  const G = ghostMode ? PAINT.ghost : null, grey = G || PAINT.grey, green = G || PAINT.green, silver = G || PAINT.cap;
  const mid = mul(add(st, w1), .5);
  const parts = [
    [base, at(base, up, 95), 58, grey], [at(base, up, 95), sh, 52, green],
    // The caps face the side the forearm steps towards (matches a photo of the real arm).
    [at(sh, side, -45), at(sh, side, 62), 52, green, 1],              // J2 housing
    [sh, el, 40, grey],                                                 // upper arm
    [at(el, side, -12), at(st, side, 50), 46, green, 1],              // J3 housing incl. side step
    [st, mid, 35, grey], [mid, w1, 35, green],                        // forearm
    [at(w1, side, -40), at(w1, side, 45), 38, green, 1],              // J4
    [w1, at(w2, z5, 32), 36, green, 1],                               // J5
    [w2, at(fl, z6, -14), 34, green], [at(fl, z6, -14), fl, 31, silver, 1], // J6 + flange
  ];
  if (len(sub(tcp, fl)) > 1 && !(withGripper && showGripper())) parts.push([fl, tcp, 10, grey]);
  for (const p of parts) p[2] *= s;
  return {parts, fl};
}
// ------------------------------------------------------------ gripper model (simulator only)
// SCHUNK Co-act EGP-C 40-N-N-FCR7 (ID 1326456): 93.8 x 90.2 x 120.5 mm, 6 mm stroke per jaw, 0.2 s open/close.
// Body and jaw shapes are simplified boxes; the outer dimensions and stroke follow the datasheet.
const GRIPPERS = {
  egpc40: {name: "SCHUNK Co-act EGP-C 40", mass: 0.66, com: 45, length: 120.5, body: [93.8, 90.2, 88], jaw: [18, 26, 32.5], stroke: 6, closedGap: 6, time: 0.2},
  // generic spring-loaded pen holder for the Draw tab: 30 mm body, pen tip 150 mm from the flange
  pen: {name: "Pen holder", mass: 0.2, com: 50, length: 150, body: [30, 30, 105], pen: true},
};
PAINT.pen = ["#5d6168", "#33363b", "#1a1c1f"]; PAINT.ink = ["#5a6fd0", "#2c3f9c", "#16205a"];
let jawOpen = 1, jawT = 0;   // 1 = fully open
function jawTarget() {
  const d = S.dout || [], c = !!d[GRIP.close], o = GRIP.open >= 0 ? !!d[GRIP.open] : !c;
  return c && !o ? 0 : o && !c ? 1 : jawOpen;   // both or neither on (two-output valve): jaws hold
}
const matT = M => [0, 1, 2].map(i => [0, 1, 2].map(j => M[j][i]));
const matMul = (A, Bm) => A.map(r => [0, 1, 2].map(j => r[0] * Bm[0][j] + r[1] * Bm[1][j] + r[2] * Bm[2][j]));
// convex box: centre c, unit axes ax[3], half sizes h[3]; draws the faces turned to the camera
function box(c, ax, h, color, sidesOnly) {
  const faces = [];
  for (let k = 0; k < (sidesOnly ? 2 : 3); k++) for (const sg of [1, -1]) {
    const n = mul(ax[k], sg), fc = add(c, mul(n, h[k]));
    if (dot(n, sub(fc, B.eye)) >= 0) continue;
    const u = ax[(k + 1) % 3], v = ax[(k + 2) % 3], hu = h[(k + 1) % 3], hv = h[(k + 2) % 3];
    const P = [[1, 1], [1, -1], [-1, -1], [-1, 1]].map(([a, b]) => proj(add(fc, add(mul(u, a * hu), mul(v, b * hv)))));
    if (P.some(p => !p)) return;
    faces.push({P, light: .55 + .45 * Math.max(0, dot(n, norm([.3, -.5, .8])))});
  }
  for (const f of faces) {
    const [r, g, b] = color.map(x => Math.round(x * f.light));
    ctx.fillStyle = `rgb(${r},${g},${b})`; ctx.beginPath(); f.P.forEach((p, i) => i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])); ctx.closePath(); ctx.fill();
    ctx.strokeStyle = "rgba(0,0,0,.35)"; ctx.lineWidth = 1; ctx.stroke();
  }
}
function drawGripper(fl, alpha) {
  const G = GRIPPERS[GRIP.model]; if (!G || !S.tcp) return;
  if (G.pen) {   // holder body, then the pen and its tip along the tool axis
    const t = S.tool || [0, 0, 0, 0, 0, 0], Rf = matMul(rpyR(S.tcp[3], S.tcp[4], S.tcp[5]), matT(rpyR(t[3], t[4], t[5]))), ez = [Rf[0][2], Rf[1][2], Rf[2][2]];
    const at = d => add(fl, mul(ez, d));
    ctx.globalAlpha = alpha;
    cyl(fl, at(G.body[2]), G.body[0] / 2, PAINT.pen, 1);
    cyl(at(G.body[2]), at(G.length - 8), 5, PAINT.ink, 0);
    cyl(at(G.length - 8), at(G.length), 2, PAINT.pen);
    ctx.globalAlpha = 1;
    return;
  }
  // flange orientation = TCP orientation with the active tool's rotation taken out
  const t = S.tool || [0, 0, 0, 0, 0, 0], Rf = matMul(rpyR(S.tcp[3], S.tcp[4], S.tcp[5]), matT(rpyR(t[3], t[4], t[5])));
  const ex = [Rf[0][0], Rf[1][0], Rf[2][0]], ey = [Rf[0][1], Rf[1][1], Rf[2][1]], ez = [Rf[0][2], Rf[1][2], Rf[2][2]];
  const now = performance.now() / 1000, dt = Math.min(.1, now - (jawT || now)); jawT = now;
  const goal = jawTarget(), step = dt / G.time;
  jawOpen = goal > jawOpen ? Math.min(goal, jawOpen + step) : Math.max(goal, jawOpen - step);
  const at = (x, y, z) => add(fl, add(mul(ex, x), add(mul(ey, y), mul(ez, z))));
  const [bx, by, bz] = G.body, [jx, jy, jz] = G.jaw, off = G.closedGap / 2 + jx / 2 + G.stroke * jawOpen;
  const body = [
    {c: at(0, 0, bz / 2), h: [bx / 2, by / 2, bz / 2], col: [70, 74, 80]},                  // housing
    {c: at(0, 0, bz - 6), h: [bx / 2 + 1.5, by / 2 + 1.5, 4], col: [40, 140, 230], sides: true},   // status light band (wraps the housing)
  ];
  const jaws = [off, -off].map(x => ({c: at(x, 0, bz + jz / 2), h: [jx / 2, jy / 2, jz / 2], col: [200, 205, 212]}));
  jaws.sort((a, b) => dot(sub(b.c, B.eye), B.f) - dot(sub(a.c, B.eye), B.f));
  // jaws sit past the housing's end face: draw them last when the camera looks at that face
  const jawSide = dot(sub(B.eye, at(0, 0, bz)), ez) > 0;
  ctx.globalAlpha = alpha;
  for (const p of jawSide ? [...body, ...jaws] : [...jaws, ...body]) box(p.c, [ex, ey, ez], p.h, p.col, p.sides);
  ctx.globalAlpha = 1;
}
const showGripper = () => !!GRIPPERS[GRIP.model] && S.mode !== "real" && (FEAT.gripper || !!GRIPPERS[GRIP.model].pen);
function drawFrame(p, R, len, alpha) {
  const cols = ["#ff5c5c", "#3dcd58", "#4c9aff"];
  for (let k = 0; k < 3; k++) { ctx.globalAlpha = alpha; line(p, add(p, [R[0][k] * len, R[1][k] * len, R[2][k] * len]), cols[k], 2); }
  ctx.globalAlpha = 1;
}
let tcpScreen = null, targetScreen = null, lastPts = null, lastPtsAsked = false, viewDrop = 25;   // default: the cobot sits on a ~25 mm mounting base
try { const s = localStorage.getItem("viewDrop"); if (s !== null && s !== "") viewDrop = Math.max(0, +s || 0); } catch (_) {}
$("viewDrop").value = viewDrop || "";
$("viewDrop").onchange = e => { viewDrop = Math.max(0, Math.min(2000, +e.target.value || 0)); e.target.value = viewDrop || ""; try { localStorage.setItem("viewDrop", viewDrop); } catch (_) {} };
function draw() {
  requestAnimationFrame(draw);   // first, so one bad frame can't stop the view for good
  if (typeof vwShown === "function" && vwShown() !== "3d") return;   // another output tab covers the 3D view (views.js)
  const dpr = window.devicePixelRatio || 1, rect = cv.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) return;   // hidden or collapsed: nothing to draw yet
  if (cv.width !== Math.round(rect.width * dpr) || cv.height !== Math.round(rect.height * dpr)) { cv.width = Math.round(rect.width * dpr); cv.height = Math.round(rect.height * dpr); }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0); W = rect.width; H = rect.height; F = Math.min(H * 1.25, W * 1.6); B = camBasis();
  KEY = norm(add(add(mul(B.u, .6), mul(B.r, -.45)), mul(B.f, -.7)));
  ctx.clearRect(0, 0, W, H);
  const reach = (profiles[S.model] && profiles[S.model].reach) || 900, ext = Math.ceil(reach * 1.6 / 100) * 100;
  const zt = -viewDrop;   // table surface (the arm's base is at Z 0)
  const ring = (r, z, n = 48) => { const P = []; for (let a = 0; a <= n; a++) { const q = proj([r * Math.cos(a / n * 6.283), r * Math.sin(a / n * 6.283), z]); if (q) P.push(q); } return P; };
  const poly = P => { ctx.beginPath(); P.forEach((q, i) => i ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1])); };
  // table: a soft lit disc under the grid, fading out at the edge
  const tc = proj([0, 0, zt]), te = proj([ext, 0, zt]);
  if (tc && te) {
    const g = ctx.createRadialGradient(tc[0], tc[1], 0, tc[0], tc[1], Math.hypot(te[0] - tc[0], te[1] - tc[1]) * 1.2);
    g.addColorStop(0, "rgba(70,72,78,.55)"); g.addColorStop(1, "rgba(70,72,78,0)");
    ctx.fillStyle = g; poly(ring(ext, zt, 64)); ctx.fill();
  }
  for (let v = -ext; v <= ext; v += 100) { const c = v === 0 ? "#4a4c51" : "#2a2c30"; line([v, -ext, zt], [v, ext, zt], c, 1); line([-ext, v, zt], [ext, v, zt], c, 1); }
  ctx.strokeStyle = "rgba(232,100,42,.3)"; ctx.setLineDash([6, 6]); poly(ring(reach, zt, 64)); ctx.stroke(); ctx.setLineDash([]);
  const live = S.points || lastPts;
  drawShadow(live, zt, !!S.points);
  // mounting plate (when the base sits above the table), then the base footprint
  if (viewDrop > 0) {
    const R = 105, top = ring(R, 0), bot = ring(R, zt);
    ctx.fillStyle = "#3a3d42"; poly(bot.concat(top.slice().reverse())); ctx.fill();
    ctx.fillStyle = "#4b4f55"; poly(top); ctx.fill(); ctx.strokeStyle = "rgba(0,0,0,.35)"; ctx.stroke();
  } else { ctx.fillStyle = "#2e3034"; poly(ring(95, 0, 32)); ctx.fill(); }
  drawFrame([0, 0, 0], [[1, 0, 0], [0, 1, 0], [0, 0, 1]], 200, .9);
  if (typeof drawPaper === "function" && FEAT.draw) drawPaper();   // Draw tab: paper, drawing and ink (draw.js)
  if (typeof drawTimScene === "function" && FEAT.scan) drawTimScene();   // Scan tab: items and point cloud (scan.js)
  if (ghost) drawArm(ghost.points, .35, true);
  // no live data (cobot unreachable, bridge down): keep the last known pose, faded, instead of an empty scene
  if (S.points) lastPts = S.points;
  else if (!lastPts && !lastPtsAsked) { lastPtsAsked = true; api("/api/fk", {joints: [0, 90, -90, 90, 90, 0]}).then(r => { if (r.points && !lastPts) lastPts = r.points; }).catch(() => { lastPtsAsked = false; }); }
  drawArm(S.points || lastPts, S.points ? 1 : .3, false, !!S.points);
  if (typeof drawTimScanner === "function" && FEAT.scan && S.points) drawTimScanner();   // scanner body + laser fan
  const feedLost = S.mode === "real" && S.connected && !S.stream_ok && !S.modbus_ok;
  // powered off / disabled: every move is refused, so say so where people are looking
  const notReady = S.points && S.connected && !S.estop && (S.powered === false || S.enabled === false);
  if (!S.points || feedLost || (notReady && !DISPLAY)) {
    const who = S.mode === "real" ? "Cobot" : "Simulator";
    const msg = feedLost && S.points ? "Status feed from the cobot lost: reconnecting… (the arm shown may be out of date)"
      : notReady ? `${who} is ${S.powered === false ? "powered off" : "not enabled"}: moves won't run. Robot tab → ${S.powered === false ? "Power on, then Enable" : "Enable"}`
      : S.bridge_down ? "Bridge not reachable: is the app still running on the PC?"
      : S.mode === "real" ? `No data from the cobot${S.host ? " at " + S.host : ""}: check the PC is on the cobot Wi-Fi`
      : S.connected ? "Waiting for data…" : "Not connected: Setup → Connect";
    ctx.font = "600 14px system-ui, sans-serif"; ctx.textAlign = "center";
    const tw = ctx.measureText(msg).width + 28;
    ctx.fillStyle = "rgba(29,30,32,.85)"; ctx.fillRect(W / 2 - tw / 2, 18, tw, 32);
    ctx.strokeStyle = "#e8642a"; ctx.lineWidth = 1; ctx.strokeRect(W / 2 - tw / 2, 18, tw, 32);
    ctx.fillStyle = "#fff"; ctx.fillText(msg, W / 2, 39); ctx.textAlign = "start";
  }
  tcpScreen = null; targetScreen = null;
  if (S.tcp) {
    const p = S.tcp.slice(0, 3);
    drawFrame(p, rpyR(S.tcp[3], S.tcp[4], S.tcp[5]), 90, 1);
    const P = proj(p); if (P) { tcpScreen = P; ctx.fillStyle = drag && drag.kind === "tcp" ? "#fff" : "#e8642a"; ctx.beginPath(); ctx.arc(P[0], P[1], 10, 0, 7); ctx.fill(); ctx.strokeStyle = "#0b0e12"; ctx.lineWidth = 2; ctx.stroke(); }
  }
  if (target) {
    const p = target.pose.slice(0, 3), P = proj(p), G = proj([p[0], p[1], 0]);
    if (P && G) {
      ctx.strokeStyle = "rgba(76,154,255,.6)"; ctx.setLineDash([4, 4]); ctx.beginPath(); ctx.moveTo(P[0], P[1]); ctx.lineTo(G[0], G[1]); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = target.ok ? "#4c9aff" : "#e5484d"; ctx.beginPath(); ctx.arc(P[0], P[1], 9, 0, 7); ctx.fill(); targetScreen = P;
    }
  }
  $("hud").innerHTML = S.tcp ? `${S.model_name || ""}<br>X <b>${S.tcp[0].toFixed(1)}</b> Y <b>${S.tcp[1].toFixed(1)}</b> Z <b>${S.tcp[2].toFixed(1)}</b> mm<br>RX <b>${S.tcp[3].toFixed(1)}</b> RY <b>${S.tcp[4].toFixed(1)}</b> RZ <b>${S.tcp[5].toFixed(1)}</b>°`
    : (S.bridge_down ? "bridge not reachable" : S.connected ? "waiting for data…" : "not connected");
}

// mouse & touch: orbit / pan / zoom (wheel or pinch) / drag TCP target (Shift or 2nd finger hold = vertical)
let drag = null, pinch = null;
const pointers = new Map();
cv.addEventListener("contextmenu", e => e.preventDefault());
cv.addEventListener("pointerdown", e => {
  const r = cv.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
  try { cv.setPointerCapture(e.pointerId); } catch (_) {}
  pointers.set(e.pointerId, [x, y]);
  if (pointers.size === 2) {
    if (drag && drag.kind === "tcp") { drag.vertical = true; drag.y0 = y; return; }   // 2nd finger while dragging target = up/down
    const [a, b] = [...pointers.values()];
    pinch = {d: Math.hypot(a[0] - b[0], a[1] - b[1]), dist: cam.dist}; drag = null; return;
  }
  const hit = e.pointerType === "touch" ? 30 : 16;
  const near = P => P && Math.hypot(P[0] - x, P[1] - y) < hit;
  if (!DISPLAY && e.button === 0 && (near(targetScreen) || near(tcpScreen)) && S.tcp) {
    const base = target ? target.pose : S.tcp.slice();
    drag = {kind: "tcp"};
    if (!target) target = {pose: base.slice(), ok: true};
  } else drag = {kind: e.button === 2 || e.button === 1 ? "pan" : "orbit", x, y};
});
cv.addEventListener("pointermove", e => {
  const r = cv.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
  if (pointers.has(e.pointerId)) pointers.set(e.pointerId, [x, y]);
  if (pinch && pointers.size >= 2) {
    const [a, b] = [...pointers.values()];
    cam.dist = Math.max(300, Math.min(8000, pinch.dist * pinch.d / Math.max(10, Math.hypot(a[0] - b[0], a[1] - b[1])))); return;
  }
  if (!drag) return;
  if (drag.kind === "orbit") { cam.yaw -= (x - drag.x) * 0.008; cam.pitch = Math.max(-0.2, Math.min(1.5, cam.pitch + (y - drag.y) * 0.006)); drag.x = x; drag.y = y; }
  else if (drag.kind === "pan") { const s = cam.dist / F, d = add(mul(B.r, -(x - drag.x) * s), mul(B.u, (y - drag.y) * s)); cam.tx += d[0]; cam.ty += d[1]; cam.tz += d[2]; drag.x = x; drag.y = y; }
  else if (drag.kind === "tcp") {
    if (drag.vertical && e.isPrimary === false) return;   // ignore the helper finger's movement
    if (e.shiftKey || drag.vertical) { const p = rayVertical(x, y, target.pose.slice(0, 3)); if (p) target.pose[2] = p[2]; }
    else { const p = rayPlaneZ(x, y, target.pose[2]); if (p) { target.pose[0] = p[0]; target.pose[1] = p[1]; } }
    requestIK();
    if (live) follow();
  }
});
function endPointer(e) {
  pointers.delete(e.pointerId);
  if (pointers.size < 2) pinch = null;
  if (drag && drag.kind === "tcp") {
    if (drag.vertical && pointers.size === 1) { drag.vertical = false; return; }
    if (pointers.size === 0) { if (!live) $("targetBar").classList.add("show"); requestIK(); }
  }
  if (pointers.size === 0) drag = null;
}
cv.addEventListener("pointerup", endPointer);
cv.addEventListener("pointercancel", endPointer);
cv.addEventListener("wheel", e => { e.preventDefault(); cam.dist = Math.max(300, Math.min(8000, cam.dist * (e.deltaY > 0 ? 1.1 : 0.9))); }, {passive: false});
let ikBusy = false, ikPending = null;
async function requestIK() {
  ikPending = target.pose.slice();
  if (ikBusy) return; ikBusy = true;
  while (ikPending) {
    const pose = ikPending; ikPending = null;
    const r = await api("/api/ik", {pose, seed: ghost ? ghost.joints : S.joints}).catch(() => ({}));
    if (!target) break;
    if (r.joints) { ghost = {points: r.points, joints: r.joints}; target.ok = r.ok; } else target.ok = false;
    $("targetTxt").textContent = `→ ${pose.slice(0, 3).map(v => v.toFixed(0)).join(", ")} mm` + (target.ok ? "" : "  (unreachable)");
    $("tLin").disabled = $("tJnt").disabled = !target.ok;
  }
  ikBusy = false;
}
window.addEventListener("keydown", e => { if (e.key === "Escape") { stopAll(); $("tCancel").onclick(); } });

// ------------------------------------------------------------ live drag: the arm follows the orange ball while you drag it
// The arm goes to where the ball is; as soon as it gets there it goes to where the ball is now. One straight-line
// move at a time (at most 100 mm each), so every step still passes the bridge's floor, reach and speed checks.
let live = false, following = false;
function setLive(on) {
  if (on && (!FEAT.live || !claim("live"))) return;
  if (!on) release("live");
  if (on && S.mode === "real" && !confirm("Live drag on the REAL cobot?\n\nThe arm follows the orange ball while you drag it, at the Cartesian jog speed and the speed limit. Area clear, E-stop in reach.")) on = false;
  live = on;
  $("liveDrag").textContent = live ? "Live drag: ON" : "Live drag: off";
  $("liveDrag").classList.toggle("on", live);
  if (live) { $("targetBar").classList.remove("show"); }
}
$("liveDrag").onclick = () => setLive(!live);
async function follow() {
  if (following) return;
  following = true;
  let failed = null;
  const d3 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  try {
    while (live && target && S.tcp) {
      const dragging = drag && drag.kind === "tcp", goal = target.pose.slice(0, 3), here = S.tcp.slice(0, 3);
      const zMin = (S.limits || {}).z_min;
      if (zMin != null) goal[2] = Math.max(goal[2], zMin);   // dragged below the floor: go down to the floor, no further
      const d = d3(goal, here);
      // nothing to do (there already, unreachable, or this spot was just refused): wait for the ball to move
      if (d < 0.5 || !target.ok || (failed && d3(goal, failed) < 1)) { if (!dragging) break; await sleep(40); continue; }
      const step = d > 100 ? add(here, mul(sub(goal, here), 100 / d)) : goal;
      const r = await api("/api/cmd", {cmdName: "moveL", relFlag: 0, cartPosition: [...step, ...target.pose.slice(3)], speed: lspeed(), accel: 1000});
      if (!okR(r)) { failed = goal; note("live drag step refused: " + (r.errorMsg || r.errorCode)); continue; }
      failed = null;
      // wait until it is there, or has stopped short (a limit, a fault)
      const t0 = Date.now();
      let moved = false;
      for (;;) {
        await sleep(30);
        if (S.inpos === false) moved = true;
        const t = Date.now() - t0;
        if (S.inpos !== false && (d3(S.tcp, step) < 1 || (moved && t > 100) || t > 1500)) break;
        if (t > 15000 || !live) break;
      }
      if (S.estop || S.protective_stop || S.errcode || S.enabled === false) { setLive(false); toast("Live drag off: the robot stopped (fault or not enabled)"); note(`live drag off: E-stop ${!!S.estop}, protective stop ${!!S.protective_stop}, error ${S.errcode || 0}, enabled ${S.enabled}`); break; }
    }
  } finally {
    following = false;
    if (!(drag && drag.kind === "tcp") && live) { target = null; ghost = null; }
  }
}

// ------------------------------------------------------------ feature switches (Setup)
const FEAT_IDS = {draw: "ftDraw", scan: "ftScan", live: "ftLive", gripper: "ftGrip", script: "ftScript", programs: "ftProg"};
function applyFeatures() {
  for (const [k, id] of Object.entries(FEAT_IDS)) { $(id).checked = FEAT[k]; document.body.classList.toggle("off-" + k, !FEAT[k]); }
  // a feature switched off while it runs is stopped
  if (!FEAT.live && live) setLive(false);
  if (!FEAT.draw && typeof JOB !== "undefined" && JOB.active) { JOB.active = false; api("/api/stop", {}); }
  if (!FEAT.scan && typeof TIMJOB !== "undefined" && TIMJOB.active) { TIMJOB.active = false; api("/api/stop", {}); }
  if (!FEAT.script && scRun) { scRun.aborted = true; api("/api/stop", {}); }
  // phones: if the open tab was just hidden, go back to Jog
  const sel = document.querySelector("#tabs button.sel");
  if (sel && getComputedStyle(sel).display === "none") document.querySelector('#tabs button[data-tab="jog"]').click();
  stabRefresh();   // desktop side tabs: a feature switched off loses its tab
}
for (const [k, id] of Object.entries(FEAT_IDS)) $(id).onchange = e => {
  FEAT[k] = e.target.checked;
  try { localStorage.setItem("features", JSON.stringify(FEAT)); } catch (_) {}
  applyFeatures();
};

// ------------------------------------------------------------ boot
(async () => {
  if (!DEMO) {
    const a = await fetch("api/auth").then(r => r.json()).catch(() => ({}));
    needUser = !!a.need_user;
    if (a.remote) document.body.classList.add("remote");  // logged-in customer: private sim, no arm
    if (a.need_pin && !a.ok) { showPin(); return; }
  }
  const m = await api("/api/models"); profiles = m.profiles; limits = m.limits; HOME = m.home;
  for (const sel of ["model", "modelDemo"])
    for (const [k, v] of Object.entries(profiles)) { const o = document.createElement("option"); o.value = k; o.textContent = v.name; $(sel).appendChild(o); }
  buildJog(); drawWps(); applyFeatures();
  limits.forEach(([lo, hi], i) => { $("js" + i).min = lo; $("js" + i).max = hi; });
  // S is updated on every status message (moves wait on it), but the page is redrawn at most once per frame:
  // redrawing per message let messages queue up behind a slow redraw, so S (and the arm) ran seconds behind
  let renderQueued = false;
  T.subscribe(s => {
    S = s; recSample();
    if (typeof timFeed === "function") timFeed(s);
    if (!renderQueued) { renderQueued = true; requestAnimationFrame(() => { renderQueued = false; render(); }); }
  });
  setTimeout(syncSliders, 600);
  requestAnimationFrame(draw);
  if ("serviceWorker" in navigator && window.isSecureContext) navigator.serviceWorker.register("sw.js").catch(() => {});
})();
