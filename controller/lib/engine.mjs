// Rotation engine: owns the connection state, mode switching, Change IP (rotation) with
// used/burned IP bookkeeping, fast mode, attempts, rotate-until-works, the circuit breaker
// and the optional health watch. One rotation runs at a time.
import { modeInfo } from "./channels/index.mjs";
import { readWholePcMarker } from "./channels/wholepc.mjs";
import {
  ATTEMPTS_MAX,
  ATTEMPTS_MIN,
  MODES,
  validateSettings,
  resetSettings,
  emptyWarpMemory,
  exitKey,
  USED_TTL_MS,
  usedIpOf,
  usedExpiresAt,
  pruneUsedList,
  usedIpsNow,
  markUsedIp,
} from "./state.mjs";

export const BREAKER_LIMIT = 10;
export const BREAKER_PAUSE_MS = 3 * 60 * 1000;
export const HISTORY_LIMIT = 10;
const SAFETY_MAX_TRIES = 100;
// How many times one rotation may be handed an IP it already used before giving up.
// Kept separate from the failure budget: a channel that keeps returning old exits must
// not eat the attempts meant for real failures (and vice versa).
const USED_REPEAT_LIMIT = 100;

const HARD_FAILURE = /not installed|is missing|Pick a connection mode|Psiphon is not running|no route to try|no usable|must be set/i;

export function createEngine({
  state,
  save,
  getChannel,
  exitIp,
  log = () => {},
  now = () => Date.now(),
  extraCtx = {},
  historyLimit = HISTORY_LIMIT,
}) {
  const ctx = { state, save, exitIp, log, ...extraCtx };

  let inFlight = null;
  let inFlightKind = ""; // "rotate" | "mode"
  let rotatingSince = 0;
  let initPromise = null;
  let watchTimer = null;
  let healthFails = 0;
  let closing = false;

  // Drop used/burned records whose 24 h window has passed so they can be picked again.
  // Returns true when something was removed (the caller saves).
  function pruneExpiredUsed() {
    const t = now();
    let changed = false;
    for (const key of ["usedIps", "burned"]) {
      const r = pruneUsedList(state[key], t);
      if (r.changed) {
        state[key] = r.list;
        changed = true;
      }
    }
    return changed;
  }

  function usedSet() {
    // Used IP addresses are compared exactly; a burned address (it answered "free usage limit")
    // also burns its /64 prefix, because the gateway counts IPv6 allowances per /64.
    const t = now();
    return {
      full: new Set(usedIpsNow(state.usedIps, t).map((ip) => ip.toLowerCase())),
      burned: new Set(usedIpsNow(state.burned, t).map((ip) => exitKey(ip)).filter(Boolean)),
    };
  }

  function ipAlreadyUsed(used, ip) {
    const full = String(ip || "").trim().toLowerCase();
    return !full || used.full.has(full) || used.burned.has(exitKey(full));
  }

  function channelFor(mode) {
    return getChannel(mode);
  }

  function record(entry) {
    state.history.unshift(entry);
    if (state.history.length > historyLimit) state.history.length = historyLimit;
  }

  function breakCircuitIfNeeded(reason) {
    const s = state.streak;
    const t = now();
    if (reason === "manual") {
      s.count = 0;
      s.pausedUntil = 0;
      s.lastAt = t;
      return { paused: false };
    }
    if (s.pausedUntil && t < s.pausedUntil) {
      return {
        paused: true,
        message: `Auto-rotate paused for ${Math.ceil((s.pausedUntil - t) / 60000)} more min (10 IP changes in a row).`,
      };
    }
    if (s.pausedUntil && t >= s.pausedUntil) {
      s.pausedUntil = 0;
      s.count = 0;
    }
    if (s.lastAt && t - s.lastAt > BREAKER_PAUSE_MS) s.count = 0;
    if (s.count >= BREAKER_LIMIT) {
      s.count = 0;
      s.pausedUntil = t + BREAKER_PAUSE_MS;
      save();
      return { paused: true, message: "Auto-rotate paused for 3 min: 10 IP changes in a row." };
    }
    s.count += 1;
    s.lastAt = t;
    return { paused: false };
  }

  async function runRotation({ reason = "manual" } = {}) {
    const t0 = now();
    const settings = state.settings;
    const mode = settings.mode;
    const info = modeInfo(mode);
    const channel = channelFor(mode);
    // `fast` (settings.fast or the rotate({ fast }) option) no longer changes what a
    // rotation accepts: this port has no separate probe to skip, and skipping the used-IP
    // check handed back limited IPs. Extra option keys are ignored, so old callers work.

    if (mode === "none") {
      return { ok: false, mode, message: "Pick a connection mode first — None has no IP to rotate.", tries: 0, ms: 0 };
    }
    if (!channel) {
      return { ok: false, mode, message: `Unknown connection mode: ${mode}`, tries: 0, ms: 0 };
    }
    const gate = breakCircuitIfNeeded(reason);
    if (gate.paused) {
      save();
      return { ok: false, mode, paused: true, message: gate.message, tries: 0, ms: 0 };
    }

    // Reusable IPs: anything whose 24 h window has passed is cleared before this rotation.
    pruneExpiredUsed();

    const prevIp = state.current && state.current.ip ? state.current.ip : null;
    if (prevIp) {
      const stamp = now();
      markUsedIp(state.usedIps, prevIp, stamp);
      if (reason === "free-limit") markUsedIp(state.burned, prevIp, stamp);
    }

    const used = usedSet();
    // Fast mode only skips the extra check after the IP changes. It never excuses handing
    // back an IP this run already used, so it gets the same attempt budget as a normal
    // rotation: the first IP that is not used wins on the first try, as before.
    const forever = Boolean(settings.rotateForever);
    const triesMax = forever ? SAFETY_MAX_TRIES : Math.min(ATTEMPTS_MAX, Math.max(ATTEMPTS_MIN, settings.attempts));
    let tries = 0;
    let attempts = 0;
    let usedRepeats = 0;
    let last = { ok: false, message: "No attempt was made." };
    let failuresInRow = 0;
    let prevFailureMessage = "";

    // Bounded rotation: attempts caps everything, including old-IP repeats (so "attempts 15"
    // really means at most 15 rotations). Rotate-until-it-works: failures and old-IP repeats
    // each get their own safety budget, so a burst of old exits does not consume the tries
    // meant for real failures.
    const moreTries = () => (forever ? tries < triesMax && usedRepeats < USED_REPEAT_LIMIT : attempts < triesMax);
    while (moreTries()) {
      // A shutdown (OpenCode window closed) must not start another attempt.
      if (closing) return { ok: false, mode, message: "The controller is shutting down.", tries: attempts, ms: now() - t0 };
      attempts += 1;
      let res;
      try {
        res = await channel.rotate(ctx);
      } catch (e) {
        res = { ok: false, message: e.message || String(e) };
      }
      if (closing) return { ok: false, mode, message: "The controller is shutting down.", tries: attempts, ms: now() - t0 };
      last = res || { ok: false, message: "The connection mode returned nothing." };
      if (last.ok && last.ip) {
        if (!ipAlreadyUsed(used, last.ip)) {
          const t = now();
          const ms = t - t0;
          state.current = {
            mode,
            ip: last.ip,
            channel: last.channel || (state.current && state.current.channel) || null,
            message: last.message || "IP changed",
            since: t,
            ms,
          };
          state.lastError = "";
          record({ at: t, from: prevIp || "", to: last.ip, mode, ms, reason, ok: true, message: state.current.message });
          save();
          log(`rotated ${mode}: ${prevIp || "(none)"} -> ${last.ip} in ${ms}ms (${reason})`);
          return { ok: true, ip: last.ip, mode, message: state.current.message, tries: attempts, ms };
        }
        // Handed an old exit (already used here, or a new circuit that kept it): try again.
        usedRepeats += 1;
        log(`rotation ${mode}: ${last.ip} was already used, trying again (repeat ${usedRepeats}, failures ${tries})`);
        failuresInRow = 0;
        continue;
      }
      tries += 1;
      if (last.exhausted) break;
      failuresInRow += 1;
      if (last.message && HARD_FAILURE.test(last.message)) break;
      // Two identical failures in a row end a bounded rotation early, but "rotate until it
      // works" keeps going: a transient outage looks exactly like two identical messages.
      if (!settings.rotateForever && failuresInRow >= 2 && last.message && last.message === prevFailureMessage) break;
      prevFailureMessage = last.message || "";
      if (last.message && /not installed|missing/i.test(last.message)) break;
    }

    const ms = now() - t0;
    const message = last.message || "Could not get a new IP.";
    state.lastError = message;
    record({ at: now(), from: prevIp || "", to: "", mode, ms, reason, ok: false, message });
    save();
    log(`rotation ${mode} failed after ${attempts} attempt(s) (${tries} failure(s), ${usedRepeats} old-IP repeat(s)): ${message}`);
    return { ok: false, mode, message, tries: attempts, ms };
  }

  function rotate(opts = {}) {
    if (closing) return Promise.resolve({ ok: false, mode: state.settings.mode, message: "The controller is shutting down.", tries: 0, ms: 0 });
    if (inFlight) {
      // A rotation already running is shared (pressing Change IP twice is one rotation).
      if (inFlightKind === "rotate") return inFlight;
      // A mode switch is running: let it finish, then rotate the new mode.
      return inFlight.catch(() => {}).then(() => rotate(opts));
    }
    rotatingSince = now();
    inFlightKind = "rotate";
    const p = runRotation(opts).finally(() => {
      if (inFlight === p) {
        inFlight = null;
        rotatingSince = 0;
        inFlightKind = "";
      }
    });
    inFlight = p;
    return p;
  }

  function connectMode(mode, { reuse } = {}) {
    if (closing) return Promise.resolve({ ok: false, mode, message: "The controller is shutting down." });
    if (inFlight) {
      // A rotation or another mode switch is running: let it finish, then switch.
      return inFlight.catch(() => {}).then(() => connectMode(mode, { reuse }));
    }
    rotatingSince = now();
    inFlightKind = "mode";
    const p = runConnectMode(mode, { reuse }).finally(() => {
      if (inFlight === p) {
        inFlight = null;
        rotatingSince = 0;
        inFlightKind = "";
      }
    });
    inFlight = p;
    return p;
  }

  async function runConnectMode(mode, { reuse } = {}) {
    const ch = channelFor(mode);
    if (!ch) return { ok: false, message: `Unknown connection mode: ${mode}` };
    const prevMode = state.settings.mode;
    const switching = prevMode !== mode;
    const prevChannel = channelFor(prevMode);
    const prev = state.current ? { ...state.current } : null;
    state.settings.mode = mode;
    state.lastError = "";
    // Switching modes fails closed while connecting: the old channel is about to stop,
    // so the proxy must not hand out requests through it (the health watch skips this
    // turn either way). A same-mode reconnect leaves the old channel up, so state.current
    // stays as the fallback if the reconnect fails.
    if (switching) state.current = null;
    // Tor can ride a helper tunnel (WARP or Psiphon) for its relay connections, so a tunnel
    // that is already up is kept for tor to reuse instead of being torn down and rebuilt.
    const keepForTor = switching && mode === "tor" && (prevMode === "warp" || prevMode === "psiphon");
    if (switching && prevChannel && typeof prevChannel.stop === "function" && !keepForTor) {
      try {
        await prevChannel.stop(ctx);
      } catch { /* ignore */ }
    } else if (switching && mode !== "psiphon" && mode !== "warp" && mode !== "tor") {
      // leaving a tunnel mode: nothing extra to do
    }
    const t = now();
    let res;
    try {
      res = await ch.connect(ctx, { reuse: reuse === undefined ? prevMode === mode : reuse });
    } catch (e) {
      res = { ok: false, message: e.message || String(e) };
    }
    if (res.ok) {
      state.current = {
        mode,
        ip: res.ip || "",
        channel: res.channel || null,
        message: res.message || "",
        since: t,
        ms: now() - t,
      };
      state.streak.count = 0;
      state.streak.pausedUntil = 0;
      record({ at: t, from: prev && prev.ip ? prev.ip : "", to: res.ip || "", mode, ms: now() - t, reason: "mode", ok: true, message: res.message || "" });
      state.lastError = "";
      healthFails = 0;
    } else {
      // Switching modes already cleared current; a failed same-mode reconnect keeps
      // the previous channel, which was never stopped.
      state.current = switching ? null : prev;
      state.lastError = res.message || "The connection mode failed.";
      if (keepForTor && prevChannel && typeof prevChannel.stop === "function") {
        // Tor did not take the tunnel over: do not leave it running behind a failed mode.
        try {
          await prevChannel.stop(ctx);
        } catch { /* ignore */ }
      }
      record({ at: t, from: prev && prev.ip ? prev.ip : "", to: "", mode, ms: now() - t, reason: "mode", ok: false, message: state.lastError });
    }
    save();
    log(`mode ${mode}: ${res.ok ? "connected" : "failed"}${res.message ? ` - ${res.message}` : ""}`);
    return { ok: Boolean(res.ok), ip: res.ip, mode, message: res.message || "" };
  }

  // Lantern is an installed desktop service that lives outside this process: a controller
  // that died while in Lantern mode leaves the tunnel (and its split-tunnel settings) up.
  // When this run does not use Lantern, drop whatever is left; the channel disconnects it
  // first and only then restores Lantern's split-tunnel settings.
  async function stopStaleLantern(mode) {
    if (mode === "lantern") return;
    const ch = channelFor("lantern");
    if (!ch || typeof ch.stop !== "function") return;
    try {
      await ch.stop(ctx);
    } catch { /* ignore */ }
  }

  // Mullvad and Windscribe tunnel the whole PC. A controller that died while one of them
  // was on leaves the tunnel up; the marker file names the mode this tool turned on, so a
  // start in any other mode drops it instead of keeping the whole PC tunnelled.
  async function stopStaleWholePc(mode) {
    const marker = readWholePcMarker();
    if (!marker || marker.mode === mode) return;
    if (marker.mode !== "mullvad" && marker.mode !== "windscribe") return;
    const ch = channelFor(marker.mode);
    if (!ch || typeof ch.stop !== "function") return;
    try {
      await ch.stop(ctx);
    } catch { /* ignore */ }
  }

  function applyInitialMode() {
    if (initPromise) return initPromise;
    // A restart after a day away: clear the records that expired while the controller was off.
    if (pruneExpiredUsed()) save();
    const mode = state.settings.mode;
    if (!mode || mode === "none") {
      // Make sure the direct channel exists so the proxy has a route.
      initPromise = (async () => {
        try {
          await stopStaleWholePc("none");
          await stopStaleLantern("none");
          const ch = channelFor("none");
          if (!ch) return;
          const res = await ch.connect(ctx, { reuse: true });
          if (res.ok) {
            state.current = { mode: "none", ip: res.ip || "", channel: res.channel, message: res.message, since: now(), ms: 0 };
            save();
          }
        } catch (e) {
          log(`direct connection failed: ${e && e.message ? e.message : e}`);
        }
      })();
      return initPromise;
    }
    initPromise = stopStaleWholePc(mode)
      .then(() => stopStaleLantern(mode))
      .then(() => connectMode(mode, { reuse: true }));
    return initPromise;
  }

  function getProxyChannel() {
    const cur = state.current;
    if (cur && cur.channel) return cur.channel;
    return null;
  }

  // Race a promise against a timer and always clear the timer: a dangling 20-30 s timer
  // kept the process (and the event loop) alive after the wait had already been won.
  async function raceWithTimeout(promise, maxMs) {
    let timer = null;
    try {
      await Promise.race([
        promise.catch(() => {}),
        new Promise((r) => { timer = setTimeout(r, maxMs); if (timer.unref) timer.unref(); }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function waitForRotation(maxMs = 20000) {
    if (!inFlight) return;
    await raceWithTimeout(inFlight, maxMs);
  }

  async function waitForInit(maxMs = 30000) {
    if (!initPromise) return;
    await raceWithTimeout(initPromise, maxMs);
  }

  function setSettings(patch) {
    const checked = validateSettings(patch, state.settings);
    if (!checked.ok) return { ok: false, errors: checked.errors };
    const next = checked.settings;
    const modeChanged = next.mode !== state.settings.mode;
    // Everything except mode can be applied immediately; mode goes through connectMode.
    const { mode, ...rest } = next;
    state.settings = { ...rest, mode: state.settings.mode };
    save();
    return { ok: true, settings: { ...state.settings }, modeChanged, nextMode: mode };
  }

  function resetConnectionSettings() {
    const r = resetSettings(state.settings);
    const { mode, ...rest } = r;
    state.settings = { ...rest, mode: state.settings.mode };
    state.usedIps = [];
    state.burned = [];
    state.warp = emptyWarpMemory();
    state.history = [];
    state.streak = { count: 0, lastAt: 0, pausedUntil: 0 };
    state.lastError = "";
    save();
    return { ok: true, settings: { ...state.settings } };
  }

  // Shape sent to the UI: every used IP carries the time it was used and when it expires.
  function usedForUi(entry) {
    const ip = usedIpOf(entry);
    const e = entry && typeof entry === "object" ? entry : {};
    return {
      ip,
      at: Number.isFinite(e.at) ? e.at : 0,
      expiresAt: usedExpiresAt(entry),
    };
  }

  function status() {
    if (pruneExpiredUsed()) save();
    return {
      mode: state.settings.mode,
      modeInfo: (({ label, description }) => ({ label, description }))(modeInfo(state.settings.mode)),
      settings: { ...state.settings },
      current: state.current
        ? { mode: state.current.mode, ip: state.current.ip, message: state.current.message, since: state.current.since, ms: state.current.ms }
        : null,
      connected: Boolean(state.current && state.current.mode === state.settings.mode && state.current.ip),
      rotating: Boolean(inFlight),
      // "mode" while switching/connecting a mode, "rotate" while changing the IP.
      busy: inFlight ? inFlightKind : "",
      rotatingSince,
      usedIpsCount: state.usedIps.length,
      burnedCount: state.burned.length,
      usedTtlMs: USED_TTL_MS,
      usedIps: state.usedIps.slice(-30).map(usedForUi),
      burned: state.burned.slice(-30).map(usedForUi),
      history: state.history.slice(0, historyLimit),
      streak: { ...state.streak },
      lastError: state.lastError || "",
      breaker: { limit: BREAKER_LIMIT, pauseMs: BREAKER_PAUSE_MS, pausedUntil: state.streak.pausedUntil || 0 },
    };
  }

  function diagnostics() {
    const s = status();
    const lines = [];
    lines.push("OpenCode Infinite (terminal) diagnostics");
    lines.push(`time: ${new Date(now()).toISOString()}`);
    lines.push(`mode: ${s.modeInfo.label} (${s.mode})`);
    lines.push(`connected: ${s.connected ? "yes" : "no"}${s.current ? ` · IP ${s.current.ip || "?"} · ${s.current.message}` : ""}`);
    lines.push(`auto-rotate: ${s.settings.autoRotate ? "on" : "off"} · attempts ${s.settings.attempts} · fast ${s.settings.fast ? "on" : "off"} · rotate until it works ${s.settings.rotateForever ? "on" : "off"} · goal recovery ${s.settings.goalRecovery ? "on" : "off"}`);
    lines.push(`exit country: ${s.settings.country || "any"} · WARP engine: ${s.settings.warpEngine}`);
    lines.push(`used IPs: ${s.usedIpsCount} (burned ${s.burnedCount}) · each one is cleared and reusable 24 h after it was used`);
    if (s.usedIpsCount) {
      for (const u of s.usedIps.slice(-5)) {
        const used = u.at ? new Date(u.at).toISOString() : "unknown";
        const exp = Number.isFinite(u.expiresAt) ? new Date(u.expiresAt).toISOString() : "never";
        lines.push(`  ${u.ip || "(unknown)"} · used ${used} · expires ${exp}`);
      }
    }
    lines.push(`last error: ${s.lastError || "none"}`);
    if (s.current && s.current.ms) lines.push(`last change: ${s.current.ms}ms (${s.current.message})`);
    lines.push("recent changes:");
    if (!s.history.length) lines.push("  (none)");
    for (const h of s.history) {
      lines.push(`  ${new Date(h.at).toISOString()} ${h.ok ? "ok" : "failed"} ${h.mode} ${h.from || "-"} -> ${h.to || "-"} (${h.reason}, ${h.ms}ms)${h.message ? ` ${h.message}` : ""}`);
    }
    return lines.join("\n");
  }

  async function healthTick() {
    if (!state.settings.autoRotate) return { skipped: true };
    if (inFlight) return { skipped: true };
    const ch = getProxyChannel();
    if (!ch) return { skipped: true };
    if (state.settings.mode === "none") return { skipped: true };
    const ip = await exitIp(ch, { timeoutMs: 8000 });
    if (ip) {
      healthFails = 0;
      return { ok: true, ip };
    }
    healthFails += 1;
    if (healthFails >= 2) {
      healthFails = 0;
      // Another rotation or a mode switch may have started while the IP check ran.
      if (inFlight) return { skipped: true };
      log("health watch: connection looks down, rotating");
      const res = await rotate({ reason: "connection" });
      return { rotated: true, ok: res.ok, message: res.message };
    }
    return { ok: false, fails: healthFails };
  }

  function startWatch(intervalMs = 60000) {
    if (watchTimer) return;
    watchTimer = setInterval(() => {
      // Clear expired used/burned IPs at least once a minute, even with auto-rotate off.
      try {
        if (pruneExpiredUsed()) save();
      } catch { /* ignore */ }
      healthTick().catch(() => {});
    }, intervalMs);
    if (watchTimer.unref) watchTimer.unref();
  }

  function stopWatch() {
    if (watchTimer) clearInterval(watchTimer);
    watchTimer = null;
  }

  async function shutdown({ waitMs = 5000 } = {}) {
    closing = true;
    stopWatch();
    // Let an in-flight rotation or mode switch settle (bounded), then stop every channel:
    // the connected one, the selected one and any tunnel kept alive for another mode
    // (Tor rides a WARP or Psiphon tunnel), so no helper process outlives the controller.
    try { await waitForRotation(waitMs); } catch { /* ignore */ }
    const done = new Set();
    for (const m of MODES) {
      const ch = channelFor(m);
      if (!ch || typeof ch.stop !== "function" || done.has(ch)) continue;
      done.add(ch);
      try { await ch.stop(ctx); } catch { /* ignore */ }
    }
  }

  return {
    ctx,
    rotate,
    connectMode,
    applyInitialMode,
    getProxyChannel,
    waitForRotation,
    waitForInit,
    setSettings,
    resetConnectionSettings,
    status,
    diagnostics,
    healthTick,
    startWatch,
    stopWatch,
    shutdown,
    isRotating: () => Boolean(inFlight),
    isClosing: () => closing,
  };
}
