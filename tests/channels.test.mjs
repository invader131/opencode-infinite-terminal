import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "oc-inf-chan-"));
process.env.OPENCODE_INFINITE_HOME = tmpHome;

const { defaultState } = await import("../controller/lib/state.mjs");
const urn = (await import("../controller/lib/channels/urnetwork.mjs")).default;
const urnMod = await import("../controller/lib/channels/urnetwork.mjs");
const psiphonMod = await import("../controller/lib/channels/psiphon.mjs");
const psiphon = psiphonMod.default;
const warpMod = await import("../controller/lib/channels/warp.mjs");
const warp = warpMod.default;
const poolMod = await import("../controller/lib/channels/pool.mjs");
const pool = poolMod.default;
const { MODE_INFO, getChannel, modeInfo } = await import("../controller/lib/channels/index.mjs");
const { parseProxyUrl } = await import("../controller/lib/net.mjs");

function makeCtx(extra = {}) {
  const state = defaultState();
  return {
    state,
    save: () => {},
    log: () => {},
    ...extra,
  };
}

test("URnetwork: happy path creates account, removes stale clients, creates proxy", async () => {
  const calls = [];
  const ctx = makeCtx({
    exitIp: async () => "5.6.7.8",
    apiRequest: async (r) => {
      calls.push(r);
      if (r.path === "/auth/network-create") {
        assert.equal(r.method, "POST");
        assert.equal(r.jwt, null);
        assert.equal(r.body.terms, true);
        return { status: 200, text: JSON.stringify({ network: { by_jwt: "jwt-1" }, seedphrase: "seed" }) };
      }
      if (r.path === "/network/proxies") {
        assert.equal(r.jwt, "jwt-1");
        return { status: 200, text: JSON.stringify({ clients: [{ client_id: "old-1" }] }) };
      }
      if (r.path === "/network/remove-client") {
        assert.equal(r.body.client_id, "old-1");
        return { status: 200, text: "{}" };
      }
      if (r.path === "/network/auth-client") {
        assert.equal(r.jwt, "jwt-1");
        assert.equal(r.body.description, "OpenCode Infinite");
        assert.equal(r.body.device_spec, "opencode");
        assert.deepEqual(r.body.proxy_config.initial_device_state.location.connect_location_id, { best_available: true });
        return {
          status: 200,
          text: JSON.stringify({
            client_id: "new-1",
            proxy_config_result: { http_proxy_url: "http://1.2.3.4:8080/", auth_token: "tok en" },
          }),
        };
      }
      throw new Error("unexpected " + r.path);
    },
  });
  ctx.state.urn.clientId = "prev-9";
  const res = await urn.connect(ctx, {});
  assert.equal(res.ok, true);
  assert.equal(res.ip, "5.6.7.8");
  assert.equal(res.channel.kind, "http");
  assert.equal(res.channel.host, "1.2.3.4");
  assert.equal(res.channel.port, 8080);
  assert.equal(res.channel.user, "tok en");
  assert.equal(res.channel.pass, "x");
  assert.equal(ctx.state.urn.clientId, "new-1");
  assert.ok(fs.existsSync(path.join(tmpHome, "urnetwork.json")));
  const removed = calls.filter((c) => c.path === "/network/remove-client").map((c) => c.body.client_id);
  assert.deepEqual(removed.sort(), ["old-1", "prev-9"]);
  // Account is not created again once stored.
  const ctx2 = makeCtx({ exitIp: async () => "9.9.9.9", apiRequest: ctx.apiRequest });
  ctx2.state.urn.proxy = "http://tok:x@1.2.3.4:8080";
  const res2 = await urn.connect(ctx2, { reuse: true });
  assert.equal(res2.ok, true);
  assert.equal(res2.message, "URnetwork already active");
});

test("URnetwork: HTTP 200 with error object is surfaced", async () => {
  fs.rmSync(path.join(tmpHome, "urnetwork.json"), { force: true });
  const ctx = makeCtx({
    exitIp: async () => null,
    apiRequest: async () => ({ status: 200, text: JSON.stringify({ error: { message: "Too many networks" } }) }),
  });
  const res = await urn.connect(ctx, {});
  assert.equal(res.ok, false);
  assert.equal(res.message, "Too many networks");
});

test("URnetwork: Pro-plan notice is explained", async () => {
  fs.rmSync(path.join(tmpHome, "urnetwork.json"), { force: true });
  const ctx = makeCtx({
    exitIp: async () => null,
    apiRequest: async () => ({
      status: 200,
      text: JSON.stringify({
        error: {
          message:
            "Hosted proxies, including the browser extension, are part of Pro. Get Pro at ur.io. Running many proxies? Ask about the Embed plan: ur.io/embed",
        },
      }),
    }),
  });
  const res = await urn.connect(ctx, {});
  assert.equal(res.ok, false);
  assert.match(res.message, /Pro plan for its hosted proxies/);
  assert.match(res.message, /Pick Psiphon, WARP, Auto or a proxy list/);
});

test("URnetwork: missing proxy url gives the right message", async () => {
  fs.rmSync(path.join(tmpHome, "urnetwork.json"), { force: true });
  const ctx = makeCtx({
    exitIp: async () => null,
    apiRequest: async (r) => {
      if (r.path === "/auth/network-create") return { status: 200, text: JSON.stringify({ network: { by_jwt: "j" } }) };
      if (r.path === "/network/proxies") return { status: 200, text: "{}" };
      return { status: 200, text: JSON.stringify({ client_id: "c", proxy_config_result: {} }) };
    },
  });
  const res = await urn.connect(ctx, {});
  assert.equal(res.ok, false);
  assert.equal(res.message, "URnetwork returned no proxy.");
});

test("URnetwork: non-JSON reply message and buildProxyUrl", async () => {
  fs.rmSync(path.join(tmpHome, "urnetwork.json"), { force: true });
  const ctx = makeCtx({ exitIp: async () => null, apiRequest: async () => ({ status: 200, text: "<html>" }) });
  const res = await urn.connect(ctx, {});
  assert.equal(res.ok, false);
  assert.equal(res.message, "URnetwork answered with something unexpected. Try again later or pick another mode.");
  const url = urnMod.buildProxyUrl("http://edge.example:7124/", "a+b/c=");
  const parsed = parseProxyUrl(url);
  assert.equal(parsed.host, "edge.example");
  assert.equal(parsed.port, 7124);
  assert.equal(parsed.user, "a+b/c=");
  assert.equal(parsed.pass, "x");
  assert.ok(!url.endsWith("/"));
});

test("URnetwork: proxy that never answers is removed and cleared", async () => {
  fs.rmSync(path.join(tmpHome, "urnetwork.json"), { force: true });
  let removed = null;
  const ctx = makeCtx({
    exitIp: async () => null,
    apiRequest: async (r) => {
      if (r.path === "/auth/network-create") return { status: 200, text: JSON.stringify({ network: { by_jwt: "j" } }) };
      if (r.path === "/network/proxies") return { status: 200, text: "{}" };
      if (r.path === "/network/remove-client") { removed = r.body.client_id; return { status: 200, text: "{}" }; }
      return { status: 200, text: JSON.stringify({ client_id: "c9", proxy_config_result: { http_proxy_url: "http://9.9.9.9:80", auth_token: "t" } }) };
    },
  });
  const res = await urn.connect(ctx, {});
  assert.equal(res.ok, false);
  assert.equal(res.message, "URnetwork proxy did not answer.");
  assert.equal(removed, "c9");
  assert.equal(ctx.state.urn.proxy, "");
});

test("Psiphon: buildConfig and nextRegion", () => {
  const cfg = psiphonMod.buildConfig("de", 41200, "C:/x/psiphon");
  assert.equal(cfg.ClientVersion, "45");
  assert.equal(cfg.PropagationChannelId, "92AACC5BABE0944C");
  assert.equal(cfg.SponsorId, "1BC527D3D09985CF");
  assert.equal(cfg.LocalHttpProxyPort, 41200);
  assert.equal(cfg.DisableLocalSocksProxy, true);
  assert.equal(cfg.EgressRegion, "DE");
  assert.equal(cfg.RemoteServerListURLs.length, 4);
  assert.equal(cfg.RemoteServerListURLs[0].OnlyAfterAttempts, 0);
  assert.equal(cfg.ObfuscatedServerListRootURLs.length, 4);
  assert.ok(cfg.RemoteServerListSignaturePublicKey.length > 100);
  assert.ok(!cfg.EgressRegion || cfg.EgressRegion.length === 2);
  const noRegion = psiphonMod.buildConfig("", 41200, "x");
  assert.equal("EgressRegion" in noRegion, false);
  assert.notEqual(psiphonMod.nextRegion("DE", "", () => 0.5), "DE");
  assert.notEqual(psiphonMod.nextRegion("DE", "", () => 0.999), "DE");
  assert.equal(psiphonMod.nextRegion("DE", "us"), "US");
  assert.equal(psiphonMod.parseAppPort('    PsiphonProxyInfo    REG_SZ    {"proxies":[{"proxy":"http=127.0.0.1:49748;https=127.0.0.1:49748"}]}'), 49748);
  assert.equal(psiphonMod.parseAppPort('{"proxies":[]}'), 0);
  assert.equal(psiphonMod.parseAppPort("http=127.0.0.1:0;"), 0);
});

test("Psiphon: the Psiphon app port is used when present", async () => {
  const ctx = makeCtx({
    appPortFn: async () => 49748,
    exitIp: async (ch) => (ch.port === 49748 ? "7.7.7.7" : null),
  });
  const res = await psiphon.connect(ctx, {});
  assert.equal(res.ok, true);
  assert.equal(res.message, "Using the Psiphon app");
  assert.equal(res.channel.port, 49748);
});

test("Psiphon: rotate refuses when the app owns the exit", async () => {
  const ctx = makeCtx({ appPortFn: async () => 49748, exitIp: async () => "7.7.7.7" });
  const res = await psiphon.rotate(ctx);
  assert.equal(res.ok, false);
  assert.match(res.message, /change the region in the app/);
});

test("WARP: payload, conf and registration parsing", () => {
  const keys = warpMod.generateX25519();
  assert.equal(Buffer.from(keys.pub, "base64").length, 32);
  assert.equal(Buffer.from(keys.priv, "base64").length, 32);
  const payload = warpMod.buildWarpPayload("PUB", new Date("2026-12-27T00:00:00Z"));
  assert.equal(payload.key, "PUB");
  assert.equal(payload.tos, "2026-12-27T00:00:00.000Z");
  assert.equal(payload.model, "PC");
  assert.equal(payload.warp_enabled, true);
  const conf = warpMod.buildWarpConf({ address: "172.16.0.2", address6: "2606:4700::1", privateKey: "PRIV", peerKey: "PEER", endpoint: "engage.cloudflareclient.com:2408", port: 41010 });
  assert.match(conf, /^\[Interface\]\nAddress = 172\.16\.0\.2\/32, 2606:4700::1\/128/m);
  assert.match(conf, /PrivateKey = PRIV/);
  assert.match(conf, /Endpoint = engage\.cloudflareclient\.com:2408/);
  assert.match(conf, /AllowedIPs = 0\.0\.0\.0\/0, ::\/0/);
  assert.match(conf, /BindAddress = 127\.0\.0\.1:41010/);
  const good = warpMod.parseRegistration(200, JSON.stringify({
    config: { interface: { addresses: { v4: "172.16.0.2", v6: "2606:4700::1" } }, peers: [{ public_key: "PEER", endpoint: { host: "engage.cloudflareclient.com:2408" } }] },
  }));
  assert.equal(good.ok, true);
  assert.equal(good.peerKey, "PEER");
  assert.equal(warpMod.parseRegistration(200, "{}").ok, false);
  const r429 = warpMod.parseRegistration(429, "{}");
  assert.equal(r429.ok, false);
  assert.match(r429.message, /HTTP 429/);
});

test("WARP: registerWarp posts the exact registration request", async () => {
  let seen = null;
  const ctx = makeCtx({
    warpRequest: async (r) => {
      seen = r;
      return {
        status: 200,
        text: JSON.stringify({
          config: {
            interface: { addresses: { v4: "172.16.0.2", v6: "" } },
            peers: [{ public_key: "PEER", endpoint: { host: "engage.cloudflareclient.com:2408" } }],
          },
        }),
      };
    },
  });
  const res = await warpMod.registerWarp(ctx);
  assert.equal(res.ok, true);
  assert.ok(res.privateKey);
  assert.equal(seen.headers["CF-Client-Version"], "a-6.10-2158");
  assert.equal(seen.headers["User-Agent"], "okhttp/3.12.1");
  assert.equal(JSON.parse(seen.body).warp_enabled, true);
});

test("WARP: endpoints rotate and an endpoint that gave a used exit goes last", () => {
  const returned = "162.159.193.1:500";
  const memory = { cursor: 0, endpoint: "", spent: {} };
  const first = warpMod.endpointCandidates({ returned, memory });
  assert.equal(first[0], returned);
  assert.ok(first.length > 1 && first.length <= warpMod.WARP_TRY_LIMIT);
  assert.equal(new Set(first).size, first.length);
  // engage.cloudflareclient.com:2408 duplicates 162.159.192.1:2408, so it is never a candidate.
  const fromDefault = warpMod.endpointCandidates({ returned: "engage.cloudflareclient.com:2408", memory: { cursor: 0, endpoint: "", spent: {} } });
  assert.equal(fromDefault.includes("engage.cloudflareclient.com:2408"), false);
  assert.equal(fromDefault[0], "162.159.192.1:2408");
  // A rotation that worked starts the next one on the following endpoint, not the same one.
  warpMod.markEndpointWorking(memory, first[0], { returned, saved: "" });
  assert.equal(memory.endpoint, first[0]);
  const second = warpMod.endpointCandidates({ returned, memory });
  assert.equal(second[0], first[1]);
  // An endpoint that handed back an already-used exit IP is set aside...
  const now = 1_000_000_000;
  warpMod.markEndpointSpent(memory, second[0], now);
  assert.equal(memory.spent[second[0]], now);
  const third = warpMod.endpointCandidates({ returned, memory, now: now + 1000 });
  assert.equal(third.includes(second[0]), false);
  // ...but only for the TTL, then it is a candidate again.
  const later = warpMod.endpointCandidates({ returned, memory, now: now + warpMod.ENDPOINT_MEMORY_TTL_MS + 1 });
  assert.equal(later[0], second[0]);
  // When few fresh endpoints are left, the set-aside ones fill the tail of the list.
  const def = "engage.cloudflareclient.com:2408";
  const mem2 = { cursor: 0, endpoint: "", spent: {} };
  const before = warpMod.endpointCandidates({ returned: def, memory: mem2 });
  for (const ep of before.slice(0, 6)) warpMod.markEndpointSpent(mem2, ep, now);
  const after = warpMod.endpointCandidates({ returned: def, memory: mem2, now: now + 1 });
  assert.deepEqual(after.slice(0, 2), before.slice(6));
  // ...and the set-aside endpoints close the list, in the order they were set aside.
  assert.deepEqual(after.slice(-2), [before[0], before[1]]);
});

test("WARP: endpoint attempts skip an endpoint that hands back a used exit and try the next", async () => {
  const spent = [];
  const worked = [];
  const tried = [];
  const res = await warpMod.runEndpointAttempts({
    candidates: ["ep-a", "ep-b", "ep-c"],
    attempt: async (ep) => {
      tried.push(ep);
      if (ep === "ep-a") return { ip: "2a09:bac5:31cc:2432::39b:e7" }; // already used
      if (ep === "ep-b") return { ip: "", error: "wireproxy exited" }; // no answer
      return { ip: "2a09:bac5:31cf:2432::39b:c5" };
    },
    isUsed: (ip) => ip === "2a09:bac5:31cc:2432::39b:e7",
    onSpent: (ep, ip) => spent.push([ep, ip]),
    onWorking: (ep, ip) => worked.push([ep, ip]),
  });
  assert.equal(res.ok, true);
  assert.equal(res.ip, "2a09:bac5:31cf:2432::39b:c5");
  assert.equal(res.skipped, 1);
  assert.deepEqual(tried, ["ep-a", "ep-b", "ep-c"]);
  assert.deepEqual(spent, [["ep-a", "2a09:bac5:31cc:2432::39b:e7"]]);
  assert.deepEqual(worked, [["ep-c", "2a09:bac5:31cf:2432::39b:c5"]]);
});

test("WARP: when every answering endpoint gives a used exit the rotation reports it instead of a used IP", async () => {
  const spent = [];
  const res = await warpMod.runEndpointAttempts({
    candidates: ["ep-a", "ep-b", "ep-c"],
    attempt: async (ep) => (ep === "ep-b" ? { ip: "", error: "no handshake" } : { ip: "2a09:bac5:31cc:2432::39b:e7" }),
    isUsed: () => true,
    onSpent: (ep) => spent.push(ep),
  });
  assert.equal(res.ok, false);
  assert.equal(res.exhausted, true); // every endpoint that answered gave a used IP
  assert.equal("ip" in res, false);
  assert.match(res.message, /Every WARP address that answered gave an exit IP this run already used/);
  assert.match(res.message, /Other addresses did not answer: no handshake/);
  assert.deepEqual(spent, ["ep-a", "ep-c"]);
});

test("WARP: all endpoints answering with used exits reports no other-address note", async () => {
  const res = await warpMod.runEndpointAttempts({
    candidates: ["ep-a", "ep-b"],
    attempt: async () => ({ ip: "2a09:bac5:31cc:2432::39b:e7" }),
    isUsed: () => true,
  });
  assert.equal(res.ok, false);
  assert.equal(res.exhausted, true);
  assert.match(res.message, /Every WARP address that answered gave an exit IP/);
  assert.doesNotMatch(res.message, /Other addresses/);
});

test("WARP: a config error stops the endpoint attempts at once", async () => {
  const tried = [];
  const res = await warpMod.runEndpointAttempts({
    candidates: ["ep-a", "ep-b"],
    attempt: async (ep) => {
      tried.push(ep);
      return { stop: "WARP config: disk full" };
    },
    isUsed: () => false,
  });
  assert.equal(res.ok, false);
  assert.equal(res.message, "WARP config: disk full");
  assert.deepEqual(tried, ["ep-a"]);
});

test("WARP: an exit IP already used this run is recognised", () => {
  const ctx = makeCtx({});
  ctx.state.usedIps.push("2a09:bac5:31cc:2432::39b:e7");
  ctx.state.burned.push("2a09:bac5:31cb:295f::41f:4a");
  ctx.state.current = { ip: "2a09:bac5:31cd:295f::41f:66" };
  assert.equal(warpMod.isUsedExit(ctx, "2a09:bac5:31cc:2432::39b:e7"), true);
  assert.equal(warpMod.isUsedExit(ctx, "2a09:bac5:31cb:295f::41f:4a"), true);
  assert.equal(warpMod.isUsedExit(ctx, "2a09:bac5:31cd:295f::41f:66"), true);
  assert.equal(warpMod.isUsedExit(ctx, "2a09:bac5:31cf:2432::39b:c5"), false);
  assert.equal(warpMod.isUsedExit(ctx, ""), false);
});

test("WARP: a burned IPv6 exit also burns its /64, the gateway's free-limit key", () => {
  const ctx = makeCtx({});
  ctx.state.burned.push("2a09:bac5:1009:295f::41f:7");
  // Another address in the same /64 would be counted against the same daily allowance.
  assert.equal(warpMod.isUsedExit(ctx, "2a09:bac5:1009:295f::41f:a"), true);
  assert.equal(warpMod.isUsedExit(ctx, "2A09:BAC5:1009:295F::9999:1"), true);
  // A different /64 (the third group differs) is a different allowance.
  assert.equal(warpMod.isUsedExit(ctx, "2a09:bac5:100a:295f::41f:a"), false);
  // An ordinary used address only blocks itself, not its /64.
  ctx.state.usedIps.push("2a09:bac5:100a:295f::41f:1");
  assert.equal(warpMod.isUsedExit(ctx, "2a09:bac5:100a:295f::41f:2"), false);
});

test("WARP: the saved profile is parsed from a conf and read back from warp-profile.json", () => {
  const dir = path.join(process.env.OPENCODE_INFINITE_HOME, "warp");
  fs.mkdirSync(dir, { recursive: true });
  const conf = warpMod.buildWarpConf({
    address: "172.16.0.2",
    address6: "2606:4700:110::1",
    privateKey: "PRIV",
    peerKey: "PEER",
    endpoint: "162.159.192.1:854",
    port: 41010,
  });
  assert.match(conf, /MTU = 1280/);
  assert.match(conf, /PersistentKeepalive = 15/);
  const parsed = warpMod.parseWarpConf(conf);
  assert.deepEqual(parsed, {
    address: "172.16.0.2",
    address6: "2606:4700:110::1",
    privateKey: "PRIV",
    peerKey: "PEER",
    endpoint: "162.159.192.1:854",
  });
  assert.equal(warpMod.parseWarpConf(""), null);
  // readWarpProfile migrates an older install that only has wireproxy.conf.
  fs.writeFileSync(path.join(dir, "wireproxy.conf"), conf, "utf8");
  const migrated = warpMod.readWarpProfile();
  assert.equal(migrated.address, "172.16.0.2");
  assert.equal(migrated.endpoint, "162.159.192.1:854");
  assert.equal(fs.existsSync(warpMod.profilePath()), true);
  // A later endpoint change is persisted and read back instead of the conf.
  warpMod.writeWarpProfile({ ...migrated, endpoint: "162.159.192.1:500" });
  assert.equal(warpMod.readWarpProfile().endpoint, "162.159.192.1:500");
});

test("WARP: a 429 registration starts a cooldown and blocks further registration calls", async () => {
  let calls = 0;
  const ctx = makeCtx({
    warpRequest: async () => {
      calls += 1;
      return { status: 429, text: "{}" };
    },
  });
  const first = await warpMod.registerWarp(ctx);
  assert.equal(first.ok, false);
  assert.equal(first.rateLimited, true);
  assert.match(first.message, /HTTP 429/);
  assert.match(first.message, /Cooling down/);
  assert.equal(warpMod.registrationBlocked(ctx), true);
  const before = ctx.state.warp.regBlockedUntil;
  assert.ok(before > Date.now() + 14 * 60 * 1000);
  const second = await warpMod.registerWarp(ctx);
  assert.equal(second.ok, false);
  assert.equal(second.rateLimited, true);
  assert.equal(calls, 1); // the second call never reached Cloudflare
  // Once the cooldown has passed, registration is tried again.
  assert.equal(warpMod.registrationBlocked(ctx, before + 1), false);
});

test("exitKey: IPv4 is exact, IPv6 is the /64 prefix", async () => {
  const { exitKey } = await import("../controller/lib/state.mjs");
  assert.equal(exitKey("198.51.100.147"), "v4:198.51.100.147");
  assert.equal(exitKey("2a09:bac5:1009:295f::41f:7"), "v6:2a09:bac5:1009:295f");
  assert.equal(exitKey("2a09:bac5:1009:295f:1:2:3:4"), "v6:2a09:bac5:1009:295f");
  assert.equal(exitKey("2a09:bac5:100a:295f::41f:7"), "v6:2a09:bac5:100a:295f");
  assert.equal(exitKey("2a09:bac5:0009:295f::1"), "v6:2a09:bac5:9:295f");
  assert.equal(exitKey(""), "");
});

test("Pool: proxies and socks5 pick working candidates and stop when exhausted", async () => {
  poolMod.resetPoolState();
  const ctx = makeCtx({
    exitIp: async (ch) => (ch.port === 8081 ? "8.8.8.1" : null),
  });
  ctx.state.settings.proxies = "1.1.1.1:8080\n2.2.2.2:8081";
  const res = await pool.connect(ctx);
  assert.equal(res.ok, true);
  assert.equal(res.ip, "8.8.8.1");
  assert.equal(res.channel.port, 8081);
  // Same IP is now used: next rotation finds only already-used candidates.
  ctx.state.usedIps.push("8.8.8.1");
  const res2 = await pool.rotate(ctx);
  assert.equal(res2.ok, false);
  assert.equal(res2.exhausted, true);

  poolMod.resetPoolState();
  const sctx = makeCtx({
    exitIp: async (ch) => (ch.user === "u" && ch.pass === "p" && ch.kind === "socks5" ? "9.9.9.9" : null),
  });
  sctx.state.settings.socks = "3.3.3.3:1080:u:p";
  const sres = await sock5().connect(sctx);
  assert.equal(sres.ok, true);
  assert.equal(sres.channel.kind, "socks5");
  assert.equal(sres.channel.user, "u");
});

function sock5() {
  return poolMod.socks5Channel;
}

test("Registry lists modes with their descriptions", () => {
  assert.equal(MODE_INFO.length, 11);
  const ids = MODE_INFO.map((m) => m.id);
  for (const id of ["auto", "warp", "tor", "proxy", "socks5", "mullvad", "windscribe", "psiphon", "lantern", "urnetwork", "none"]) {
    assert.ok(ids.includes(id), id);
  }
  for (const m of MODE_INFO) {
    assert.ok(getChannel(m.id), m.id);
    assert.ok(m.label && m.description.length > 10, m.id);
  }
  assert.match(modeInfo("urnetwork").description, /Residential exits/);
  assert.match(modeInfo("auto").description, /Tries WARP, Psiphon and Lantern/);
  assert.equal(modeInfo("auto").group, "basic");
  assert.equal(modeInfo("none").group, "basic");
  assert.equal(modeInfo("psiphon").group, "advanced");
});
