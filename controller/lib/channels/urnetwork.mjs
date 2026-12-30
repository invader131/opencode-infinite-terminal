// URnetwork mode: a hosted residential HTTP proxy created through the bringyour API.
// The free plan holds one proxy at a time, so rotation removes the current client and
// creates another.
import fs from "node:fs";
import path from "node:path";
import { dataDir } from "../state.mjs";
import { parseProxyUrl } from "../net.mjs";

const API_HOST = "api.bringyour.com";
const API_TIMEOUT_MS = 45000;

function accountPath() {
  return path.join(dataDir(), "urnetwork.json");
}

export function parseAccount(text) {
  try {
    const value = JSON.parse(text);
    const jwt = typeof value?.jwt === "string" ? value.jwt : "";
    if (!jwt) return null;
    return { jwt, seedphrase: typeof value.seedphrase === "string" ? value.seedphrase : "" };
  } catch {
    return null;
  }
}

export function readAccount() {
  try {
    return parseAccount(fs.readFileSync(accountPath(), "utf8"));
  } catch {
    return null;
  }
}

export function saveAccount(account) {
  const dir = dataDir();
  fs.mkdirSync(dir, { recursive: true });
  const p = accountPath();
  fs.writeFileSync(p, JSON.stringify({ jwt: account.jwt, seedphrase: account.seedphrase }), { encoding: "utf8", mode: 0o600 });
  return p;
}

export function channelFromProxyUrl(proxyUrl) {
  const parsed = parseProxyUrl(proxyUrl);
  if (!parsed) return null;
  return { kind: "http", host: parsed.host, port: parsed.port, user: parsed.user, pass: parsed.pass };
}

/** Put the auth token in the userinfo: http://<token>:x@host:port (no trailing slash). */
export function buildProxyUrl(rawUrl, token) {
  let raw = String(rawUrl || "").trim().replace(/\/+$/, "");
  let scheme = "http://";
  const m = raw.match(/^(https?):\/\//i);
  if (m) {
    scheme = m[0].toLowerCase();
    raw = raw.slice(m[0].length);
  }
  const at = raw.lastIndexOf("@");
  if (at !== -1) raw = raw.slice(at + 1);
  return `${scheme}${encodeURIComponent(token)}:x@${raw}`;
}

async function apiRequest(ctx, method, apiPath, jwt, body) {
  if (ctx.apiRequest) {
    return ctx.apiRequest({ method, path: apiPath, jwt, body });
  }
  const { httpsRequest } = await import("../net.mjs");
  const headers = { "Content-Type": "application/json" };
  if (jwt) headers.Authorization = `Bearer ${jwt}`;
  return httpsRequest(
    { kind: "direct" },
    API_HOST,
    apiPath,
    {
      method,
      headers,
      body: body === undefined ? null : JSON.stringify(body),
      timeoutMs: API_TIMEOUT_MS,
    },
  );
}

async function apiCall(ctx, method, apiPath, jwt, body) {
  let res;
  try {
    res = await apiRequest(ctx, method, apiPath, jwt, body);
  } catch {
    throw new Error("Could not reach URnetwork. This network may block it: pick another mode.");
  }
  let value;
  try {
    value = JSON.parse(res.text);
  } catch {
    throw new Error("URnetwork answered with something unexpected. Try again later or pick another mode.");
  }
  if (value && value.error) {
    const msg = typeof value.error.message === "string" && value.error.message ? value.error.message : "URnetwork refused the request.";
    // URnetwork started answering hosted proxy requests with a Pro-plan notice. Say what to do instead.
    if (/part of Pro\b|Get Pro at|ur\.io\/(pro|embed)/i.test(msg)) {
      throw new Error("URnetwork now needs a Pro plan for its hosted proxies (ur.io/pro). Pick Psiphon, WARP, Auto or a proxy list instead.");
    }
    throw new Error(msg);
  }
  return value || {};
}

async function ensureAccount(ctx) {
  const existing = ctx.readAccount ? ctx.readAccount() : readAccount();
  if (existing) return existing;
  const value = await apiCall(ctx, "POST", "/auth/network-create", null, { terms: true, product_updates: false });
  const jwt = typeof value?.network?.by_jwt === "string" ? value.network.by_jwt : "";
  if (!jwt) throw new Error("URnetwork: the API returned no credential.");
  const account = { jwt, seedphrase: typeof value.seedphrase === "string" ? value.seedphrase : "" };
  (ctx.saveAccount || saveAccount)(account);
  return account;
}

async function clients(ctx, account) {
  try {
    const value = await apiCall(ctx, "GET", "/network/proxies", account.jwt);
    const rows = Array.isArray(value.clients) ? value.clients : [];
    return rows.map((r) => r && r.client_id).filter((x) => typeof x === "string" && x);
  } catch {
    return [];
  }
}

async function removeClient(ctx, account, clientId) {
  if (!clientId) return;
  try {
    await apiCall(ctx, "POST", "/network/remove-client", account.jwt, { client_id: clientId });
  } catch { /* best effort */ }
}

async function createProxy(ctx, account) {
  const body = {
    description: "OpenCode Infinite",
    device_spec: "opencode",
    proxy_config: {
      initial_device_state: {
        location: { connect_location_id: { best_available: true } },
      },
    },
  };
  const value = await apiCall(ctx, "POST", "/network/auth-client", account.jwt, body);
  const result = value.proxy_config_result || {};
  const raw = typeof result.http_proxy_url === "string" ? result.http_proxy_url : "";
  const token = typeof result.auth_token === "string" ? result.auth_token : "";
  if (!raw || !token) throw new Error("URnetwork returned no proxy.");
  return { url: buildProxyUrl(raw, token), clientId: typeof value.client_id === "string" ? value.client_id : "" };
}

async function provision(ctx) {
  const account = await ensureAccount(ctx);
  const stale = new Set(await clients(ctx, account));
  if (ctx.state.urn.clientId) stale.add(ctx.state.urn.clientId);
  for (const id of stale) await removeClient(ctx, account, id);
  return createProxy(ctx, account);
}

async function connectUrn(ctx, reuse) {
  const eip = ctx.exitIp;
  const saved = ctx.state.urn;
  if (reuse && saved.proxy) {
    const ch = channelFromProxyUrl(saved.proxy);
    if (ch) {
      const ip = await eip(ch, { timeoutMs: 16000 });
      if (ip) return { ok: true, ip, message: "URnetwork already active", channel: ch };
    }
  }
  let created;
  try {
    created = await provision(ctx);
  } catch (e) {
    return { ok: false, message: e.message || "URnetwork refused the request." };
  }
  const ch = channelFromProxyUrl(created.url);
  if (!ch) {
    return { ok: false, message: "URnetwork returned a proxy address that could not be read." };
  }
  let ip = null;
  for (let i = 0; i < 6; i++) {
    ip = await eip(ch, { timeoutMs: 16000 });
    if (ip) break;
    await new Promise((r) => setTimeout(r, 1200));
  }
  if (!ip) {
    try {
      const account = (ctx.readAccount || readAccount)();
      if (account) await removeClient(ctx, account, created.clientId);
    } catch { /* ignore */ }
    ctx.state.urn.proxy = "";
    ctx.state.urn.clientId = "";
    ctx.save();
    return { ok: false, message: "URnetwork proxy did not answer." };
  }
  ctx.state.urn.proxy = created.url;
  ctx.state.urn.clientId = created.clientId;
  ctx.save();
  return { ok: true, ip, message: "URnetwork connected", channel: ch };
}

export default {
  name: "urnetwork",
  async available() {
    return true;
  },
  async connect(ctx, { reuse } = {}) {
    return connectUrn(ctx, reuse !== false);
  },
  async rotate(ctx) {
    return connectUrn(ctx, false);
  },
  // Leaving the mode keeps the account and the proxy: coming back is instant.
  async stop() {},
};
