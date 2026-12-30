#!/usr/bin/env node
// OpenCode Infinite (terminal) egress controller.
//   node infinite-controller.mjs serve   run in the foreground
//   node infinite-controller.mjs ensure  start detached if not already running
//   node infinite-controller.mjs status  print the current status
//   node infinite-controller.mjs stop    stop the running controller
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dataDir, loadState, saveState, PORTS } from "./lib/state.mjs";
import { createEngine } from "./lib/engine.mjs";
import { createProxyServer } from "./lib/proxy-server.mjs";
import { createApiServer } from "./lib/api-server.mjs";
import { getChannel } from "./lib/channels/index.mjs";
import { exitIp } from "./lib/net.mjs";
import { createOwnerWatch } from "./lib/owner.mjs";
import { startKeepAwake } from "./lib/proc.mjs";

const SELF = fileURLToPath(import.meta.url);
const VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(SELF), "..", "package.json"), "utf8"));
    return pkg.version || "0.1.0";
  } catch {
    return "0.1.0";
  }
})();

function parseArgs(argv) {
  const opts = { cmd: "serve", proxyPort: PORTS.proxy, apiPort: PORTS.api, home: "", help: false, keepAlive: false, keepAwake: true };
  const rest = [...argv];
  if (rest[0] && !rest[0].startsWith("--")) opts.cmd = rest.shift();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--keep-alive") opts.keepAlive = true;
    else if (a === "--no-keep-awake") opts.keepAwake = false;
    else if (a === "--port-proxy") opts.proxyPort = Number(rest[++i]);
    else if (a === "--port-api") opts.apiPort = Number(rest[++i]);
    else if (a === "--home") opts.home = rest[++i];
  }
  if (opts.home) process.env.OPENCODE_INFINITE_HOME = path.resolve(opts.home);
  return opts;
}

function logLine(msg) {
  try {
    const dir = dataDir();
    fs.mkdirSync(dir, { recursive: true });
    const p = path.join(dir, "controller.log");
    try {
      const st = fs.statSync(p);
      if (st.size > 2 * 1024 * 1024) {
        // Keep the full previous log as .1 (rename, not write-then-truncate, which could
        // lose the old .1 and truncate a huge file in one step).
        try { fs.unlinkSync(p + ".1"); } catch { /* none yet */ }
        try {
          fs.renameSync(p, p + ".1");
        } catch {
          fs.writeFileSync(p + ".1", fs.readFileSync(p));
          fs.writeFileSync(p, "");
        }
      }
    } catch { /* new file */ }
    fs.appendFileSync(p, `[${new Date().toISOString()}] ${msg}\n`, "utf8");
  } catch { /* ignore */ }
}

function tokenPath() {
  return path.join(dataDir(), "api-token");
}

function ensureToken() {
  try {
    const t = fs.readFileSync(tokenPath(), "utf8").trim();
    if (/^[0-9a-f]{32,}$/i.test(t)) return t;
  } catch { /* create */ }
  const t = crypto.randomBytes(32).toString("hex");
  fs.mkdirSync(dataDir(), { recursive: true });
  fs.writeFileSync(tokenPath(), t, { encoding: "utf8", mode: 0o600 });
  return t;
}

function readToken() {
  try {
    return fs.readFileSync(tokenPath(), "utf8").trim();
  } catch {
    return "";
  }
}

function pidPath() {
  return path.join(dataDir(), "controller.pid");
}

function requestJson(port, method, reqPath, token, body, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (payload !== null) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(payload);
    }
    const req = http.request({ host: "127.0.0.1", port, path: reqPath, method, headers, timeout: timeoutMs }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(data); } catch { /* not json */ }
        resolve({ status: res.statusCode, json, text: data });
      });
    });
    req.on("timeout", () => { req.destroy(); resolve(null); });
    req.on("error", () => resolve(null));
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function health(port, timeoutMs = 1000) {
  const r = await requestJson(port, "GET", "/health", "", undefined, timeoutMs);
  if (r && r.status === 200 && r.json && r.json.ok && r.json.name === "opencode-infinite-terminal") return r.json;
  return null;
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onErr = (e) => {
      server.removeListener("listening", onOk);
      reject(e);
    };
    const onOk = () => {
      server.removeListener("error", onErr);
      resolve();
    };
    server.once("error", onErr);
    server.once("listening", onOk);
    server.listen(port, "127.0.0.1");
  });
}

async function serve(opts) {
  const token = ensureToken();
  const state = loadState();
  const engine = createEngine({
    state,
    save: () => saveState(state),
    getChannel,
    exitIp,
    log: logLine,
  });

  let shuttingDown = false;
  let owner = null;
  let awake = null; // Linux keep-awake inhibitor (systemd-inhibit), null elsewhere
  const clients = new Set();
  const shutdown = async (code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logLine("controller shutting down");
    // Never hang on the way out: the process is gone after 15 s even if a channel stop
    // or an in-flight rotation does not answer.
    const hard = setTimeout(() => process.exit(code), 15000);
    if (hard.unref) hard.unref();
    try { if (awake) awake.stop(); } catch { /* ignore */ }
    try { if (owner) owner.stop(); } catch { /* ignore */ }
    try { engine.stopWatch(); } catch { /* ignore */ }
    try { await engine.shutdown(); } catch { /* ignore */ }
    // Give in-flight plain requests a short moment to finish on the closed listener,
    // then force every remaining tunnel closed so the process can exit.
    const closeServer = (srv) => new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      try { srv.close(finish); } catch { finish(); }
      setTimeout(finish, 800);
      if (typeof srv.closeIdleConnections === "function") { try { srv.closeIdleConnections(); } catch { /* ignore */ } }
    });
    try { await Promise.all([closeServer(proxy), closeServer(api)]); } catch { /* ignore */ }
    try { proxy.closeAllConnections?.(); } catch { /* ignore */ }
    try { api.closeAllConnections?.(); } catch { /* ignore */ }
    try { fs.rmSync(pidPath(), { force: true }); } catch { /* ignore */ }
    setTimeout(() => process.exit(code), 50);
  };

  const proxy = createProxyServer(engine, { log: logLine });
  const api = createApiServer({
    engine,
    token,
    version: VERSION,
    onShutdown: () => shutdown(0),
    clients,
    onClientsChanged: () => { if (owner) void owner.tick(); },
    log: logLine,
  });

  try {
    await listen(proxy, opts.proxyPort);
  } catch (e) {
    logLine(`proxy port ${opts.proxyPort}: ${e.message}`);
    console.error(`Cannot listen on 127.0.0.1:${opts.proxyPort}: ${e.message}`);
    process.exit(1);
  }
  try {
    await listen(api, opts.apiPort);
  } catch (e) {
    logLine(`api port ${opts.apiPort}: ${e.message}`);
    const running = await health(opts.apiPort);
    try { proxy.close(); } catch { /* ignore */ }
    process.exit(running ? 0 : 1);
  }

  fs.mkdirSync(dataDir(), { recursive: true });
  fs.writeFileSync(pidPath(), JSON.stringify({ pid: process.pid, proxyPort: opts.proxyPort, apiPort: opts.apiPort }), "utf8");
  logLine(`controller started pid=${process.pid} proxy=${opts.proxyPort} api=${opts.apiPort} mode=${state.settings.mode}`);
  console.log(`OpenCode Infinite controller on 127.0.0.1:${opts.proxyPort} (API 127.0.0.1:${opts.apiPort})`);

  // While the controller runs, keep the PC awake on Linux with systemd-inhibit (idle+sleep).
  // Off unless systemd-inhibit is present, and --no-keep-awake turns it off.
  if (opts.keepAwake) {
    awake = startKeepAwake();
    if (awake) logLine("keep-awake: systemd-inhibit (idle+sleep) active");
  }
  process.on("exit", () => {
    try { if (awake) awake.stop(); } catch { /* ignore */ }
  });

  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));
  process.on("uncaughtException", (e) => {
    logLine(`uncaughtException: ${e && e.stack ? e.stack : e}`);
  });
  process.on("unhandledRejection", (e) => {
    logLine(`unhandledRejection: ${e && e.stack ? e.stack : e}`);
  });

  // Apply the saved mode without blocking the listeners; the proxy waits for it.
  engine.applyInitialMode().catch((e) => logLine(`initial mode failed: ${e.message}`));
  engine.startWatch(60000);
  // The controller belongs to the OpenCode window: when no OpenCode client is left it
  // stops every tunnel and exits instead of running on in the background.
  if (!opts.keepAlive) {
    owner = createOwnerWatch({
      clients,
      log: logLine,
      onIdle: ({ reason }) => {
        logLine(`owner watch: ${reason}`);
        void shutdown(0);
      },
    });
    owner.start();
  }
  return new Promise(() => {});
}

async function ensure(opts) {
  const running = await health(opts.apiPort);
  if (running) {
    if (opts.cmd === "ensure") return 0;
  }
  const args = [SELF, "serve", "--port-proxy", String(opts.proxyPort), "--port-api", String(opts.apiPort)];
  if (opts.home) args.push("--home", opts.home);
  if (opts.keepAlive) args.push("--keep-alive");
  if (!opts.keepAwake) args.push("--no-keep-awake");
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: process.env,
  });
  child.on("error", () => {});
  child.unref();
  const deadline = Date.now() + 10000;
  for (;;) {
    await new Promise((r) => setTimeout(r, 250));
    const h = await health(opts.apiPort, 500);
    if (h) return 0;
    if (Date.now() > deadline) {
      console.error("The OpenCode Infinite controller did not start. See controller.log in " + dataDir());
      return 1;
    }
  }
}

async function status(opts) {
  const h = await health(opts.apiPort);
  if (!h) {
    console.log("OpenCode Infinite controller: not running");
    return 3;
  }
  const token = readToken();
  const st = await requestJson(opts.apiPort, "GET", "/status", token);
  if (!st || st.status !== 200) {
    console.log("OpenCode Infinite controller: running (status unavailable)");
    return 0;
  }
  const s = st.json;
  console.log(`OpenCode Infinite controller: running (pid ${h.pid})`);
  console.log(`mode: ${s.modeInfo.label} (${s.mode})${s.connected ? ` · connected · IP ${s.current && s.current.ip}` : " · not connected"}`);
  console.log(`auto-rotate: ${s.settings.autoRotate ? "on" : "off"} · fast: ${s.settings.fast ? "on" : "off"} · attempts: ${s.settings.attempts} · rotate until it works: ${s.settings.rotateForever ? "on" : "off"}`);
  console.log(`used IPs: ${s.usedIpsCount} (burned ${s.burnedCount})${s.lastError ? ` · last error: ${s.lastError}` : ""}`);
  return 0;
}

async function stop(opts) {
  const token = readToken();
  const r = await requestJson(opts.apiPort, "POST", "/shutdown", token, {});
  if (r && r.status === 200) {
    for (let i = 0; i < 20; i++) {
      await new Promise((res) => setTimeout(res, 150));
      if (!(await health(opts.apiPort, 300))) break;
    }
    console.log("OpenCode Infinite controller stopped.");
    return 0;
  }
  // Fall back to the pid file, but only when that PID is still our controller: a stale
  // pid file can point at a recycled PID that now belongs to an unrelated program.
  try {
    const info = JSON.parse(fs.readFileSync(pidPath(), "utf8"));
    if (info && info.pid && isControllerPid(info.pid)) process.kill(info.pid);
  } catch { /* not running */ }
  console.log("OpenCode Infinite controller: not running");
  return 0;
}

function isControllerPid(pid) {
  if (process.platform !== "win32") {
    // Linux: only our own controller script, never a recycled PID that is something else.
    try {
      const cmdline = fs.readFileSync(`/proc/${Number(pid)}/cmdline`, "utf8").replace(/\0/g, " ");
      return /infinite-controller/i.test(cmdline);
    } catch {
      // No /proc (or the process is gone): fall back to the old permissive answer.
      return !fs.existsSync("/proc");
    }
  }
  try {
    const out = execFileSync(
      "powershell",
      ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(pid)}').CommandLine`],
      { timeout: 6000, windowsHide: true, encoding: "latin1" },
    );
    return /infinite-controller/i.test(out);
  } catch {
    return false;
  }
}

function usage() {
  console.log("Usage: infinite-controller.mjs <serve|ensure|status|stop> [--port-proxy N] [--port-api N] [--home DIR] [--keep-alive] [--no-keep-awake]");
  console.log("The controller follows the OpenCode window: it exits when no OpenCode client is left. --keep-alive disables that.");
  console.log("On Linux the controller holds systemd-inhibit idle+sleep while it runs; --no-keep-awake disables that.");
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  usage();
  process.exit(0);
}
if (!Number.isInteger(opts.proxyPort) || opts.proxyPort < 1 || opts.proxyPort > 65535 || !Number.isInteger(opts.apiPort) || opts.apiPort < 1 || opts.apiPort > 65535) {
  console.error("Ports must be numbers 1-65535.");
  process.exit(2);
}

if (opts.cmd === "serve") {
  serve(opts).then(() => {}, (e) => {
    console.error(e.message || e);
    process.exit(1);
  });
} else if (opts.cmd === "ensure") {
  ensure(opts).then((code) => process.exit(code));
} else if (opts.cmd === "status") {
  status(opts).then((code) => process.exit(code));
} else if (opts.cmd === "stop") {
  stop(opts).then((code) => process.exit(code));
} else {
  usage();
  process.exit(2);
}
