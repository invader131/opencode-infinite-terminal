// Tor mode: our own tor process with a private torrc/data dir on our loopback ports
// (SOCKS 41050, control 41051). Rotation asks for a new circuit.
//
// Direct relay connections are blocked on some networks (tor.log stalls at "Bootstrapped
// 5% (conn)"). When that happens, Tor is restarted with HTTPSProxy pointing at a helper
// tunnel (the built-in WARP tunnel first, then Psiphon): Tor's relay connections ride that
// tunnel while Tor still builds its own circuit and picks the exit node.
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { dataDir, PORTS } from "../state.mjs";
import { sleep, spawnHidden, isAlive, killChild, tcpOpen, which, freePort } from "../proc.mjs";
import warpChannel, { connectTransport as warpTransport } from "./warp.mjs";
import psiphonChannel from "./psiphon.mjs";

const DIRECT_PROBE_MS = 10000;
const TOR_BUDGET_MS = 90000;
// A rotation tries one fresh circuit (a fresh SOCKS username, which Tor isolates into its own
// circuit) per attempt. The probe timeout bounds one attempt; the budget bounds the whole
// rotation, so a bad moment on the Tor network fails with a message instead of leaving the
// UI on "changing IP" for minutes.
export const TOR_PROBE_MS = 8000;
export const TOR_ROTATE_BUDGET_MS = 60000;
export const TOR_ROTATE_TRIES = 8;
// Probe timeout while connecting (the new circuit may still be settling at that point).
export const TOR_CONNECT_PROBE_MS = 12000;

let child = null; // our tor.exe
let upstream = null; // { name: "warp" | "psiphon", port } while Tor's relay links go through a helper
let circuitCounter = 0;
let lastCountry = "";
// Direct relay connections failed earlier in this process: the next start goes straight to a
// helper tunnel instead of paying for the same probe again. Cleared when direct works.
let directBlocked = false;

function log(ctx, message) {
  try {
    if (ctx && typeof ctx.log === "function") ctx.log(message);
  } catch { /* logging must never break a connection */ }
}

export function findTor() {
  const envp = process.env.OPENCODE_INFINITE_TOR;
  if (envp && fs.existsSync(envp)) return envp;
  if (process.platform !== "win32") {
    // Linux (Fedora: dnf install tor): our own data folder's bin, then PATH.
    const xdg = process.env.XDG_DATA_HOME && path.isAbsolute(process.env.XDG_DATA_HOME) ? process.env.XDG_DATA_HOME : path.join(os.homedir(), ".local", "share");
    const local = path.join(xdg, "opencode-infinite-terminal", "bin", "tor");
    if (fs.existsSync(local)) return local;
    return which("tor") || which("tor.exe");
  }
  const candidates = [];
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, "opencode-infinite-terminal", "bin", "tor.exe"));
    candidates.push(path.join(process.env.LOCALAPPDATA, "opencode-infinite", "tor", "tor", "tor.exe"));
    candidates.push(path.join(process.env.LOCALAPPDATA, "opencode-infinite", "tor", "Tor", "tor.exe"));
  }
  candidates.push("C:\\Program Files\\Tor Browser\\Browser\\TorBrowser\\Tor\\tor.exe");
  for (const p of candidates) if (fs.existsSync(p)) return p;
  return which("tor.exe");
}

function geoDir(exe) {
  if (!exe) return null;
  const dir = path.dirname(exe);
  if (fs.existsSync(path.join(dir, "geoip"))) return dir;
  // Fedora's tor package keeps its GeoIP files in /usr/share/tor (ExitNodes {cc} needs them).
  if (process.platform !== "win32" && fs.existsSync("/usr/share/tor/geoip")) return "/usr/share/tor";
  return null;
}

export function buildTorrc({ dir, exe, country, upstream: up = null }) {
  const data = path.join(dir, "data").replace(/\\/g, "/");
  const log = path.join(dir, "tor.log").replace(/\\/g, "/");
  const cookie = path.join(dir, "control_auth_cookie").replace(/\\/g, "/");
  const lines = [
    `Log notice file ${log}`,
    `SocksPort 127.0.0.1:${PORTS.torSocks}`,
    `ControlPort 127.0.0.1:${PORTS.torControl}`,
    "CookieAuthentication 1",
    `CookieAuthFile ${cookie}`,
    `DataDirectory ${data}`,
    // Keep the circuit behind each SOCKS username alive after it was first used (Tor's
    // default 10 minutes would silently move an idle session to another exit IP).
    "MaxCircuitDirtiness 86400",
  ];
  if (up && up.port) lines.push(`HTTPSProxy 127.0.0.1:${up.port}`);
  const geo = geoDir(exe);
  if (geo) {
    const g = geo.replace(/\\/g, "/");
    lines.push(`GeoIPFile ${g}/geoip`);
    lines.push(`GeoIPv6File ${g}/geoip6`);
    const c = String(country || "").trim().toUpperCase();
    if (c) {
      lines.push(`ExitNodes {${c.toLowerCase()}}`);
      lines.push("StrictNodes 1");
    }
  }
  return lines.join("\n") + "\n";
}

// One SOCKS username is one Tor circuit (IsolateSOCKSAuth): traffic sent through a channel
// with this username leaves through the exit IP that was probed on it, so the channel handed
// to the engine must be the exact channel that was probed (not a fresh one).
export function torChannel(counter) {
  let n = counter;
  if (n === undefined) {
    circuitCounter += 1;
    n = circuitCounter;
  }
  return { kind: "socks5", host: "127.0.0.1", port: PORTS.torSocks, user: `infinite${n}`, pass: "x" };
}

/**
 * Probe the exit IP of one circuit channel until two probes in a row agree. Tor can replace
 * the first circuit of a fresh channel a moment later (guard settling, conflux relinking, a
 * delayed NEWNYM) and the exit then changes under the session, so only an IP that two probes
 * agree on is trusted. Returns "" when no stable answer came within the tries/deadline.
 */
export async function stableExit(exitIp, channel, { probeMs = TOR_PROBE_MS, tries = 3, deadline = 0, now = Date.now } = {}) {
  let last = "";
  for (let i = 0; i < tries; i++) {
    if (deadline && now() >= deadline) break;
    let ip = null;
    try {
      ip = await exitIp(channel, { timeoutMs: probeMs });
    } catch { /* a failed probe is just a used try */ }
    if (!ip) continue;
    if (last && ip === last) return ip;
    last = ip;
  }
  return "";
}

/**
 * Ask for new circuits until one leaves through an exit other than prevIp. Each try probes a
 * fresh channel and the winning channel is returned, so what the engine reports and what the
 * proxy later uses are the same Tor circuit. Bounded by tries and by wall-clock time.
 */
export async function pickNewCircuit({
  prevIp,
  exitIp,
  tries = TOR_ROTATE_TRIES,
  probeMs = TOR_PROBE_MS,
  budgetMs = TOR_ROTATE_BUDGET_MS,
  newChannel = () => torChannel(),
  sleepFn = sleep,
  now = Date.now,
} = {}) {
  const deadline = now() + budgetMs;
  let latest = "";
  let probed = 0;
  for (let i = 0; i < tries && now() < deadline; i++) {
    if (i > 0) await sleepFn(1000);
    if (now() >= deadline) break;
    const ch = newChannel();
    probed += 1;
    const ip = await stableExit(exitIp, ch, { probeMs, tries: 3, deadline, now });
    if (!ip) continue;
    latest = ip;
    if (ip !== prevIp) return { ok: true, ip, channel: ch, probed, latest };
  }
  return { ok: false, ip: "", channel: null, probed, latest: latest || null };
}

function torLogProgress() {
  try {
    const text = fs.readFileSync(path.join(dataDir(), "tor", "tor.log"), "utf8");
    const m = [...text.matchAll(/Bootstrapped (\d+)%/g)].pop();
    return m ? Number(m[1]) : -1;
  } catch {
    return -1;
  }
}

async function stopChild(ctx) {
  const c = child;
  child = null;
  if (c) {
    killChild(c);
    for (let i = 0; i < 20 && isAlive(c); i++) await sleep(100);
  }
  for (const port of [PORTS.torSocks, PORTS.torControl]) {
    if (await tcpOpen("127.0.0.1", port, 150)) {
      if (ctx && ctx.freePortFn) ctx.freePortFn(port);
      else freePort(port);
    }
  }
}

async function stopUpstream(ctx) {
  const up = upstream;
  upstream = null;
  if (!up) return;
  const ch = up.name === "warp" ? warpChannel : psiphonChannel;
  try {
    await ch.stop(ctx);
  } catch { /* ignore */ }
}

async function stopTor(ctx) {
  await stopChild(ctx);
  await stopUpstream(ctx);
}

async function liveUpstream() {
  if (await tcpOpen("127.0.0.1", PORTS.psiphon, 200)) return { name: "psiphon", port: PORTS.psiphon };
  if (await tcpOpen("127.0.0.1", PORTS.wireproxy, 200)) return { name: "warp", port: PORTS.wireproxy };
  return null;
}

async function startUpstream(ctx) {
  const psiphonUp = async () => {
    const res = await psiphonChannel.connect(ctx, { reuse: true });
    return res && res.ok ? { name: "psiphon", port: (res.channel && res.channel.port) || PORTS.psiphon } : null;
  };
  const warpUp = async () => {
    const res = await warpTransport(ctx);
    return res && res.ok ? { name: "warp", port: (res.channel && res.channel.port) || PORTS.wireproxy } : null;
  };
  // A helper tunnel the previous mode left running (the engine keeps a tunnel alive when
  // switching to Tor, or a previous Tor start started one) is used as it is.
  const live = await liveUpstream();
  if (live) {
    upstream = live;
    return live;
  }
  const choices = [warpUp, psiphonUp];
  for (const attempt of choices) {
    try {
      const up = await attempt();
      if (up) {
        upstream = up;
        return up;
      }
    } catch { /* try the next helper */ }
  }
  return null;
}

function launchTor(ctx, exe, up) {
  const dir = path.join(dataDir(), "tor");
  fs.mkdirSync(dir, { recursive: true });
  try { fs.rmSync(path.join(dir, "tor.log"), { force: true }); } catch { /* ignore */ }
  try { fs.rmSync(path.join(dir, "control_auth_cookie"), { force: true }); } catch { /* ignore */ }
  const country = String(ctx.state.settings.country || "").trim().toUpperCase();
  lastCountry = country;
  const rc = path.join(dir, "torrc");
  fs.writeFileSync(rc, buildTorrc({ dir, exe, country, upstream: up }), "utf8");
  try {
    child = spawnHidden(exe, ["-f", rc]);
  } catch (e) {
    return { ok: false, message: `Tor could not start (${e.message}).` };
  }
  return { ok: true };
}

// Waits until Tor answers through its SOCKS port. On a direct start, tor.log is checked
// after DIRECT_PROBE_MS: if bootstrap is still below 60% the relay connections are blocked
// (the log sits at 5% "conn"), so the caller can retry through a helper tunnel. Probing is
// held back until Tor reports "Bootstrapped 100%": a SOCKS CONNECT before that only waits
// for a circuit that cannot be built yet (which used to hide the blocked check for a full
// minute). One circuit channel is probed and handed back, so the reported exit IP is the
// one traffic will use.
async function waitForTor(ctx, { deadline, directProbe = false }) {
  const eip = ctx.exitIp;
  const ch = torChannel();
  const probeAt = directProbe ? Date.now() + DIRECT_PROBE_MS : 0;
  while (Date.now() < deadline) {
    if (child && !isAlive(child)) {
      return { ok: false, message: "Tor stopped while starting. Another program may be using its port; try again or pick another mode." };
    }
    const progress = torLogProgress();
    if (probeAt && Date.now() >= probeAt && progress < 60) {
      return { ok: false, blocked: true, message: "Tor relay connections are blocked on this network." };
    }
    if ((progress === 100 || progress < 0) && (await tcpOpen("127.0.0.1", PORTS.torSocks, 200))) {
      const ip = await stableExit(eip, ch, { probeMs: TOR_CONNECT_PROBE_MS, tries: 4, deadline });
      if (ip) return { ok: true, ip, message: "Tor active", channel: ch };
    }
    await sleep(500);
  }
  return { ok: false, message: "Tor did not finish connecting in 90 s." };
}

async function startTor(ctx, { restart = false, probe = true } = {}) {
  const eip = ctx.exitIp;
  if (!restart && (await tcpOpen("127.0.0.1", PORTS.torSocks, 250))) {
    // rotate() does its own candidate probing and already knows the current IP, so it skips
    // this probe instead of spending a fresh circuit on it.
    if (!probe) return { ok: true, ip: "", message: "Tor active", channel: null };
    const ch = torChannel();
    const ip = await stableExit(eip, ch, { probeMs: TOR_CONNECT_PROBE_MS, tries: 3 });
    if (ip) return { ok: true, ip, message: "Tor active", channel: ch };
  }
  const findTorFn = ctx.findTorFn || findTor;
  const exe = findTorFn();
  if (!exe || !fs.existsSync(exe)) {
    return {
      ok: false,
      message: process.platform === "win32"
        ? "Tor is missing from this install (tor.exe). Reinstall, or check that antivirus did not remove it."
        : "Tor is not installed. Install the 'tor' package and try again.",
    };
  }
  if (restart) await stopTor(ctx);
  else await stopChild(ctx); // a stale or half-started tor must not hold the ports
  if (!directBlocked) {
    const started = launchTor(ctx, exe, null);
    if (!started.ok) return started;
    const direct = await waitForTor(ctx, { deadline: Date.now() + TOR_BUDGET_MS, directProbe: true });
    if (direct.ok) {
      directBlocked = false;
      // Direct relays worked. A helper tunnel the previous mode left up (engine keeps it
      // while switching to Tor) is still on our books, so stopping Tor stops it too.
      const kept = await liveUpstream();
      if (kept) upstream = kept;
      return direct;
    }
    if (!direct.blocked) {
      await stopTor(ctx);
      return { ok: false, message: direct.message || "Tor did not finish connecting in 90 s." };
    }
    directBlocked = true;
    log(ctx, "tor: direct relay connections are blocked, trying a helper tunnel");
    await stopChild(ctx);
  } else {
    log(ctx, "tor: relays were blocked earlier, starting through a helper tunnel");
  }
  let up = await liveUpstream();
  if (!up) up = await startUpstream(ctx);
  let res;
  if (up) {
    log(ctx, `tor: starting through the ${up.name} helper tunnel`);
    const relaunch = launchTor(ctx, exe, up);
    // Fresh budget for Tor itself: starting the helper tunnel can take a while on its own.
    res = relaunch.ok ? await waitForTor(ctx, { deadline: Date.now() + TOR_BUDGET_MS }) : relaunch;
  } else {
    res = {
      ok: false,
      message:
        "Tor relay connections are blocked on this network and no helper tunnel (WARP or Psiphon) could be started to carry them.",
    };
  }
  if (res.ok) return res;
  await stopTor(ctx);
  return { ok: false, message: res.message || "Tor did not finish connecting in 90 s." };
}

function controlCommand(lines) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: "127.0.0.1", port: PORTS.torControl });
    let out = "";
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(out);
    };
    const timer = setTimeout(finish, 8000);
    sock.on("connect", () => sock.write(lines.join("\r\n") + "\r\n"));
    sock.on("data", (d) => { out += d.toString("utf8"); });
    sock.on("end", () => { clearTimeout(timer); finish(); });
    sock.on("error", () => { clearTimeout(timer); finish(); });
    sock.on("close", () => { clearTimeout(timer); finish(); });
  });
}

async function rotate(ctx) {
  const up = await startTor(ctx, { probe: false });
  if (!up.ok) return up;
  // What the traffic is on now is the IP the engine recorded; startTor probed a spare
  // circuit of its own, which only counts when there is no recorded IP.
  const prev = (ctx.state && ctx.state.current && ctx.state.current.ip) || up.ip;
  let auth = "AUTHENTICATE";
  try {
    const cookie = fs.readFileSync(path.join(dataDir(), "tor", "control_auth_cookie"));
    auth = `AUTHENTICATE ${cookie.toString("hex")}`;
  } catch { /* cookie may not exist yet */ }
  const reply = await controlCommand([auth, "SIGNAL NEWNYM", "QUIT"]);
  if (reply.split(/\r?\n/).filter((l) => l.startsWith("250 OK")).length < 2) {
    return { ok: false, message: "Tor refused the new circuit request." };
  }
  const num = (v, fallback) => (Number.isFinite(v) ? v : fallback);
  const picked = await pickNewCircuit({
    prevIp: prev,
    exitIp: ctx.exitIp,
    tries: num(ctx.torRotateTries, TOR_ROTATE_TRIES),
    probeMs: num(ctx.torProbeMs, TOR_PROBE_MS),
    budgetMs: num(ctx.torRotateBudgetMs, TOR_ROTATE_BUDGET_MS),
  });
  if (picked.ok) {
    return { ok: true, ip: picked.ip, message: "Tor new circuit", channel: picked.channel };
  }
  // Never report the old exit as a successful rotation: the engine would reject the
  // already-used IP anyway and burn a try for nothing.
  if (picked.latest) return { ok: false, message: `Tor's new circuit kept the same exit (${picked.latest}).` };
  return { ok: false, message: "Tor did not answer on a new circuit in time." };
}

export default {
  name: "tor",
  async available() {
    return Boolean(findTor());
  },
  async connect(ctx) {
    return startTor(ctx);
  },
  rotate,
  async stop(ctx) {
    await stopTor(ctx);
  },
};
