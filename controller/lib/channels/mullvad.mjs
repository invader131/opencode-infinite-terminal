// Mullvad, driven headless through its own CLI (mullvad.exe) and daemon (MullvadVPN).
// Mullvad only connects as a system TUN, so while this mode is on the whole PC goes
// through the VPN. That is allowed for Mullvad and Windscribe only: the user asked for
// them to tunnel the whole PC when chosen, and for the tunnel to go away with OpenCode.
// No Mullvad window is opened; only the daemon service and its CLI are used.
import fs from "node:fs";
import { ensureWindowsService, envWithoutProxy, runCapture, sleep, which } from "../proc.mjs";
import { exitIp } from "../net.mjs";
import { clearWholePcMarker, readWholePcMarker, writeWholePcMarker } from "./wholepc.mjs";

export const MULLVAD_EXE = "C:\\Program Files\\Mullvad VPN\\resources\\mullvad.exe";
export const MULLVAD_SERVICE = "MullvadVPN";
export const NOT_LOGGED_IN_MESSAGE =
  "Mullvad is not logged in on this PC. Log in once (mullvad account login <account number>, or the Mullvad app) and try again.";
export const DAEMON_DOWN_MESSAGE =
  "The Mullvad service (MullvadVPN) is not running and could not be started. Start it once (sc start MullvadVPN) and try again.";

function exists(p) {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

export function findMullvad() {
  if (process.platform === "win32" && exists(MULLVAD_EXE)) return MULLVAD_EXE;
  return which("mullvad") || "";
}

/** Parse `mullvad status -j` (or the one-line plain `mullvad status`) into a small record. */
export function parseMullvadStatus(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;
  const at = raw.indexOf("{");
  if (at !== -1) {
    try {
      const j = JSON.parse(raw.slice(at));
      if (j && typeof j === "object" && typeof j.state === "string") {
        const loc = (j.details && j.details.location) || {};
        return {
          state: j.state.toLowerCase(),
          ip: typeof loc.ipv4 === "string" ? loc.ipv4 : "",
          exitIp: Boolean(loc.mullvad_exit_ip),
          hostname: typeof loc.hostname === "string" ? loc.hostname : "",
          city: typeof loc.city === "string" ? loc.city : "",
          country: typeof loc.country === "string" ? loc.country : "",
        };
      }
    } catch {
      /* not JSON, fall through to the plain text form */
    }
  }
  const first = raw.split(/\r?\n/)[0].trim().toLowerCase();
  const base = { ip: "", exitIp: false, hostname: "", city: "", country: "" };
  for (const state of ["disconnected", "disconnecting", "connecting", "connected"]) {
    if (first.startsWith(state)) return { ...base, state, exitIp: state === "connected" };
  }
  return null;
}

/** Hostnames of the WireGuard relays in `mullvad relay list`, with country and city names. */
export function parseMullvadRelays(text) {
  const relays = [];
  let country = "";
  let city = "";
  for (const line of String(text || "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (!/^\s/.test(line)) {
      const c = line.match(/^(.+?)\s+\([a-z]{2}\)\s*$/);
      if (c) country = c[1].trim();
      continue;
    }
    const cityM = line.match(/^\t([^\t].*?)\s+\([a-z]{3}\)\s+@/);
    if (cityM) {
      city = cityM[1].trim();
      continue;
    }
    const h = line.match(/^\s+([a-z]{2}-[a-z]{3}-wg-\d+)\b/);
    if (h) relays.push({ hostname: h[1], country, city });
  }
  return relays;
}

/**
 * Pick a WireGuard relay at random. `country` (two letters from Settings) keeps the pick
 * inside that country when it has relays; excludeHostname moves the pick off the relay
 * that is connected now so a rotation really changes the exit.
 */
export function pickMullvadRelay(relays, { country = "", excludeHostname = "", random = Math.random } = {}) {
  if (!Array.isArray(relays) || !relays.length) return null;
  let pool = relays.filter((r) => r && r.hostname);
  if (!pool.length) return null;
  const cc = String(country || "").trim().toLowerCase();
  if (/^[a-z]{2}$/.test(cc)) {
    const inCountry = pool.filter((r) => r.hostname.startsWith(`${cc}-`));
    if (inCountry.length) pool = inCountry;
  }
  const other = pool.filter((r) => r.hostname !== excludeHostname);
  if (other.length) pool = other;
  else if (pool.every((r) => r.hostname === excludeHostname)) return null;
  const i = Math.floor(random() * pool.length) % pool.length;
  return pool[i];
}

function stateLabel(st) {
  if (!st) return "no answer from the Mullvad daemon";
  return st.state || "unknown state";
}

export function createMullvadChannel(overrides = {}) {
  const platform = overrides.platform || process.platform;
  const exeFn = overrides.exe || findMullvad;
  const sleepFn = overrides.sleep || sleep;
  const randomFn = overrides.random || Math.random;
  const serviceFn = overrides.ensureService || ((name) => ensureWindowsService(name));
  const probeFn = overrides.exitIp || exitIp;
  const daemonWaitMs = overrides.daemonWaitMs || 8000;
  const connectWaitMs = overrides.connectWaitMs || 30000;
  let connectedByUs = false;

  async function cli(args, opts = {}) {
    if (overrides.run) return overrides.run(args, opts);
    const exe = exeFn();
    if (!exe) return { ok: false, code: -1, out: "", err: "mullvad is not installed", timedOut: false };
    return runCapture(exe, args, { timeoutMs: opts.timeoutMs || 15000, env: envWithoutProxy() });
  }

  async function daemonStatus() {
    const r = await cli(["status", "-j"], { timeoutMs: 8000 });
    return parseMullvadStatus(`${r.out}\n${r.err}`);
  }

  async function ensureDaemon() {
    let st = await daemonStatus();
    if (st) return { ok: true, status: st };
    if (platform === "win32") {
      const svc = await serviceFn(MULLVAD_SERVICE);
      if (!svc.ok) return { ok: false, message: svc.message || DAEMON_DOWN_MESSAGE };
    } else {
      const r = runCapture("systemctl", ["start", "mullvad-daemon"], { timeoutMs: 15000 });
      if (!r.ok && !/already|running/i.test(`${r.out}${r.err}`)) {
        return { ok: false, message: "The Mullvad daemon is not running. Start it with: sudo systemctl start mullvad-daemon" };
      }
    }
    const deadline = Date.now() + daemonWaitMs;
    do {
      await sleepFn(400);
      st = await daemonStatus();
      if (st) return { ok: true, status: st };
    } while (Date.now() < deadline);
    return { ok: false, message: DAEMON_DOWN_MESSAGE };
  }

  async function loggedIn() {
    const r = await cli(["account", "get"], { timeoutMs: 10000 });
    const text = `${r.out}\n${r.err}`;
    if (/not logged in/i.test(text) || !r.ok) return { ok: false, message: NOT_LOGGED_IN_MESSAGE };
    return { ok: true };
  }

  // The probe goes through the OS route (the TUN), so it reports what the internet sees.
  async function probe(ctx, tries = 3) {
    const eip = (ctx && ctx.exitIp) || probeFn;
    for (let i = 0; i < tries; i++) {
      let ip = null;
      try {
        ip = await eip({ kind: "direct" }, { timeoutMs: 10000 });
      } catch {
        ip = null;
      }
      if (ip) return ip;
      if (i < tries - 1) await sleepFn(1200);
    }
    return "";
  }

  async function relayList() {
    let r = await cli(["relay", "list"], { timeoutMs: 20000 });
    let relays = parseMullvadRelays(r.out);
    if (!relays.length) {
      await cli(["relay", "update"], { timeoutMs: 30000 });
      r = await cli(["relay", "list"], { timeoutMs: 20000 });
      relays = parseMullvadRelays(r.out);
    }
    return relays;
  }

  async function labelFor(st) {
    const place = [st && st.city, st && st.country].filter(Boolean).join(", ");
    return place ? `Mullvad ${place}` : "Mullvad";
  }

  async function disconnect() {
    await cli(["disconnect"], { timeoutMs: 20000 });
  }

  async function selectAndConnect(ctx, { excludeHostname = "", prevIp = "" } = {}) {
    const settings = (ctx && ctx.state && ctx.state.settings) || {};
    const relays = await relayList();
    const picked = pickMullvadRelay(relays, {
      country: settings.country || "",
      excludeHostname,
      random: randomFn,
    });
    if (!picked) {
      return { ok: false, message: "Mullvad has no relay to use (the relay list is empty). Run 'mullvad relay update' and try again." };
    }
    const set = await cli(["relay", "set", "location", picked.hostname], { timeoutMs: 10000 });
    if (!set.ok) {
      const first = `${set.err}\n${set.out}`.trim().split(/\r?\n/)[0] || "error";
      return { ok: false, message: `Mullvad refused relay ${picked.hostname}: ${first}` };
    }
    // Drop an existing tunnel first so the next connect really uses the new relay.
    await disconnect();
    const conn = await cli(["connect", "--wait"], { timeoutMs: 45000 });
    let st = null;
    const deadline = Date.now() + connectWaitMs;
    do {
      st = await daemonStatus();
      if (st && st.state === "connected") break;
      await sleepFn(700);
    } while (Date.now() < deadline);
    if (!st || st.state !== "connected") {
      const extra = conn.ok ? "" : ` (${`${conn.err}\n${conn.out}`.trim().split(/\r?\n/)[0] || "connect failed"})`;
      return { ok: false, message: `Mullvad did not connect: ${stateLabel(st)}${extra}.` };
    }
    const ip = await probe(ctx, 4);
    if (!ip) {
      await disconnect();
      return { ok: false, message: "Mullvad says connected, but the PC's traffic is not going through the tunnel." };
    }
    if (prevIp && ip === prevIp) {
      return { ok: false, sameIp: true, ip, message: `Mullvad gave the same exit IP again (${ip}).` };
    }
    connectedByUs = true;
    writeWholePcMarker("mullvad");
    return { ok: true, ip, message: await labelFor(st), channel: { kind: "direct" } };
  }

  return {
    name: "mullvad",
    async available() {
      return Boolean(exeFn());
    },
    async connect(ctx) {
      if (!exeFn()) return { ok: false, message: "Mullvad is not installed on this PC." };
      const daemon = await ensureDaemon();
      if (!daemon.ok) return { ok: false, message: daemon.message };
      const acc = await loggedIn();
      if (!acc.ok) return { ok: false, message: acc.message };
      const cur = daemon.status;
      if (cur.state === "connected" && cur.exitIp) {
        const ip = await probe(ctx, 3);
        if (ip) {
          connectedByUs = true;
          writeWholePcMarker("mullvad");
          return { ok: true, ip, message: await labelFor(cur), channel: { kind: "direct" } };
        }
      }
      return selectAndConnect(ctx, { excludeHostname: cur.hostname || "" });
    },
    async rotate(ctx) {
      if (!exeFn()) return { ok: false, message: "Mullvad is not installed on this PC." };
      const daemon = await ensureDaemon();
      if (!daemon.ok) return { ok: false, message: daemon.message };
      const acc = await loggedIn();
      if (!acc.ok) return { ok: false, message: acc.message };
      const prevIp = (ctx && ctx.state && ctx.state.current && ctx.state.current.ip) || "";
      const cur = daemon.status || {};
      return selectAndConnect(ctx, { excludeHostname: cur.hostname || "", prevIp });
    },
    async stop(ctx) {
      const marker = readWholePcMarker();
      const mode = ctx && ctx.state && ctx.state.current && ctx.state.current.mode;
      const ours = connectedByUs || (marker && marker.mode === "mullvad") || mode === "mullvad";
      if (!ours) return;
      connectedByUs = false;
      try {
        const st = await daemonStatus();
        if (st && st.state !== "disconnected") await disconnect();
      } catch {
        /* ignore */
      }
      clearWholePcMarker("mullvad");
    },
  };
}

export default createMullvadChannel();
