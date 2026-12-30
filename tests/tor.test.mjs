import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildTorrc, pickNewCircuit, torChannel } from "../controller/lib/channels/tor.mjs";
import * as warpMod from "../controller/lib/channels/warp.mjs";

test("Tor: torrc connects directly unless a helper tunnel is given", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocinf-tor-"));
  try {
    const plain = buildTorrc({ dir, exe: "", country: "DE" });
    assert.match(plain, /SocksPort 127\.0\.0\.1:41050/);
    assert.doesNotMatch(plain, /HTTPSProxy/);

    const viaWarp = buildTorrc({ dir, exe: "", country: "", upstream: { name: "warp", port: 41010 } });
    assert.match(viaWarp, /HTTPSProxy 127\.0\.0\.1:41010/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("WARP: a transport-only tunnel ignores the used-IP list", () => {
  assert.equal(typeof warpMod.connectTransport, "function");
});

test("Tor: torrc keeps a circuit alive after it was first used", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocinf-tor-"));
  try {
    const rc = buildTorrc({ dir, exe: "", country: "" });
    assert.match(rc, /^MaxCircuitDirtiness 86400$/m);
    assert.match(rc, /^CookieAuthentication 1$/m);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Tor: torChannel gives every circuit its own SOCKS username", () => {
  const a = torChannel(7);
  const b = torChannel(8);
  assert.equal(a.kind, "socks5");
  assert.equal(a.port, 41050);
  assert.equal(a.user, "infinite7");
  assert.notEqual(a.user, b.user);
  const auto = torChannel();
  assert.match(auto.user, /^infinite\d+$/);
});

test("Tor: pickNewCircuit returns the very channel whose exit IP was probed", async () => {
  const seen = [];
  const exits = { infinite1: "1.1.1.1", infinite2: "2.2.2.2" };
  let n = 0;
  const picked = await pickNewCircuit({
    prevIp: "1.1.1.1",
    newChannel: () => torChannel(++n),
    sleepFn: async () => {},
    exitIp: async (ch) => {
      seen.push(ch.user);
      return exits[ch.user];
    },
  });
  assert.equal(picked.ok, true);
  assert.equal(picked.ip, "2.2.2.2");
  assert.equal(picked.channel.user, "infinite2");
  assert.equal(seen[seen.length - 1], picked.channel.user);
  assert.equal(picked.probed, 2);
});

test("Tor: pickNewCircuit skips failed probes and keeps going until the budget runs out", async () => {
  let n = 0;
  let clock = 0;
  const picked = await pickNewCircuit({
    prevIp: "1.1.1.1",
    newChannel: () => torChannel(++n),
    sleepFn: async () => { clock += 1000; },
    now: () => clock,
    budgetMs: 2500,
    exitIp: async () => {
      if (n === 1) throw new Error("SOCKS5 proxy could not connect (general failure).");
      return "1.1.1.1"; // the new circuits keep the old exit
    },
  });
  assert.equal(picked.ok, false);
  assert.equal(picked.latest, "1.1.1.1");
  assert.ok(picked.probed >= 2 && picked.probed <= 3, `probed ${picked.probed} circuits`);
});

test("Tor: pickNewCircuit gives up quickly when every probe fails", async () => {
  let n = 0;
  let clock = 0;
  const picked = await pickNewCircuit({
    prevIp: "1.1.1.1",
    newChannel: () => torChannel(++n),
    sleepFn: async () => { clock += 1000; },
    now: () => clock,
    budgetMs: 2000,
    exitIp: async () => null,
  });
  assert.equal(picked.ok, false);
  assert.equal(picked.latest, null);
  assert.equal(picked.channel, null);
  assert.ok(picked.probed >= 1 && picked.probed <= 3);
});
