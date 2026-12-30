// Pure helpers for the OpenCode Infinite TUI plugin: paths, footer text, free-limit event
// parsing/dedupe and the text used by the status screen. No OpenCode imports here so the
// same file runs in node --test and inside the CLI.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const API_PORT = 41081;
export const PROXY_PORT = 41080;

export function dataDir(env = process.env, platform = process.platform) {
  if (env.OPENCODE_INFINITE_HOME && env.OPENCODE_INFINITE_HOME.trim()) {
    return path.resolve(env.OPENCODE_INFINITE_HOME);
  }
  if (platform === "win32") {
    const base = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(base, "opencode-infinite-terminal");
  }
  // XDG base directory spec: $XDG_DATA_HOME only when it is an absolute path.
  const xdg = env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : path.join(os.homedir(), ".local", "share");
  return path.join(xdg, "opencode-infinite-terminal");
}

export function tokenPath(env = process.env) {
  return path.join(dataDir(env), "api-token");
}

export function readToken(env = process.env) {
  try {
    return fs.readFileSync(tokenPath(env), "utf8").trim();
  } catch {
    return "";
  }
}

export function apiBase(env = process.env) {
  const port = Number(env.OPENCODE_INFINITE_API_PORT) || API_PORT;
  return `http://127.0.0.1:${port}`;
}

/**
 * Footer text. Non-verbose: "<Mode> ready" / "<Mode> changing IP…" / "Infinite off".
 * Verbose adds the IP, timing and last message.
 */
export function footerText(status, { verbose } = {}) {
  if (!status) return "Infinite off";
  const label = (status.modeInfo && status.modeInfo.label) || status.mode || "Infinite";
  const verb = verbose === undefined ? Boolean(status.settings && status.settings.verbose) : verbose;
  const cur = status.current || null;
  if (status.rotating) {
    // A mode switch is connecting, not rotating: Tor can take a minute to bootstrap, and
    // saying "changing IP" there made it look like the IP change never finished.
    const base = `${label} ${status.busy === "mode" ? "connecting…" : "changing IP…"}`;
    return verb && cur && cur.ip ? `${base} · ${cur.ip}` : base;
  }
  if (status.connected && cur) {
    const base = `${label} ready`;
    if (!verb) return base;
    const parts = [base];
    if (cur.ip) parts.push(cur.ip);
    if (typeof cur.ms === "number" && cur.ms > 0) parts.push(`${cur.ms}ms`);
    if (cur.message) parts.push(cur.message);
    return parts.join(" · ");
  }
  const base = `${label} not connected`;
  if (verb && status.lastError) return `${base} · ${status.lastError}`;
  return base;
}

/**
 * Is this provider error the free-usage limit? The structured type is the reliable
 * signal; the text fallback covers OpenCode/provider versions that only put the limit
 * in the message. Paid-tier limit errors (provider.go-limit / go-access) never match.
 */
export function isFreeLimitError(err) {
  if (!err) return false;
  if (typeof err === "string") return /free\s+(?:usage\s+)?limit|usage\s+limit\s+reached|free\s+limit\s+reached/i.test(err);
  if (err.type === "provider.free-limit") return true;
  const t = String(err.type || "");
  if (/go-limit|go-access|subscription|payment|auth|credential/i.test(t)) return false;
  const msg = `${err.message || ""} ${err.title || ""}`;
  return /free\s+(?:usage\s+)?limit|usage\s+limit\s+reached|free\s+limit\s+reached/i.test(msg);
}

/** Extract the session and dedupe key from a session.step.failed / session.execution.failed event. */
export function freeLimitEvent(event) {
  if (!event || typeof event !== "object") return null;
  const type = event.type;
  const data = event.data || {};
  const err = data.error || {};
  if (!isFreeLimitError(err)) return null;
  const sessionID = data.sessionID || (data.session && data.session.id);
  if (!sessionID) return null;
  if (type === "session.step.failed") {
    // Prefer a real message id; fall back to a per-event id so two id-less failures do
    // not collapse into one dedupe key and drop the second rotation.
    const messageID = data.assistantMessageID || data.messageID || data.id || data.stepID || data.eventID || event.id || "";
    const keyId = messageID || `anon-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return { type, sessionID, messageID, kind: "step", key: `step:${sessionID}:${keyId}` };
  }
  if (type === "session.execution.failed") {
    return { type, sessionID, messageID: "", kind: "exec", key: `exec:${sessionID}` };
  }
  return null;
}

/**
 * Decides whether an event is a new free-limit failure worth rotating for.
 * - step.failed: one rotation per assistant message id. A handled id stays rejected;
 *   once more than 1000 ids are remembered the oldest ones are evicted.
 * - execution.failed: skipped when a step.failed for that session was handled in the last
 *   30 s (it is the run-level summary of the same failure); otherwise at most one per 3 s.
 */
export function createFreeLimitGate({ now = () => Date.now(), maxSteps = 1000 } = {}) {
  const handledSteps = new Map(); // key -> at (insertion order = age)
  const lastStepBySession = new Map(); // sessionID -> at
  const lastExecBySession = new Map(); // sessionID -> at
  return {
    accept(info) {
      if (!info) return false;
      const t = now();
      if (info.kind === "step") {
        if (handledSteps.has(info.key)) return false;
        handledSteps.set(info.key, t);
        lastStepBySession.set(info.sessionID, t);
        if (handledSteps.size > maxSteps) {
          for (const k of handledSteps.keys()) {
            if (handledSteps.size <= maxSteps) break;
            handledSteps.delete(k);
          }
        }
        return true;
      }
      if (info.kind === "exec") {
        const stepAt = lastStepBySession.get(info.sessionID);
        if (stepAt !== undefined && t - stepAt < 30000) return false;
        const prev = lastExecBySession.get(info.sessionID);
        if (prev !== undefined && t - prev < 3000) return false;
        lastExecBySession.set(info.sessionID, t);
        return true;
      }
      return false;
    },
    reset() {
      handledSteps.clear();
      lastStepBySession.clear();
      lastExecBySession.clear();
    },
    /**
     * Drop the handled step ids of one session. Called after a rotation and resume:
     * if the same assistant message hits the free limit again on the new IP, it must be
     * handled again (rotate once more) instead of being ignored as a duplicate.
     * lastStepBySession stays, so the run-level execution.failed summary of the previous
     * failure is still deduped.
     */
    forgetSession(sessionID) {
      const prefix = `step:${sessionID}:`;
      for (const k of [...handledSteps.keys()]) {
        if (String(k).startsWith(prefix)) handledSteps.delete(k);
      }
    },
  };
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

export function formatTime(at) {
  const d = new Date(at);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function historyLines(history, limit = 10) {
  const rows = (history || []).slice(0, limit);
  if (!rows.length) return ["(no connection changes yet)"];
  return rows.map((h) => {
    const when = formatTime(h.at);
    const what = h.ok ? `${h.from || "-"} → ${h.to || "-"}` : "failed";
    return `${when}  ${h.mode}  ${what}  (${h.reason}, ${h.ms}ms)${h.message ? `  ${h.message}` : ""}`;
  });
}

/** Multi-line text for the Status screen. */
export function statusSummary(status) {
  if (!status) {
    return [
      "OpenCode Infinite controller: off",
      "",
      "Start it with: opencode-infinite ensure",
      `or launch opencode through the installed wrapper (${process.platform === "win32" ? "opencode.cmd" : "opencode"}).`,
    ].join("\n");
  }
  const s = status.settings || {};
  const onOff = (b) => (b ? "on" : "off");
  const cur = status.current;
  const lines = [];
  lines.push(`Mode: ${status.modeInfo ? status.modeInfo.label : status.mode} (${status.mode})`);
  if (status.rotating) lines.push(`State: ${status.busy === "mode" ? "connecting…" : "changing the IP…"}`);
  else if (status.connected && cur) {
    lines.push(`State: connected · IP ${cur.ip || "?"}${cur.message ? ` · ${cur.message}` : ""}${cur.ms ? ` · ${cur.ms}ms` : ""}`);
  } else lines.push("State: not connected");
  lines.push(`Auto-rotate: ${onOff(s.autoRotate)} · attempts ${s.attempts} · fast ${onOff(s.fast)} · rotate until it works ${onOff(s.rotateForever)}`);
  lines.push(`Goal recovery: ${onOff(s.goalRecovery)} · status detail: ${onOff(s.verbose)} · advanced mode: ${onOff(s.advanced)}`);
  lines.push(`Exit country: ${s.country || "any"} · WARP engine: ${s.warpEngine || "auto"}`);
  lines.push(`Used IPs: ${status.usedIpsCount} (burned ${status.burnedCount})`);
  if (status.breaker && status.breaker.pausedUntil > Date.now()) {
    lines.push(`Auto-rotate paused for ${Math.ceil((status.breaker.pausedUntil - Date.now()) / 60000)} more min (10 IP changes in a row)`);
  }
  if (status.lastError) lines.push(`Last error: ${status.lastError}`);
  lines.push("");
  lines.push("Recent connection changes:");
  for (const l of historyLines(status.history, 5)) lines.push(`  ${l}`);
  return lines.join("\n");
}

export function historyText(status) {
  if (!status) return "(controller off)";
  return historyLines(status.history, 10).join("\n");
}

/** Local date + time an IP becomes reusable again (today: HH:MM, otherwise YYYY-MM-DD HH:MM). */
export function formatExpiry(ms) {
  const d = new Date(ms);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (sameDay) return time;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${time}`;
}

export function usedIpsText(status) {
  if (!status) return "(controller off)";
  const used = status.usedIps || [];
  const lines = [`Used IPs: ${status.usedIpsCount}${status.burnedCount ? ` (burned ${status.burnedCount})` : ""}`];
  lines.push("Each IP is cleared and can be reused 24 hours after it was used.");
  if (!used.length) lines.push("(none yet)");
  else {
    lines.push("Most recent (ready to reuse at):");
    for (const entry of used.slice(-15)) {
      if (typeof entry === "string") {
        lines.push(`  ${entry}`);
        continue;
      }
      const ip = entry && entry.ip ? String(entry.ip) : "";
      if (!ip) continue;
      const exp = entry && Number.isFinite(entry.expiresAt) ? entry.expiresAt : 0;
      lines.push(exp ? `  ${ip}  ready again ${formatExpiry(exp)}` : `  ${ip}`);
    }
  }
  return lines.join("\n");
}

export function parseProxyLines(text) {
  const out = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const clean = line.split("#")[0];
    for (const piece of clean.split(/[\s,;]+/)) {
      const s = piece.trim();
      if (s) out.push(s);
    }
  }
  return out;
}

export function validCountry(text) {
  const v = String(text || "").trim().toUpperCase();
  if (!v) return { ok: true, value: "" };
  if (!/^[A-Z]{2}$/.test(v)) return { ok: false, error: "Enter two letters, like ES or DE, or leave empty for any country." };
  return { ok: true, value: v };
}

export function validAttempts(text) {
  const n = Number(String(text || "").trim());
  if (!Number.isInteger(n) || n < 15 || n > 50) return { ok: false, error: "Enter a whole number from 15 to 50." };
  return { ok: true, value: n };
}
