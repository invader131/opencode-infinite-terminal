import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

async function freshImport() {
  // state.mjs reads dataDir() at call time, so a single import is fine for all tests.
  return import("../controller/lib/state.mjs");
}

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "oc-inf-state-"));
process.env.OPENCODE_INFINITE_HOME = tmpHome;

test("defaults match the spec", async () => {
  const s = await freshImport();
  const st = s.defaultState();
  assert.equal(st.settings.mode, "psiphon");
  assert.equal(st.settings.autoRotate, true);
  assert.equal(st.settings.attempts, 15);
  assert.equal(st.settings.fast, false);
  assert.equal(st.settings.rotateForever, true);
  assert.equal(st.settings.goalRecovery, false);
  assert.equal(st.settings.verbose, false);
  assert.equal(st.settings.resumeMessage, "continue");
  assert.equal(st.version, 1);
  assert.deepEqual(st.usedIps, []);
  assert.deepEqual(st.history, []);
});

test("dataDir: Windows %LOCALAPPDATA%, Linux XDG data home, OPENCODE_INFINITE_HOME first", async () => {
  const s = await freshImport();
  const savedHome = process.env.OPENCODE_INFINITE_HOME;
  try {
    delete process.env.OPENCODE_INFINITE_HOME;
    assert.equal(s.dataDir({ LOCALAPPDATA: "C:\\L" }, "win32"), path.join("C:\\L", "opencode-infinite-terminal"));
    assert.equal(s.dataDir({}, "win32"), path.join(os.homedir(), "AppData", "Local", "opencode-infinite-terminal"));
    assert.equal(s.dataDir({ XDG_DATA_HOME: "/xdg" }, "linux"), path.join("/xdg", "opencode-infinite-terminal"));
    // A relative XDG_DATA_HOME is ignored (XDG base directory spec).
    assert.equal(s.dataDir({ XDG_DATA_HOME: "rel" }, "linux"), path.join(os.homedir(), ".local", "share", "opencode-infinite-terminal"));
    assert.equal(s.dataDir({}, "linux"), path.join(os.homedir(), ".local", "share", "opencode-infinite-terminal"));
    assert.equal(s.dataDir({ XDG_DATA_HOME: "/xdg", OPENCODE_INFINITE_HOME: tmpHome }, "linux"), tmpHome);
  } finally {
    if (savedHome !== undefined) process.env.OPENCODE_INFINITE_HOME = savedHome;
  }
});

test("validateSettings accepts valid and rejects invalid values", async () => {
  const s = await freshImport();
  assert.equal(s.validateSettings({ attempts: 51 }).ok, false);
  assert.equal(s.validateSettings({ attempts: 14 }).ok, false);
  assert.equal(s.validateSettings({ attempts: 15 }).ok, true);
  assert.equal(s.validateSettings({ attempts: 50 }).ok, true);
  assert.equal(s.validateSettings({ attempts: 20.5 }).ok, false);
  assert.equal(s.validateSettings({ fast: "yes" }).ok, false);
  assert.equal(s.validateSettings({ mode: "bogus" }).ok, false);
  assert.equal(s.validateSettings({ mode: "urnetwork" }).ok, true);
  assert.equal(s.validateSettings({ country: "u" }).ok, false);
  const c = s.validateSettings({ country: "de" });
  assert.equal(c.ok, true);
  assert.equal(c.settings.country, "DE");
  assert.equal(s.validateSettings({ nope: 1 }).ok, false);
  assert.equal(s.validateSettings(null).ok, false);
});

test("saveState / loadState round-trip and isolation", async () => {
  const s = await freshImport();
  const st = s.defaultState();
  st.settings.attempts = 22;
  st.usedIps.push("203.0.113.7");
  s.saveState(st);
  const back = s.loadState();
  assert.equal(back.settings.attempts, 22);
  assert.equal(back.usedIps.length, 1);
  assert.equal(back.usedIps[0].ip, "203.0.113.7");
  assert.ok(Number.isFinite(back.usedIps[0].at));
  assert.equal(back.usedIps[0].expiresAt - back.usedIps[0].at, 24 * 60 * 60 * 1000);
  assert.ok(fs.existsSync(path.join(tmpHome, "state.json")));
});

test("loadState on corrupt file returns defaults", async () => {
  const s = await freshImport();
  fs.writeFileSync(path.join(tmpHome, "state.json"), "{not json", "utf8");
  const back = s.loadState();
  assert.equal(back.settings.mode, "psiphon");
});

test("warp endpoint memory survives save/load and bad values fall back", async () => {
  const s = await freshImport();
  const st = s.defaultState();
  assert.deepEqual(st.warp, { cursor: 0, endpoint: "", spent: {}, regBlockedUntil: 0 });
  st.warp = { cursor: 3, endpoint: "162.159.192.1:2408", spent: { "162.159.192.1:2408": 1700000000000 }, regBlockedUntil: 1700000900000 };
  s.saveState(st);
  const back = s.loadState();
  assert.equal(back.warp.cursor, 3);
  assert.equal(back.warp.endpoint, "162.159.192.1:2408");
  assert.equal(back.warp.spent["162.159.192.1:2408"], 1700000000000);
  assert.equal(back.warp.regBlockedUntil, 1700000900000);
  const bad = s.normalizeState({ warp: { cursor: -2, endpoint: 5, spent: ["x"], regBlockedUntil: "soon" } });
  assert.deepEqual(bad.warp, { cursor: 0, endpoint: "", spent: {}, regBlockedUntil: 0 });
  const missing = s.normalizeState({ usedIps: ["203.0.113.7"] });
  assert.deepEqual(missing.warp, { cursor: 0, endpoint: "", spent: {}, regBlockedUntil: 0 });
  // The normalised copy must not share arrays with its input.
  const raw = { usedIps: ["203.0.113.7"], burned: [], history: [] };
  const norm = s.normalizeState(raw);
  norm.usedIps.push("203.0.113.8");
  assert.deepEqual(raw.usedIps, ["203.0.113.7"]);
});

test("used IPs are dated, expire after 24 h and become reusable", async () => {
  const s = await freshImport();
  const t0 = 1_800_000_000_000;
  const TTL = 24 * 60 * 60 * 1000;
  assert.equal(s.USED_TTL_MS, TTL);
  const e = s.usedEntry("203.0.113.7", t0);
  assert.deepEqual(e, { ip: "203.0.113.7", at: t0, expiresAt: t0 + TTL });
  assert.equal(s.usedExpired(e, t0 + TTL - 1), false);
  assert.equal(s.usedExpired(e, t0 + TTL), true);
  const list = [s.usedEntry("1.1.1.1", t0), s.usedEntry("2.2.2.2", t0 + 3600_000)];
  const pruned = s.pruneUsedList(list, t0 + TTL);
  assert.equal(pruned.changed, true);
  assert.deepEqual(pruned.list.map((x) => x.ip), ["2.2.2.2"]);
  assert.deepEqual(s.usedIpsNow(list, t0 + TTL), ["2.2.2.2"]);
  // Re-marking an address restarts its 24 h window.
  const again = [s.usedEntry("3.3.3.3", t0)];
  s.markUsedIp(again, "3.3.3.3", t0 + 1000);
  assert.equal(again.length, 1);
  assert.equal(again[0].at, t0 + 1000);
  assert.equal(again[0].expiresAt, t0 + 1000 + TTL);
  // normalizeState migrates legacy bare strings and drops records that already expired.
  const raw = { usedIps: ["203.0.113.7", { ip: "198.51.100.1", at: 1, expiresAt: 2 }], burned: ["198.51.100.9"] };
  const norm = s.normalizeState(raw);
  assert.equal(norm.usedIps.length, 1);
  assert.equal(norm.usedIps[0].ip, "203.0.113.7");
  assert.equal(norm.usedIps[0].expiresAt - norm.usedIps[0].at, TTL);
  assert.equal(norm.burned.length, 1);
  assert.equal(norm.burned[0].ip, "198.51.100.9");
  // Plain strings still read as used (never-expiring legacy form).
  assert.deepEqual(s.usedIpsNow(["4.4.4.4"], t0), ["4.4.4.4"]);
});

test("resetSettings keeps mode and restores defaults", async () => {
  const s = await freshImport();
  const r = s.resetSettings({ mode: "urnetwork", fast: true, attempts: 30 });
  assert.equal(r.mode, "urnetwork");
  assert.equal(r.fast, false);
  assert.equal(r.attempts, 15);
  assert.equal(r.autoRotate, true);
});
