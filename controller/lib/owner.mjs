// Owner watch: the controller (and with it every tunnel it started) lives exactly as
// long as an OpenCode window does. It never keeps running in the background after the
// window is closed.
//
// Two signals tell the watch that OpenCode is alive:
//   1. Clients registered through the control API (`POST /clients/register`), sent by the
//      TUI plugin with the OpenCode process PID. This is the precise signal.
//   2. A process scan for opencode.exe / opencode-window.exe. This is the fallback for
//      when the plugin is not loaded (old CLI, no --standalone) or crashed.
// When neither signal has been true for `graceMs` (after the launch grace period in which
// the controller may be waiting for OpenCode to start), `onIdle` is called once.
import { execFile } from "node:child_process";

export const OPENCODE_IMAGES = ["opencode.exe", "opencode-window.exe"];
export const OWNER_GRACE_MS = 3000;
export const OWNER_INTERVAL_MS = 2000;
export const OWNER_INITIAL_GRACE_MS = 45000;

export function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    // EPERM means the process exists but belongs to someone else.
    return Boolean(e && e.code === "EPERM");
  }
}

/** PIDs of running OpenCode processes, or null when the scan itself failed. */
export function opencodeProcessPids() {
  return new Promise((resolve) => {
    if (process.platform === "win32") {
      execFile(
        "tasklist",
        ["/FO", "CSV", "/NH"],
        { timeout: 5000, windowsHide: true, encoding: "latin1" },
        (err, out) => {
          if (err) return resolve(null);
          const pids = [];
          for (const line of String(out || "").split(/\r?\n/)) {
            const m = /^"([^"]+)","(\d+)"/.exec(line.trim());
            if (!m) continue;
            if (!OPENCODE_IMAGES.includes(m[1].toLowerCase())) continue;
            const pid = Number(m[2]);
            if (Number.isInteger(pid) && pid > 0) pids.push(pid);
          }
          resolve(pids);
        }
      );
      return;
    }
    execFile("ps", ["-eo", "pid=,comm="], { timeout: 5000 }, (err, out) => {
      if (err) return resolve(null);
      const pids = [];
      for (const line of String(out || "").split(/\r?\n/)) {
        const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
        if (!m) continue;
        // Exact names only: the shim, the CLI binary or a window build. Anything wider would
        // match unrelated processes that happen to have "opencode" in their name.
        if (!/^opencode(-window)?$/i.test(m[2])) continue;
        pids.push(Number(m[1]));
      }
      resolve(pids);
    });
  });
}

export function createOwnerWatch({
  clients = new Set(),
  scan = opencodeProcessPids,
  alive = pidAlive,
  onIdle = () => {},
  graceMs = OWNER_GRACE_MS,
  initialGraceMs = OWNER_INITIAL_GRACE_MS,
  intervalMs = OWNER_INTERVAL_MS,
  now = () => Date.now(),
  log = () => {},
} = {}) {
  const startedAt = now();
  let idleSince = 0;
  let sawActivity = false;
  let fired = false;
  let busy = false;
  let timer = null;

  async function tick() {
    if (fired || busy) return;
    busy = true;
    try {
      for (const pid of [...clients]) if (!alive(pid)) clients.delete(pid);
      if (clients.size > 0) {
        sawActivity = true;
        idleSince = 0;
        return;
      }
      const pids = await scan();
      // A failed scan must never end the controller: fail open.
      if (!pids) {
        idleSince = 0;
        return;
      }
      if (pids.length > 0) {
        sawActivity = true;
        idleSince = 0;
        return;
      }
      const t = now();
      // Right after start OpenCode may still be launching (the launcher ensures the
      // controller first), so give it the initial grace period before counting.
      if (!sawActivity && t - startedAt < initialGraceMs) return;
      if (!idleSince) {
        idleSince = t;
        return;
      }
      if (t - idleSince >= graceMs) {
        fired = true;
        try {
          onIdle({ reason: "opencode-closed" });
        } catch (e) {
          log(`owner watch onIdle failed: ${e && e.message ? e.message : e}`);
        }
      }
    } catch (e) {
      log(`owner watch: ${e && e.message ? e.message : e}`);
    } finally {
      busy = false;
    }
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => {
      void tick();
    }, intervalMs);
    if (timer.unref) timer.unref();
    void tick();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { start, stop, tick, isFired: () => fired };
}
