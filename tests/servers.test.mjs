import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { createProxyServer } from "../controller/lib/proxy-server.mjs";
import { createApiServer } from "../controller/lib/api-server.mjs";
import { createEngine } from "../controller/lib/engine.mjs";
import { defaultState } from "../controller/lib/state.mjs";

function fakeEngine(impl = {}) {
  let channel = impl.channel === undefined ? { kind: "direct" } : impl.channel;
  return {
    isRotating: impl.isRotating || (() => false),
    waitForRotation: impl.waitForRotation || (async () => {}),
    waitForInit: async () => {},
    getProxyChannel: () => channel,
    setChannel: (c) => { channel = c; },
  };
}

async function targetServer() {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ url: req.url, host: req.headers.host, method: req.method, body }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, port: server.address().port };
}

test("forward proxy: plain HTTP and CONNECT through the direct channel", async () => {
  const target = await targetServer();
  const engine = fakeEngine();
  const proxy = createProxyServer(engine);
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const proxyPort = proxy.address().port;

  const plain = await new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: proxyPort, method: "POST", path: `http://127.0.0.1:${target.port}/hello?x=1`, headers: { "content-type": "text/plain" } },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(data) }));
      },
    );
    req.on("error", reject);
    req.end("ping-body");
  });
  assert.equal(plain.status, 200);
  assert.equal(plain.json.url, "/hello?x=1");
  assert.equal(plain.json.method, "POST");
  assert.equal(plain.json.body, "ping-body");
  assert.equal(plain.json.host, `127.0.0.1:${target.port}`);

  const connectResult = await new Promise((resolve, reject) => {
    const sock = net.connect(proxyPort, "127.0.0.1");
    let buf = "";
    sock.on("connect", () => {
      sock.write(`CONNECT 127.0.0.1:${target.port} HTTP/1.1\r\nHost: 127.0.0.1:${target.port}\r\n\r\n`);
    });
    sock.on("data", (d) => {
      buf += d.toString();
      if (buf.startsWith("HTTP/1.1 200")) {
        if (!buf.includes("GET")) {
          sock.write(`GET /through-tunnel HTTP/1.1\r\nHost: 127.0.0.1:${target.port}\r\nConnection: close\r\n\r\n`);
        }
        if (buf.includes("/through-tunnel")) {
          sock.destroy();
          resolve(buf);
        }
      }
    });
    sock.on("error", reject);
    setTimeout(() => reject(new Error("timeout: " + buf.slice(0, 120))), 4000);
  });
  assert.match(connectResult, /^HTTP\/1\.1 200 Connection Established/);
  assert.match(connectResult, /"url":"\/through-tunnel"/);

  proxy.closeAllConnections?.();
  proxy.close();
  target.server.close();
  target.server.closeAllConnections?.();
});

test("forward proxy: 502 when there is no egress channel", async () => {
  const engine = fakeEngine({ channel: null });
  const proxy = createProxyServer(engine);
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const proxyPort = proxy.address().port;
  try {
    const status = await new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: proxyPort, path: "http://example.invalid/x" }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(status, 502);
    const connectLine = await new Promise((resolve, reject) => {
      const sock = net.connect(proxyPort, "127.0.0.1");
      let buf = "";
      const finish = () => {
        sock.destroy();
        resolve(buf);
      };
      const timer = setTimeout(finish, 3000);
      sock.on("connect", () => sock.write("CONNECT example.invalid:443 HTTP/1.1\r\n\r\n"));
      sock.on("data", (d) => { buf += d.toString(); });
      sock.on("end", () => { clearTimeout(timer); finish(); });
      sock.on("close", () => { clearTimeout(timer); finish(); });
      sock.on("error", () => { clearTimeout(timer); finish(); });
    });
    assert.match(connectLine, /^HTTP\/1\.1 502/);
  } finally {
    proxy.closeAllConnections?.();
    proxy.close();
  }
});

test("forward proxy: waits for a rotation in progress before using the new channel", async () => {
  const target = await targetServer();
  let rotating = true;
  let channel = null;
  const engine = {
    isRotating: () => rotating,
    waitForRotation: async () => {
      await new Promise((r) => setTimeout(r, 80));
      rotating = false;
      channel = { kind: "direct" };
    },
    waitForInit: async () => {},
    getProxyChannel: () => channel,
  };
  const proxy = createProxyServer(engine);
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const res = await new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: proxy.address().port, path: `http://127.0.0.1:${target.port}/waited` }, (r) => {
      let data = "";
      r.on("data", (c) => (data += c));
      r.on("end", () => resolve({ status: r.statusCode, data }));
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(res.status, 200);
  assert.match(res.data, /\/waited/);
  proxy.closeAllConnections?.();
  proxy.close();
  target.server.close();
  target.server.closeAllConnections?.();
});

test("forward proxy: 502 when the rotation is still running after the wait (no stale channel)", async () => {
  const engine = fakeEngine({
    channel: { kind: "direct" },
    isRotating: () => true,
    waitForRotation: async () => {},
  });
  const proxy = createProxyServer(engine);
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  try {
    const res = await new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: proxy.address().port, path: "http://example.invalid/x" }, (r) => {
        let data = "";
        r.on("data", (c) => (data += c));
        r.on("end", () => resolve({ status: r.statusCode, data }));
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(res.status, 502);
    assert.match(res.data, /no egress connection/);
  } finally {
    proxy.closeAllConnections?.();
    proxy.close();
  }
});

function apiRequest(port, method, path, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (payload !== null) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(payload);
    }
    const req = http.request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(data); } catch { /* not json */ }
        resolve({ status: res.statusCode, json, text: data });
      });
    });
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function apiFixture() {
  const state = defaultState();
  let n = 0;
  const fake = {
    async connect() {
      return { ok: true, ip: `10.5.0.${++n}`, message: "fake connected", channel: { kind: "direct" } };
    },
    async rotate() {
      return { ok: true, ip: `10.6.0.${++n}`, message: "fake rotated", channel: { kind: "direct" } };
    },
    async stop() {},
  };
  const engine = createEngine({
    state,
    save: () => {},
    getChannel: (name) => fake,
    exitIp: async () => "10.0.0.1",
    log: () => {},
  });
  let shutdowns = 0;
  const clients = new Set();
  let clientChanges = 0;
  const server = createApiServer({
    engine,
    token: "secret-token",
    onShutdown: () => { shutdowns += 1; },
    clients,
    onClientsChanged: () => { clientChanges += 1; },
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { engine, state, server, port: server.address().port, shutdowns: () => shutdowns, clients, clientChanges: () => clientChanges, fake };
}

test("control API: auth, status, rotate, settings, mode, clear used IPs, diagnostics", async () => {
  const fx = await apiFixture();
  const { port } = fx;

  const health = await apiRequest(port, "GET", "/health");
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.name, "opencode-infinite-terminal");

  const noAuth = await apiRequest(port, "GET", "/status");
  assert.equal(noAuth.status, 401);
  const badAuth = await apiRequest(port, "GET", "/status", { token: "wrong" });
  assert.equal(badAuth.status, 401);

  const status = await apiRequest(port, "GET", "/status", { token: "secret-token" });
  assert.equal(status.status, 200);
  assert.equal(status.json.mode, "psiphon");
  assert.equal(typeof status.json.modeInfo.label, "string");

  const rot = await apiRequest(port, "POST", "/rotate", { token: "secret-token", body: { reason: "manual" } });
  assert.equal(rot.status, 200);
  assert.equal(rot.json.ok, true);
  assert.match(rot.json.ip, /^10\.6\.0\./);

  const settingsBad = await apiRequest(port, "PUT", "/settings", { token: "secret-token", body: { attempts: 99 } });
  assert.equal(settingsBad.status, 400);
  assert.ok(Array.isArray(settingsBad.json.errors));

  const settingsOk = await apiRequest(port, "PUT", "/settings", { token: "secret-token", body: { attempts: 33 } });
  assert.equal(settingsOk.status, 200);
  assert.equal(settingsOk.json.settings.attempts, 33);

  const modeBad = await apiRequest(port, "POST", "/mode", { token: "secret-token", body: { mode: "bogus" } });
  assert.equal(modeBad.status, 400);

  const modeOk = await apiRequest(port, "POST", "/mode", { token: "secret-token", body: { mode: "urnetwork" } });
  assert.equal(modeOk.status, 200);
  assert.equal(modeOk.json.ok, true);
  assert.equal(modeOk.json.mode, "urnetwork");

  const settingsMode = await apiRequest(port, "PUT", "/settings", { token: "secret-token", body: { mode: "warp" } });
  assert.equal(settingsMode.status, 200);
  assert.equal(settingsMode.json.modeChanged, true);
  assert.equal(settingsMode.json.modeResult.mode, "warp");

  const diag = await apiRequest(port, "GET", "/diagnostics", { token: "secret-token" });
  assert.equal(diag.status, 200);
  assert.match(diag.json.text, /diagnostics/);

  const modes = await apiRequest(port, "GET", "/modes", { token: "secret-token" });
  assert.equal(modes.json.modes.length, 11);

  await apiRequest(port, "POST", "/rotate", { token: "secret-token", body: { reason: "free-limit" } });
  assert.ok(fx.engine.status().usedIpsCount > 0);
  fx.state.warp.spent["162.159.192.1:2408"] = Date.now();
  const clear = await apiRequest(port, "POST", "/used-ips/clear", { token: "secret-token" });
  assert.equal(clear.status, 200);
  assert.equal(clear.json.status.usedIpsCount, 0);
  assert.deepEqual(fx.state.warp.spent, {});

  const badJson = await new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/mode", headers: { Authorization: "Bearer secret-token", "Content-Type": "application/json" } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end("{not json");
  });
  assert.equal(badJson, 400);

  const shut = await apiRequest(port, "POST", "/shutdown", { token: "secret-token" });
  assert.equal(shut.status, 200);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(fx.shutdowns(), 1);

  fx.server.closeAllConnections?.();
  fx.server.close();
});

test("control API: client registration (the controller follows the OpenCode window)", async () => {
  const fx = await apiFixture();
  const { port } = fx;

  const noAuth = await apiRequest(port, "POST", "/clients/register", { body: { pid: 4242 } });
  assert.equal(noAuth.status, 401);

  const bad = await apiRequest(port, "POST", "/clients/register", { token: "secret-token", body: { pid: "x" } });
  assert.equal(bad.status, 400);

  const reg = await apiRequest(port, "POST", "/clients/register", { token: "secret-token", body: { pid: 4242 } });
  assert.equal(reg.status, 200);
  assert.deepEqual(reg.json.clients, [4242]);
  assert.deepEqual([...fx.clients], [4242]);
  assert.equal(fx.clientChanges(), 1);

  const list = await apiRequest(port, "GET", "/clients", { token: "secret-token" });
  assert.deepEqual(list.json.clients, [4242]);

  const unreg = await apiRequest(port, "POST", "/clients/unregister", { token: "secret-token", body: { pid: 4242 } });
  assert.equal(unreg.status, 200);
  assert.deepEqual(unreg.json.clients, []);
  assert.equal(fx.clients.size, 0);
  assert.equal(fx.clientChanges(), 2);

  fx.server.closeAllConnections?.();
  fx.server.close();
});
