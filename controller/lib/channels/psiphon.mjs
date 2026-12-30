// Psiphon mode. Uses the official Psiphon app's proxy when it is running, otherwise
// spawns psiphon-tunnel-core.exe with a config built from the public bootstrap values
// (same behaviour as the official client). Our proxy port is 41200.
import fs from "node:fs";
import path from "node:path";
import { dataDir, PORTS } from "../state.mjs";
import { PSIPHON_CONSTANTS as C } from "./psiphon-constants.mjs";
import { sleep, spawnHidden, isAlive, killChild, tcpOpen, which, freePort, runText } from "../proc.mjs";

let child = null;
let lastRegion = "";

export function parseAppPort(text) {
  const KEY = "http=127.0.0.1:";
  const at = String(text || "").indexOf(KEY);
  if (at === -1) return 0;
  const rest = String(text).slice(at + KEY.length);
  const m = rest.match(/^(\d+)/);
  if (!m) return 0;
  const port = Number(m[1]);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : 0;
}

function readRegistryPort() {
  if (process.platform !== "win32") return 0;
  const out = runText("reg", ["query", "HKCU\\Software\\Psiphon3", "/v", "PsiphonProxyInfo"], 3000);
  return parseAppPort(out);
}

async function appPort() {
  const port = readRegistryPort();
  if (!port) return 0;
  return (await tcpOpen("127.0.0.1", port, 200)) ? port : 0;
}

export function findCore() {
  const envp = process.env.OPENCODE_PSIPHON_CORE;
  if (envp && fs.existsSync(envp)) return envp;
  const names = process.platform === "win32" ? ["psiphon-tunnel-core.exe"] : ["psiphon-tunnel-core", "psiphon-tunnel-core.exe"];
  const dirs = [];
  // Our own data folder (Windows %LOCALAPPDATA%, Linux ~/.local/share) first.
  dirs.push(path.join(dataDir(), "bin"));
  if (process.env.LOCALAPPDATA) {
    dirs.push(path.join(process.env.LOCALAPPDATA, "opencode-infinite-terminal", "bin"));
    dirs.push(path.join(process.env.LOCALAPPDATA, "Programs", "Psiphon3"));
  }
  dirs.push("C:\\Program Files\\Psiphon3", "C:\\Program Files (x86)\\Psiphon3");
  for (const dir of dirs) {
    for (const name of names) {
      const p = path.join(dir, name);
      if (fs.existsSync(p)) return p;
    }
  }
  const found = which(names[0]);
  return found || "";
}

export function buildConfig(region, port = PORTS.psiphon, dataRoot = path.join(dataDir(), "psiphon")) {
  const region_ = String(region || "").trim().toUpperCase();
  const config = {
    ClientPlatform: process.platform === "win32" ? "Windows" : "Linux",
    ClientVersion: C.CLIENT_VERSION,
    PropagationChannelId: C.PROPAGATION_CHANNEL_ID,
    SponsorId: C.SPONSOR_ID,
    RemoteServerListURLs: C.REMOTE_SERVER_LIST_URLS,
    ObfuscatedServerListRootURLs: C.OBFUSCATED_SERVER_LIST_ROOT_URLS,
    RemoteServerListSignaturePublicKey: C.REMOTE_SERVER_LIST_SIGNATURE_PUBLIC_KEY,
    ServerEntrySignaturePublicKey: C.SERVER_ENTRY_SIGNATURE_PUBLIC_KEY,
    DataRootDirectory: dataRoot,
    EmitDiagnosticNotices: true,
    UseIndistinguishableTLS: true,
    DisableTactics: false,
    LocalHttpProxyPort: port,
    DisableLocalHttpProxy: false,
    LocalSocksProxyPort: 0,
    DisableLocalSocksProxy: true,
  };
  if (region_) config.EgressRegion = region_;
  return config;
}

export function nextRegion(previous, country, random = Math.random) {
  const configured = String(country || "").trim().toUpperCase();
  if (configured) return configured;
  const pool = C.REGIONS.filter((r) => r !== previous);
  if (!pool.length) return "";
  const idx = Math.min(pool.length - 1, Math.floor(random() * pool.length));
  return pool[idx];
}

function ours() {
  return { kind: "http", host: "127.0.0.1", port: PORTS.psiphon };
}

async function stopCore(ctx) {
  const c = child;
  child = null;
  if (c) {
    killChild(c);
    for (let i = 0; i < 20 && isAlive(c); i++) await sleep(100);
  }
  // A core left behind by an earlier controller still holds our port: let it go.
  if (await tcpOpen("127.0.0.1", PORTS.psiphon, 200)) {
    if (ctx && ctx.freePortFn) ctx.freePortFn(PORTS.psiphon);
    else freePort(PORTS.psiphon);
    await sleep(200);
  }
}

async function startCore(ctx, region) {
  const findCoreFn = ctx.findCoreFn || findCore;
  const exe = findCoreFn();
  if (!exe || !fs.existsSync(exe)) {
    return {
      ok: false,
      message:
        process.platform === "win32"
          ? "Psiphon is not running: start the Psiphon app, or put your own psiphon-tunnel-core.exe in %LOCALAPPDATA%\\Programs\\Psiphon3, on PATH, or set OPENCODE_PSIPHON_CORE."
          : "Psiphon is not running: put the psiphon-tunnel-core binary in ~/.local/share/opencode-infinite-terminal/bin, on PATH, or set OPENCODE_PSIPHON_CORE.",
    };
  }
  const dir = dataDir();
  try {
    fs.mkdirSync(path.join(dir, "psiphon"), { recursive: true });
    fs.writeFileSync(path.join(dir, "psiphon.config.json"), JSON.stringify(buildConfig(region, PORTS.psiphon, path.join(dir, "psiphon"))), "utf8");
  } catch (e) {
    return { ok: false, message: `Psiphon config: ${e.message}` };
  }
  try {
    child = spawnHidden(exe, ["-config", path.join(dir, "psiphon.config.json"), "-formatNotices"]);
  } catch (e) {
    return { ok: false, message: `Psiphon could not start: ${e.message}` };
  }
  const eip = ctx.exitIp;
  const ch = ours();
  const deadline = Date.now() + 60000;
  let lastProbe = 0;
  for (;;) {
    if (Date.now() >= deadline) {
      await stopCore(ctx);
      return { ok: false, message: "Psiphon did not connect in 60 s." };
    }
    if (child && !isAlive(child)) {
      await stopCore(ctx);
      return { ok: false, message: "Psiphon exited before connecting." };
    }
    if (Date.now() - lastProbe >= 2000 && (await tcpOpen("127.0.0.1", PORTS.psiphon, 150))) {
      lastProbe = Date.now();
      const ip = await eip(ch, { timeoutMs: 15000 });
      if (ip) {
        const suffix = region ? ` (${region})` : "";
        return { ok: true, ip, message: `Psiphon connected${suffix}`, channel: ch };
      }
    }
    await sleep(400);
  }
}

async function connect(ctx, { reuse } = {}) {
  const eip = ctx.exitIp;
  const appPortFn = ctx.appPortFn || appPort;
  const app = await appPortFn();
  if (app) {
    const ch = { kind: "http", host: "127.0.0.1", port: app };
    const ip = await eip(ch, { timeoutMs: 15000 });
    if (ip) {
      await stopCore(ctx);
      return { ok: true, ip, message: "Using the Psiphon app", channel: ch };
    }
  }
  const ch = ours();
  if (reuse !== false && (await tcpOpen("127.0.0.1", PORTS.psiphon, 300))) {
    const ip = await eip(ch, { timeoutMs: 15000 });
    if (ip) return { ok: true, ip, message: "Psiphon already active", channel: ch };
  }
  await stopCore(ctx);
  const region = String(ctx.state.settings.country || "").trim().toUpperCase();
  return startCore(ctx, region);
}

async function rotate(ctx) {
  const previous = String(ctx.state.lastVpn.PSIPHON || lastRegion || "");
  const appPortFn = ctx.appPortFn || appPort;
  if (await appPortFn()) {
    return { ok: false, message: "The Psiphon app picks its own exit: change the region in the app to get a new IP." };
  }
  const region = nextRegion(previous, ctx.state.settings.country, ctx.random || Math.random);
  await stopCore(ctx);
  const res = await startCore(ctx, region);
  if (res.ok) {
    if (region) ctx.state.lastVpn.PSIPHON = region;
    else delete ctx.state.lastVpn.PSIPHON;
    lastRegion = region;
    ctx.save();
    return res;
  }
  // A region the network refuses must not leave the mode dead: one retry on the best server.
  if (region && !String(ctx.state.settings.country || "").trim()) {
    const fallback = await startCore(ctx, "");
    if (fallback.ok) {
      delete ctx.state.lastVpn.PSIPHON;
      lastRegion = "";
      ctx.save();
      return fallback;
    }
  }
  return res;
}

export default {
  name: "psiphon",
  async available() {
    return Boolean(findCore() || readRegistryPort());
  },
  connect,
  rotate,
  async stop(ctx) {
    await stopCore(ctx);
  },
};
