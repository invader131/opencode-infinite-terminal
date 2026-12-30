// Proxy list and SOCKS5 list modes. Candidates come from the settings; when the proxy
// list is empty the free public lists are fetched.
import { parseProxyUrl, parseProxyList } from "../net.mjs";
import { exitKey, usedIpsNow } from "../state.mjs";

export const FREE_LIST_URLS = [
  "https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=http&proxy_format=protocolipport&format=text",
  "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt",
  "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt",
  "https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/https/data.txt",
  "https://raw.githubusercontent.com/vakhov/fresh-proxy-list/master/https.txt",
];

const cursor = { proxy: 0, socks5: 0 };
const cache = { proxy: null, socks5: null, at: 0, source: "" };
const CACHE_MS = 10 * 60 * 1000;

export function resetPoolState() {
  cursor.proxy = 0;
  cursor.socks5 = 0;
  cache.proxy = null;
  cache.socks5 = null;
  cache.at = 0;
}

async function fetchText(ctx, url) {
  if (ctx.fetchText) return ctx.fetchText(url);
  const { httpsRequest } = await import("../net.mjs");
  const u = new URL(url);
  const res = await httpsRequest({ kind: "direct" }, u.hostname, u.pathname + u.search, { timeoutMs: 12000 });
  if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
  return res.text;
}

export async function candidates(ctx, mode) {
  const s = ctx.state.settings;
  if (mode === "socks5") {
    const list = parseProxyList(s.socks, "socks5").map((p) => ({ ...p, scheme: "socks5" }));
    return list;
  }
  const own = parseProxyList(s.proxies, "http");
  if (own.length) return own;
  if (cache.proxy && Date.now() - cache.at < CACHE_MS) return cache.proxy;
  const urls = s.proxiesUrl ? [s.proxiesUrl, ...FREE_LIST_URLS] : FREE_LIST_URLS;
  for (const url of urls) {
    try {
      const text = await fetchText(ctx, url);
      const list = parseProxyList(text, "http");
      if (list.length) {
        cache.proxy = list;
        cache.at = Date.now();
        cache.source = url;
        return list;
      }
    } catch { /* try next source */ }
  }
  return [];
}

function toChannel(entry, mode) {
  const kind = mode === "socks5" || entry.scheme === "socks5" ? "socks5" : "http";
  return { kind, host: entry.host, port: entry.port, user: entry.user || "", pass: entry.pass || "" };
}

async function pickWorking(ctx, mode) {
  const eip = ctx.exitIp;
  const list = await candidates(ctx, mode);
  const label = mode === "socks5" ? "SOCKS5" : "Proxy";
  if (!list.length) {
    return { ok: false, message: mode === "socks5" ? "Add SOCKS5 servers in Settings first." : "Could not load any proxy: check the list or the internet connection." };
  }
  const start = cursor[mode] % list.length;
  // Same rules as the engine: exact match on used IPs, /64 match on burned IPs, and the
  // channel currently in use is never handed back. A duplicate the engine would reject
  // would otherwise loop the rotation.
  const nowMs = Date.now();
  const usedFull = new Set(usedIpsNow(ctx.state.usedIps, nowMs).map((ip) => ip.toLowerCase()));
  const usedBurned = new Set(usedIpsNow(ctx.state.burned, nowMs).map((ip) => exitKey(ip)).filter(Boolean));
  const cur = ctx.state.current && ctx.state.current.mode === mode ? ctx.state.current.channel : null;
  let sawIp = false;
  for (let step = 0; step < list.length; step++) {
    const idx = (start + step) % list.length;
    const entry = list[idx];
    const ch = toChannel(entry, mode);
    const ip = await eip(ch, { timeoutMs: 8000 });
    if (!ip) continue;
    sawIp = true;
    const full = String(ip).trim().toLowerCase();
    const sameServer = Boolean(cur && cur.host === ch.host && Number(cur.port) === Number(ch.port));
    const isDup = usedFull.has(full) || usedBurned.has(exitKey(full)) || sameServer;
    if (isDup) continue;
    cursor[mode] = idx + 1;
    return { ok: true, ip, message: `${label} ${entry.host}:${entry.port}`, channel: ch };
  }
  if (sawIp) {
    return { ok: false, exhausted: true, message: `All ${list.length} ${label} servers were already used.` };
  }
  return { ok: false, message: `No ${label} server in the list answered.` };
}

export default {
  name: "pool",
  async available() {
    return true;
  },
  async connect(ctx) {
    return pickWorking(ctx, "proxy");
  },
  async rotate(ctx) {
    return pickWorking(ctx, "proxy");
  },
  async stop() {},
};

export const socks5Channel = {
  name: "socks5",
  async available() {
    return true;
  },
  async connect(ctx) {
    return pickWorking(ctx, "socks5");
  },
  async rotate(ctx) {
    return pickWorking(ctx, "socks5");
  },
  async stop() {},
};

export { parseProxyUrl };
