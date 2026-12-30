// Lantern mode: drives the Lantern service the official installer runs (LanternSvc,
// headless) over its HTTP/2 named-pipe IPC (\\.\pipe\Lantern\lantern), and sends
// OpenCode's traffic through the local mixed proxy the service exposes on
// 127.0.0.1:14986.
//
// Lantern always connects with a system TUN (auto_route), which would route the whole
// computer through the VPN. To keep this mode proxy-only for OpenCode, the channel turns
// Lantern's own split tunneling on in "include" mode and lists the processes that carry
// OpenCode traffic: the controller (node.exe, which dials 14986 for every proxied
// request) and OpenCode itself. Lantern then sends everything else on the PC direct.
// After connecting, a helper process that is NOT on the list reads the PC's exit IP: if
// it equals the tunnel exit the split tunnel did not take, and Lantern is disconnected
// again instead of hijacking the computer. The previous split-tunnel settings are
// restored when Lantern stops.
import fs from "node:fs";
import http2 from "node:http2";
import net from "node:net";
import { envWithoutProxy, runText, sleep, spawnHidden, which } from "../proc.mjs";

export const LANTERN_PIPE = "\\\\.\\pipe\\Lantern\\lantern";
export const LANTERN_PROXY = { kind: "http", host: "127.0.0.1", port: 14986 };
export const LANTERN_IPC_TIMEOUT_MS = 15000;
// The official installer registers this Windows service (LocalSystem). It owns the IPC pipe
// and the local proxy, and it is set to Manual start, so it is down until something starts
// it: choosing Lantern makes the controller start it.
export const LANTERN_SERVICE = "LanternSvc";
export const LANTERN_SVC_EXE = "C:\\Program Files\\Lantern\\LanternSvc.exe";
export const LANTERN_SVC_ARGS = [
  "run",
  "--data-path",
  "C:\\ProgramData\\Lantern",
  "--log-path",
  "C:\\ProgramData\\Lantern",
  "--log-level",
  "info",
  "--environment",
  "prod",
];
export const SERVICE_WAIT_MS = 20000;
export const SERVICE_DOWN_MESSAGE =
  "Lantern service is not running and could not be started. Start it as administrator (sc start LanternSvc) or open Lantern once, then try again.";
// Process names whose traffic Lantern's split tunnel keeps inside the VPN.
export const SPLIT_TUNNEL_PROCESSES = ["node.exe", "opencode.exe"];
export const SPLIT_TUNNEL_SETTINGS = { split_tunnel: true, split_tunnel_policy: "include" };

const EXES = [
  "C:\\Program Files\\Lantern\\lanternd.exe",
  "C:\\Program Files\\Lantern\\lantern.exe",
  "C:\\Program Files\\Lantern\\LanternSvc.exe",
];
let lastTag = "";
let cursor = 0;
// Split-tunnel state we changed, so stop() can put Lantern back the way it was.
let splitSaved = null; // { enabled, policy } read before we switched it on
let addedItems = []; // process names we added to the filter

export function findLantern() {
  // Lantern's service, named-pipe IPC and split-tunnel helper are Windows-only.
  if (process.platform !== "win32") return "";
  for (const p of EXES) {
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch { /* not here */ }
  }
  return which("lantern.exe");
}

export function pipeExists(pipe = LANTERN_PIPE) {
  try {
    return fs.existsSync(pipe);
  } catch {
    return false;
  }
}

/**
 * Start the Lantern service: ask the Windows service manager first (the controller runs
 * elevated), and when the SCM refuses (a non-admin controller) run the service binary with
 * the arguments the service is registered with. Returns true when something was launched;
 * the caller then waits for the IPC pipe to answer.
 */
export function startLanternService() {
  if (process.platform !== "win32") return false;
  const sc =
    which("sc.exe") || (fs.existsSync("C:\\Windows\\System32\\sc.exe") ? "C:\\Windows\\System32\\sc.exe" : "");
  if (sc) {
    const out = runText(sc, ["start", LANTERN_SERVICE], 20000, envWithoutProxy());
    if (/RUNNING|START_PENDING/i.test(out)) return true;
  }
  if (fs.existsSync(LANTERN_SVC_EXE)) {
    try {
      const c = spawnHidden(LANTERN_SVC_EXE, LANTERN_SVC_ARGS, { env: envWithoutProxy() });
      if (c && c.unref) c.unref();
      return true;
    } catch { /* nothing else to try */ }
  }
  return false;
}

/** One HTTP/2 request over the Lantern named pipe. Resolves { status, body }. */
export function ipcCall(method, route, body, timeoutMs = LANTERN_IPC_TIMEOUT_MS, pipe = LANTERN_PIPE) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let session = null;
    let timer = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        if (session) session.destroy();
      } catch { /* ignore */ }
      fn(value);
    };
    timer = setTimeout(() => finish(reject, new Error("Lantern IPC timed out")), timeoutMs);
    try {
      session = http2.connect("http://localhost", { createConnection: () => net.connect(pipe) });
    } catch (e) {
      finish(reject, e);
      return;
    }
    session.on("error", (e) => finish(reject, e));
    const payload = body === undefined ? null : JSON.stringify(body);
    const headers = { ":method": method, ":path": route };
    if (payload) {
      headers["content-type"] = "application/json";
      headers["content-length"] = Buffer.byteLength(payload);
    }
    let req;
    try {
      // Node ends the stream on DELETE by default, which would send the body of
      // DELETE /split-tunnel nowhere (Lantern answers 400 without it).
      req = session.request(headers, { endStream: !payload });
    } catch (e) {
      finish(reject, e);
      return;
    }
    let status = 0;
    let text = "";
    req.on("response", (h) => {
      status = Number(h[":status"]) || 0;
    });
    req.setEncoding("utf8");
    req.on("data", (c) => {
      text += c;
    });
    req.on("end", () => finish(resolve, { status, body: text }));
    req.on("error", (e) => finish(reject, e));
    if (payload) req.write(payload);
    req.end();
  });
}

/** /vpn/status answers a JSON string ("connected") or a plain string. */
export function parseStatus(text) {
  const s = String(text || "").trim();
  if (!s) return "";
  try {
    const v = JSON.parse(s);
    if (typeof v === "string") return v.trim().toLowerCase();
    if (v && typeof v === "object") return String(v.status || v.state || v.Status || "").trim().toLowerCase();
  } catch { /* plain text */ }
  return s.replace(/^"|"$/g, "").trim().toLowerCase();
}

export function serverLabel(server) {
  const s = server || {};
  const loc = s.location || {};
  return [loc.city || s.city, loc.country || s.country].filter(Boolean).join(", ");
}

/** Parse /servers JSON into [{ tag, country, city }]. */
export function parseServers(text) {
  let v;
  try {
    v = JSON.parse(String(text || ""));
  } catch {
    return [];
  }
  const arr = Array.isArray(v) ? v : Array.isArray(v && v.servers) ? v.servers : [];
  return arr
    .filter((s) => s && typeof s.tag === "string" && s.tag)
    .map((s) => ({
      tag: s.tag,
      country: String((s.location && s.location.country) || ""),
      city: String((s.location && s.location.city) || ""),
    }));
}

/** First IPv4 address in text, or "". */
export function ipFromText(text) {
  const m = String(text || "").match(/\b(\d{1,3}(?:\.\d{1,3}){3})\b/);
  return m ? m[1] : "";
}

function callOf(ctx) {
  return ctx.lanternCallFn || ipcCall;
}

function installed(ctx) {
  return Boolean(ctx.lanternCallFn || findLantern());
}

async function servers(ctx) {
  const r = await callOf(ctx)("GET", "/servers");
  return parseServers(r && r.body);
}

function proxyChannel() {
  return { ...LANTERN_PROXY };
}

async function probe(ctx) {
  try {
    return (await ctx.exitIp(proxyChannel(), { timeoutMs: 15000 })) || "";
  } catch {
    return "";
  }
}

/**
 * Exit IP of a process that is NOT in Lantern's split-tunnel list (curl.exe), i.e.
 * what the rest of the computer sees. Empty when curl is missing or the probe fails.
 */
export async function systemExitIp(ctx) {
  if (ctx.lanternSystemIpFn) return String((await ctx.lanternSystemIpFn()) || "").trim();
  const env = envWithoutProxy();
  const exe =
    which("curl.exe") ||
    (fs.existsSync("C:\\Windows\\System32\\curl.exe") ? "C:\\Windows\\System32\\curl.exe" : "");
  if (exe) {
    const out = runText(exe, ["-s", "-m", "8", "--noproxy", "*", "https://api.ipify.org"], 10000, env);
    const ip = ipFromText(out);
    if (ip) return ip;
  }
  // curl missing or failed: try another process that is also not in the split-tunnel list.
  const ps =
    which("powershell.exe") ||
    (fs.existsSync("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")
      ? "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
      : "");
  if (ps) {
    const out = runText(
      ps,
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "(Invoke-RestMethod -TimeoutSec 8 -UseBasicParsing 'https://api.ipify.org').Trim()",
      ],
      12000,
      env,
    );
    return ipFromText(out);
  }
  return "";
}

/**
 * Switch Lantern's split tunneling to include-mode for the OpenCode processes, so the
 * local proxy (14986) stays inside the VPN while the rest of the PC goes direct.
 * Runs before connecting: the tunnel reads the rule set when it starts.
 */
async function applySplitTunnel(ctx) {
  const call = callOf(ctx);
  let before = {};
  try {
    const s = await call("GET", "/settings");
    before = JSON.parse((s && s.body) || "{}") || {};
  } catch { /* keep defaults */ }
  let have = [];
  try {
    const f = await call("GET", "/split-tunnel");
    const parsed = JSON.parse((f && f.body) || "{}");
    have = Array.isArray(parsed.ProcessName) ? parsed.ProcessName.map((n) => String(n).toLowerCase()) : [];
  } catch { /* filter list unreadable: add ours */ }
  const beforeEnabled = before.split_tunnel === true;
  const beforePolicy = before.split_tunnel_policy === "include" ? "include" : "exclude";
  // An earlier controller that died leaves exactly our setup behind (include mode, our
  // process names). Take it over: claim those filter items and restore Lantern's
  // defaults on stop, instead of mistaking them for the user's own configuration.
  const leftover = beforeEnabled && beforePolicy === "include";
  if (!splitSaved) {
    splitSaved = leftover
      ? { enabled: false, policy: "exclude" }
      : { enabled: beforeEnabled, policy: beforePolicy };
  }
  if (leftover) {
    const claimed = SPLIT_TUNNEL_PROCESSES.filter((n) => have.includes(n.toLowerCase()));
    addedItems = [...new Set([...addedItems, ...claimed])];
  }
  const missing = SPLIT_TUNNEL_PROCESSES.filter((n) => !have.includes(n.toLowerCase()));
  if (missing.length) {
    let r;
    try {
      r = await call("POST", "/split-tunnel", { ProcessName: missing });
    } catch {
      return false;
    }
    if (!r || r.status >= 400) return false;
    addedItems = [...new Set([...addedItems, ...missing])];
  }
  let p;
  try {
    p = await call("PATCH", "/settings", SPLIT_TUNNEL_SETTINGS);
  } catch {
    return false; // the caller releases the split tunnel while nothing is connected
  }
  return Boolean(p && p.status < 400);
}

/** Undo applySplitTunnel: remove the filter items we added and restore the old settings. */
async function teardownSplitTunnel(ctx) {
  if (!splitSaved && !addedItems.length) return;
  const call = callOf(ctx);
  const saved = splitSaved || { enabled: false, policy: "exclude" };
  const items = addedItems;
  splitSaved = null;
  addedItems = [];
  if (items.length) {
    try {
      await call("DELETE", "/split-tunnel", { ProcessName: items });
    } catch { /* service gone */ }
  }
  try {
    await call("PATCH", "/settings", {
      split_tunnel: saved.enabled,
      split_tunnel_policy: saved.policy,
    });
  } catch { /* service gone */ }
}

async function statusNow(ctx, timeoutMs) {
  try {
    const r = await callOf(ctx)("GET", "/vpn/status", undefined, timeoutMs);
    return parseStatus(r && r.body);
  } catch {
    return null; // pipe not reachable: service not running
  }
}

async function waitConnected(ctx, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  let status = "";
  for (;;) {
    status = await statusNow(ctx);
    if (status === null) return null;
    if (status === "connected") return status;
    if (Date.now() >= deadline) return status;
    await sleep(400);
  }
}

/**
 * Make sure the Lantern service is running, starting it when it is down: choosing Lantern
 * after the service was stopped must bring it back instead of failing with "service is not
 * running". Resolves { ok, started, message }.
 */
export async function ensureService(ctx, { timeoutMs } = {}) {
  if ((await statusNow(ctx)) !== null) return { ok: true, started: false, message: "" };
  const waitMs = Number.isFinite(timeoutMs)
    ? timeoutMs
    : Number.isFinite(ctx.lanternServiceWaitMs)
      ? ctx.lanternServiceWaitMs
      : SERVICE_WAIT_MS;
  // Tests inject the IPC call (lanternCallFn); they inject lanternStartServiceFn as well,
  // so a unit test never pokes the real Windows service manager.
  const start =
    typeof ctx.lanternStartServiceFn === "function"
      ? ctx.lanternStartServiceFn
      : ctx.lanternCallFn
        ? null
        : startLanternService;
  if (!start) return { ok: false, started: false, message: SERVICE_DOWN_MESSAGE };
  let launched = false;
  try {
    launched = (await start()) !== false;
  } catch {
    launched = false;
  }
  const deadline = Date.now() + waitMs;
  for (;;) {
    if ((await statusNow(ctx)) !== null) return { ok: true, started: launched, message: "" };
    if (Date.now() >= deadline) break;
    await sleep(400);
  }
  return {
    ok: false,
    started: launched,
    message: launched
      ? "Lantern service was started but its IPC pipe never answered; try again in a moment."
      : SERVICE_DOWN_MESSAGE,
  };
}

async function disconnect(ctx) {
  try {
    await callOf(ctx)("POST", "/vpn/disconnect", {}, 8000);
  } catch { /* ignore */ }
}

/** Poll /vpn/status until pred(status) holds. Resolves null when the service is gone. */
async function waitFor(ctx, pred, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let status = "";
  for (;;) {
    status = await statusNow(ctx);
    if (status === null) return null;
    if (pred(status)) return status;
    if (Date.now() >= deadline) return status;
    await sleep(300);
  }
}

/**
 * Drop whatever Lantern has connected and wait until it is down. Used before connecting
 * (Lantern answers "tunnel already connected" to a second /vpn/connect) and before the
 * split-tunnel settings are put back, so the PC is never routed while they are off.
 * Resolves { ok, gone, wasConnected }: gone = service unreachable, ok = known not connected.
 */
async function dropConnection(ctx) {
  const now = await statusNow(ctx);
  if (now === null) return { ok: false, gone: true, wasConnected: false };
  if (now !== "connected") return { ok: true, gone: false, wasConnected: false };
  await disconnect(ctx);
  const off = await waitFor(ctx, (s) => s !== "connected", 8000);
  if (off === null) return { ok: false, gone: true, wasConnected: true };
  return { ok: off !== "connected", gone: false, wasConnected: true };
}

/** Put the split-tunnel settings back, but only when the tunnel is known to be down. */
async function releaseSplitTunnel(ctx) {
  const d = await dropConnection(ctx);
  // Still connected: keep the split tunnel on, or the whole PC would go through Lantern.
  if (d.ok || d.gone) await teardownSplitTunnel(ctx);
  return d;
}

async function connectTo(ctx, tag, list) {
  const call = callOf(ctx);
  const before = await statusNow(ctx);
  if (before === null) {
    // Unknown whether a tunnel is up, so the split tunnel is left exactly as it is.
    return { ok: false, fatal: true, message: "Lantern service is not running." };
  }
  if (before === "connected") {
    const d = await dropConnection(ctx);
    if (!d.ok) {
      // Service gone: settings are gone with it, so just clear our bookkeeping. Tunnel
      // still up: leave the split tunnel in place, or the PC would be routed through it.
      if (d.gone) await teardownSplitTunnel(ctx);
      return {
        ok: false,
        fatal: d.gone,
        message: d.gone ? "Lantern service is not running." : "Lantern did not drop its current connection.",
      };
    }
  }
  // applySplitTunnel never throws; false means the settings may be half applied. Nothing
  // is connected at this point, so putting them back is safe.
  const tuned = await applySplitTunnel(ctx);
  if (!tuned) {
    await teardownSplitTunnel(ctx);
    return {
      ok: false,
      fatal: true,
      message: "Lantern's split tunnel could not be switched on, so it was not connected (it would route the whole PC).",
    };
  }
  // Any failure from here on must leave nothing behind: first drop the tunnel (the PC
  // would be routed through it otherwise), then put the split-tunnel settings back.
  const fail = async (result) => {
    await releaseSplitTunnel(ctx);
    return result;
  };
  let r;
  try {
    r = await call("POST", "/vpn/connect", { tag });
  } catch {
    return fail({ ok: false, fatal: true, message: "Lantern service is not running." });
  }
  if (r && r.status >= 400) {
    const text = String(r.body || "").trim().slice(0, 120);
    return fail({ ok: false, message: `Lantern refused the server${text ? `: ${text}` : ` (HTTP ${r.status})`}` });
  }
  const status = await waitConnected(ctx);
  if (status === null) {
    return fail({ ok: false, fatal: true, message: "Lantern service is not running." });
  }
  if (status !== "connected") {
    return fail({ ok: false, message: "Lantern did not connect in 25 s." });
  }
  let ip = await probe(ctx);
  for (let i = 0; i < 3 && !ip; i++) {
    await sleep(700);
    ip = await probe(ctx);
  }
  if (!ip) {
    return fail({ ok: false, message: "Lantern connected but the exit IP could not be read." });
  }
  // The computer's own traffic must still leave directly; if it shows the tunnel exit,
  // Lantern is routing everything and we drop the connection instead. An unreadable
  // system exit IP counts as a failed check: without it there is no proof the PC is direct.
  const sysIp = await systemExitIp(ctx);
  if (!sysIp) {
    return fail({
      ok: false,
      fatal: true,
      message:
        "Could not read the PC's own exit IP to prove only OpenCode is routed, so Lantern was disconnected.",
    });
  }
  if (sysIp === ip) {
    return fail({
      ok: false,
      fatal: true,
      message: "Lantern's split tunnel did not take effect, so it was disconnected instead of routing the whole PC.",
    });
  }
  lastTag = tag;
  ctx.state.lastVpn.LANTERN = tag;
  ctx.save();
  const srv = (list || []).find((s) => s.tag === tag);
  const where = srv && serverLabel(srv) ? ` (${serverLabel(srv)})` : "";
  return { ok: true, ip, message: `Lantern connected${where}`, channel: proxyChannel() };
}

async function connect(ctx, { reuse } = {}) {
  if (!installed(ctx)) return { ok: false, message: "Lantern is not installed on this computer." };
  // LanternSvc is set to manual start: bring it up when it is down before asking it anything.
  const svc = await ensureService(ctx);
  if (!svc.ok) return { ok: false, message: svc.message };
  const status = await statusNow(ctx);
  if (status === null) return { ok: false, message: "Lantern service is not running." };
  if (reuse !== false && status === "connected") {
    // Already connected (e.g. after a controller restart): make sure only our processes
    // use it before reusing the connection.
    const tuned = await applySplitTunnel(ctx);
    const ip = tuned ? await probe(ctx) : "";
    if (ip) {
      const sysIp = await systemExitIp(ctx);
      // Reuse only when the PC is proven direct; otherwise reconnect from scratch (which
      // drops the tunnel and verifies again) instead of trusting a possibly stale tunnel.
      if (sysIp && sysIp !== ip) {
        return { ok: true, ip, message: "Lantern already connected", channel: proxyChannel() };
      }
    }
  }
  let list;
  try {
    list = await servers(ctx);
  } catch {
    return { ok: false, message: "Lantern service is not running." };
  }
  if (!list.length) return { ok: false, message: "Lantern returned no servers." };
  const saved = String((ctx.state.lastVpn && ctx.state.lastVpn.LANTERN) || "");
  const target = list.find((s) => s.tag === saved) || list[cursor++ % list.length];
  return connectTo(ctx, target.tag, list);
}

async function rotate(ctx) {
  if (!installed(ctx)) return { ok: false, message: "Lantern is not installed on this computer." };
  const svc = await ensureService(ctx);
  if (!svc.ok) return { ok: false, exhausted: true, message: svc.message };
  let list;
  try {
    list = await servers(ctx);
  } catch {
    return { ok: false, exhausted: true, message: "Lantern service is not running." };
  }
  if (!list.length) return { ok: false, message: "Lantern returned no servers." };
  // After a restart the engine may not know the current exit yet: read it through the
  // local proxy so a server that keeps the same exit is still recognised and skipped.
  let currentIp = String((ctx.state.current && ctx.state.current.ip) || "").trim();
  if (!currentIp) currentIp = await probe(ctx);
  const currentTag = String((ctx.state.lastVpn && ctx.state.lastVpn.LANTERN) || lastTag || "");
  const idx = list.findIndex((s) => s.tag === currentTag);
  const start = idx >= 0 ? idx + 1 : cursor++ % list.length;
  const ordered = [...list.slice(start), ...list.slice(0, start)].filter((s) => s.tag !== currentTag);
  const tries = Math.min(ordered.length, 4);
  let lastMessage = "";
  let fatal = false;
  for (let i = 0; i < tries; i++) {
    const res = await connectTo(ctx, ordered[i].tag, list);
    if (!res.ok) {
      lastMessage = res.message;
      // Service gone or split tunnel unusable: another server will not fix that, so end the
      // rotation here instead of letting the engine retry it on every attempt.
      if (res.fatal) {
        fatal = true;
        break;
      }
      continue;
    }
    if (res.ip === currentIp) {
      lastMessage = "the new server kept the same exit IP";
      continue;
    }
    return res;
  }
  return {
    ok: false,
    exhausted: fatal,
    message: `Lantern could not reach a new server${lastMessage ? `: ${lastMessage.slice(0, 120)}` : "."}`,
  };
}

async function stop(ctx) {
  if (!installed(ctx)) return;
  const engaged = Boolean(splitSaved || addedItems.length);
  const d = await dropConnection(ctx);
  if (d.gone) {
    await teardownSplitTunnel(ctx); // clears bookkeeping; the calls fail harmlessly
    return;
  }
  if (!d.ok) return; // tunnel would not drop: keep the split tunnel on so the PC stays direct
  if (!d.wasConnected && !engaged) return;
  await teardownSplitTunnel(ctx);
}

export default {
  name: "lantern",
  async available() {
    return Boolean(findLantern());
  },
  connect,
  rotate,
  stop,
};
