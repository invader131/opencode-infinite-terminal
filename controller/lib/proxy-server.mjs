// Local HTTP forward proxy (CONNECT + plain HTTP) on 127.0.0.1:41080. Every request leaves
// through the controller's current egress channel; while a rotation is in progress requests
// wait for it (up to 20 s) and then fail with 502 instead of hanging.
import http from "node:http";
import { openTunnel } from "./net.mjs";

const ROTATION_WAIT_MS = 20000;
const INIT_WAIT_MS = 30000;
// Plain-HTTP upstreams get a generous ceiling so a hung server cannot hold the tunnel
// socket open forever. CONNECT tunnels (all HTTPS, including LLM token streams) have
// no idle timeout: a long pause between tokens is normal and must not kill the stream.
const PLAIN_UPSTREAM_TIMEOUT_MS = 10 * 60 * 1000;

function isLoopbackHost(host) {
  const h = String(host || "").replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || h === "::1" || h === "0.0.0.0" || /^127\./.test(h);
}

const DIRECT = { kind: "direct" };

export function createProxyServer(engine, { log = () => {} } = {}) {
  async function channelFor(targetHost) {
    if (isLoopbackHost(targetHost)) return DIRECT;
    if (engine.isRotating && engine.isRotating()) {
      await engine.waitForRotation(ROTATION_WAIT_MS);
    }
    if (engine.waitForInit) await engine.waitForInit(INIT_WAIT_MS);
    if (engine.isRotating && engine.isRotating()) {
      await engine.waitForRotation(ROTATION_WAIT_MS);
    }
    // Still rotating after both waits: fail closed instead of using a channel that
    // the rotation is in the middle of replacing (its upstream may already be gone).
    if (engine.isRotating && engine.isRotating()) return null;
    return engine.getProxyChannel() || null;
  }

  const server = http.createServer();

  server.on("connect", async (req, clientSocket, head) => {
    clientSocket.on("error", () => {});
    const url = String(req.url || "");
    const idx = url.lastIndexOf(":");
    const host = idx === -1 ? url : url.slice(0, idx);
    const port = idx === -1 ? 443 : Number(url.slice(idx + 1));
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      clientSocket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      return;
    }
    let upstream = null;
    try {
      const channel = await channelFor(host);
      if (!channel) {
        clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nX-Infinite-Error: no egress connection\r\n\r\n");
        return;
      }
      upstream = await openTunnel(channel, host, port, { timeoutMs: 20000 });
    } catch (e) {
      log(`proxy CONNECT ${host}:${port} failed: ${e.message}`);
      try { clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); } catch { /* ignore */ }
      return;
    }
    if (clientSocket.destroyed) {
      try { upstream.destroy(); } catch { /* ignore */ }
      return;
    }
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head && head.length) upstream.write(head);
    // No idle timeout here: SSE and streaming chat replies can pause for minutes
    // between chunks while the user reads, and a timeout destroyed live streams.
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
    upstream.on("close", () => clientSocket.destroy());
    clientSocket.on("close", () => upstream.destroy());
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  });

  server.on("request", async (req, res) => {
    let target;
    try {
      target = new URL(req.url);
      if (!/^https?:$/.test(target.protocol)) throw new Error("unsupported protocol");
    } catch {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("This is a proxy: send an absolute http:// URL or use CONNECT.");
      return;
    }
    const host = target.hostname;
    const port = Number(target.port) || (target.protocol === "https:" ? 443 : 80);
    let upstream = null;
    try {
      const channel = await channelFor(host);
      if (!channel) {
        res.writeHead(502, { "content-type": "text/plain" });
        res.end("502 Bad Gateway: no egress connection.");
        return;
      }
      upstream = await openTunnel(channel, host, port, { timeoutMs: 20000 });
    } catch (e) {
      log(`proxy ${req.method} ${host}:${port} failed: ${e.message}`);
      res.writeHead(502, { "content-type": "text/plain" });
      res.end("502 Bad Gateway.");
      return;
    }
    // A reset after the request finishes must not surface as an uncaughtException.
    upstream.on("error", () => {});
    const headers = { ...req.headers };
    delete headers["proxy-connection"];
    delete headers["proxy-authorization"];
    headers.host = target.host;
    headers.connection = "close";
    const options = {
      host,
      port,
      method: req.method,
      path: (target.pathname || "/") + (target.search || ""),
      headers,
      agent: false,
      createConnection: () => upstream,
    };
    const ureq = http.request(options, (ures) => {
      if (res.destroyed) {
        // The client is gone: consume and discard the upstream reply so its socket and
        // egress tunnel are released instead of lingering.
        ures.resume();
        return;
      }
      res.writeHead(ures.statusCode || 502, ures.headers);
      ures.pipe(res);
      ures.on("error", () => res.destroy());
    });
    // A hung upstream must not hold this socket (and its egress tunnel) forever.
    ureq.setTimeout(PLAIN_UPSTREAM_TIMEOUT_MS, () => ureq.destroy(new Error("upstream did not answer in time")));
    ureq.on("error", (e) => {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "text/plain" });
        res.end(`502 Bad Gateway: ${e.message}`);
      } else {
        res.destroy();
      }
    });
    // Client went away mid-request or mid-response: abort the upstream too, otherwise
    // the tunnel socket is leaked for as long as the upstream keeps talking.
    const abortUpstream = () => {
      if (!ureq.destroyed) ureq.destroy();
      if (upstream && !upstream.destroyed) upstream.destroy();
    };
    req.on("aborted", abortUpstream);
    res.on("close", () => {
      if (!res.writableEnded) abortUpstream();
      else if (upstream && !upstream.destroyed) upstream.destroy();
    });
    req.pipe(ureq);
  });

  server.on("clientError", (err, socket) => {
    try {
      if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    } catch { /* ignore */ }
  });

  server.on("connection", (socket) => {
    socket.setNoDelay(true);
  });

  return server;
}
