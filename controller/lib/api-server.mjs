// Token-protected control API on 127.0.0.1:41081 for the TUI plugin and CLI commands.
import http from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { MODES } from "./state.mjs";
import { MODE_INFO, getChannel } from "./channels/index.mjs";

const MAX_BODY = 1024 * 1024;
const BODY_TIMEOUT_MS = 10000;

function tokenMatches(supplied, expected) {
  if (typeof supplied !== "string" || typeof expected !== "string" || !expected) return false;
  // Compare fixed-length digests so the early length check cannot reveal the token length.
  const a = createHash("sha256").update(supplied, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

function sendJson(res, status, obj) {
  const text = JSON.stringify(obj);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    const chunks = [];
    const finish = (err, text) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(text);
    };
    // A client that opens a request and never finishes its body must not hold the
    // handler (and, for /rotate, the rotation) open indefinitely.
    const timer = setTimeout(() => {
      finish(new Error("Request body timed out."));
      try { req.destroy(); } catch { /* ignore */ }
    }, BODY_TIMEOUT_MS);
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        finish(new Error("Request body too large."));
        try { req.destroy(); } catch { /* ignore */ }
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => finish(null, Buffer.concat(chunks).toString("utf8")));
    req.on("error", (e) => finish(e));
    req.on("aborted", () => finish(new Error("Request aborted.")));
  });
}

async function readJson(req) {
  const text = await readBody(req);
  if (!text.trim()) return {};
  try {
    const value = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch { /* fallthrough */ }
  throw new Error("Body must be a JSON object.");
}

export function createApiServer({ engine, token, version = "0.1.0", pid = process.pid, startedAt = Date.now(), onShutdown = () => {}, clients = new Set(), onClientsChanged = () => {}, log = () => {} }) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      const path = url.pathname;
      const method = req.method || "GET";

      if (path === "/health" && method === "GET") {
        return sendJson(res, 200, { ok: true, version, pid, startedAt, name: "opencode-infinite-terminal" });
      }

      const auth = req.headers.authorization || "";
      const supplied = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      if (!tokenMatches(supplied, token)) {
        return sendJson(res, 401, { ok: false, error: "Unauthorized. Use the token from api-token." });
      }

      if (path === "/status" && method === "GET") {
        return sendJson(res, 200, { ok: true, ...engine.status(), version });
      }

      if (path === "/rotate" && method === "POST") {
        const body = await readJson(req);
        const reason = typeof body.reason === "string" && body.reason ? body.reason : "manual";
        const fast = typeof body.fast === "boolean" ? body.fast : undefined;
        const result = await engine.rotate({ reason, fast });
        return sendJson(res, 200, { ...result, status: engine.status() });
      }

      if (path === "/mode" && method === "POST") {
        const body = await readJson(req);
        if (typeof body.mode !== "string" || !MODES.includes(body.mode)) {
          return sendJson(res, 400, { ok: false, error: `Unknown mode: ${String(body.mode)}` });
        }
        const result = await engine.connectMode(body.mode);
        return sendJson(res, 200, { ...result, status: engine.status() });
      }

      if (path === "/settings" && method === "GET") {
        return sendJson(res, 200, { ok: true, settings: engine.status().settings });
      }

      if (path === "/settings" && (method === "PUT" || method === "POST")) {
        const body = await readJson(req);
        const result = engine.setSettings(body);
        if (!result.ok) return sendJson(res, 400, { ok: false, errors: result.errors, error: result.errors.join(" ") });
        let modeResult = null;
        if (result.modeChanged) modeResult = await engine.connectMode(result.nextMode);
        return sendJson(res, 200, { ok: true, settings: engine.status().settings, modeChanged: result.modeChanged, modeResult, status: engine.status() });
      }

      if (path === "/settings/reset" && method === "POST") {
        const result = engine.resetConnectionSettings();
        return sendJson(res, 200, { ...result, status: engine.status() });
      }

      if (path === "/used-ips/clear" && method === "POST") {
        const state = engine.ctx.state;
        state.usedIps = [];
        state.burned = [];
        // Endpoints are only set aside because they handed out a used IP; forgetting the
        // used IPs forgets that too, so a known good endpoint can be tried right away.
        if (state.warp && typeof state.warp === "object") state.warp.spent = {};
        engine.ctx.save();
        return sendJson(res, 200, { ok: true, status: engine.status() });
      }

      if (path === "/diagnostics" && (method === "GET" || method === "POST")) {
        return sendJson(res, 200, { ok: true, text: engine.diagnostics(), status: engine.status() });
      }

      if (path === "/modes" && method === "GET") {
        const out = [];
        for (const m of MODE_INFO) {
          let available = false;
          try {
            const ch = getChannel(m.id);
            available = ch && typeof ch.available === "function" ? Boolean(await ch.available(engine.ctx)) : false;
          } catch {
            available = false;
          }
          out.push({ ...m, available });
        }
        return sendJson(res, 200, { ok: true, modes: out, current: engine.status().mode });
      }

      if (path === "/clients/register" && method === "POST") {
        const body = await readJson(req);
        const clientPid = Number(body.pid);
        if (!Number.isInteger(clientPid) || clientPid <= 0) {
          return sendJson(res, 400, { ok: false, error: "pid must be a positive integer." });
        }
        clients.add(clientPid);
        onClientsChanged();
        return sendJson(res, 200, { ok: true, clients: [...clients] });
      }

      if (path === "/clients/unregister" && method === "POST") {
        const body = await readJson(req);
        const clientPid = Number(body.pid);
        if (!Number.isInteger(clientPid) || clientPid <= 0) {
          return sendJson(res, 400, { ok: false, error: "pid must be a positive integer." });
        }
        clients.delete(clientPid);
        onClientsChanged();
        return sendJson(res, 200, { ok: true, clients: [...clients] });
      }

      if (path === "/clients" && method === "GET") {
        return sendJson(res, 200, { ok: true, clients: [...clients] });
      }

      if (path === "/shutdown" && method === "POST") {
        sendJson(res, 200, { ok: true });
        setTimeout(() => {
          try {
            onShutdown();
          } catch (e) {
            log(`shutdown handler failed: ${e.message}`);
          }
        }, 50);
        return;
      }

      return sendJson(res, 404, { ok: false, error: "Not found." });
    } catch (e) {
      log(`api error: ${e.message}`);
      try {
        if (!res.headersSent) sendJson(res, 400, { ok: false, error: e.message || "Bad request." });
        else res.end();
      } catch { /* ignore */ }
    }
  });
  return server;
}
