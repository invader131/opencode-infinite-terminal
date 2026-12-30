import test from "node:test";
import assert from "node:assert/strict";
import { createEngine, BREAKER_PAUSE_MS } from "../controller/lib/engine.mjs";
import { defaultState } from "../controller/lib/state.mjs";

function fakeChannel(name, impl = {}) {
  return {
    name,
    calls: [],
    stopped: 0,
    async available() { return true; },
    async connect(ctx, opts) {
      this.calls.push({ op: "connect", opts });
      if (impl.connect) return impl.connect(ctx, opts, this);
      return { ok: true, ip: "10.0.0.1", message: `${name} connected`, channel: { kind: "direct" } };
    },
    async rotate(ctx) {
      this.calls.push({ op: "rotate" });
      if (impl.rotate) return impl.rotate(ctx, this);
      return { ok: true, ip: "10.0.0.2", message: `${name} rotated`, channel: { kind: "direct" } };
    },
    async stop() { this.stopped += 1; },
  };
}

function setup(channels, { settings = {}, exitIp, nowRef } = {}) {
  const state = defaultState();
  Object.assign(state.settings, settings);
  let clock = 1000000;
  const now = nowRef ? () => nowRef.t : () => clock;
  const engine = createEngine({
    state,
    save: () => {},
    getChannel: (name) => channels[name] || null,
    exitIp: exitIp || (async () => "10.0.0.1"),
    now,
    log: () => {},
  });
  return { engine, state, tick: (ms) => { clock += ms; } };
}

test("rotate: success moves previous IP to usedIps and (on free-limit) to burned", async () => {
  const fake = fakeChannel("psiphon", {
    rotate: async (ctx, self) => {
      const ip = self.n = (self.n || 1) + 1;
      return { ok: true, ip: `10.0.0.${ip}`, message: "Psiphon connected (DE)", channel: { kind: "http", host: "127.0.0.1", port: 41200 } };
    },
  });
  const { engine, state } = setup({ psiphon: fake }, { settings: { mode: "psiphon", rotateForever: false, attempts: 15 } });
  state.current = { mode: "psiphon", ip: "10.0.0.1", channel: { kind: "http" }, message: "x", since: 0, ms: 0 };
  const res = await engine.rotate({ reason: "free-limit" });
  assert.equal(res.ok, true);
  assert.equal(res.ip, "10.0.0.2");
  assert.equal(res.mode, "psiphon");
  assert.ok(state.usedIps.some((e) => e.ip === "10.0.0.1"));
  assert.ok(state.burned.some((e) => e.ip === "10.0.0.1"));
  const usedAt = state.usedIps.find((e) => e.ip === "10.0.0.1");
  assert.equal(usedAt.expiresAt - usedAt.at, 24 * 60 * 60 * 1000);
  assert.equal(state.current.ip, "10.0.0.2");
  assert.equal(state.history[0].ok, true);
  assert.equal(state.history[0].from, "10.0.0.1");
  assert.equal(state.history[0].to, "10.0.0.2");
  assert.equal(state.streak.count, 1);
});

test("rotate: an address in a burned IPv6 /64 is treated as already used", async () => {
  let n = 0;
  const fake = fakeChannel("warp", {
    rotate: async () => {
      n += 1;
      // The first try lands in the /64 that already answered "free usage limit"; the second is fresh.
      return {
        ok: true,
        ip: n === 1 ? "2a09:bac5:1009:295f::41f:a" : "2a09:bac5:100a:295f::41f:a",
        message: "x",
        channel: { kind: "direct" },
      };
    },
  });
  const { engine, state } = setup({ warp: fake }, { settings: { mode: "warp", attempts: 15 } });
  state.burned.push("2a09:bac5:1009:295f::41f:7");
  state.current = { mode: "warp", ip: "2a09:bac5:100f:2dc::49:216", channel: { kind: "direct" }, since: 0, ms: 0 };
  const res = await engine.rotate({ reason: "free-limit" });
  assert.equal(res.ok, true);
  assert.equal(res.ip, "2a09:bac5:100a:295f::41f:a");
  assert.equal(res.tries, 2);
});

test("rotate: normal mode loops up to attempts and rejects used IPs", async () => {
  // Always returns the same IP, which is in usedIps.
  const fake = fakeChannel("psiphon", {
    rotate: async () => ({ ok: true, ip: "10.9.9.9", message: "same", channel: { kind: "direct" } }),
  });
  const { engine, state } = setup({ psiphon: fake }, { settings: { mode: "psiphon", attempts: 15, rotateForever: false } });
  state.usedIps.push("10.9.9.9");
  state.current = { mode: "psiphon", ip: "10.0.0.1", channel: { kind: "direct" }, since: 0, ms: 0 };
  const res = await engine.rotate({ reason: "manual" });
  assert.equal(res.ok, false);
  assert.equal(fake.calls.filter((c) => c.op === "rotate").length, 15);
  assert.equal(res.tries, 15);
  assert.equal(state.history[0].ok, false);
});

test("rotate: fast mode never accepts an IP that was already used", async () => {
  let n = 0;
  const fake = fakeChannel("psiphon", {
    rotate: async () => {
      n += 1;
      // The first two tries hand back an already-used IP; the third is fresh.
      return { ok: true, ip: n <= 2 ? "10.9.9.9" : "10.9.9.10", message: "fast", channel: { kind: "direct" } };
    },
  });
  const { engine, state } = setup({ psiphon: fake }, { settings: { mode: "psiphon", fast: true, rotateForever: false, attempts: 15 } });
  state.usedIps.push("10.9.9.9");
  state.current = { mode: "psiphon", ip: "10.9.9.8", channel: { kind: "direct" }, since: 0, ms: 0 };
  const res = await engine.rotate({ reason: "free-limit" });
  assert.equal(res.ok, true);
  assert.equal(res.ip, "10.9.9.10");
  assert.equal(res.tries, 3);
  assert.equal(fake.calls.filter((c) => c.op === "rotate").length, 3);
  assert.equal(state.current.ip, "10.9.9.10");
});

test("rotate: fast mode stops when every exit it gets is already used", async () => {
  const fake = fakeChannel("psiphon", {
    rotate: async () => ({ ok: true, ip: "10.9.9.9", message: "fast", channel: { kind: "direct" } }),
  });
  const { engine, state } = setup({ psiphon: fake }, { settings: { mode: "psiphon", fast: true, rotateForever: false, attempts: 15 } });
  state.usedIps.push("10.9.9.9");
  state.current = { mode: "psiphon", ip: "10.9.9.8", channel: { kind: "direct" }, since: 0, ms: 0 };
  const res = await engine.rotate({ reason: "free-limit" });
  assert.equal(res.ok, false);
  assert.equal(res.tries, 15);
  assert.equal(state.current.ip, "10.9.9.8");
  assert.equal(state.history[0].ok, false);
});

test("rotate: rotateForever ignores attempts", async () => {
  let n = 0;
  const fake = fakeChannel("psiphon", {
    rotate: async () => {
      n += 1;
      // 20 unused-looking duplicates first, then a fresh IP.
      return { ok: true, ip: n <= 20 ? `10.8.0.${n}` : "10.8.1.1", message: "x", channel: { kind: "direct" } };
    },
  });
  const { engine, state } = setup({ psiphon: fake }, { settings: { mode: "psiphon", rotateForever: true, attempts: 15 } });
  for (let i = 1; i <= 20; i++) state.usedIps.push(`10.8.0.${i}`);
  const res = await engine.rotate({ reason: "free-limit" });
  assert.equal(res.ok, true);
  assert.equal(res.tries, 21);
  assert.equal(res.ip, "10.8.1.1");
});

test("rotate: rotateForever keeps going through repeated identical failures", async () => {
  let n = 0;
  const fake = fakeChannel("psiphon", {
    rotate: async () => {
      n += 1;
      if (n <= 4) return { ok: false, message: "Psiphon did not connect in 60 s." };
      return { ok: true, ip: "10.7.0.1", message: "x", channel: { kind: "direct" } };
    },
  });
  const { engine } = setup({ psiphon: fake }, { settings: { mode: "psiphon", rotateForever: true, attempts: 15 } });
  const res = await engine.rotate({ reason: "free-limit" });
  assert.equal(res.ok, true);
  assert.equal(res.ip, "10.7.0.1");
  assert.equal(res.tries, 5);
});

test("rotate: old-IP repeats do not consume the failure budget with rotateForever", async () => {
  // 60 old exits, then 60 failures, then a fresh IP. A single shared budget of 100 gave
  // up at 100 attempts; failures and old-IP repeats have separate budgets now.
  let n = 0;
  const fake = fakeChannel("psiphon", {
    rotate: async () => {
      n += 1;
      if (n <= 60) return { ok: true, ip: "10.6.0.1", message: "same", channel: { kind: "direct" } };
      if (n <= 120) return { ok: false, message: `failure ${n}` };
      return { ok: true, ip: "10.6.9.9", message: "fresh", channel: { kind: "direct" } };
    },
  });
  const { engine, state } = setup({ psiphon: fake }, { settings: { mode: "psiphon", rotateForever: true, attempts: 15 } });
  state.usedIps.push("10.6.0.1", "10.6.0.2");
  state.current = { mode: "psiphon", ip: "10.6.0.3", channel: { kind: "direct" }, since: 0, ms: 0 };
  const res = await engine.rotate({ reason: "free-limit" });
  assert.equal(res.ok, true);
  assert.equal(res.ip, "10.6.9.9");
  assert.equal(res.tries, 121);
});

test("rotate: the used-IP list never forgets old entries", async () => {
  const fake = fakeChannel("psiphon", {
    rotate: async () => ({ ok: true, ip: "10.5.0.1", message: "same", channel: { kind: "direct" } }),
  });
  const { engine, state } = setup({ psiphon: fake }, { settings: { mode: "psiphon", attempts: 3, rotateForever: false } });
  state.usedIps.push("10.5.0.1");
  for (let i = 0; i < 900; i++) state.usedIps.push(`10.5.1.${i}`);
  state.current = { mode: "psiphon", ip: "10.5.0.2", channel: { kind: "direct" }, since: 0, ms: 0 };
  const res = await engine.rotate({ reason: "manual" });
  assert.equal(res.ok, false);
  // The very first entry is still remembered, and the previous IP was appended, not swapped in.
  const ipOf = (e) => (typeof e === "string" ? e : e.ip);
  assert.ok(state.usedIps.map(ipOf).includes("10.5.0.1"));
  assert.ok(state.usedIps.map(ipOf).includes("10.5.0.2"));
  assert.ok(state.usedIps.length >= 902);
});

test("rotate: a used IP expires 24 h after it was used and can be picked again", async () => {
  const t = { v: 1_000_000 };
  const TTL = 24 * 60 * 60 * 1000;
  const fake = fakeChannel("psiphon", {
    rotate: async () => ({ ok: true, ip: "10.5.9.9", message: "fresh", channel: { kind: "direct" } }),
  });
  const { engine, state } = setup(
    { psiphon: fake },
    { settings: { mode: "psiphon", attempts: 15, rotateForever: false }, nowRef: { get t() { return t.v; } } },
  );
  // Expired one millisecond ago: reusable.
  state.usedIps.push({ ip: "10.5.9.9", at: t.v - TTL - 1, expiresAt: t.v - 1 });
  state.current = { mode: "psiphon", ip: "10.5.0.2", channel: { kind: "direct" }, since: 0, ms: 0 };
  const res = await engine.rotate({ reason: "manual" });
  assert.equal(res.ok, true);
  assert.equal(res.ip, "10.5.9.9");
  // The expired record was cleared and the previous IP is now dated with its own 24 h window.
  assert.deepEqual(state.usedIps.map((e) => e.ip), ["10.5.0.2"]);
  assert.equal(state.usedIps[0].at, t.v);
  assert.equal(state.usedIps[0].expiresAt, t.v + TTL);
});

test("rotate: a used IP still inside its 24 h window stays off limits, then is accepted", async () => {
  const t = { v: 2_000_000 };
  const TTL = 24 * 60 * 60 * 1000;
  const fake = fakeChannel("psiphon", {
    rotate: async () => ({ ok: true, ip: "10.4.9.9", message: "same", channel: { kind: "direct" } }),
  });
  const { engine, state } = setup(
    { psiphon: fake },
    { settings: { mode: "psiphon", attempts: 15, rotateForever: false }, nowRef: { get t() { return t.v; } } },
  );
  state.usedIps.push({ ip: "10.4.9.9", at: t.v - 1000, expiresAt: t.v + TTL - 1000 });
  state.current = { mode: "psiphon", ip: "10.4.0.2", channel: { kind: "direct" }, since: 0, ms: 0 };
  const res = await engine.rotate({ reason: "manual" });
  assert.equal(res.ok, false);
  assert.equal(res.tries, 15);
  assert.equal(state.usedIps.find((e) => e.ip === "10.4.9.9").expiresAt, t.v + TTL - 1000);
  // 24 h later the same address is no longer used and wins the rotation.
  t.v += TTL;
  const again = await engine.rotate({ reason: "manual" });
  assert.equal(again.ok, true);
  assert.equal(again.ip, "10.4.9.9");
});

test("rotate: a burned IPv6 /64 becomes usable again after 24 h", async () => {
  const t = { v: 4_000_000 };
  const TTL = 24 * 60 * 60 * 1000;
  const fake = fakeChannel("warp", {
    rotate: async () => ({ ok: true, ip: "2a09:bac5:1009:295f::41f:a", message: "x", channel: { kind: "direct" } }),
  });
  const { engine, state } = setup(
    { warp: fake },
    { settings: { mode: "warp", attempts: 15, rotateForever: false }, nowRef: { get t() { return t.v; } } },
  );
  state.burned.push({ ip: "2a09:bac5:1009:295f::41f:7", at: t.v - 1000, expiresAt: t.v + TTL - 1000 });
  state.current = { mode: "warp", ip: "2a09:bac5:100f:2dc::49:216", channel: { kind: "direct" }, since: 0, ms: 0 };
  // Inside the 24 h window the /64 is still burned: the rotation rejects that exit.
  const blocked = await engine.rotate({ reason: "manual" });
  assert.equal(blocked.ok, false);
  t.v += TTL;
  const res = await engine.rotate({ reason: "free-limit" });
  assert.equal(res.ok, true);
  assert.equal(res.ip, "2a09:bac5:1009:295f::41f:a");
});

test("status: every used IP carries when it was used and when it expires; expired ones are cleared", async () => {
  const t = { v: 3_000_000 };
  const TTL = 24 * 60 * 60 * 1000;
  const { engine, state } = setup({ psiphon: fakeChannel("psiphon") }, { nowRef: { get t() { return t.v; } } });
  state.usedIps.push({ ip: "1.2.3.4", at: t.v - 1000, expiresAt: t.v + TTL - 1000 });
  state.usedIps.push({ ip: "5.6.7.8", at: t.v - TTL - 1000, expiresAt: t.v - 1000 });
  state.burned.push({ ip: "9.9.9.9", at: t.v - TTL - 1, expiresAt: t.v - 1 });
  const s = engine.status();
  assert.equal(s.usedTtlMs, TTL);
  assert.equal(s.usedIpsCount, 1);
  assert.deepEqual(s.usedIps, [{ ip: "1.2.3.4", at: t.v - 1000, expiresAt: t.v + TTL - 1000 }]);
  assert.equal(s.burnedCount, 0);
  t.v += TTL;
  const s2 = engine.status();
  assert.equal(s2.usedIpsCount, 0);
  assert.deepEqual(s2.usedIps, []);
});

test("rotate: circuit breaker pauses after 10 rotations in a row, resumes later", async () => {
  let t = 1_000_000;
  let n = 0;
  const fake = fakeChannel("psiphon", {
    rotate: async () => {
      n += 1;
      return { ok: true, ip: `10.1.0.${n}`, message: "x", channel: { kind: "direct" } };
    },
  });
  const { engine, state } = setup({ psiphon: fake }, { settings: { mode: "psiphon", rotateForever: false }, nowRef: { get t() { return t; } } });
  for (let i = 1; i <= 10; i++) {
    t += 1000; // within the 3 min window
    const r = await engine.rotate({ reason: "free-limit" });
    assert.equal(r.ok, true, `rotation ${i}`);
  }
  t += 1000;
  const blocked = await engine.rotate({ reason: "free-limit" });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.paused, true);
  assert.match(blocked.message, /paused/i);
  assert.ok(state.streak.pausedUntil > t);
  // During the pause, still blocked.
  t += 1000;
  assert.equal((await engine.rotate({ reason: "connection" })).paused, true);
  // After 3 minutes it works again.
  t += BREAKER_PAUSE_MS + 1;
  const again = await engine.rotate({ reason: "free-limit" });
  assert.equal(again.ok, true);
  // Manual Change IP is never blocked and resets the streak.
  state.streak.pausedUntil = t + 100000;
  const manual = await engine.rotate({ reason: "manual" });
  assert.equal(manual.ok, true);
  assert.equal(state.streak.pausedUntil, 0);
});

test("rotate: concurrent calls share one rotation promise", async () => {
  let resolveFn;
  let count = 0;
  const fake = fakeChannel("psiphon", {
    rotate: async () => {
      count += 1;
      await new Promise((r) => { resolveFn = r; });
      return { ok: true, ip: "10.2.2.2", message: "x", channel: { kind: "direct" } };
    },
  });
  const { engine } = setup({ psiphon: fake }, { settings: { mode: "psiphon" } });
  const p1 = engine.rotate({ reason: "free-limit" });
  const p2 = engine.rotate({ reason: "free-limit" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(engine.isRotating(), true);
  resolveFn();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(count, 1);
  assert.deepEqual(r1, r2);
  assert.equal(engine.isRotating(), false);
});

test("rotate: none mode refuses with a clear message", async () => {
  const { engine } = setup({}, { settings: { mode: "none" } });
  const res = await engine.rotate({ reason: "manual" });
  assert.equal(res.ok, false);
  assert.match(res.message, /None has no IP/);
});

test("rotate: channel exhausted stops at once even with rotateForever", async () => {
  const fake = fakeChannel("proxy", { rotate: async () => ({ ok: false, exhausted: true, message: "All 3 Proxy servers were already used." }) });
  const { engine } = setup({ proxy: fake }, { settings: { mode: "proxy", rotateForever: true } });
  const res = await engine.rotate({ reason: "free-limit" });
  assert.equal(res.ok, false);
  assert.equal(fake.calls.filter((c) => c.op === "rotate").length, 1);
});

test("restore defaults forgets the WARP endpoint memory with the used IPs", async () => {
  const fake = fakeChannel("psiphon");
  const { engine, state } = setup({ psiphon: fake }, { settings: { mode: "psiphon" } });
  state.warp = { cursor: 4, endpoint: "162.159.192.1:2408", spent: { "188.114.97.1:4500": 123 } };
  state.usedIps.push("1.2.3.4");
  state.burned.push("1.2.3.4");
  engine.resetConnectionSettings();
  assert.deepEqual(state.warp, { cursor: 0, endpoint: "", spent: {}, regBlockedUntil: 0 });
  assert.deepEqual(state.usedIps, []);
  assert.deepEqual(state.burned, []);
});

test("connectMode stops the previous tunnel and records the new state", async () => {
  const oldCh = fakeChannel("psiphon");
  const newCh = fakeChannel("urnetwork", { connect: async () => ({ ok: true, ip: "77.1.2.3", message: "URnetwork connected", channel: { kind: "http", host: "h", port: 1, user: "u", pass: "p" } }) });
  const { engine, state } = setup({ psiphon: oldCh, urnetwork: newCh }, { settings: { mode: "psiphon" } });
  state.current = { mode: "psiphon", ip: "10.0.0.1", channel: { kind: "direct" }, since: 0, ms: 0 };
  const res = await engine.connectMode("urnetwork");
  assert.equal(res.ok, true);
  assert.equal(oldCh.stopped, 1);
  assert.equal(state.settings.mode, "urnetwork");
  assert.equal(state.current.ip, "77.1.2.3");
  // status never exposes channel credentials
  const st = engine.status();
  assert.equal(st.connected, true);
  assert.equal(st.modeInfo.label, "URnetwork");
  assert.equal(JSON.stringify(st).includes('"p"'), false);
  assert.equal(JSON.stringify(st).includes("pass"), false);
});

test("connectMode fails closed and blocks the health watch while it connects", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const oldCh = fakeChannel("psiphon");
  const newCh = fakeChannel("urnetwork", {
    connect: async () => {
      await gate;
      return { ok: true, ip: "77.1.2.3", message: "URnetwork connected", channel: { kind: "http", host: "h", port: 1 } };
    },
  });
  const { engine, state } = setup(
    { psiphon: oldCh, urnetwork: newCh },
    { settings: { mode: "psiphon", autoRotate: true }, exitIp: async () => null },
  );
  state.current = { mode: "psiphon", ip: "10.0.0.1", channel: { kind: "direct" }, since: 0, ms: 0 };
  const switching = engine.connectMode("urnetwork");
  assert.equal(engine.isRotating(), true);
  assert.equal(engine.getProxyChannel(), null);
  assert.equal(state.current, null);
  assert.equal((await engine.healthTick()).skipped, true);
  release();
  const res = await switching;
  assert.equal(res.ok, true);
  assert.equal(res.ip, "77.1.2.3");
  assert.equal(oldCh.stopped, 1);
  assert.equal(engine.isRotating(), false);
  assert.equal(state.current.ip, "77.1.2.3");
});

test("connectMode queues behind a running rotation and behind another mode switch", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const first = fakeChannel("psiphon", {
    rotate: async () => {
      await gate;
      return { ok: true, ip: "10.0.0.2", message: "rot", channel: { kind: "direct" } };
    },
  });
  const second = fakeChannel("urnetwork");
  const { engine, state } = setup(
    { psiphon: first, urnetwork: second },
    { settings: { mode: "psiphon", rotateForever: false, attempts: 15 } },
  );
  state.current = { mode: "psiphon", ip: "10.0.0.1", channel: { kind: "direct" }, since: 0, ms: 0 };
  const rotating = engine.rotate({ reason: "manual" });
  const switching = engine.connectMode("urnetwork");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(second.calls.length, 0);
  release();
  const [r1, r2] = await Promise.all([rotating, switching]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r2.ip, "10.0.0.1");
  assert.equal(state.settings.mode, "urnetwork");
  assert.equal(second.calls.filter((c) => c.op === "connect").length, 1);
  assert.equal(engine.isRotating(), false);
});

test("connectMode: a failed same-mode reconnect keeps the working connection", async () => {
  const ch = fakeChannel("psiphon", { connect: async () => ({ ok: false, message: "temporary failure" }) });
  const { engine, state } = setup({ psiphon: ch }, { settings: { mode: "psiphon" } });
  const working = { kind: "direct" };
  state.current = { mode: "psiphon", ip: "10.0.0.1", channel: working, message: "x", since: 0, ms: 0 };
  const res = await engine.connectMode("psiphon");
  assert.equal(res.ok, false);
  assert.equal(ch.stopped, 0);
  assert.equal(state.current && state.current.ip, "10.0.0.1");
  assert.equal(engine.getProxyChannel(), working);
  assert.equal(engine.status().connected, true);
});

test("connectMode failure clears current and records the error", async () => {
  const bad = fakeChannel("urnetwork", { connect: async () => ({ ok: false, message: "Could not reach URnetwork." }) });
  const { engine, state } = setup({ urnetwork: bad }, { settings: { mode: "none" } });
  const res = await engine.connectMode("urnetwork");
  assert.equal(res.ok, false);
  assert.equal(state.current, null);
  assert.equal(state.lastError, "Could not reach URnetwork.");
  assert.equal(engine.getProxyChannel(), null);
});

test("healthTick rotates after two failed checks", async () => {
  let up = true;
  const fake = fakeChannel("psiphon", {
    rotate: async () => ({ ok: true, ip: "10.3.3.3", message: "rot", channel: { kind: "direct" } }),
  });
  const { engine, state } = setup(
    { psiphon: fake },
    { settings: { mode: "psiphon", autoRotate: true }, exitIp: async () => (up ? "10.0.0.1" : null) },
  );
  state.current = { mode: "psiphon", ip: "10.0.0.1", channel: { kind: "http", host: "127.0.0.1", port: 41200 }, since: 0, ms: 0 };
  assert.equal((await engine.healthTick()).ok, true);
  up = false;
  const first = await engine.healthTick();
  assert.equal(first.ok, false);
  const second = await engine.healthTick();
  assert.equal(second.rotated, true);
  assert.equal(state.current.ip, "10.3.3.3");
});

test("setSettings validates and defers mode switches", async () => {
  const { engine, state } = setup({}, { settings: { mode: "psiphon" } });
  const bad = engine.setSettings({ attempts: 99 });
  assert.equal(bad.ok, false);
  const good = engine.setSettings({ attempts: 30, fast: true });
  assert.equal(good.ok, true);
  assert.equal(state.settings.attempts, 30);
  assert.equal(state.settings.fast, true);
  const withMode = engine.setSettings({ mode: "urnetwork" });
  assert.equal(withMode.modeChanged, true);
  assert.equal(withMode.nextMode, "urnetwork");
  assert.equal(state.settings.mode, "psiphon"); // not switched until connectMode
  const reset = engine.resetConnectionSettings();
  assert.equal(reset.ok, true);
  assert.equal(state.settings.attempts, 15);
  assert.equal(state.settings.fast, false);
  assert.equal(state.settings.mode, "psiphon");
});

test("diagnostics text includes mode and recent changes", async () => {
  const fake = fakeChannel("psiphon", {
    rotate: async () => ({ ok: true, ip: "10.4.4.4", message: "Psiphon connected (JP)", channel: { kind: "direct" } }),
  });
  const { engine, state } = setup({ psiphon: fake }, { settings: { mode: "psiphon" } });
  state.current = { mode: "psiphon", ip: "10.0.0.1", channel: { kind: "direct" }, since: 0, ms: 0 };
  await engine.rotate({ reason: "free-limit" });
  const text = engine.diagnostics();
  assert.match(text, /mode: Psiphon \(psiphon\)/);
  assert.match(text, /10\.0\.0\.1 -> 10\.4\.4\.4/);
  assert.match(text, /used IPs: 1 \(burned 1\)/);
});

test("connectMode: switching to tor keeps the WARP tunnel up for Tor to ride", async () => {
  const warp = fakeChannel("warp");
  const tor = fakeChannel("tor");
  const { engine } = setup({ warp, tor }, { settings: { mode: "warp" } });
  const res = await engine.connectMode("tor");
  assert.equal(res.ok, true);
  assert.equal(warp.stopped, 0);
  assert.equal(tor.calls.filter((c) => c.op === "connect").length, 1);
});

test("connectMode: a failed switch to tor stops the kept WARP tunnel", async () => {
  const warp = fakeChannel("warp");
  const tor = fakeChannel("tor", { connect: async () => ({ ok: false, message: "Tor relay connections are blocked." }) });
  const { engine, state } = setup({ warp, tor }, { settings: { mode: "warp" } });
  const res = await engine.connectMode("tor");
  assert.equal(res.ok, false);
  assert.equal(warp.stopped, 1);
  assert.equal(state.current, null);
});

test("shutdown: aborts an in-flight rotation, stops the tunnel and refuses new work", async () => {
  let calls = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  const fake = fakeChannel("psiphon", {
    rotate: async () => {
      calls += 1;
      if (calls === 1) await gate;
      return { ok: true, ip: "10.9.9.9", message: "x" };
    },
  });
  const { engine, state } = setup({ psiphon: fake }, { settings: { mode: "psiphon", rotateForever: true } });
  state.current = { mode: "psiphon", ip: "10.0.0.1", channel: { kind: "direct" }, message: "x", since: 0, ms: 0 };
  const rot = engine.rotate({ reason: "free-limit" });
  await new Promise((r) => setTimeout(r, 10));
  const t0 = Date.now();
  const sd = engine.shutdown({ waitMs: 500 });
  release();
  await sd;
  const res = await rot;
  assert.equal(res.ok, false);
  assert.match(res.message, /shutting down/i);
  assert.equal(calls, 1, "no second attempt after closing");
  assert.ok(fake.stopped >= 1, "the tunnel is stopped on shutdown");
  assert.equal(engine.isClosing(), true);
  const after = await engine.rotate();
  assert.equal(after.ok, false);
  assert.equal(calls, 1);
  const mode = await engine.connectMode("warp");
  assert.equal(mode.ok, false);
  assert.ok(Date.now() - t0 < 3000);
});

test("shutdown: stops both the connected mode and the selected mode during a switch", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const warp = fakeChannel("warp");
  const tor = fakeChannel("tor", { connect: async () => { await gate; return { ok: true, ip: "10.7.7.7", message: "Tor active", channel: { kind: "http" } }; } });
  const { engine, state } = setup({ warp, tor }, { settings: { mode: "warp" } });
  state.current = { mode: "warp", ip: "10.0.0.1", channel: { kind: "http" }, message: "WARP active", since: 0, ms: 0 };
  const sw = engine.connectMode("tor");
  await new Promise((r) => setTimeout(r, 10));
  const sd = engine.shutdown({ waitMs: 100 });
  release();
  await sd;
  await sw;
  assert.ok(warp.stopped >= 1, "the previous tunnel is stopped");
  assert.ok(tor.stopped >= 1, "the tunnel being switched to is stopped");
});
