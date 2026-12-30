// Minimal network primitives: proxy URL parsing, HTTP CONNECT tunnel, SOCKS5 client,
// TLS GET helper and exit-IP probes. Zero dependencies.
import net from "node:net";
import tls from "node:tls";

export function isIPv4(str) {
  return typeof str === "string" && net.isIP(str) === 4;
}

export function isIPv6(str) {
  return typeof str === "string" && net.isIP(str) === 6;
}

/**
 * Parse a proxy entry. Accepts:
 *   host:port
 *   host:port:user:pass
 *   user:pass@host:port
 *   http(s)://user:pass@host:port
 *   socks5(h)://user:pass@host:port
 * Returns { host, port, user, pass, scheme, url } or null when invalid.
 */
export function parseProxyUrl(text) {
  if (typeof text !== "string") return null;
  let raw = text.trim();
  if (!raw || raw.startsWith("#")) return null;
  let scheme = "http";
  const sm = raw.match(/^(https?|socks5h?):\/\//i);
  if (sm) {
    scheme = sm[1].toLowerCase().startsWith("socks5") ? "socks5" : "http";
    raw = raw.slice(sm[0].length);
  }
  raw = raw.replace(/\/+$/, "");
  let user = "";
  let pass = "";
  const at = raw.lastIndexOf("@");
  if (at !== -1) {
    const cred = raw.slice(0, at);
    raw = raw.slice(at + 1);
    const ci = cred.indexOf(":");
    if (ci === -1) {
      user = decodeURIComponent(cred);
    } else {
      user = decodeURIComponent(cred.slice(0, ci));
      pass = decodeURIComponent(cred.slice(ci + 1));
    }
  }
  let host;
  let portStr;
  const parts = raw.split(":");
  if (parts.length === 2) {
    [host, portStr] = parts;
  } else if (parts.length === 4) {
    // host:port:user:pass
    [host, portStr, user, pass] = parts;
  } else {
    return null;
  }
  if (!host || !/^\d+$/.test(portStr || "")) return null;
  const port = Number(portStr);
  if (port < 1 || port > 65535) return null;
  const auth = user ? `${encodeURIComponent(user)}:${encodeURIComponent(pass)}@` : "";
  return { host, port, user, pass, scheme, url: `${scheme}://${auth}${host}:${port}` };
}

export function parseProxyList(text, scheme = "http") {
  if (!text) return [];
  const out = [];
  for (const piece of String(text).split(/[\s,;]+/)) {
    if (!piece || piece.startsWith("#")) continue;
    const parsed = parseProxyUrl(piece);
    if (parsed) {
      if (!/^(https?|socks5h?):\/\//i.test(piece)) parsed.scheme = scheme;
      out.push(parsed);
    }
  }
  return out;
}

/** Pulled-out buffered reader used during handshakes, then discarded. */
class HandshakeReader {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.ended = false;
    this.error = null;
    this.waiter = null;
    this.onData = (d) => {
      this.buf = Buffer.concat([this.buf, d]);
      this.wake();
    };
    this.onEnd = () => {
      this.ended = true;
      this.wake();
    };
    this.onError = (e) => {
      this.error = e;
      this.wake();
    };
    this.onClose = () => {
      this.ended = true;
      this.wake();
    };
    socket.on("data", this.onData);
    socket.on("end", this.onEnd);
    socket.on("error", this.onError);
    socket.on("close", this.onClose);
  }
  wake() {
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w();
    }
  }
  detach() {
    const s = this.socket;
    s.removeListener("data", this.onData);
    s.removeListener("end", this.onEnd);
    s.removeListener("error", this.onError);
    s.removeListener("close", this.onClose);
    const rest = this.buf;
    this.buf = Buffer.alloc(0);
    return rest;
  }
  async waitFor(predicate, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (this.error) throw this.error;
      const ok = predicate();
      if (ok) return;
      if (this.ended) throw new Error(`Proxy closed the connection during ${label}.`);
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`Timed out during ${label}.`);
      await new Promise((resolve) => {
        this.waiter = resolve;
        const t = setTimeout(resolve, remaining);
        const orig = this.waiter;
        this.waiter = () => {
          clearTimeout(t);
          orig();
        };
      });
    }
  }
  async readExactly(n, timeoutMs, label) {
    await this.waitFor(() => this.buf.length >= n, timeoutMs, label);
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }
  async readUntil(delim, timeoutMs, label, maxBytes = 64 * 1024) {
    await this.waitFor(
      () => this.buf.indexOf(delim) !== -1 || this.buf.length > maxBytes,
      timeoutMs,
      label,
    );
    const idx = this.buf.indexOf(delim);
    if (idx === -1) throw new Error(`Proxy sent an overlong ${label} response.`);
    const out = this.buf.subarray(0, idx + delim.length);
    this.buf = this.buf.subarray(idx + delim.length);
    return out;
  }
}

function connectTcp(host, port, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    // A CONNECT target keeps the brackets of an IPv6 literal ([::1]); net.connect wants the bare address.
    const bare = String(host || "").replace(/^\[|\]$/g, "");
    const socket = net.connect({ host: bare, port });
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.removeListener("error", onErr);
      if (err) {
        socket.destroy();
        reject(err);
      } else resolve(socket);
    };
    const onErr = (e) => finish(new Error(`${label}: ${e.message}`));
    const timer = setTimeout(() => finish(new Error(`${label}: timed out after ${timeoutMs} ms`)), timeoutMs);
    socket.once("error", onErr);
    socket.once("connect", () => finish(null));
  });
}

function basicAuth(user, pass) {
  return Buffer.from(`${user || ""}:${pass || ""}`, "utf8").toString("base64");
}

/** Open a tunnel through an HTTP proxy using CONNECT. Resolves with a ready socket. */
export async function httpConnectTunnel(socket, host, port, { user, pass, timeoutMs = 15000 } = {}) {
  const reader = new HandshakeReader(socket);
  try {
    const lines = [
      `CONNECT ${host}:${port} HTTP/1.1`,
      `Host: ${host}:${port}`,
      "Proxy-Connection: keep-alive",
      "User-Agent: opencode-infinite-terminal/0.1",
    ];
    if (user) lines.push(`Proxy-Authorization: Basic ${basicAuth(user, pass)}`);
    socket.write(lines.join("\r\n") + "\r\n\r\n");
    const head = (await reader.readUntil("\r\n\r\n", timeoutMs, "CONNECT")).toString("latin1");
    const statusLine = head.split("\r\n")[0] || "";
    const m = statusLine.match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/);
    const code = m ? Number(m[1]) : 0;
    if (code < 200 || code >= 300) {
      throw new Error(`HTTP proxy refused CONNECT with ${code || statusLine || "an invalid reply"}.`);
    }
    const rest = reader.detach();
    if (rest.length) socket.unshift(rest);
  } catch (e) {
    try { reader.detach(); } catch { /* ignore */ }
    socket.destroy();
    throw e;
  }
  return socket;
}

function ipv6Bytes(host) {
  let h = String(host || "").replace(/^\[|\]$/g, "").toLowerCase();
  // Embedded IPv4 tail (::ffff:1.2.3.4) becomes two hex groups.
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(h);
  if (v4) {
    const p = v4[1].split(".").map(Number);
    h = h.slice(0, h.length - v4[1].length) + ((p[0] << 8) | p[1]).toString(16) + ":" + ((p[2] << 8) | p[3]).toString(16);
  }
  const idx = h.indexOf("::");
  const head = (idx === -1 ? h : h.slice(0, idx)).split(":").filter((s) => s !== "");
  const tail = idx === -1 ? [] : h.slice(idx + 2).split(":").filter((s) => s !== "");
  const missing = idx === -1 ? 0 : 8 - head.length - tail.length;
  const parts = idx === -1 ? head : [...head, ...Array(Math.max(0, missing)).fill("0"), ...tail];
  if (parts.length !== 8) throw new Error("Invalid IPv6 address for SOCKS5.");
  const out = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) out.writeUInt16BE(parseInt(parts[i], 16) & 0xffff, i * 2);
  return out;
}

function encodeSocksAddress(host) {
  const bare = String(host || "").replace(/^\[|\]$/g, "");
  const ipType = net.isIP(bare);
  if (ipType === 4) {
    return Buffer.from([0x01, ...bare.split(".").map(Number)]);
  }
  if (ipType === 6) {
    // ATYP 0x04: many SOCKS5 servers do not resolve IPv6 literals sent as a domain name.
    return Buffer.concat([Buffer.from([0x04]), ipv6Bytes(bare)]);
  }
  const name = Buffer.from(bare, "utf8");
  if (name.length > 255) throw new Error("Host name too long for SOCKS5.");
  return Buffer.concat([Buffer.from([0x03, name.length]), name]);
}

/** Perform the SOCKS5 handshake and CONNECT. Resolves with a ready socket. */
export async function socks5Connect(socket, host, port, { user, pass, timeoutMs = 15000 } = {}) {
  const reader = new HandshakeReader(socket);
  try {
    const wantAuth = Boolean(user);
    socket.write(Buffer.from(wantAuth ? [0x05, 0x02, 0x00, 0x02] : [0x05, 0x01, 0x00]));
    const greet = await reader.readExactly(2, timeoutMs, "SOCKS5 greeting");
    if (greet[0] !== 0x05) throw new Error("Not a SOCKS5 proxy.");
    const method = greet[1];
    if (method === 0x02) {
      const u = Buffer.from(user || "", "utf8");
      const p = Buffer.from(pass || "", "utf8");
      const auth = Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]);
      socket.write(auth);
      const ar = await reader.readExactly(2, timeoutMs, "SOCKS5 authentication");
      if (ar[1] !== 0x00) throw new Error("SOCKS5 proxy rejected the username or password.");
    } else if (method !== 0x00) {
      throw new Error("SOCKS5 proxy offered no usable authentication method.");
    }
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(port, 0);
    const addr = encodeSocksAddress(host);
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addr, portBuf]));
    const head = await reader.readExactly(4, timeoutMs, "SOCKS5 connect reply");
    if (head[0] !== 0x05) throw new Error("Bad SOCKS5 reply.");
    const rep = head[1];
    if (rep !== 0x00) {
      const reasons = {
        1: "general failure",
        2: "connection not allowed by ruleset",
        3: "network unreachable",
        4: "host unreachable",
        5: "connection refused",
        6: "TTL expired",
        7: "command not supported",
        8: "address type not supported",
      };
      throw new Error(`SOCKS5 proxy could not connect (${reasons[rep] || `code ${rep}`}).`);
    }
    let skip = 0;
    if (head[3] === 0x01) skip = 4;
    else if (head[3] === 0x04) skip = 16;
    else if (head[3] === 0x03) {
      const len = await reader.readExactly(1, timeoutMs, "SOCKS5 address");
      skip = len[0];
    } else throw new Error("Bad SOCKS5 address type.");
    if (skip) await reader.readExactly(skip, timeoutMs, "SOCKS5 bound address");
    await reader.readExactly(2, timeoutMs, "SOCKS5 bound port");
    const rest = reader.detach();
    if (rest.length) socket.unshift(rest);
  } catch (e) {
    try { reader.detach(); } catch { /* ignore */ }
    socket.destroy();
    throw e;
  }
  return socket;
}

/**
 * Open a TCP tunnel to host:port through the given egress channel.
 * channel: {kind:"direct"} | {kind:"http"|"socks5", host, port, user?, pass?}
 */
export async function openTunnel(channel, host, port, { timeoutMs = 15000, retryDelayMs = 1000, retries = 3 } = {}) {
  if (!channel || channel.kind === "direct") {
    return connectTcp(host, port, timeoutMs, `Direct connection to ${host}:${port}`);
  }
  // The channel's local tunnel service (WARP/Psiphon/Tor/proxy bridge) may still be
  // binding its port right after a start or a restart. Wait a few seconds instead of
  // failing the request at once with ECONNREFUSED.
  const connectService = async (label) => {
    let last;
    for (let i = 0; i <= retries; i++) {
      try {
        return await connectTcp(channel.host, channel.port, timeoutMs, label);
      } catch (e) {
        last = e;
        if (!/ECONNREFUSED|ECONNRESET/i.test(String(e && e.message)) || i === retries) break;
        await new Promise((r) => setTimeout(r, retryDelayMs));
      }
    }
    throw last;
  };
  if (channel.kind === "http") {
    const socket = await connectService(`Proxy ${channel.host}:${channel.port}`);
    return httpConnectTunnel(socket, host, port, {
      user: channel.user,
      pass: channel.pass,
      timeoutMs,
    });
  }
  if (channel.kind === "socks5") {
    const socket = await connectService(`SOCKS5 proxy ${channel.host}:${channel.port}`);
    return socks5Connect(socket, host, port, {
      user: channel.user,
      pass: channel.pass,
      timeoutMs,
    });
  }
  throw new Error(`Unknown egress channel kind: ${channel.kind}`);
}

/** Plain HTTP GET over an already established socket (used for plain http proxying). */
export async function httpGetText(socket, host, path, { timeoutMs = 15000 } = {}) {
  const reader = new HandshakeReader(socket);
  try {
    socket.write(
      `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: opencode-infinite-terminal/0.1\r\nAccept: */*\r\nAccept-Encoding: identity\r\nConnection: close\r\n\r\n`,
    );
    await reader.waitFor(() => reader.ended || reader.buf.length > 0, timeoutMs, "HTTP GET");
    // Keep reading until the socket closes (the request said Connection: close). A
    // timeout is an error: returning what arrived so far would hand a truncated body
    // to a probe as if it were the whole answer.
    await new Promise((resolve, reject) => {
      const started = Date.now();
      let timer = null;
      const check = () => {
        if (reader.error) return reject(reader.error);
        if (reader.ended) return resolve();
        if (Date.now() - started > timeoutMs) return reject(new Error("Timed out reading the HTTP response."));
        timer = setTimeout(check, 50);
      };
      check();
      void timer;
    });
    const all = reader.buf.toString("utf8");
    reader.detach();
    const idx = all.indexOf("\r\n\r\n");
    if (idx === -1) throw new Error("The server sent an incomplete HTTP response.");
    const head = all.slice(0, idx);
    const m = head.match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/);
    const status = m ? Number(m[1]) : 0;
    if (status < 200 || status >= 400) throw new Error(`Server answered HTTP ${status || "?"}.`);
    return all.slice(idx + 4);
  } catch (e) {
    try { reader.detach(); } catch { /* ignore */ }
    throw e;
  }
}

/** TLS GET of a small text resource over an already established TCP socket. */
export async function tlsGetText(socket, host, reqPath, { timeoutMs = 12000, servername, rejectUnauthorized = true } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { tlsSock.destroy(); } catch { /* ignore */ }
      try { socket.destroy(); } catch { /* ignore */ }
      if (err) reject(err);
      else resolve(val);
    };
    const tlsSock = tls.connect({
      socket,
      servername: servername === undefined ? (net.isIP(host) ? false : host) : servername,
      rejectUnauthorized,
    });
    const chunks = [];
    let total = 0;
    const timer = setTimeout(() => done(new Error(`Timed out reading https://${host}${reqPath}`)), timeoutMs);
    tlsSock.on("secureConnect", () => {
      tlsSock.write(
        `GET ${reqPath} HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: opencode-infinite-terminal/0.1\r\nAccept: */*\r\nAccept-Encoding: identity\r\nConnection: close\r\n\r\n`,
      );
    });
    tlsSock.on("data", (d) => {
      total += d.length;
      if (total > 64 * 1024) return done(new Error("Response too large."));
      chunks.push(d);
    });
    tlsSock.on("error", (e) => done(e));
    tlsSock.on("end", () => {
      const all = Buffer.concat(chunks).toString("utf8");
      const idx = all.indexOf("\r\n\r\n");
      if (idx === -1) return done(new Error("The server sent an incomplete HTTPS response."));
      const head = all.slice(0, idx);
      const m = head.match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/);
      const status = m ? Number(m[1]) : 0;
      if (status < 200 || status >= 300) return done(new Error(`https://${host}${reqPath} answered HTTP ${status || "?"}.`));
      let body = all.slice(idx + 4);
      if (/transfer-encoding:\s*chunked/i.test(head)) body = decodeChunked(body);
      done(null, body);
    });
  });
}

export function decodeChunked(body) {
  let out = "";
  let rest = body;
  for (;;) {
    const nl = rest.indexOf("\r\n");
    if (nl === -1) break;
    const size = parseInt(rest.slice(0, nl).split(";")[0].trim(), 16);
    if (!Number.isFinite(size) || size <= 0) break;
    out += rest.slice(nl + 2, nl + 2 + size);
    rest = rest.slice(nl + 2 + size + 2);
  }
  return out;
}

/** HTTPS GET through a channel. host/path are the real target (TLS SNI = host). */
export async function httpsGetText(channel, host, reqPath, { timeoutMs = 12000 } = {}) {
  const socket = await openTunnel(channel, host, 443, { timeoutMs });
  try {
    return await tlsGetText(socket, host, reqPath, { timeoutMs, servername: host });
  } catch (e) {
    try { socket.destroy(); } catch { /* ignore */ }
    throw e;
  }
}

/**
 * Full HTTPS request through a channel. Returns { status, head, text }.
 * Sends Connection: close and reads until the server closes or Content-Length is satisfied.
 */
export async function httpsRequest(channel, host, reqPath, {
  method = "GET",
  headers = {},
  body = null,
  timeoutMs = 45000,
  port = 443,
  insecure = false,
} = {}) {
  const socket = await openTunnel(channel, host, port, { timeoutMs });
  return new Promise((resolve, reject) => {
    let settled = false;
    const payload = body === null || body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { tlsSock.destroy(); } catch { /* ignore */ }
      try { socket.destroy(); } catch { /* ignore */ }
      if (err) reject(err);
      else resolve(val);
    };
    const tlsSock = tls.connect({
      socket,
      servername: net.isIP(host) ? false : host,
      rejectUnauthorized: !insecure,
    });
    const chunks = [];
    let total = 0;
    const timer = setTimeout(() => done(new Error(`Timed out on https://${host}${reqPath}`)), timeoutMs);
    let headEnd = -1;
    let parsed = null;
    const finishBody = () => {
      const all = Buffer.concat(chunks);
      const text = all.subarray(headEnd).toString("utf8");
      const head = all.subarray(0, headEnd).toString("latin1");
      let bodyText = text;
      if (/transfer-encoding:\s*chunked/i.test(head)) bodyText = decodeChunked(text);
      done(null, { status: parsed, head, text: bodyText });
    };
    const checkComplete = () => {
      if (headEnd === -1) {
        const idx = Buffer.concat(chunks).indexOf("\r\n\r\n");
        if (idx !== -1) {
          headEnd = idx + 4;
          const head = Buffer.concat(chunks).subarray(0, idx).toString("latin1");
          const m = head.match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/);
          parsed = m ? Number(m[1]) : 0;
        }
      }
      if (headEnd !== -1) {
        const head = Buffer.concat(chunks).subarray(0, headEnd - 4).toString("latin1");
        const cl = head.match(/content-length:\s*(\d+)/i);
        if (cl) {
          const have = Buffer.concat(chunks).length - headEnd;
          if (have >= Number(cl[1])) finishBody();
        }
      }
    };
    tlsSock.on("secureConnect", () => {
      const lines = [
        `${method} ${reqPath} HTTP/1.1`,
        `Host: ${host}`,
        "User-Agent: opencode-infinite-terminal/0.1",
        "Accept: application/json, text/plain, */*",
        "Accept-Encoding: identity",
        "Connection: close",
      ];
      for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
      if (payload) lines.push(`Content-Length: ${payload.length}`);
      tlsSock.write(lines.join("\r\n") + "\r\n\r\n");
      if (payload) tlsSock.write(payload);
    });
    tlsSock.on("data", (d) => {
      total += d.length;
      if (total > 4 * 1024 * 1024) return done(new Error("Response too large."));
      chunks.push(d);
      checkComplete();
    });
    tlsSock.on("error", (e) => done(e));
    tlsSock.on("end", () => {
      if (headEnd === -1) {
        const idx = Buffer.concat(chunks).indexOf("\r\n\r\n");
        if (idx === -1) return done(new Error("The server sent an incomplete HTTPS response."));
        headEnd = idx + 4;
        const head = Buffer.concat(chunks).subarray(0, idx).toString("latin1");
        const m = head.match(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/);
        parsed = m ? Number(m[1]) : 0;
      }
      finishBody();
    });
  });
}

/**
 * Find the exit IP seen by the internet when traffic goes through `channel`.
 * Tries ipify, then Cloudflare trace. Returns an IP string or null.
 */
export async function exitIp(channel, { timeoutMs = 10000 } = {}) {
  try {
    const text = (await httpsGetText(channel, "api.ipify.org", "/", { timeoutMs })).trim();
    if (isIPv4(text) || isIPv6(text)) return text;
  } catch { /* try fallback */ }
  try {
    const text = await httpsGetText(channel, "www.cloudflare.com", "/cdn-cgi/trace", { timeoutMs });
    const m = text.match(/^ip=(.+)$/m);
    if (m && (isIPv4(m[1].trim()) || isIPv6(m[1].trim()))) return m[1].trim();
  } catch { /* fallthrough */ }
  try {
    const text = await httpsGetText(channel, "1.1.1.1", "/cdn-cgi/trace", { timeoutMs, servername: undefined });
    const m = text.match(/^ip=(.+)$/m);
    if (m && (isIPv4(m[1].trim()) || isIPv6(m[1].trim()))) return m[1].trim();
  } catch { /* fallthrough */ }
  return null;
}

export async function tcpReachable(host, port, timeoutMs = 1500) {
  try {
    const s = await connectTcp(host, port, timeoutMs, "TCP check");
    s.destroy();
    return true;
  } catch {
    return false;
  }
}
