import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http2 from "node:http2";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "oc-inf-apps-"));
process.env.OPENCODE_INFINITE_HOME = tmpHome;

const { defaultState } = await import("../controller/lib/state.mjs");
const lanternMod = await import("../controller/lib/channels/lantern.mjs");
const mullvadMod = await import("../controller/lib/channels/mullvad.mjs");
const windscribeMod = await import("../controller/lib/channels/windscribe.mjs");
const wholePc = await import("../controller/lib/channels/wholepc.mjs");
const procMod = await import("../controller/lib/proc.mjs");
const { envWithoutProxy } = await import("../controller/lib/proc.mjs");
const { getChannel } = await import("../controller/lib/channels/index.mjs");

const lantern = lanternMod.default;

function makeCtx(extra = {}) {
  return { state: defaultState(), save: () => {}, log: () => {}, exitIp: async () => "9.9.9.9", ...extra };
}

const SERVERS = [
  { tag: "srv-1", location: { country: "A", city: "a" } },
  { tag: "srv-2", location: { country: "B", city: "b" } },
  { tag: "srv-3", location: { country: "C", city: "c" } },
];

// In-memory model of the Lantern IPC: settings, split-tunnel filter and VPN status.
function lanternFake(initial = {}) {
  const calls = [];
  // Invariant: the split tunnel is never switched off or emptied while the tunnel is up,
  // because Lantern would then route the whole PC through the VPN.
  const violations = [];
  const store = {
    status: "disconnected",
    tag: "",
    settings: {},
    filters: [],
    ...initial,
  };
  const fn = async (method, route, body) => {
    calls.push(`${method} ${route}${body ? ` ${JSON.stringify(body)}` : ""}`);
    if (route === "/vpn/status") return { status: 200, body: JSON.stringify(store.status) };
    if (route === "/servers") return { status: 200, body: JSON.stringify(SERVERS) };
    if (route === "/settings" && method === "GET") return { status: 200, body: JSON.stringify(store.settings) };
    if (route === "/settings" && method === "PATCH") {
      if (store.status === "connected" && body.split_tunnel === false) {
        violations.push(`split tunnel disabled while connected: ${JSON.stringify(body)}`);
      }
      Object.assign(store.settings, body);
      return { status: 200, body: JSON.stringify(store.settings) };
    }
    if (route === "/split-tunnel" && method === "GET") {
      return { status: 200, body: JSON.stringify({ ProcessName: store.filters }) };
    }
    if (route === "/split-tunnel" && method === "POST") {
      for (const n of body.ProcessName || []) if (!store.filters.includes(n)) store.filters.push(n);
      return { status: 200, body: "" };
    }
    if (route === "/split-tunnel" && method === "DELETE") {
      if (store.status === "connected") violations.push(`filter removed while connected: ${JSON.stringify(body)}`);
      store.filters = store.filters.filter((n) => !(body.ProcessName || []).includes(n));
      return { status: 200, body: "" };
    }
    if (route === "/vpn/connect") {
      // Real Lantern refuses a second connect while a tunnel is up.
      if (store.status === "connected") {
        return { status: 400, body: "failed to connect VPN: tunnel already connected" };
      }
      store.tag = body.tag;
      store.status = "connected";
      return { status: 200, body: "" };
    }
    if (route === "/vpn/disconnect") {
      store.status = "disconnected";
      return { status: 200, body: "" };
    }
    return { status: 200, body: "" };
  };
  return { calls, store, violations, fn };
}

test("envWithoutProxy strips every proxy variable and keeps the rest", () => {
  const env = envWithoutProxy({
    PATH: "C:\\x",
    HTTP_PROXY: "http://127.0.0.1:41080",
    HTTPS_PROXY: "http://127.0.0.1:41080",
    ALL_PROXY: "socks5://x",
    NO_PROXY: "localhost",
    FTP_PROXY: "http://127.0.0.1:41080",
    http_proxy: "http://127.0.0.1:41080",
    https_proxy: "http://127.0.0.1:41080",
    all_proxy: "x",
    no_proxy: "localhost",
    ftp_proxy: "http://127.0.0.1:41080",
    HOME: "h",
  });
  assert.deepEqual(env, { PATH: "C:\\x", HOME: "h" });
});

// ---------------------------------------------------------------------------------------
// Mullvad: driven headless through its own CLI. The fake models the daemon state the way
// `mullvad status -j` reports it.
// ---------------------------------------------------------------------------------------
const RELAY_TEXT = [
  "Albania (al)",
  "\tTirana (tia) @ 41.32795°N, 19.81902°W",
  "\t\tal-tia-wg-001 (198.51.100.21, 2001:db8::1) - hosted by iRegister (rented)",
  "\t\tal-tia-ovpn-001 (198.51.100.22) - hosted by iRegister (rented)",
  "Sweden (se)",
  "\tGothenburg (got) @ 57.7°N, 11.9°E",
  "\t\tse-got-wg-004 (1.2.3.4, 2001:db8::2) - hosted by 31173",
  "\tStockholm (sto) @ 59.3°N, 18.1°E",
  "\t\tse-sto-wg-001 (1.2.3.5, 2001:db8::3) - hosted by 31173",
].join("\n");

function mullvadFake({ loggedIn = true, state = "disconnected", probed = ["198.51.100.7"] } = {}) {
  const calls = [];
  const queue = [...probed];
  const store = { state, hostname: "", city: "Tirana", country: "Albania", ip: "", exitIp: state === "connected" };
  const run = async (args) => {
    const line = args.join(" ");
    calls.push(line);
    if (line === "status -j") {
      const location =
        store.state === "connected"
          ? { ipv4: store.ip, mullvad_exit_ip: true, hostname: store.hostname, city: store.city, country: store.country }
          : { ipv4: "203.0.113.77", mullvad_exit_ip: false, hostname: null, city: "Warsaw", country: "Poland" };
      return { ok: true, code: 0, out: JSON.stringify({ state: store.state, details: { location } }), err: "" };
    }
    if (line === "account get") {
      return loggedIn
        ? { ok: true, code: 0, out: "Account number: 1234 5678 9012\nExpires at: 2027-01-01", err: "" }
        : { ok: true, code: 0, out: "Not logged in on any account", err: "" };
    }
    if (line === "relay list") return { ok: true, code: 0, out: RELAY_TEXT, err: "" };
    if (line.startsWith("relay set location ")) {
      store.pending = args[3];
      return { ok: true, code: 0, out: "", err: "" };
    }
    if (line === "disconnect") {
      store.state = "disconnected";
      return { ok: true, code: 0, out: "", err: "" };
    }
    if (line === "connect --wait") {
      store.state = "connected";
      store.hostname = store.pending || "";
      store.ip = queue.shift() || "";
      const parts = store.hostname.split("-");
      store.country = parts[0] === "se" ? "Sweden" : "Albania";
      store.city = parts[1] === "got" ? "Gothenburg" : parts[1] === "sto" ? "Stockholm" : "Tirana";
      return { ok: true, code: 0, out: "", err: "" };
    }
    return { ok: true, code: 0, out: "", err: "" };
  };
  return { calls, store, run };
}

test("Mullvad: status JSON, relay list and relay pick parsing", () => {
  const st = mullvadMod.parseMullvadStatus(
    JSON.stringify({
      state: "connected",
      details: { location: { ipv4: "198.51.100.21", mullvad_exit_ip: true, hostname: "al-tia-wg-001", city: "Tirana", country: "Albania" } },
    }),
  );
  assert.deepEqual(
    { state: st.state, ip: st.ip, exitIp: st.exitIp, hostname: st.hostname, city: st.city, country: st.country },
    { state: "connected", ip: "198.51.100.21", exitIp: true, hostname: "al-tia-wg-001", city: "Tirana", country: "Albania" },
  );
  assert.equal(mullvadMod.parseMullvadStatus("Disconnected\n    Visible location: Poland, Warsaw. IPv4: 203.0.113.77").state, "disconnected");
  assert.equal(mullvadMod.parseMullvadStatus("Connecting to se-got-wg-004").state, "connecting");
  assert.equal(mullvadMod.parseMullvadStatus("Error: Management RPC server or client error"), null);
  assert.equal(mullvadMod.parseMullvadStatus(""), null);

  const relays = mullvadMod.parseMullvadRelays(RELAY_TEXT);
  assert.deepEqual(relays.map((r) => r.hostname), ["al-tia-wg-001", "se-got-wg-004", "se-sto-wg-001"]);
  assert.equal(relays[2].country, "Sweden");
  assert.equal(relays[2].city, "Stockholm");

  // country filter, then off the current relay; a fixed random picks deterministically.
  const pick = mullvadMod.pickMullvadRelay(relays, { country: "se", excludeHostname: "se-got-wg-004", random: () => 0 });
  assert.equal(pick.hostname, "se-sto-wg-001");
  assert.equal(mullvadMod.pickMullvadRelay(relays, { country: "al", random: () => 0 }).hostname, "al-tia-wg-001");
  assert.equal(mullvadMod.pickMullvadRelay([{ hostname: "se-got-wg-004" }], { excludeHostname: "se-got-wg-004" }), null);
  assert.equal(mullvadMod.pickMullvadRelay([], {}), null);
});

test("Mullvad: connect starts the tunnel through a relay and a probe, and marks the whole-PC tunnel", async () => {
  wholePc.clearWholePcMarker();
  const fake = mullvadFake({ probed: ["198.51.100.7"] });
  const ch = mullvadMod.createMullvadChannel({ platform: "win32", exe: () => "mullvad.exe", run: fake.run, random: () => 0, sleep: async () => {}, ensureService: async () => ({ ok: true, state: "RUNNING" }) });
  const ctx = makeCtx({ exitIp: async () => "198.51.100.7" });
  const res = await ch.connect(ctx);
  assert.equal(res.ok, true);
  assert.equal(res.ip, "198.51.100.7");
  assert.deepEqual(res.channel, { kind: "direct" });
  assert.match(res.message, /Mullvad Tirana/);
  assert.ok(fake.calls.includes("relay set location al-tia-wg-001"));
  assert.ok(fake.calls.includes("disconnect"));
  assert.ok(fake.calls.includes("connect --wait"));
  assert.equal(wholePc.readWholePcMarker().mode, "mullvad");

  // stop() is what the controller calls on mode switch / shutdown: it drops the tunnel.
  fake.store.state = "connected";
  await ch.stop({ state: { ...defaultState(), current: { mode: "mullvad", ip: "198.51.100.7" } } });
  assert.equal(fake.store.state, "disconnected");
  assert.equal(wholePc.readWholePcMarker(), null);
});

test("Mullvad: not logged in returns a clear message and touches no relay", async () => {
  wholePc.clearWholePcMarker();
  const fake = mullvadFake({ loggedIn: false });
  const ch = mullvadMod.createMullvadChannel({ platform: "win32", exe: () => "mullvad.exe", run: fake.run, sleep: async () => {}, ensureService: async () => ({ ok: true }) });
  const ctx = makeCtx();
  const res = await ch.connect(ctx);
  assert.equal(res.ok, false);
  assert.match(res.message, /not logged in/i);
  const rot = await ch.rotate(ctx);
  assert.equal(rot.ok, false);
  assert.match(rot.message, /not logged in/i);
  assert.equal(fake.calls.some((c) => c.startsWith("relay set") || c.startsWith("connect")), false);
  assert.equal(wholePc.readWholePcMarker(), null);
});

test("Mullvad: rotate moves to another relay and refuses the same exit IP", async () => {
  wholePc.clearWholePcMarker();
  const fake = mullvadFake({ state: "connected" });
  fake.store.hostname = "al-tia-wg-001";
  fake.store.ip = "203.0.113.1";
  const ch = mullvadMod.createMullvadChannel({ platform: "win32", exe: () => "mullvad.exe", run: fake.run, random: () => 0, sleep: async () => {}, ensureService: async () => ({ ok: true }) });
  const ctx = makeCtx({ exitIp: async () => "198.51.100.8" });
  ctx.state.current = { mode: "mullvad", ip: "198.51.100.7" };
  const res = await ch.rotate(ctx);
  assert.equal(res.ok, true);
  assert.equal(res.ip, "198.51.100.8");
  // The relay that was connected before is never picked again right away.
  const setLine = fake.calls.find((c) => c.startsWith("relay set location"));
  assert.ok(setLine);
  assert.notEqual(setLine, "relay set location al-tia-wg-001");

  // Same exit IP again: the rotation is refused (the engine will try another attempt).
  const same = mullvadFake({ state: "connected" });
  same.store.hostname = "se-got-wg-004";
  same.store.ip = "203.0.113.1";
  const ch2 = mullvadMod.createMullvadChannel({ platform: "win32", exe: () => "mullvad.exe", run: same.run, random: () => 0, sleep: async () => {}, ensureService: async () => ({ ok: true }) });
  const ctxSame = makeCtx({ exitIp: async () => "198.51.100.7" });
  ctxSame.state.current = { mode: "mullvad", ip: "198.51.100.7" };
  const rot = await ch2.rotate(ctxSame);
  assert.equal(rot.ok, false);
  assert.equal(rot.sameIp, true);
});

test("Mullvad: stop does nothing when this tool did not turn the tunnel on", async () => {
  wholePc.clearWholePcMarker();
  const fake = mullvadFake();
  const ch = mullvadMod.createMullvadChannel({ platform: "win32", exe: () => "mullvad.exe", run: fake.run, sleep: async () => {}, ensureService: async () => ({ ok: true }) });
  await ch.stop({ state: { ...defaultState(), current: { mode: "auto", ip: "1.1.1.1" } } });
  assert.deepEqual(fake.calls, []);
});

// ---------------------------------------------------------------------------------------
// Windscribe: the CLI needs the Qt app behind it. The fake models the status lines, the
// location list, the app process and the CLI calls.
// ---------------------------------------------------------------------------------------
const WS_LOCATIONS = [
  "Best Location - Jardin (10 Gbps)",
  "US East - Miami - Snow (10 Gbps)",
  "US East - New York - Empire (Pro) (10 Gbps)",
  "Europe - Frankfurt - Down (Disabled)",
  "Canada East - Toronto - Comfort Zone (10 Gbps)",
  "France - Paris - Jardin (10 Gbps)",
].join("\n");

function windscribeFake({ loggedIn = true, running = true, connected = false, city = "", ip = "198.51.100.101", probed = ["198.51.100.10", "203.0.113.20", "192.0.2.30"], locations = WS_LOCATIONS, failCities = [] } = {}) {
  const calls = [];
  const queue = [...probed];
  let probeIdx = 0;
  const store = {
    login: loggedIn ? "Logged in" : "Logged out",
    connected,
    city,
    ip: connected ? ip : "203.0.113.77 (public)",
  };
  const app = { running };
  const cityFor = (arg) => {
    const hit = windscribeMod
      .parseWindscribeLocations(locations)
      .find((l) => l.city.toLowerCase() === String(arg).toLowerCase() || l.nickname.toLowerCase() === String(arg).toLowerCase());
    return hit ? hit.city : arg;
  };
  const run = async (args) => {
    const line = args.join(" ");
    calls.push(line);
    if (line === "status") {
      const connection = store.connected ? `Connected to ${store.city}` : "Disconnected";
      const ipLine = store.connected ? `${store.ip} (VPN)` : "203.0.113.77 (public)";
      return {
        ok: true,
        code: 0,
        out: `Login:       ${store.login}\nConnection:  ${connection}\nIP:          ${ipLine}\nFirewall:    Off\nData usage:  66.45 kB / 2.00 GB\nInternet:    Available\n`,
        err: "",
      };
    }
    if (line === "locations") return { ok: true, code: 0, out: locations, err: "" };
    if (line.startsWith("connect")) {
      const arg = args[1] || "best";
      const cityName = arg === "best" ? "Miami" : cityFor(arg);
      if (!loggedIn || failCities.includes(cityName)) {
        store.connected = false;
        return { ok: false, code: 1, out: "", err: `Could not connect to ${cityName}` };
      }
      store.connected = true;
      store.city = cityName;
      return { ok: true, code: 0, out: `Connected to ${cityName}`, err: "" };
    }
    if (line === "disconnect") {
      store.connected = false;
      store.city = "";
      return { ok: true, code: 0, out: "", err: "" };
    }
    return { ok: true, code: 0, out: "", err: "" };
  };
  return { calls, store, app, run, nextProbe: () => queue[Math.min(probeIdx++, queue.length - 1)] };
}

function windscribeChannel(fake, extra = {}) {
  return windscribeMod.createWindscribeChannel({
    platform: "win32",
    exe: () => "windscribe-cli.exe",
    run: fake.run,
    exitIp: async () => fake.nextProbe(),
    sleep: async () => {},
    random: () => 0,
    appRunning: () => fake.app.running,
    launchApp: () => {
      fake.app.running = true;
      return true;
    },
    hideWindows: () => true,
    quitApp: (name) => {
      fake.quitting = name;
      fake.app.running = false;
    },
    stopService: (name) => {
      fake.stoppedService = name;
    },
    ensureService: async () => ({ ok: true, state: "RUNNING" }),
    ...extra,
  });
}

test("Windscribe: status and location parsing", () => {
  const connected = windscribeMod.parseWindscribeStatus(
    "Login:       Logged in\nConnection:  Connected to Miami (checking the connection)\nProtocol:    wireguard:443\nIP:          198.51.100.102 (VPN)\nFirewall:    Off\nData usage:  1.2 MB / 2.00 GB\nInternet:    Available\n",
  );
  assert.equal(connected.loggedIn, true);
  assert.equal(connected.connected, true);
  assert.equal(connected.connectedTo, "Miami");
  assert.equal(connected.vpnIp, "198.51.100.102");
  assert.equal(connected.dataUsage, "1.2 MB / 2.00 GB");

  const off = windscribeMod.parseWindscribeStatus("Login:       Logged in\nConnection:  Disconnected\nIP:          203.0.113.77 (public)\nInternet:    Available\n");
  assert.equal(off.connected, false);
  assert.equal(off.publicIp, "203.0.113.77");
  assert.equal(off.vpnIp, "");

  const out = windscribeMod.parseWindscribeStatus("Login:       Error: Rate limited\n");
  assert.equal(out.loggedIn, false);
  assert.equal(out.loginError, "Error: Rate limited");
  assert.match(windscribeMod.loginMessage(out), /not logged in \(Error: Rate limited\)/);

  const locs = windscribeMod.parseWindscribeLocations(WS_LOCATIONS);
  assert.deepEqual(
    locs.map((l) => `${l.region}|${l.city}|${l.pro ? "pro" : "free"}${l.disabled ? "|disabled" : ""}`),
    [
      "Best Location|Jardin|free",
      "US East|Miami|free",
      "US East|New York|pro",
      "Europe|Frankfurt|free|disabled",
      "Canada East|Toronto|free",
      "France|Paris|free",
    ],
  );
  // free and enabled only, off the current city, then off the ones already tried.
  const pick = windscribeMod.pickWindscribeLocation(locs, { currentCity: "Miami", random: () => 0 });
  assert.equal(pick.city, "Toronto");
  const next = windscribeMod.pickWindscribeLocation(locs, { currentCity: "Miami", excludeCities: ["Toronto"], random: () => 0 });
  assert.equal(next.city, "Paris");
});

test("Windscribe: connect starts the app hidden, connects and verifies the exit through the TUN", async () => {
  const fake = windscribeFake({ running: false, probed: ["198.51.100.10"] });
  const launch = [];
  const hide = [];
  const ch = windscribeChannel(fake, {
    launchApp: () => {
      launch.push(Date.now());
      fake.app.running = true;
      return true;
    },
    hideWindows: (name, opts) => {
      hide.push(name);
      return true;
    },
  });
  wholePc.clearWholePcMarker();
  const res = await ch.connect(makeCtx({ exitIp: async () => "198.51.100.10" }));
  assert.equal(res.ok, true);
  assert.equal(res.ip, "198.51.100.10");
  assert.deepEqual(res.channel, { kind: "direct" });
  assert.equal(res.message, "Windscribe Miami");
  assert.deepEqual(launch.length, 1);
  assert.deepEqual(hide, ["Windscribe"]);
  assert.ok(fake.calls.includes("connect best"));
  assert.equal(wholePc.readWholePcMarker().mode, "windscribe");
  // stop drops the tunnel, closes the app and stops the service
  fake.store.connected = true;
  await ch.stop({ state: { ...defaultState(), current: { mode: "windscribe", ip: "198.51.100.10" } } });
  assert.equal(fake.store.connected, false);
  assert.equal(fake.quitting, "Windscribe.exe");
  assert.equal(fake.stoppedService, "WindscribeService");
  assert.equal(wholePc.readWholePcMarker(), null);
});

test("Windscribe: logged out or service failure explains what to do", async () => {
  const out = windscribeFake({ loggedIn: false });
  const chOut = windscribeChannel(out);
  const res = await chOut.connect(makeCtx());
  assert.equal(res.ok, false);
  assert.match(res.message, /not logged in/i);
  assert.equal(out.calls.some((c) => c.startsWith("connect")), false);

  const down = windscribeFake({ running: false });
  const launches = [];
  const chDown = windscribeChannel(down, {
    ensureService: async () => ({ ok: false, message: "The Windows service WindscribeService could not be started (sc exit 5)." }),
    launchApp: () => {
      launches.push(1);
      return true;
    },
  });
  const res2 = await chDown.connect(makeCtx());
  assert.equal(res2.ok, false);
  assert.match(res2.message, /WindscribeService/);
  assert.equal(launches.length, 0);
});

test("Windscribe: a tunnel whose probe still shows the old IP is refused and rotated to another location", async () => {
  wholePc.clearWholePcMarker();
  // probe always answers the old IP: no location may be reported as a new exit.
  const stuck = windscribeFake({ connected: true, city: "Miami", ip: "198.51.100.103" });
  const chStuck = windscribeChannel(stuck);
  const ctxStuck = makeCtx({ exitIp: async () => "198.51.100.10" });
  ctxStuck.state.current = { mode: "windscribe", ip: "198.51.100.10" };
  const rot = await chStuck.rotate(ctxStuck);
  assert.equal(rot.ok, false);
  assert.match(rot.message, /different location/i);
  assert.equal(wholePc.readWholePcMarker(), null);

  // rotate: picks a free city off the current one; the probe gives a fresh IP.
  const fake = windscribeFake({ connected: true, city: "Miami", ip: "198.51.100.101" });
  const ch = windscribeChannel(fake);
  const ctx2 = makeCtx({ exitIp: async () => "203.0.113.20" });
  ctx2.state.current = { mode: "windscribe", ip: "198.51.100.10" };
  const res = await ch.rotate(ctx2);
  assert.equal(res.ok, true);
  assert.equal(res.ip, "203.0.113.20");
  assert.equal(res.message, "Windscribe Toronto");
  assert.ok(fake.calls.includes("connect Toronto"));
  assert.equal(wholePc.readWholePcMarker().mode, "windscribe");
});

test("Windscribe: stop does nothing when this tool did not turn the tunnel on", async () => {
  wholePc.clearWholePcMarker();
  const fake = windscribeFake();
  const ch = windscribeChannel(fake);
  await ch.stop({ state: { ...defaultState(), current: { mode: "auto", ip: "1.1.1.1" } } });
  assert.deepEqual(fake.calls, []);
  assert.equal(fake.quitting, undefined);
});

test("whole-PC marker: written, read back and only cleared by the same mode", () => {
  wholePc.clearWholePcMarker();
  assert.equal(wholePc.readWholePcMarker(), null);
  wholePc.writeWholePcMarker("mullvad");
  assert.equal(wholePc.readWholePcMarker().mode, "mullvad");
  assert.equal(wholePc.clearWholePcMarker("windscribe"), false);
  assert.equal(wholePc.readWholePcMarker().mode, "mullvad");
  assert.equal(wholePc.clearWholePcMarker("mullvad"), true);
  assert.equal(wholePc.readWholePcMarker(), null);
});

test("proc: runCapture reports exit code and output, hideWindowsCommand encodes a safe script", () => {
  const ok = procMod.runCapture(process.execPath, ["-e", "console.log('hi')"], { timeoutMs: 10000 });
  assert.equal(ok.ok, true);
  assert.equal(ok.out.trim(), "hi");
  const bad = procMod.runCapture(process.execPath, ["-e", "console.error('nope'); process.exit(3)"], { timeoutMs: 10000 });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 3);
  assert.match(bad.err, /nope/);
  const missing = procMod.runCapture("definitely-not-a-real-program-xyz.exe", [], { timeoutMs: 3000 });
  assert.equal(missing.ok, false);

  const cmd = procMod.hideWindowsCommand("Windscribe", 5000);
  assert.equal(cmd.exe, "powershell.exe");
  const encoded = cmd.args[cmd.args.length - 1];
  const script = Buffer.from(encoded, "base64").toString("utf16le");
  assert.match(script, /Get-Process -Name 'Windscribe'/);
  assert.match(script, /ShowWindow\(h, 0\)/);
  assert.match(script, /AddMilliseconds\(5000\)/);
  // A hostile name is trimmed to letters/digits so it cannot break out of the script.
  const evil = procMod.hideWindowsCommand("Foo'; calc; '", 1000);
  const evilScript = Buffer.from(evil.args[evil.args.length - 1], "base64").toString("utf16le");
  assert.match(evilScript, /Get-Process -Name 'Foocalc'/);
  assert.equal(procMod.hideWindowsCommand("!!!", 1000), null);
});

test("proc: Linux keep-awake command and listening-PID parsing", () => {
  // Keep-awake: systemd-inhibit idle+sleep on Linux only; nothing on Windows.
  const ka = procMod.keepAwakeCommand("linux");
  assert.equal(ka.exe, "systemd-inhibit");
  assert.ok(ka.args.includes("--what=idle:sleep"));
  assert.ok(ka.args.includes("--mode=block"));
  assert.deepEqual(ka.args.slice(-2), ["sleep", "infinity"]);
  assert.equal(procMod.keepAwakeCommand("win32"), null);
  assert.equal(procMod.keepAwakeCommand("darwin"), null);
  // On Windows startKeepAwake is a no-op that does not spawn anything.
  if (process.platform === "win32") assert.equal(procMod.startKeepAwake(), null);

  // ss -ltnpH output: the pid comes from the users:(("node",pid=1234,fd=20)) column.
  const ssOut =
    'LISTEN 0      511        127.0.0.1:41080      0.0.0.0:*    users:(("node",pid=4321,fd=20))\n';
  const calls = [];
  const fakeRun = (exe, args) => {
    calls.push(`${exe} ${args.join(" ")}`);
    if (exe === "ss") return { ok: true, code: 0, out: ssOut, err: "" };
    return { ok: true, code: 0, out: "", err: "" };
  };
  assert.deepEqual(procMod.listeningPidsLinux(41080, fakeRun), [4321]);
  assert.equal(calls[0], "ss -ltnpH sport = :41080");

  // Two listeners, own pid skipped.
  const two = 'LISTEN 0 511 127.0.0.1:41080 0.0.0.0:* users:(("node",pid=111,fd=1),("node",pid=222,fd=2))\n';
  assert.deepEqual(procMod.listeningPidsLinux(41080, () => ({ ok: true, code: 0, out: two, err: "" })), [111, 222]);

  // No ss output for the port: falls back to lsof -t.
  const lsofCalls = [];
  const lsofRun = (exe, args) => {
    lsofCalls.push(exe);
    if (exe === "ss") return { ok: true, code: 0, out: "", err: "" };
    return { ok: true, code: 0, out: "777\n", err: "" };
  };
  assert.deepEqual(procMod.listeningPidsLinux(41081, lsofRun), [777]);
  assert.deepEqual(lsofCalls, ["ss", "lsof"]);

  // Nothing listening and no lsof: empty, never throws.
  assert.deepEqual(procMod.listeningPidsLinux(41082, () => ({ ok: false, code: 1, out: "", err: "no ss" })), []);
});

test("Lantern: status and servers parsing", () => {
  assert.equal(lanternMod.parseStatus('"connected"'), "connected");
  assert.equal(lanternMod.parseStatus('"disconnected"'), "disconnected");
  assert.equal(lanternMod.parseStatus("Connected"), "connected");
  assert.equal(lanternMod.parseStatus('{"status":"Connected"}'), "connected");
  assert.equal(lanternMod.parseStatus(""), "");
  const list = lanternMod.parseServers(JSON.stringify(SERVERS));
  assert.deepEqual(list[0], { tag: "srv-1", country: "A", city: "a" });
  assert.equal(lanternMod.serverLabel(list[1]), "b, B");
  assert.equal(lanternMod.ipFromText("203.0.113.77\n"), "203.0.113.77");
  assert.equal(lanternMod.ipFromText("no ip here"), "");
});

test("Lantern: connect turns on split tunnel include mode before connecting", async () => {
  const fake = lanternFake();
  const channels = [];
  const ctx = makeCtx({
    lanternCallFn: fake.fn,
    exitIp: async (channel) => {
      channels.push(channel);
      return "7.7.7.7";
    },
    lanternSystemIpFn: async () => "203.0.113.77",
  });
  const res = await lantern.connect(ctx, {});
  assert.equal(res.ok, true);
  assert.equal(res.ip, "7.7.7.7");
  assert.deepEqual(res.channel, { kind: "http", host: "127.0.0.1", port: 14986 });
  assert.deepEqual(channels, [{ kind: "http", host: "127.0.0.1", port: 14986 }]);
  assert.equal(ctx.state.lastVpn.LANTERN, "srv-1");
  // The filter lists only the OpenCode processes; everything else on the PC goes direct.
  assert.deepEqual(fake.store.filters, ["node.exe", "opencode.exe"]);
  assert.equal(fake.store.settings.split_tunnel, true);
  assert.equal(fake.store.settings.split_tunnel_policy, "include");
  const patchAt = fake.calls.findIndex((c) => c === 'PATCH /settings {"split_tunnel":true,"split_tunnel_policy":"include"}');
  const connectAt = fake.calls.findIndex((c) => c.startsWith("POST /vpn/connect"));
  const addAt = fake.calls.findIndex((c) => c === 'POST /split-tunnel {"ProcessName":["node.exe","opencode.exe"]}');
  assert.ok(addAt >= 0 && patchAt > addAt && connectAt > patchAt, fake.calls.join(" | "));

  // stop(): disconnects, removes our filter items and restores the old settings.
  fake.calls.length = 0;
  await lantern.stop(ctx);
  assert.deepEqual(fake.store.filters, []);
  assert.equal(fake.store.settings.split_tunnel, false);
  assert.equal(fake.store.settings.split_tunnel_policy, "exclude");
  assert.deepEqual(fake.calls, [
    "GET /vpn/status",
    "POST /vpn/disconnect {}",
    "GET /vpn/status",
    'DELETE /split-tunnel {"ProcessName":["node.exe","opencode.exe"]}',
    'PATCH /settings {"split_tunnel":false,"split_tunnel_policy":"exclude"}',
  ]);
  assert.deepEqual(fake.violations, []);
});

test("Lantern: connect keeps existing split-tunnel filters and restores them", async () => {
  const fake = lanternFake({
    filters: ["node.exe", "myapp.exe"],
    settings: { split_tunnel: true, split_tunnel_policy: "exclude" },
  });
  const ctx = makeCtx({
    lanternCallFn: fake.fn,
    exitIp: async () => "7.7.7.7",
    lanternSystemIpFn: async () => "203.0.113.77",
  });
  const res = await lantern.connect(ctx, {});
  assert.equal(res.ok, true);
  assert.deepEqual(fake.store.filters, ["node.exe", "myapp.exe", "opencode.exe"]);
  assert.equal(fake.store.settings.split_tunnel_policy, "include");
  await lantern.stop(ctx);
  // Only the item we added is removed; the user's filter and policy come back.
  assert.deepEqual(fake.store.filters, ["node.exe", "myapp.exe"]);
  assert.equal(fake.store.settings.split_tunnel, true);
  assert.equal(fake.store.settings.split_tunnel_policy, "exclude");
  assert.ok(!fake.calls.some((c) => c.includes('"myapp.exe"')));
  assert.deepEqual(fake.violations, []);
});

test("Lantern: connect refuses to connect when split tunnel cannot be switched on", async () => {
  const fake = lanternFake();
  const ctx = makeCtx({
    lanternCallFn: async (method, route, body) => {
      if (route === "/settings" && method === "PATCH") return { status: 500, body: "nope" };
      return fake.fn(method, route, body);
    },
    lanternSystemIpFn: async () => "203.0.113.77",
  });
  const res = await lantern.connect(ctx, {});
  assert.equal(res.ok, false);
  assert.match(res.message, /split tunnel/i);
  assert.ok(!fake.calls.some((c) => c.startsWith("POST /vpn/connect")), fake.calls.join(" | "));
  // The filter item added before the failure is taken out again.
  assert.deepEqual(fake.store.filters, []);
});

test("Lantern: connect disconnects when the PC's own traffic shows the tunnel exit", async () => {
  const fake = lanternFake();
  const ctx = makeCtx({
    lanternCallFn: fake.fn,
    exitIp: async () => "7.7.7.7",
    lanternSystemIpFn: async () => "7.7.7.7", // the PC itself would be behind Lantern
  });
  const res = await lantern.connect(ctx, {});
  assert.equal(res.ok, false);
  assert.match(res.message, /whole PC/i);
  assert.equal(fake.store.status, "disconnected");
  assert.deepEqual(fake.store.filters, []);
  assert.equal(fake.store.settings.split_tunnel, false);
  assert.deepEqual(fake.violations, []);
});

test("Lantern: connect is dropped when the PC's exit IP cannot be read", async () => {
  const fake = lanternFake();
  const ctx = makeCtx({
    lanternCallFn: fake.fn,
    exitIp: async () => "7.7.7.7",
    lanternSystemIpFn: async () => "",
  });
  const res = await lantern.connect(ctx, {});
  assert.equal(res.ok, false);
  assert.match(res.message, /could not read the pc's own exit ip/i);
  assert.equal(fake.store.status, "disconnected");
  assert.deepEqual(fake.store.filters, []);
  assert.equal(fake.store.settings.split_tunnel, false);
  assert.deepEqual(fake.violations, []);
});

test("Lantern: a settings call that rejects mid-way is cleaned up and nothing connects", async () => {
  const fake = lanternFake();
  let patches = 0;
  const ctx = makeCtx({
    lanternCallFn: async (method, route, body) => {
      if (route === "/settings" && method === "PATCH") {
        patches++;
        if (patches === 1) throw new Error("pipe closed");
      }
      return fake.fn(method, route, body);
    },
    lanternSystemIpFn: async () => "203.0.113.77",
  });
  const res = await lantern.connect(ctx, {});
  assert.equal(res.ok, false);
  assert.match(res.message, /split tunnel/i);
  assert.ok(!fake.calls.some((c) => c.startsWith("POST /vpn/connect")), fake.calls.join(" | "));
  assert.deepEqual(fake.store.filters, []);
  assert.deepEqual(fake.violations, []);
});

test("Lantern: a stale split tunnel left by a dead controller is taken over and cleaned on stop", async () => {
  const fake = lanternFake({
    status: "connected",
    tag: "srv-1",
    filters: ["node.exe", "opencode.exe"],
    settings: { split_tunnel: true, split_tunnel_policy: "include" },
  });
  const ctx = makeCtx({
    lanternCallFn: fake.fn,
    exitIp: async () => "7.7.7.7",
    lanternSystemIpFn: async () => "203.0.113.77",
  });
  const res = await lantern.connect(ctx, { reuse: true });
  assert.equal(res.ok, true);
  await lantern.stop(ctx);
  assert.equal(fake.store.status, "disconnected");
  assert.deepEqual(fake.store.filters, []);
  assert.equal(fake.store.settings.split_tunnel, false);
  assert.equal(fake.store.settings.split_tunnel_policy, "exclude");
  assert.deepEqual(fake.violations, []);
});

test("Lantern: connect reports a stopped service", async () => {
  const ctx = makeCtx({
    lanternCallFn: async () => {
      throw new Error("ENOENT");
    },
  });
  const res = await lantern.connect(ctx, {});
  assert.equal(res.ok, false);
  assert.match(res.message, /service is not running/i);
});

test("Lantern: connect starts a stopped service, waits for the pipe and then connects", async () => {
  const fake = lanternFake();
  let running = false;
  const starts = [];
  const ctx = makeCtx({
    lanternCallFn: async (method, route, body) => {
      if (!running) throw new Error("connect ENOENT \\\\.\\pipe\\Lantern\\lantern");
      return fake.fn(method, route, body);
    },
    lanternStartServiceFn: async () => {
      starts.push(1);
      running = true; // the service comes up and answers the IPC pipe
      return true;
    },
    lanternSystemIpFn: async () => "203.0.113.77",
  });
  const res = await lantern.connect(ctx, {});
  assert.equal(res.ok, true);
  assert.equal(starts.length, 1);
  assert.equal(fake.store.settings.split_tunnel, true);
  await lantern.stop(ctx);
  assert.equal(fake.store.status, "disconnected");
});

test("Lantern: connect reports a service that cannot be started", async () => {
  const ctx = makeCtx({
    lanternCallFn: async () => {
      throw new Error("connect ENOENT \\\\.\\pipe\\Lantern\\lantern");
    },
    lanternStartServiceFn: async () => false,
    lanternServiceWaitMs: 10,
  });
  const res = await lantern.connect(ctx, {});
  assert.equal(res.ok, false);
  assert.match(res.message, /service is not running and could not be started/i);
});

test("Lantern: rotate starts a stopped service before rotating", async () => {
  const fake = lanternFake({ status: "connected", tag: "srv-1" });
  let running = false;
  const starts = [];
  const ipFor = { "srv-1": "5.5.5.5", "srv-2": "5.5.5.5", "srv-3": "7.7.7.7" };
  const ctx = makeCtx({
    lanternCallFn: async (method, route, body) => {
      if (!running) throw new Error("connect ENOENT \\\\.\\pipe\\Lantern\\lantern");
      return fake.fn(method, route, body);
    },
    lanternStartServiceFn: async () => {
      starts.push(1);
      running = true;
      return true;
    },
    exitIp: async () => ipFor[fake.store.tag],
    lanternSystemIpFn: async () => "203.0.113.77",
  });
  ctx.state.current = { ip: "5.5.5.5", mode: "lantern" };
  ctx.state.lastVpn.LANTERN = "srv-1";
  const res = await lantern.rotate(ctx);
  assert.equal(res.ok, true);
  assert.equal(res.ip, "7.7.7.7");
  assert.equal(starts.length, 1);
  assert.equal(ctx.state.lastVpn.LANTERN, "srv-3");
  await lantern.stop(ctx);
});

test("Lantern: rotate ends the rotation at once when the service cannot be started", async () => {
  const ctx = makeCtx({
    lanternCallFn: async () => {
      throw new Error("connect ENOENT \\\\.\\pipe\\Lantern\\lantern");
    },
    lanternStartServiceFn: async () => false,
    lanternServiceWaitMs: 10,
  });
  const res = await lantern.rotate(ctx);
  assert.equal(res.ok, false);
  assert.equal(res.exhausted, true);
  assert.match(res.message, /could not be started/i);
});

test("Lantern: reuse keeps an existing connection only when the PC still goes direct", async () => {
  const fake = lanternFake({ status: "connected", tag: "srv-1" });
  const ctx = makeCtx({
    lanternCallFn: fake.fn,
    exitIp: async () => "7.7.7.7",
    lanternSystemIpFn: async () => "203.0.113.77",
  });
  const res = await lantern.connect(ctx, { reuse: true });
  assert.equal(res.ok, true);
  assert.match(res.message, /already connected/i);
  assert.ok(!fake.calls.some((c) => c.startsWith("POST /vpn/connect")));
  // Split tunnel was switched on for the reused connection.
  assert.deepEqual(fake.store.filters, ["node.exe", "opencode.exe"]);
  assert.equal(fake.store.settings.split_tunnel, true);
  assert.equal(fake.store.settings.split_tunnel_policy, "include");
  await lantern.stop(ctx);
  assert.deepEqual(fake.store.filters, []);
  assert.equal(fake.store.settings.split_tunnel, false);
  assert.deepEqual(fake.violations, []);
});

test("Lantern: rotate moves to a different server and skips a server with the same exit IP", async () => {
  const fake = lanternFake({ status: "connected", tag: "srv-1" });
  const ipFor = { "srv-1": "5.5.5.5", "srv-2": "5.5.5.5", "srv-3": "7.7.7.7" };
  const ctx = makeCtx({
    lanternCallFn: fake.fn,
    exitIp: async () => ipFor[fake.store.tag],
    lanternSystemIpFn: async () => "203.0.113.77",
  });
  ctx.state.current = { ip: "5.5.5.5", mode: "lantern" };
  ctx.state.lastVpn.LANTERN = "srv-1";
  // Seed the module's split-tunnel bookkeeping through a reuse connect.
  await lantern.connect(ctx, { reuse: true });
  fake.calls.length = 0;
  const res = await lantern.rotate(ctx);
  assert.equal(res.ok, true);
  assert.equal(res.ip, "7.7.7.7");
  assert.equal(ctx.state.lastVpn.LANTERN, "srv-3");
  assert.ok(fake.calls.includes('POST /vpn/connect {"tag":"srv-2"}'));
  assert.ok(fake.calls.includes('POST /vpn/connect {"tag":"srv-3"}'));
  // Lantern refuses a second connect while one is up, so the old tunnel is dropped first.
  const firstConnect = fake.calls.findIndex((c) => c.startsWith("POST /vpn/connect"));
  const firstDisconnect = fake.calls.indexOf("POST /vpn/disconnect {}");
  assert.ok(firstDisconnect >= 0 && firstDisconnect < firstConnect, fake.calls.join(" | "));
  assert.ok(!fake.calls.some((c) => c.startsWith("POST /split-tunnel")));
  assert.deepEqual(fake.violations, []);
  await lantern.stop(ctx);
  assert.deepEqual(fake.store.filters, []);
  assert.deepEqual(fake.violations, []);
});

test("Lantern: rotate reads the current exit through the proxy when the state has none", async () => {
  const fake = lanternFake({ status: "connected", tag: "srv-1" });
  const ipFor = { "srv-1": "5.5.5.5", "srv-2": "5.5.5.5", "srv-3": "7.7.7.7" };
  const ctx = makeCtx({
    lanternCallFn: fake.fn,
    exitIp: async () => ipFor[fake.store.tag],
    lanternSystemIpFn: async () => "203.0.113.77",
  });
  ctx.state.lastVpn.LANTERN = "srv-1"; // state.current.ip is empty (e.g. fresh restart)
  await lantern.connect(ctx, { reuse: true });
  fake.calls.length = 0;
  const res = await lantern.rotate(ctx);
  assert.equal(res.ok, true);
  assert.equal(res.ip, "7.7.7.7");
  assert.ok(fake.calls.includes('POST /vpn/connect {"tag":"srv-2"}'));
  assert.ok(fake.calls.includes('POST /vpn/connect {"tag":"srv-3"}'));
  assert.deepEqual(fake.violations, []);
  await lantern.stop(ctx);
});

test("Lantern: a refused connect while connected ends disconnected, never with the PC tunnelled", async () => {
  const fake = lanternFake({ status: "connected", tag: "srv-1" });
  const calls = [];
  const ctx = makeCtx({
    lanternCallFn: async (method, route, body) => {
      if (route === "/vpn/connect") {
        calls.push(`${method} ${route} ${JSON.stringify(body)}`);
        return { status: 400, body: "failed to connect VPN: server busy" };
      }
      return fake.fn(method, route, body);
    },
    exitIp: async () => "5.5.5.5",
    lanternSystemIpFn: async () => "203.0.113.77",
  });
  ctx.state.current = { ip: "5.5.5.5", mode: "lantern" };
  ctx.state.lastVpn.LANTERN = "srv-1";
  const seeded = await lantern.connect(ctx, { reuse: true });
  assert.equal(seeded.ok, true);
  assert.equal(fake.store.settings.split_tunnel, true);
  const res = await lantern.rotate(ctx);
  assert.equal(res.ok, false);
  assert.match(res.message, /refused the server/i);
  assert.ok(calls.length >= 1, "rotate never tried to connect");
  assert.equal(fake.store.status, "disconnected");
  assert.deepEqual(fake.store.filters, []);
  assert.equal(fake.store.settings.split_tunnel, false);
  assert.equal(fake.store.settings.split_tunnel_policy, "exclude");
  assert.deepEqual(fake.violations, [], "split tunnel was undone while a tunnel was up");
});

test("Lantern: stop only asks for status when nothing is connected or engaged", async () => {
  const calls = [];
  const ctx = makeCtx({
    lanternCallFn: async (method, route) => {
      calls.push(`${method} ${route}`);
      return { status: 200, body: JSON.stringify("disconnected") };
    },
  });
  await lantern.stop(ctx);
  assert.deepEqual(calls, ["GET /vpn/status"]);
});

test("Lantern: stop disconnects a connection it did not make (shutdown leaves nothing on)", async () => {
  const fake = lanternFake({ status: "connected", tag: "srv-2" });
  const ctx = makeCtx({ lanternCallFn: fake.fn });
  await lantern.stop(ctx);
  assert.deepEqual(fake.calls, ["GET /vpn/status", "POST /vpn/disconnect {}", "GET /vpn/status"]);
  assert.equal(fake.store.status, "disconnected");
});

test("Lantern: stop keeps the split tunnel on when the tunnel refuses to drop", async () => {
  const fake = lanternFake({
    status: "connected",
    tag: "srv-1",
    filters: ["node.exe", "opencode.exe"],
    settings: { split_tunnel: true, split_tunnel_policy: "include" },
  });
  const ctx = makeCtx({
    lanternCallFn: async (method, route, body) => {
      if (route === "/vpn/disconnect") return { status: 200, body: "" }; // ignored: stays connected
      return fake.fn(method, route, body);
    },
  });
  await lantern.stop(ctx);
  assert.equal(fake.store.status, "connected");
  // The filter and the include policy must still be there, or the PC would be routed.
  assert.deepEqual(fake.store.filters, ["node.exe", "opencode.exe"]);
  assert.equal(fake.store.settings.split_tunnel, true);
  assert.equal(fake.store.settings.split_tunnel_policy, "include");
  assert.deepEqual(fake.violations, []);
});

test("Lantern: ipcCall speaks HTTP/2 over a named pipe, with a body on DELETE too", async () => {
  if (process.platform !== "win32") return;
  const pipe = `\\\\.\\pipe\\opencode-infinite-test-${process.pid}`;
  const seen = [];
  const server = http2.createServer();
  server.on("stream", (stream, headers) => {
    let body = "";
    stream.setEncoding("utf8");
    stream.on("data", (c) => (body += c));
    stream.on("end", () => {
      seen.push(`${headers[":method"]} ${headers[":path"]} ${body}`);
      stream.respond({ ":status": 200, "content-type": "application/json" });
      stream.end(JSON.stringify(`ok:${headers[":method"]}:${headers[":path"]}`));
    });
  });
  await new Promise((resolve) => server.listen(pipe, resolve));
  try {
    const res = await lanternMod.ipcCall("GET", "/vpn/status", undefined, 5000, pipe);
    assert.equal(res.status, 200);
    assert.equal(res.body, '"ok:GET:/vpn/status"');
    const post = await lanternMod.ipcCall("POST", "/vpn/connect", { tag: "x" }, 5000, pipe);
    assert.equal(post.body, '"ok:POST:/vpn/connect"');
    const del = await lanternMod.ipcCall("DELETE", "/split-tunnel", { ProcessName: ["node.exe"] }, 5000, pipe);
    assert.equal(del.status, 200);
    assert.ok(
      seen.includes('DELETE /split-tunnel {"ProcessName":["node.exe"]}'),
      `DELETE body was not sent: ${seen.join(" | ")}`,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Mode registry: lantern, mullvad and windscribe are real channels", () => {
  assert.equal(getChannel("lantern"), lanternMod.default);
  assert.equal(getChannel("mullvad"), mullvadMod.default);
  assert.equal(getChannel("windscribe"), windscribeMod.default);
  for (const ch of [lanternMod.default, mullvadMod.default, windscribeMod.default]) {
    assert.equal(typeof ch.connect, "function");
    assert.equal(typeof ch.rotate, "function");
    assert.equal(typeof ch.stop, "function");
  }
});
