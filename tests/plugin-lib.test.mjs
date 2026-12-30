import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import {
  footerText,
  freeLimitEvent,
  createFreeLimitGate,
  statusSummary,
  historyText,
  usedIpsText,
  parseProxyLines,
  validCountry,
  validAttempts,
  dataDir,
  tokenPath,
  apiBase,
} from "../plugin/lib.mjs";

const baseStatus = () => ({
  mode: "psiphon",
  modeInfo: { label: "Psiphon", description: "x" },
  settings: { autoRotate: true, attempts: 15, fast: false, rotateForever: true, goalRecovery: false, verbose: false, advanced: false, country: "", warpEngine: "auto", resumeMessage: "continue", proxies: "", socks: "" },
  current: { mode: "psiphon", ip: "1.2.3.4", message: "Psiphon connected (DE)", since: 0, ms: 1234 },
  connected: true,
  rotating: false,
  usedIpsCount: 2,
  burnedCount: 1,
  usedIps: ["9.9.9.9", "8.8.8.8"],
  history: [{ at: 0, from: "9.9.9.9", to: "1.2.3.4", mode: "psiphon", ms: 1234, reason: "free-limit", ok: true, message: "Psiphon connected (DE)" }],
  lastError: "",
});

test("footerText: off, rotating, ready, verbose, not connected", () => {
  assert.equal(footerText(null), "Infinite off");
  assert.equal(footerText(baseStatus()), "Psiphon ready");
  const verbose = baseStatus();
  verbose.settings.verbose = true;
  assert.match(footerText(verbose), /^Psiphon ready · 1\.2\.3\.4 · 1234ms/);
  assert.equal(footerText(baseStatus(), { verbose: true }).startsWith("Psiphon ready · 1.2.3.4"), true);
  const rotating = baseStatus();
  rotating.rotating = true;
  assert.equal(footerText(rotating), "Psiphon changing IP…");
  assert.match(footerText(rotating, { verbose: true }), /Psiphon changing IP… · 1\.2\.3\.4/);
  const connecting = baseStatus();
  connecting.rotating = true;
  connecting.busy = "mode";
  assert.equal(footerText(connecting), "Psiphon connecting…");
  assert.match(statusSummary(connecting), /State: connecting…/);
  const rotatingAgain = baseStatus();
  rotatingAgain.rotating = true;
  rotatingAgain.busy = "rotate";
  assert.equal(footerText(rotatingAgain), "Psiphon changing IP…");
  assert.match(statusSummary(rotatingAgain), /State: changing the IP…/);
  const down = baseStatus();
  down.connected = false;
  down.lastError = "URnetwork proxy did not answer.";
  assert.equal(footerText(down), "Psiphon not connected");
  assert.match(footerText(down, { verbose: true }), /URnetwork proxy did not answer/);
});

test("freeLimitEvent parses both event shapes and ignores other errors", () => {
  const step = freeLimitEvent({ type: "session.step.failed", data: { sessionID: "s1", assistantMessageID: "m1", error: { type: "provider.free-limit" } } });
  assert.equal(step.sessionID, "s1");
  assert.equal(step.kind, "step");
  assert.equal(step.key, "step:s1:m1");
  const exec = freeLimitEvent({ type: "session.execution.failed", data: { sessionID: "s2", error: { type: "provider.free-limit", message: "Free usage limit reached." } } });
  assert.equal(exec.kind, "exec");
  assert.equal(exec.key, "exec:s2");
  assert.equal(freeLimitEvent({ type: "session.step.failed", data: { sessionID: "s1", error: { type: "provider.go-limit" } } }), null);
  assert.equal(freeLimitEvent({ type: "session.step.failed", data: { error: { type: "provider.free-limit" } } }), null);
  assert.equal(freeLimitEvent(null), null);
  assert.equal(freeLimitEvent({ type: "session.idle", data: { sessionID: "s1" } }), null);
});

test("free-limit gate: one rotation per message, execution summary ignored after step", () => {
  let t = 1000;
  const gate = createFreeLimitGate({ now: () => t });
  const step1 = freeLimitEvent({ type: "session.step.failed", data: { sessionID: "s1", assistantMessageID: "m1", error: { type: "provider.free-limit" } } });
  const stepSame = freeLimitEvent({ type: "session.step.failed", data: { sessionID: "s1", assistantMessageID: "m1", error: { type: "provider.free-limit" } } });
  const exec = freeLimitEvent({ type: "session.execution.failed", data: { sessionID: "s1", error: { type: "provider.free-limit" } } });
  assert.equal(gate.accept(step1), true);
  assert.equal(gate.accept(stepSame), false);
  t += 2000;
  assert.equal(gate.accept(exec), false); // run-level summary of the same failure
  // the resumed chat hits the limit again with a new assistant message
  t += 4000;
  const step2 = freeLimitEvent({ type: "session.step.failed", data: { sessionID: "s1", assistantMessageID: "m2", error: { type: "provider.free-limit" } } });
  assert.equal(gate.accept(step2), true);
  // a different session is independent
  const other = freeLimitEvent({ type: "session.step.failed", data: { sessionID: "s9", assistantMessageID: "m1", error: { type: "provider.free-limit" } } });
  assert.equal(gate.accept(other), true);
  // a handled assistant message id stays rejected, even much later
  t += 300000;
  assert.equal(gate.accept(stepSame), false);
});

test("free-limit gate: remembers handled steps up to its cap, evicting the oldest", () => {
  const gate = createFreeLimitGate({ now: () => 0, maxSteps: 3 });
  const ev = (m) => freeLimitEvent({ type: "session.step.failed", data: { sessionID: "s1", assistantMessageID: m, error: { type: "provider.free-limit" } } });
  assert.equal(gate.accept(ev("m1")), true);
  assert.equal(gate.accept(ev("m2")), true);
  assert.equal(gate.accept(ev("m3")), true);
  assert.equal(gate.accept(ev("m4")), true); // evicts m1
  assert.equal(gate.accept(ev("m4")), false);
  assert.equal(gate.accept(ev("m2")), false);
  assert.equal(gate.accept(ev("m1")), true); // oldest one was evicted
});

test("freeLimitEvent: message-only free limits are caught, paid limits and other errors are not", () => {
  const ev = (err) => ({ type: "session.step.failed", data: { sessionID: "s1", assistantMessageID: "m1", error: err } });
  assert.ok(freeLimitEvent(ev({ type: "provider.free-limit" })));
  assert.ok(freeLimitEvent(ev({ message: "Free usage limit reached. Try again later." })));
  assert.ok(freeLimitEvent(ev("free usage limit reached")));
  assert.equal(freeLimitEvent(ev({ type: "provider.go-limit", message: "Free usage limit reached" })), null);
  assert.equal(freeLimitEvent(ev({ type: "provider.go-access", message: "Free usage limit reached" })), null);
  assert.equal(freeLimitEvent(ev({ message: "Internal server error" })), null);
  assert.equal(freeLimitEvent(ev({ status: 429, message: "Too many requests" })), null);
});

test("free-limit gate: forgetSession lets the same step be handled again, other sessions untouched", () => {
  let t = 1000;
  const gate = createFreeLimitGate({ now: () => t });
  const step = (sid, m) => freeLimitEvent({ type: "session.step.failed", data: { sessionID: sid, assistantMessageID: m, error: { type: "provider.free-limit" } } });
  const exec = (sid) => freeLimitEvent({ type: "session.execution.failed", data: { sessionID: sid, error: { type: "provider.free-limit" } } });
  assert.equal(gate.accept(step("s1", "m1")), true);
  assert.equal(gate.accept(step("s2", "m1")), true);
  gate.forgetSession("s1");
  // The resumed turn failed on the new IP with the same message id: handle it again.
  assert.equal(gate.accept(step("s1", "m1")), true);
  // The other session keeps its dedupe.
  assert.equal(gate.accept(step("s2", "m1")), false);
  // The run-level summary of the previous failure is still deduped after forgetSession.
  gate.forgetSession("s1");
  t += 1000;
  assert.equal(gate.accept(exec("s1")), false);
});

test("free-limit gate: execution.failed alone rotates once per burst", () => {
  let t = 5000;
  const gate = createFreeLimitGate({ now: () => t });
  const ev = () => freeLimitEvent({ type: "session.execution.failed", data: { sessionID: "s3", error: { type: "provider.free-limit" } } });
  assert.equal(gate.accept(ev()), true);
  t += 500;
  assert.equal(gate.accept(ev()), false);
  t += 4000;
  assert.equal(gate.accept(ev()), true);
  // after a step.failed, execution summaries are ignored for 30 s
  gate.accept(freeLimitEvent({ type: "session.step.failed", data: { sessionID: "s4", assistantMessageID: "m1", error: { type: "provider.free-limit" } } }));
  t += 1000;
  assert.equal(gate.accept(freeLimitEvent({ type: "session.execution.failed", data: { sessionID: "s4", error: { type: "provider.free-limit" } } })), false);
});

test("statusSummary, historyText, usedIpsText", () => {
  const summary = statusSummary(baseStatus());
  assert.match(summary, /Mode: Psiphon \(psiphon\)/);
  assert.match(summary, /State: connected · IP 1\.2\.3\.4/);
  assert.match(summary, /Auto-rotate: on · attempts 15 · fast off · rotate until it works on/);
  assert.match(summary, /Used IPs: 2 \(burned 1\)/);
  assert.match(summary, /9\.9\.9\.9 → 1\.2\.3\.4/);
  assert.match(statusSummary(null), /controller: off/);
  const h = historyText(baseStatus());
  assert.match(h, /psiphon/);
  assert.match(historyText({ history: [] }), /no connection changes/);
  const u = usedIpsText(baseStatus());
  assert.match(u, /Used IPs: 2 \(burned 1\)/);
  assert.match(u, /8\.8\.8\.8/);
  assert.match(usedIpsText({ usedIpsCount: 0, burnedCount: 0, usedIps: [] }), /none yet/);
  // Dated entries show when each IP becomes reusable again.
  const dated = usedIpsText({
    usedIpsCount: 1,
    burnedCount: 0,
    usedIps: [{ ip: "7.7.7.7", at: Date.now(), expiresAt: Date.now() + 3600_000 }],
  });
  assert.match(dated, /24 hours/);
  assert.match(dated, /7\.7\.7\.7\s+ready again/);
});

test("input validators and env paths", () => {
  assert.deepEqual(parseProxyLines("a:1, b:2\nc:3; # comment"), ["a:1", "b:2", "c:3"]);
  assert.deepEqual(validCountry("de"), { ok: true, value: "DE" });
  assert.deepEqual(validCountry(""), { ok: true, value: "" });
  assert.equal(validCountry("DEU").ok, false);
  assert.deepEqual(validAttempts("25"), { ok: true, value: 25 });
  assert.equal(validAttempts("14").ok, false);
  assert.equal(validAttempts("51").ok, false);
  assert.equal(validAttempts("abc").ok, false);
  assert.equal(dataDir({ LOCALAPPDATA: "C:\\L" }, "win32"), "C:\\L\\opencode-infinite-terminal");
  assert.equal(dataDir({}, "win32"), path.join(os.homedir(), "AppData", "Local", "opencode-infinite-terminal"));
  // Linux: XDG data home when absolute, ~/.local/share otherwise; OPENCODE_INFINITE_HOME wins.
  assert.equal(dataDir({ XDG_DATA_HOME: "/x" }, "linux"), path.join("/x", "opencode-infinite-terminal"));
  assert.equal(dataDir({ XDG_DATA_HOME: "relative" }, "linux"), path.join(os.homedir(), ".local", "share", "opencode-infinite-terminal"));
  assert.equal(dataDir({}, "linux"), path.join(os.homedir(), ".local", "share", "opencode-infinite-terminal"));
  assert.equal(dataDir({ XDG_DATA_HOME: "/x", OPENCODE_INFINITE_HOME: "/h" }, "linux"), path.resolve("/h"));
  const homeDir = path.join(os.tmpdir(), "oc-h");
  assert.equal(tokenPath({ OPENCODE_INFINITE_HOME: homeDir }), path.join(homeDir, "api-token"));
  assert.equal(apiBase({ OPENCODE_INFINITE_API_PORT: "49999" }), "http://127.0.0.1:49999");
  assert.equal(apiBase({}), "http://127.0.0.1:41081");
});
