import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const SELF = path.join(here, "..", "controller", "infinite-controller.mjs");

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

function getJson(port, method, reqPath, token, body) {
  return new Promise((resolve) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (payload !== null) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(payload);
    }
    const req = http.request({ host: "127.0.0.1", port, path: reqPath, method, headers, timeout: 3000 }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(data); } catch { /* ignore */ }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on("timeout", () => { req.destroy(); resolve(null); });
    req.on("error", () => resolve(null));
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function waitHealth(port, ms = 12000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const h = await getJson(port, "GET", "/health");
    if (h && h.status === 200 && h.json && h.json.ok) return h.json;
    await new Promise((r) => setTimeout(r, 200));
  }
  return null;
}

function runCli(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SELF, ...args], { env: { ...process.env, ...env }, windowsHide: true });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

test("controller serve: health, status, proxy tunnel, shutdown", { timeout: 40000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "oc-inf-ctrl-"));
  fs.writeFileSync(path.join(home, "state.json"), JSON.stringify({ version: 1, settings: { mode: "none", autoRotate: false } }), "utf8");
  const proxyPort = await freePort();
  const apiPort = await freePort();
  const child = spawn(process.execPath, [SELF, "serve", "--port-proxy", String(proxyPort), "--port-api", String(apiPort), "--home", home], {
    env: { ...process.env },
    windowsHide: true,
    stdio: "ignore",
  });
  let exited = null;
  child.on("close", (code) => { exited = code; });
  try {
    const h = await waitHealth(apiPort);
    assert.ok(h, "controller did not become healthy");
    assert.equal(h.name, "opencode-infinite-terminal");
    assert.equal(h.pid, child.pid);

    const tokenFile = path.join(home, "api-token");
    assert.ok(fs.existsSync(tokenFile));
    const token = fs.readFileSync(tokenFile, "utf8").trim();
    assert.match(token, /^[0-9a-f]{64}$/);

    const noAuth = await getJson(apiPort, "GET", "/status");
    assert.equal(noAuth.status, 401);
    const st = await getJson(apiPort, "GET", "/status", token);
    assert.equal(st.status, 200);
    assert.equal(st.json.mode, "none");
    assert.equal(st.json.modeInfo.label, "None");

    // Proxy tunnel to a local echo server (loopback is always direct).
    const echo = net.createServer((s) => s.pipe(s));
    await new Promise((r) => echo.listen(0, "127.0.0.1", r));
    const echoPort = echo.address().port;
    const echoed = await new Promise((resolve, reject) => {
      const sock = net.connect(proxyPort, "127.0.0.1");
      let phase = 0;
      let buf = "";
      const timer = setTimeout(() => reject(new Error("proxy timeout: " + buf.slice(0, 80))), 8000);
      sock.on("connect", () => sock.write(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nHost: 127.0.0.1:${echoPort}\r\n\r\n`));
      sock.on("data", (d) => {
        buf += d.toString();
        if (phase === 0 && buf.includes("\r\n\r\n")) {
          assert.match(buf, /^HTTP\/1\.1 200/);
          phase = 1;
          sock.write("hello-through-proxy");
        } else if (phase === 1 && buf.includes("hello-through-proxy")) {
          clearTimeout(timer);
          sock.destroy();
          resolve(buf);
        }
      });
      sock.on("error", reject);
    });
    assert.match(echoed, /hello-through-proxy/);
    echo.close();

    const shut = await getJson(apiPort, "POST", "/shutdown", token, {});
    assert.equal(shut.status, 200);
    for (let i = 0; i < 40 && exited === null; i++) await new Promise((r) => setTimeout(r, 150));
    assert.equal(exited, 0);
  } finally {
    if (exited === null) {
      try { child.kill(); } catch { /* ignore */ }
    }
  }
});

test("controller ensure/status/stop cycle", { timeout: 40000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "oc-inf-ctrl2-"));
  fs.writeFileSync(path.join(home, "state.json"), JSON.stringify({ version: 1, settings: { mode: "none", autoRotate: false } }), "utf8");
  const proxyPort = await freePort();
  const apiPort = await freePort();
  const env = { OPENCODE_INFINITE_HOME: home };
  try {
    const ensured = await runCli(["ensure", "--port-proxy", String(proxyPort), "--port-api", String(apiPort), "--home", home], env);
    assert.equal(ensured.code, 0, ensured.err);
    const h = await waitHealth(apiPort, 5000);
    assert.ok(h, "ensure did not leave a healthy controller");
    // ensure again is a no-op
    const again = await runCli(["ensure", "--port-proxy", String(proxyPort), "--port-api", String(apiPort), "--home", home], env);
    assert.equal(again.code, 0);

    const status = await runCli(["status", "--port-api", String(apiPort), "--home", home], env);
    assert.equal(status.code, 0);
    assert.match(status.out, /running/);
    assert.match(status.out, /mode: None/);

    const stopped = await runCli(["stop", "--port-api", String(apiPort), "--home", home], env);
    assert.equal(stopped.code, 0);
    await new Promise((r) => setTimeout(r, 300));
    const after = await getJson(apiPort, "GET", "/health");
    assert.equal(after, null);

    const status2 = await runCli(["status", "--port-api", String(apiPort), "--home", home], env);
    assert.equal(status2.code, 3);
    assert.match(status2.out, /not running/);
  } finally {
    await runCli(["stop", "--port-api", String(apiPort), "--home", home], env).catch(() => {});
  }
});
