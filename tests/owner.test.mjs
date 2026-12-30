import test from "node:test";
import assert from "node:assert/strict";
import { createOwnerWatch, pidAlive, OWNER_GRACE_MS, OWNER_INTERVAL_MS, OWNER_INITIAL_GRACE_MS } from "../controller/lib/owner.mjs";

function makeWatch(overrides = {}) {
  let t = 1_000_000;
  const calls = [];
  const idle = [];
  const clients = overrides.clients || new Set();
  const watch = createOwnerWatch({
    clients,
    now: () => t,
    scan: async () => [],
    alive: () => false,
    onIdle: (info) => idle.push(info),
    log: (m) => calls.push(m),
    ...overrides,
  });
  return {
    watch,
    clients,
    idle,
    advance(ms) {
      t += ms;
    },
    setTime(v) {
      t = v;
    },
  };
}

test("owner watch: registered live client keeps the controller alive", async () => {
  const clients = new Set([111]);
  const fx = makeWatch({ clients, alive: (pid) => pid === 111, scan: async () => [] });
  for (let i = 0; i < 30; i++) {
    fx.advance(10000);
    await fx.watch.tick();
  }
  assert.equal(fx.idle.length, 0);
  assert.deepEqual([...clients], [111]);
});

test("owner watch: dead client PID is pruned and the controller goes idle after the grace", async () => {
  const clients = new Set([111]);
  let alive = true;
  const fx = makeWatch({ clients, alive: () => alive, scan: async () => [] });
  await fx.watch.tick();
  assert.equal(fx.idle.length, 0);
  alive = false;
  await fx.watch.tick();
  assert.deepEqual([...clients], []);
  assert.equal(fx.idle.length, 0, "first empty tick only starts the grace timer");
  fx.advance(OWNER_GRACE_MS - 1);
  await fx.watch.tick();
  assert.equal(fx.idle.length, 0);
  fx.advance(1);
  await fx.watch.tick();
  assert.equal(fx.idle.length, 1);
  assert.equal(fx.idle[0].reason, "opencode-closed");
  // Fires exactly once.
  fx.advance(600000);
  await fx.watch.tick();
  assert.equal(fx.idle.length, 1);
});

test("owner watch: an opencode.exe fallback process keeps it alive without a registered client", async () => {
  let procs = [222];
  const fx = makeWatch({ scan: async () => procs });
  await fx.watch.tick();
  fx.advance(100000);
  await fx.watch.tick();
  assert.equal(fx.idle.length, 0);
  procs = [];
  await fx.watch.tick();
  fx.advance(OWNER_GRACE_MS);
  await fx.watch.tick();
  assert.equal(fx.idle.length, 1);
});

test("owner watch: initial grace covers a launcher that starts the controller first", async () => {
  let procs = [];
  const fx = makeWatch({ scan: async () => procs });
  await fx.watch.tick(); // nothing alive yet, inside the initial grace
  fx.advance(OWNER_INITIAL_GRACE_MS - 1000);
  await fx.watch.tick();
  assert.equal(fx.idle.length, 0);
  // OpenCode comes up before the initial grace ends.
  procs = [333];
  fx.advance(500);
  await fx.watch.tick();
  fx.advance(OWNER_INTERVAL_MS);
  await fx.watch.tick();
  assert.equal(fx.idle.length, 0);
  // Now it closes: the grace is measured from the first empty tick, not from start.
  procs = [];
  await fx.watch.tick();
  fx.advance(OWNER_GRACE_MS);
  await fx.watch.tick();
  assert.equal(fx.idle.length, 1);
});

test("owner watch: nothing alive from the start ends after initial grace plus grace", async () => {
  const fx = makeWatch({ scan: async () => [] });
  await fx.watch.tick();
  fx.advance(OWNER_INITIAL_GRACE_MS - 1);
  await fx.watch.tick();
  assert.equal(fx.idle.length, 0);
  fx.advance(1);
  await fx.watch.tick(); // starts idle timer
  assert.equal(fx.idle.length, 0);
  fx.advance(OWNER_GRACE_MS);
  await fx.watch.tick();
  assert.equal(fx.idle.length, 1);
});

test("owner watch: a failed scan fails open (never kills the controller)", async () => {
  const fx = makeWatch({ scan: async () => null });
  await fx.watch.tick();
  fx.advance(OWNER_INITIAL_GRACE_MS + 100000);
  await fx.watch.tick();
  await fx.watch.tick();
  assert.equal(fx.idle.length, 0);
});

test("owner watch: a registered client overrides a missing fallback process", async () => {
  const clients = new Set([444]);
  let alive = true;
  const fx = makeWatch({ clients, alive: () => alive, scan: async () => [] });
  await fx.watch.tick();
  fx.advance(300000);
  await fx.watch.tick();
  assert.equal(fx.idle.length, 0);
  assert.deepEqual([...clients], [444]);
  // Even after an empty scan, the live registered client wins (no double check).
  alive = false;
  await fx.watch.tick();
  assert.equal(fx.idle.length, 0);
});

test("pidAlive: current process is alive, impossible PID is not", () => {
  assert.equal(pidAlive(process.pid), true);
  assert.equal(pidAlive(0), false);
  assert.equal(pidAlive(-5), false);
  assert.equal(pidAlive("nope"), false);
  assert.equal(pidAlive(999999999), false);
});
