import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import tls from "node:tls";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  parseProxyUrl,
  parseProxyList,
  isIPv4,
  openTunnel,
  tlsGetText,
  decodeChunked,
  httpConnectTunnel,
  socks5Connect,
} from "../controller/lib/net.mjs";

test("parseProxyUrl handles all accepted forms", () => {
  assert.deepEqual(
    { ...parseProxyUrl("1.2.3.4:8080"), url: undefined },
    { host: "1.2.3.4", port: 8080, user: "", pass: "", scheme: "http", url: undefined },
  );
  const a = parseProxyUrl("1.2.3.4:8080:bob:s3cret");
  assert.equal(a.user, "bob");
  assert.equal(a.pass, "s3cret");
  assert.equal(a.url, "http://bob:s3cret@1.2.3.4:8080");
  const b = parseProxyUrl("http://u:p@proxy.example:3128/");
  assert.equal(b.host, "proxy.example");
  assert.equal(b.port, 3128);
  assert.equal(b.user, "u");
  assert.equal(b.scheme, "http");
  const c = parseProxyUrl("socks5://u:p@h:1080");
  assert.equal(c.scheme, "socks5");
  assert.equal(parseProxyUrl("not a proxy"), null);
  assert.equal(parseProxyUrl("host:99999"), null);
  assert.equal(parseProxyUrl(""), null);
});

test("parseProxyList splits whitespace and commas, skips comments", () => {
  const list = parseProxyList("1.1.1.1:80, 2.2.2.2:81\n# comment\n3.3.3.3:82:u:p", "socks5");
  assert.equal(list.length, 3);
  assert.equal(list[0].scheme, "socks5");
  assert.equal(list[2].pass, "p");
});

test("isIPv4", () => {
  assert.equal(isIPv4("1.2.3.4"), true);
  assert.equal(isIPv4("256.1.1.1"), false);
  assert.equal(isIPv4("example.com"), false);
});

test("openTunnel direct reaches a local echo server", async () => {
  const echo = net.createServer((s) => s.pipe(s));
  await new Promise((r) => echo.listen(0, "127.0.0.1", r));
  const { port } = echo.address();
  const sock = await openTunnel({ kind: "direct" }, "127.0.0.1", port, { timeoutMs: 3000 });
  sock.write("hello");
  const data = await new Promise((r) => sock.once("data", r));
  assert.equal(data.toString(), "hello");
  sock.destroy();
  echo.close();
});

function startHttpConnectProxy({ user, pass } = {}) {
  const server = net.createServer((client) => {
    let buf = "";
    const onData = (d) => {
      buf += d.toString("latin1");
      const idx = buf.indexOf("\r\n\r\n");
      if (idx === -1) return;
      client.removeListener("data", onData);
      const head = buf.slice(0, idx);
      const rest = Buffer.from(buf.slice(idx + 4), "latin1");
      const line = head.split("\r\n")[0];
      const m = line.match(/^CONNECT ([^:]+):(\d+) /);
      if (user) {
        const want = "Basic " + Buffer.from(`${user}:${pass}`).toString("base64");
        if (!head.includes(`Proxy-Authorization: ${want}`)) {
          client.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
          return;
        }
      }
      const target = net.connect(Number(m[2]), m[1], () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (rest.length) target.write(rest);
        client.pipe(target);
        target.pipe(client);
      });
      target.on("error", () => client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"));
    };
    client.on("data", onData);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port })));
}

function startSocks5Proxy({ user, pass } = {}) {
  const server = net.createServer((client) => {
    let state = "greet";
    let buf = Buffer.alloc(0);
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (state === "greet") {
          if (buf.length < 2) return;
          const n = buf[1];
          if (buf.length < 2 + n) return;
          const methods = [...buf.subarray(2, 2 + n)];
          buf = buf.subarray(2 + n);
          if (user) {
            if (!methods.includes(2)) return client.end(Buffer.from([5, 0xff]));
            client.write(Buffer.from([5, 2]));
            state = "auth";
          } else {
            client.write(Buffer.from([5, 0]));
            state = "req";
          }
        } else if (state === "auth") {
          if (buf.length < 2) return;
          const ul = buf[1];
          if (buf.length < 2 + ul + 1) return;
          const u = buf.subarray(2, 2 + ul).toString();
          const pl = buf[2 + ul];
          if (buf.length < 2 + ul + 1 + pl) return;
          const p = buf.subarray(3 + ul, 3 + ul + pl).toString();
          buf = buf.subarray(3 + ul + pl);
          if (u === user && p === pass) {
            client.write(Buffer.from([1, 0]));
            state = "req";
          } else {
            client.end(Buffer.from([1, 1]));
            return;
          }
        } else if (state === "req") {
          if (buf.length < 5) return;
          const atyp = buf[3];
          let host;
          let off;
          if (atyp === 1) {
            if (buf.length < 4 + 4 + 2) return;
            host = [...buf.subarray(4, 8)].join(".");
            off = 8;
          } else if (atyp === 3) {
            const len = buf[4];
            if (buf.length < 5 + len + 2) return;
            host = buf.subarray(5, 5 + len).toString();
            off = 5 + len;
          } else return client.end(Buffer.from([5, 8, 0, 1, 0, 0, 0, 0, 0, 0]));
          const port = buf.readUInt16BE(off);
          const rest = buf.subarray(off + 2);
          buf = Buffer.alloc(0);
          client.removeListener("data", onData);
          const target = net.connect(port, host, () => {
            client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
            if (rest.length) target.write(rest);
            client.pipe(target);
            target.pipe(client);
          });
          target.on("error", () => client.end(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0])));
          return;
        }
      }
    };
    client.on("data", onData);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port })));
}

async function echoServer() {
  const echo = net.createServer((s) => s.pipe(s));
  await new Promise((r) => echo.listen(0, "127.0.0.1", r));
  return { echo, port: echo.address().port };
}

test("openTunnel through HTTP CONNECT proxy with auth round-trips", async () => {
  const { echo, port } = await echoServer();
  const proxy = await startHttpConnectProxy({ user: "u", pass: "p" });
  const sock = await openTunnel(
    { kind: "http", host: "127.0.0.1", port: proxy.port, user: "u", pass: "p" },
    "127.0.0.1",
    port,
    { timeoutMs: 3000 },
  );
  sock.write("ping");
  const data = await new Promise((r) => sock.once("data", r));
  assert.equal(data.toString(), "ping");
  sock.destroy();
  proxy.server.close();
  echo.close();
});

test("HTTP CONNECT proxy rejecting auth fails cleanly", async () => {
  const proxy = await startHttpConnectProxy({ user: "u", pass: "p" });
  await assert.rejects(
    openTunnel({ kind: "http", host: "127.0.0.1", port: proxy.port, user: "u", pass: "wrong" }, "127.0.0.1", 9, { timeoutMs: 3000 }),
    /407/,
  );
  proxy.server.close();
});

test("openTunnel through SOCKS5 proxy (with and without auth)", async () => {
  const { echo, port } = await echoServer();
  const proxy = await startSocks5Proxy({ user: "u", pass: "p" });
  const sock = await openTunnel(
    { kind: "socks5", host: "127.0.0.1", port: proxy.port, user: "u", pass: "p" },
    "127.0.0.1",
    port,
    { timeoutMs: 3000 },
  );
  sock.write("pong");
  const data = await new Promise((r) => sock.once("data", r));
  assert.equal(data.toString(), "pong");
  sock.destroy();
  proxy.server.close();

  const proxy2 = await startSocks5Proxy();
  const sock2 = await openTunnel({ kind: "socks5", host: "127.0.0.1", port: proxy2.port }, "localhost", port, { timeoutMs: 3000 });
  sock2.write("hi");
  const d2 = await new Promise((r) => sock2.once("data", r));
  assert.equal(d2.toString(), "hi");
  sock2.destroy();
  proxy2.server.close();
  echo.close();
});

test("SOCKS5 with bad credentials fails", async () => {
  const proxy = await startSocks5Proxy({ user: "u", pass: "p" });
  await assert.rejects(
    socks5Connect(net.connect(proxy.port, "127.0.0.1"), "127.0.0.1", 9, { user: "u", pass: "bad", timeoutMs: 3000 }),
    /rejected the username/,
  );
  proxy.server.close();
});

function opensslPath() {
  const candidates = [
    process.env.OPENSSL,
    "C:\\Program Files\\Git\\usr\\bin\\openssl.exe",
    "C:\\msys64\\usr\\bin\\openssl.exe",
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return "openssl";
}

function makeCert() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-inf-tls-"));
  const key = path.join(dir, "key.pem");
  const cert = path.join(dir, "cert.pem");
  const bin = opensslPath();
  execFileSync(bin, ["req", "-x509", "-newkey", "rsa:2048", "-keyout", key, "-out", cert, "-days", "2", "-nodes", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"], { stdio: "ignore" });
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

test("tlsGetText reads an HTTPS body over an existing socket", async () => {
  let pair;
  try {
    pair = makeCert();
  } catch {
    return; // openssl unavailable: skip
  }
  const server = tls.createServer({ key: pair.key, cert: pair.cert }, (s) => {
    s.once("data", (d) => {
      const text = d.toString();
      const p = text.split(" ")[1];
      if (p === "/chunked") {
        s.end("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n");
      } else {
        s.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n1.2.3.4".replace("Content-Length: 2", "Content-Length: 7"));
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const s1 = net.connect(port, "127.0.0.1");
  await new Promise((r) => s1.once("connect", r));
  const body = await tlsGetText(s1, "localhost", "/", { rejectUnauthorized: false, timeoutMs: 4000 });
  assert.equal(body, "1.2.3.4");
  const s2 = net.connect(port, "127.0.0.1");
  await new Promise((r) => s2.once("connect", r));
  const body2 = await tlsGetText(s2, "localhost", "/chunked", { rejectUnauthorized: false, timeoutMs: 4000 });
  assert.equal(body2, "hello");
  server.close();
});

test("httpsRequest posts JSON and decodes chunked replies", async () => {
  let pair;
  try {
    pair = makeCert();
  } catch {
    return;
  }
  const { httpsRequest } = await import("../controller/lib/net.mjs");
  let seen = null;
  const server = tls.createServer({ key: pair.key, cert: pair.cert }, (s) => {
    let buf = "";
    s.on("data", (d) => {
      buf += d.toString();
      const idx = buf.indexOf("\r\n\r\n");
      if (idx === -1) return;
      const head = buf.slice(0, idx);
      const m = head.match(/content-length:\s*(\d+)/i);
      const need = m ? Number(m[1]) : 0;
      const body = buf.slice(idx + 4);
      if (body.length < need) return;
      seen = { head, body };
      s.end("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n11\r\n{\"ok\":true,\"x\":1}\r\n0\r\n\r\n");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const res = await httpsRequest({ kind: "direct" }, "127.0.0.1", "/echo", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ a: 1 }),
    timeoutMs: 3000,
    port,
    insecure: true,
  });
  assert.equal(res.status, 200);
  assert.equal(res.text, '{"ok":true,"x":1}');
  assert.ok(seen.head.startsWith("POST /echo HTTP/1.1"));
  assert.equal(seen.body, '{"a":1}');
  server.close();
});

test("decodeChunked parses multiple chunks", () => {
  assert.equal(decodeChunked("5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n"), "hello world");
});

test("httpConnectTunnel rejects garbage", async () => {
  const srv = net.createServer((s) => s.end("NO\r\n\r\n"));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const sock = net.connect(srv.address().port, "127.0.0.1");
  await new Promise((r) => sock.once("connect", r));
  await assert.rejects(httpConnectTunnel(sock, "example.com", 443, { timeoutMs: 2000 }), /refused CONNECT/);
  srv.close();
});
