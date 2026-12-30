// State, paths, settings defaults and validation for the OpenCode Infinite controller.
// Zero dependencies, Node >= 20 ESM.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const APP_NAME = "opencode-infinite-terminal";
export const STATE_VERSION = 1;

// Loopback ports owned by this tool. They avoid common Tor/Privoxy and Cloudflare WARP
// defaults (9050/8118/40000).
export const PORTS = {
  proxy: 41080,
  api: 41081,
  wireproxy: 41010,
  torSocks: 41050,
  torControl: 41051,
  psiphon: 41200,
};

export const MODES = [
  "none",
  "auto",
  "warp",
  "tor",
  "proxy",
  "socks5",
  "psiphon",
  "lantern",
  "urnetwork",
  "mullvad",
  "windscribe",
];

export const ATTEMPTS_MIN = 15;
export const ATTEMPTS_MAX = 50;
export const ATTEMPTS_DEFAULT = 15;

// A used (or burned) IP is remembered for 24 hours and then becomes reusable: every
// entry carries the time it was used and the time it expires, and expired entries are
// cleared automatically (on load, before a rotation, on status and on the health tick).
export const USED_TTL_MS = 24 * 60 * 60 * 1000;

export function dataDir(env = process.env, platform = process.platform) {
  const fromEnv = env.OPENCODE_INFINITE_HOME;
  if (fromEnv && fromEnv.trim()) return path.resolve(fromEnv);
  if (platform === "win32") {
    const base = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(base, APP_NAME);
  }
  // XDG base directory spec: $XDG_DATA_HOME only when it is an absolute path.
  const xdg = env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : path.join(os.homedir(), ".local", "share");
  return path.join(xdg, APP_NAME);
}

export function defaultSettings() {
  return {
    mode: "psiphon",
    autoRotate: true,
    attempts: ATTEMPTS_DEFAULT,
    fast: false,
    rotateForever: true,
    goalRecovery: false,
    verbose: false,
    advanced: false,
    warpEngine: "auto",
    country: "",
    resumeMessage: "continue",
    proxies: "",
    proxiesUrl: "",
    socks: "",
    autoIncludePublicProxies: false,
  };
}

export function defaultState() {
  return {
    version: STATE_VERSION,
    settings: defaultSettings(),
    current: null, // {mode, ip, channel, since, ms, message}
    usedIps: [], // {ip, at, expiresAt}: reusable 24 h after it was used
    burned: [], // {ip, at, expiresAt}: answered "free usage limit"
    history: [], // last 10 {at, from, to, mode, ms, reason, ok}
    streak: { count: 0, lastAt: 0, pausedUntil: 0 },
    urn: { proxy: "", clientId: "" },
    lastVpn: {},
    // Built-in WARP memory: cursor = where the next rotation starts in the endpoint
    // list, endpoint = last one that worked, spent = endpoint -> time it handed back an
    // exit IP this run had already used (deprioritised for a while), regBlockedUntil =
    // Cloudflare answered HTTP 429 to new registrations (stop asking until then).
    warp: { cursor: 0, endpoint: "", spent: {}, regBlockedUntil: 0 },
    lastError: "",
  };
}

// Used/burned IP records are {ip, at, expiresAt}. Older state files (and a few callers)
// hold plain IP strings; those read as never-expiring, which keeps old data safe.
export function usedEntry(ip, now = Date.now(), ttlMs = USED_TTL_MS) {
  const s = String(ip || "").trim();
  if (!s) return null;
  const t = Number.isFinite(now) ? now : Date.now();
  return { ip: s, at: t, expiresAt: t + ttlMs };
}

export function usedIpOf(entry) {
  if (typeof entry === "string") return entry.trim();
  return entry && typeof entry === "object" ? String(entry.ip || "").trim() : "";
}

export function usedExpiresAt(entry) {
  if (typeof entry === "string") return Infinity;
  const e = entry && typeof entry === "object" ? entry : {};
  if (Number.isFinite(e.expiresAt)) return e.expiresAt;
  if (Number.isFinite(e.at)) return e.at + USED_TTL_MS;
  return Infinity;
}

export function usedExpired(entry, now = Date.now()) {
  return now >= usedExpiresAt(entry);
}

// Drops the entries whose 24 h window has passed. Returns {list, changed}.
export function pruneUsedList(list, now = Date.now()) {
  const src = Array.isArray(list) ? list : [];
  const kept = src.filter((e) => !usedExpired(e, now));
  return { list: kept, changed: kept.length !== src.length };
}

// The IP strings still off limits at `now` (channels compare addresses with this).
export function usedIpsNow(list, now = Date.now()) {
  const out = [];
  for (const e of Array.isArray(list) ? list : []) {
    if (usedExpired(e, now)) continue;
    const ip = usedIpOf(e);
    if (ip) out.push(ip);
  }
  return out;
}

// Records `ip` as used at `now`, replacing an older record for the same address so its
// 24 h window restarts from the latest use.
export function markUsedIp(list, ip, now = Date.now()) {
  const entry = usedEntry(ip, now);
  if (!entry) return false;
  const key = entry.ip.toLowerCase();
  for (let i = list.length - 1; i >= 0; i--) {
    if (usedIpOf(list[i]).toLowerCase() === key) list.splice(i, 1);
  }
  list.push(entry);
  return true;
}

function normalizeUsedList(list, now) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    let e = null;
    if (typeof raw === "string") {
      // Legacy state files stored bare addresses with no date: their 24 h starts now.
      e = usedEntry(raw, now);
    } else if (raw && typeof raw === "object") {
      const ip = String(raw.ip || "").trim();
      if (!ip) continue;
      const at = Number.isFinite(raw.at) ? raw.at : now;
      const expiresAt = Number.isFinite(raw.expiresAt) ? raw.expiresAt : at + USED_TTL_MS;
      e = { ip, at, expiresAt };
    }
    if (e && !usedExpired(e, now)) out.push(e);
  }
  return out;
}

// The gateway's free-model allowance is counted per IP: IPv4 by the full address, IPv6 by its
// /64 prefix (first four groups). `usedIps` keeps full addresses for the UI; a `burned` address
// also burns its /64, because that whole quota window is spent until the daily reset.
export function exitKey(ip) {
  const s = String(ip || "").trim().toLowerCase();
  if (!s) return "";
  if (!s.includes(":")) return `v4:${s}`;
  const dbl = s.indexOf("::");
  const left = (dbl === -1 ? s : s.slice(0, dbl)).split(":").filter(Boolean);
  const right = dbl === -1 ? [] : s.slice(dbl + 2).split(":").filter(Boolean);
  const groups = [...left];
  const missing = 8 - left.length - right.length;
  for (let i = 0; i < missing; i++) groups.push("0");
  groups.push(...right);
  return "v6:" + groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":");
}

export function statePath() {
  return path.join(dataDir(), "state.json");
}

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

export function normalizeState(raw) {
  const base = defaultState();
  if (!raw || typeof raw !== "object") return base;
  const out = { ...base, ...raw };
  out.settings = { ...base.settings, ...(raw.settings || {}) };
  out.streak = { ...base.streak, ...(raw.streak || {}) };
  out.urn = { ...base.urn, ...(raw.urn || {}) };
  out.lastVpn = { ...base.lastVpn, ...(raw.lastVpn || {}) };
  for (const k of ["current"]) {
    if (raw[k] === undefined) out[k] = base[k];
  }
  // Copy the arrays: the engine mutates them in place, and they must not alias `raw`.
  // Used/burned lists are dated records; expired ones are dropped here as well.
  const loadNow = Date.now();
  out.usedIps = normalizeUsedList(raw.usedIps, loadNow);
  out.burned = normalizeUsedList(raw.burned, loadNow);
  out.history = Array.isArray(out.history) ? [...out.history] : [];
  const warp = raw.warp && typeof raw.warp === "object" && !Array.isArray(raw.warp) ? raw.warp : {};
  const spent = warp.spent && typeof warp.spent === "object" && !Array.isArray(warp.spent) ? warp.spent : {};
  out.warp = {
    cursor: Number.isInteger(warp.cursor) && warp.cursor >= 0 ? warp.cursor : 0,
    endpoint: typeof warp.endpoint === "string" ? warp.endpoint : "",
    spent: { ...spent },
    regBlockedUntil: Number.isFinite(warp.regBlockedUntil) ? warp.regBlockedUntil : 0,
  };
  return out;
}

export function emptyWarpMemory() {
  return { cursor: 0, endpoint: "", spent: {}, regBlockedUntil: 0 };
}

export function loadState() {
  const p = statePath();
  // Fall back to the last good copy before giving up: resetting to defaults on a
  // half-written file would lose settings, the mode and every used/burned IP.
  for (const file of [p, `${p}.bak`]) {
    try {
      const text = fs.readFileSync(file, "utf8");
      return normalizeState(JSON.parse(text));
    } catch { /* try next */ }
  }
  return defaultState();
}

export function saveState(state) {
  const dir = dataDir();
  fs.mkdirSync(dir, { recursive: true });
  const p = statePath();
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
  try {
    fs.renameSync(tmp, p);
    return;
  } catch {
    // Windows can fail a rename over an open handle; fall back to overwrite.
  }
  try {
    // Keep the previous state as a backup before overwriting: a crash in the copy
    // below would otherwise leave invalid JSON in the live file.
    if (fs.existsSync(p)) fs.copyFileSync(p, `${p}.bak`);
    fs.copyFileSync(tmp, p);
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

const BOOL_KEYS = [
  "autoRotate",
  "fast",
  "rotateForever",
  "goalRecovery",
  "verbose",
  "advanced",
  "autoIncludePublicProxies",
];
const STRING_KEYS = ["country", "resumeMessage", "proxies", "proxiesUrl", "socks"];
const VALID_WARP_ENGINES = new Set(["auto", "builtin", "client"]);

export function validateSettings(patch, current = defaultSettings()) {
  const errors = [];
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return { ok: false, errors: ["Settings must be an object."] };
  }
  const next = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (!(key in defaultSettings())) {
      errors.push(`Unknown setting: ${key}`);
      continue;
    }
    if (key === "mode") {
      if (typeof value !== "string" || !MODES.includes(value)) {
        errors.push(`Unknown mode: ${String(value)}`);
      } else {
        next.mode = value;
      }
      continue;
    }
    if (BOOL_KEYS.includes(key)) {
      if (typeof value !== "boolean") errors.push(`${key} must be true or false.`);
      else next[key] = value;
      continue;
    }
    if (key === "attempts") {
      if (!Number.isInteger(value) || value < ATTEMPTS_MIN || value > ATTEMPTS_MAX) {
        errors.push(`attempts must be a whole number from ${ATTEMPTS_MIN} to ${ATTEMPTS_MAX}.`);
      } else next.attempts = value;
      continue;
    }
    if (key === "warpEngine") {
      if (!VALID_WARP_ENGINES.has(value)) errors.push("warpEngine must be auto, builtin or client.");
      else next.warpEngine = value;
      continue;
    }
    if (STRING_KEYS.includes(key)) {
      if (typeof value !== "string") errors.push(`${key} must be text.`);
      else next[key] = value.trim();
    }
  }
  if (next.country) {
    const c = next.country.toUpperCase();
    if (!/^[A-Z]{2}$/.test(c)) errors.push("country must be a two-letter code, or empty.");
    else next.country = c;
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, settings: next };
}

export function resetSettings(current) {
  const d = defaultSettings();
  // Reset keeps the selected connection mode; it resets the rotation behaviour.
  return { ...d, mode: current && MODES.includes(current.mode) ? current.mode : d.mode };
}

export { clone };
