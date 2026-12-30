// Windscribe, driven through its own CLI (windscribe-cli.exe). Windscribe only connects
// as a system TUN, so while this mode is on the whole PC goes through the VPN. That is
// allowed for Windscribe and Mullvad only, and the tunnel is dropped (and the Windscribe
// app closed) when the controller stops or another mode is chosen. The CLI needs the Qt
// app behind it, which has no headless mode; the app is started hidden and its window is
// hidden as soon as it appears, so the user never sees a Windscribe window.
import fs from "node:fs";
import {
  ensureWindowsService,
  envWithoutProxy,
  hideProcessWindows,
  killProcess,
  processRunning,
  runCapture,
  sleep,
  spawnHidden,
  which,
} from "../proc.mjs";
import { exitIp } from "../net.mjs";
import { clearWholePcMarker, readWholePcMarker, writeWholePcMarker } from "./wholepc.mjs";

export const WINDSCRIBE_DIR = "C:\\Program Files\\Windscribe";
export const WINDSCRIBE_CLI = "C:\\Program Files\\Windscribe\\windscribe-cli.exe";
export const WINDSCRIBE_APP = "C:\\Program Files\\Windscribe\\Windscribe.exe";
export const WINDSCRIBE_SERVICE = "WindscribeService";
export const WINDSCRIBE_PROCESS = "Windscribe.exe";

function exists(p) {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

export function findWindscribe() {
  if (process.platform !== "win32") return "";
  if (exists(WINDSCRIBE_CLI)) return WINDSCRIBE_CLI;
  return which("windscribe-cli") || "";
}

/** Parse the "Label: value" lines printed by `windscribe-cli status`. */
export function parseWindscribeStatus(text) {
  const fields = {};
  for (const line of String(text || "").split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z][A-Za-z ]*?):\s*(.*)$/);
    if (m) fields[m[1].trim().toLowerCase()] = m[2].trim();
  }
  const login = fields.login || "";
  const connection = fields.connection || "";
  const ipLine = fields.ip || "";
  const ipMatch = ipLine.match(/(\d{1,3}(?:\.\d{1,3}){3})/);
  const ip = ipMatch ? ipMatch[1] : "";
  const isVpn = /\(vpn\)/i.test(ipLine);
  const isPublic = /\(public\)/i.test(ipLine);
  const toMatch = connection.match(/^connected to\s+(.+?)(?:\s+\((?:checking|network)[^)]*\))?$/i);
  return {
    fields,
    login,
    loggedIn: /^logged in$/i.test(login),
    loginError: /^error/i.test(login) ? login : "",
    connection,
    connected: /^connected/i.test(connection),
    connecting: /^connecting/i.test(connection),
    connectedTo: toMatch ? toMatch[1].trim() : "",
    vpnIp: isVpn ? ip : "",
    publicIp: isPublic ? ip : "",
    internetAvailable: /^available$/i.test(fields.internet || ""),
    dataUsage: fields["data usage"] || "",
    firewall: fields.firewall || "",
  };
}

export function loginMessage(st) {
  const err = st && st.loginError ? ` (${st.loginError})` : "";
  return `Windscribe is not logged in${err}. Log in once with "windscribe-cli login <username> <password>" (or the Windscribe app) and try again.`;
}

/** `windscribe-cli locations` lines: "Region - City - Nickname", with optional markers. */
export function parseWindscribeLocations(text) {
  const list = [];
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const raw = rawLine.trim();
    if (!raw) continue;
    const pro = /\(pro\)/i.test(raw);
    const disabled = /\(disabled\)/i.test(raw);
    const clean = raw.replace(/\s*\((?:pro|disabled|\d+\s*gbps)\)/gi, "").trim();
    const parts = clean.split(/\s+-\s+/);
    if (parts.length < 2) continue;
    const nickname = parts[parts.length - 1].trim();
    // "Region - City - Nickname"; the "Best Location - <city>" pseudo entry has two parts.
    const city = (parts.length >= 3 ? parts[parts.length - 2] : parts[parts.length - 1]).trim();
    const region = parts[0].trim();
    if (!city) continue;
    list.push({ region, city, nickname, pro, disabled, raw });
  }
  return list;
}

/**
 * Pick a location the account can use (no (Pro), no (Disabled), not the "Best Location"
 * pseudo entry), off the city that is connected now, and avoid the ones already tried.
 */
export function pickWindscribeLocation(locations, { currentCity = "", excludeCities = [], random = Math.random } = {}) {
  const free = (locations || []).filter((l) => l && !l.pro && !l.disabled && !/^best location$/i.test(l.region));
  if (!free.length) return null;
  const skipped = new Set(excludeCities.map((c) => String(c).toLowerCase()));
  let pool = free.filter((l) => !skipped.has(l.city.toLowerCase()));
  if (!pool.length) pool = free;
  const other = pool.filter((l) => l.city.toLowerCase() !== String(currentCity || "").toLowerCase());
  if (other.length) pool = other;
  return pool[Math.floor(random() * pool.length) % pool.length];
}

function wsLabel(st) {
  return st && st.connectedTo ? `Windscribe ${st.connectedTo}` : "Windscribe";
}

function defaultLaunchApp() {
  if (process.platform !== "win32") return false;
  if (!exists(WINDSCRIBE_APP)) return false;
  try {
    const child = spawnHidden(WINDSCRIBE_APP, ["--autostart"], { env: envWithoutProxy(), detached: true });
    if (child && typeof child.unref === "function") child.unref();
    return true;
  } catch {
    return false;
  }
}

function defaultStopService(name) {
  if (process.platform !== "win32") return;
  runCapture("sc.exe", ["stop", name], { timeoutMs: 15000 });
}

export function createWindscribeChannel(overrides = {}) {
  const platform = overrides.platform || process.platform;
  const exeFn = overrides.exe || findWindscribe;
  const sleepFn = overrides.sleep || sleep;
  const randomFn = overrides.random || Math.random;
  const probeFn = overrides.exitIp || exitIp;
  const appRunning = overrides.appRunning || processRunning;
  const launchApp = overrides.launchApp || defaultLaunchApp;
  const hideWindows = overrides.hideWindows || hideProcessWindows;
  const quitApp = overrides.quitApp || ((name) => killProcess(name));
  const stopService = overrides.stopService || defaultStopService;
  const ensureService = overrides.ensureService || ((name) => ensureWindowsService(name));
  const appWaitMs = overrides.appWaitMs || 15000;

  let connectedByUs = false;

  async function cli(args, opts = {}) {
    if (overrides.run) return overrides.run(args, opts);
    const exe = exeFn();
    if (!exe) return { ok: false, code: -1, out: "", err: "windscribe-cli is not installed", timedOut: false };
    return runCapture(exe, args, { timeoutMs: opts.timeoutMs || 20000, env: envWithoutProxy() });
  }

  async function status() {
    const r = await cli(["status"], { timeoutMs: 10000 });
    return parseWindscribeStatus(`${r.out}\n${r.err}`);
  }

  // Get the service, the (hidden) app and the CLI ready to take orders.
  async function ensureReady() {
    if (!exeFn()) {
      return {
        ok: false,
        message:
          platform === "win32"
            ? "Windscribe is not installed on this PC."
            : "Windscribe is not installed: the Windscribe app and windscribe-cli are Windows only.",
      };
    }
    if (platform === "win32") {
      // Asking the CLI while the app is down would open the window itself, so make sure
      // the app is up first (and hidden) before the first CLI call.
      if (!appRunning(WINDSCRIBE_PROCESS)) {
        const svc = await ensureService(WINDSCRIBE_SERVICE);
        if (!svc.ok) {
          return { ok: false, message: `${svc.message || "The Windscribe service could not be started."} Start the Windscribe app once and try again.` };
        }
      }
      for (let attempt = 0; attempt < 2 && !appRunning(WINDSCRIBE_PROCESS); attempt++) {
        hideWindows("Windscribe", { timeoutMs: appWaitMs + 6000 });
        launchApp();
        const appDeadline = Date.now() + appWaitMs;
        while (Date.now() < appDeadline && !appRunning(WINDSCRIBE_PROCESS)) await sleepFn(600);
      }
      if (!appRunning(WINDSCRIBE_PROCESS)) {
        return { ok: false, message: "The Windscribe app did not start. Start it once and try again." };
      }
    }
    const deadline = Date.now() + 12000;
    let st = null;
    do {
      st = await status();
      if (st && st.login) return { ok: true, status: st };
      await sleepFn(600);
    } while (Date.now() < deadline);
    return { ok: false, message: "Windscribe is not answering. Open the Windscribe app once and try again." };
  }

  // The probe goes through the OS route (the TUN), so it reports what the internet sees.
  async function verify(ctx, tries = 4) {
    const eip = (ctx && ctx.exitIp) || probeFn;
    for (let i = 0; i < tries; i++) {
      let ip = null;
      try {
        ip = await eip({ kind: "direct" }, { timeoutMs: 10000 });
      } catch {
        ip = null;
      }
      if (ip) return ip;
      if (i < tries - 1) await sleepFn(1500);
    }
    return "";
  }

  async function waitConnected(ms = 60000) {
    const deadline = Date.now() + ms;
    let st = null;
    do {
      st = await status();
      if (st && st.connected) return st;
      await sleepFn(800);
    } while (Date.now() < deadline);
    return st;
  }

  async function disconnect() {
    await cli(["disconnect"], { timeoutMs: 25000 });
  }

  async function finish(ctx, st) {
    const ip = await verify(ctx, 4);
    if (!ip) {
      await disconnect();
      return { ok: false, message: "Windscribe connected, but the PC's traffic is not going through the VPN." };
    }
    connectedByUs = true;
    writeWholePcMarker("windscribe");
    return { ok: true, ip, message: wsLabel(st), channel: { kind: "direct" } };
  }

  function firstLine(r) {
    return `${(r && r.err) || ""}\n${(r && r.out) || ""}`.trim().split(/\r?\n/).filter(Boolean)[0] || "";
  }

  return {
    name: "windscribe",
    async available() {
      return platform === "win32" && Boolean(exeFn());
    },
    async connect(ctx) {
      const ready = await ensureReady();
      if (!ready.ok) return { ok: false, message: ready.message };
      const st = ready.status;
      if (!st.loggedIn) return { ok: false, message: loginMessage(st) };
      if (st.connected) {
        const ip = st.vpnIp ? await verify(ctx, 3) : "";
        if (ip) {
          connectedByUs = true;
          writeWholePcMarker("windscribe");
          return { ok: true, ip, message: wsLabel(st), channel: { kind: "direct" } };
        }
        await disconnect();
      } else if (st.connecting) {
        const after = await waitConnected();
        if (after && after.connected) return finish(ctx, after);
      }
      const res = await cli(["connect", "best"], { timeoutMs: 90000 });
      let after = await waitConnected();
      if (!after.connected) {
        // A leftover state can block the first connect: clear it and ask once more.
        await disconnect();
        await cli(["connect", "best"], { timeoutMs: 90000 });
        after = await waitConnected();
      }
      if (!after.connected) {
        const why = firstLine(res);
        return { ok: false, message: `Windscribe did not connect${why ? ` (${why})` : ""}.` };
      }
      return finish(ctx, after);
    },
    async rotate(ctx) {
      const ready = await ensureReady();
      if (!ready.ok) return { ok: false, message: ready.message };
      let st = ready.status;
      if (!st.loggedIn) return { ok: false, message: loginMessage(st) };
      const prevIp = (ctx && ctx.state && ctx.state.current && ctx.state.current.ip) || st.vpnIp || "";
      const list = parseWindscribeLocations((await cli(["locations"], { timeoutMs: 25000 })).out);
      const tried = [];
      for (let attempt = 0; attempt < 4; attempt++) {
        const loc = pickWindscribeLocation(list, {
          currentCity: st.connectedTo || "",
          excludeCities: tried,
          random: randomFn,
        });
        if (!loc) break;
        tried.push(loc.city);
        if (st.connected || st.connecting) {
          await disconnect();
          const now = await status();
          if (now && now.login) st = now;
        }
        await cli(["connect", loc.city], { timeoutMs: 90000 });
        let after = await waitConnected();
        if (!after.connected) {
          await disconnect();
          await cli(["connect", loc.city], { timeoutMs: 90000 });
          after = await waitConnected();
          if (!after.connected) {
            st = { ...after, connected: false, connecting: false, connectedTo: "" };
            continue;
          }
        }
        const ip = await verify(ctx, 4);
        if (!ip || (prevIp && ip === prevIp)) {
          await disconnect();
          st = { ...after, connected: false, connecting: false, connectedTo: "" };
          continue;
        }
        connectedByUs = true;
        writeWholePcMarker("windscribe");
        return { ok: true, ip, message: wsLabel(after), channel: { kind: "direct" } };
      }
      return { ok: false, message: "Windscribe could not move to a different location." };
    },
    async stop(ctx) {
      const marker = readWholePcMarker();
      const mode = ctx && ctx.state && ctx.state.current && ctx.state.current.mode;
      const ours = connectedByUs || (marker && marker.mode === "windscribe") || mode === "windscribe";
      if (!ours) return;
      connectedByUs = false;
      try {
        if (platform === "win32") {
          // The CLI would start the app just to ask it to disconnect; only talk to a
          // running app, then close the app and its service so nothing stays visible.
          if (appRunning(WINDSCRIBE_PROCESS)) await disconnect();
          quitApp(WINDSCRIBE_PROCESS);
          await sleepFn(300);
          stopService(WINDSCRIBE_SERVICE);
        } else {
          await disconnect();
        }
      } catch {
        /* ignore */
      }
      clearWholePcMarker("windscribe");
    },
  };
}

export default createWindscribeChannel();
