// Small process helpers: hidden spawns, PATH lookups, freeing our own loopback ports.
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import net from "node:net";

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function which(name) {
  const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  if (process.platform !== "win32") {
    // POSIX: exact name only, and it has to be an executable file (not a directory).
    for (const dir of dirs) {
      const full = path.join(dir, name);
      try {
        if (!fs.statSync(full).isFile()) continue;
        fs.accessSync(full, fs.constants.X_OK);
        return full;
      } catch { /* not here or not executable */ }
    }
    return "";
  }
  const exts = (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";");
  const hasExt = path.extname(name) !== "";
  for (const dir of dirs) {
    const candidates = hasExt ? [name] : exts.map((e) => name + e.toLowerCase());
    for (const c of candidates) {
      const full = path.join(dir, c);
      try {
        if (fs.statSync(full).isFile()) return full;
      } catch { /* not here */ }
    }
  }
  return "";
}

export function spawnHidden(exe, args, { logPath, env, detached } = {}) {
  let out = "ignore";
  let err = "ignore";
  if (logPath) {
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      const fd = fs.openSync(logPath, "a");
      out = fd;
      err = fd;
    } catch { /* ignore */ }
  }
  const child = spawn(exe, args, {
    stdio: ["ignore", out, err],
    windowsHide: true,
    detached: Boolean(detached),
    env: env || process.env,
  });
  // A failed spawn (ENOENT on a missing helper) emits "error" instead of exiting; record
  // it so isAlive() says dead right away and callers fail fast instead of waiting out
  // their readiness deadline.
  child.on("error", (e) => { child.spawnError = e; });
  return child;
}

export function isAlive(child) {
  if (!child) return false;
  if (child.spawnError) return false;
  if (child.exitCode !== null && child.exitCode !== undefined) return false;
  if (child.signalCode !== null && child.signalCode !== undefined) return false;
  return true;
}

export function killChild(child) {
  if (!child) return;
  try {
    if (isAlive(child)) child.kill();
  } catch { /* ignore */ }
}

export function tcpOpen(host, port, timeoutMs = 400) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      s.removeAllListeners();
      s.destroy();
      resolve(ok);
    };
    const t = setTimeout(() => finish(false), timeoutMs);
    s.once("connect", () => finish(true));
    s.once("error", () => finish(false));
  });
}

// Linux: PIDs listening on TCP <port>, from `ss -ltnpH` (iproute2, present on Fedora);
// `ss -p` only names processes of the same user, which is exactly what freePort may kill.
// Falls back to lsof when ss is missing.
export function listeningPidsLinux(port, run = runCapture) {
  const pids = new Set();
  const ss = run("ss", ["-ltnpH", `sport = :${Number(port)}`], { timeoutMs: 4000 });
  if (ss.ok || `${ss.out}${ss.err}`.trim()) {
    for (const m of `${ss.out}`.matchAll(/pid=(\d+)/g)) {
      const pid = Number(m[1]);
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) pids.add(pid);
    }
    if (pids.size) return [...pids];
  }
  const lsof = run("lsof", ["-nP", `-iTCP:${Number(port)}`, "-sTCP:LISTEN", "-t"], { timeoutMs: 4000 });
  for (const line of `${lsof.out}`.split(/\r?\n/)) {
    const pid = Number(line.trim());
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) pids.add(pid);
  }
  return [...pids];
}

/** PIDs listening on 127.0.0.1:<port> (Windows netstat, Linux ss/lsof), for freeing our own ports. */
export function listeningPids(port) {
  if (process.platform !== "win32") return listeningPidsLinux(port);
  try {
    const out = execFileSync("netstat", ["-ano", "-p", "tcp"], {
      timeout: 4000,
      windowsHide: true,
      encoding: "latin1",
    });
    const pids = new Set();
    const needle = `127.0.0.1:${port}`;
    for (const line of out.split(/\r?\n/)) {
      if (!line.includes(needle) || !line.toUpperCase().includes("LISTENING")) continue;
      const cols = line.trim().split(/\s+/);
      const pid = Number(cols[cols.length - 1]);
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) pids.add(pid);
    }
    return [...pids];
  } catch {
    return [];
  }
}

/** Kill whatever process holds one of OUR loopback ports (used after a crash or mode switch). */
export function freePort(port) {
  for (const pid of listeningPids(port)) {
    if (process.platform === "win32") {
      try {
        execFileSync("taskkill", ["/F", "/PID", String(pid)], { timeout: 4000, windowsHide: true, stdio: "ignore" });
      } catch { /* already gone */ }
      continue;
    }
    // Only PIDs that ss/lsof named as the listener on this exact port (same user).
    try {
      process.kill(pid, "SIGTERM");
    } catch { /* already gone */ }
  }
}

/**
 * Command that keeps the machine awake while the controller runs, or null where there is
 * none (Linux only).
 * systemd-inhibit blocks the session idle action (screen blank/lock) and suspend for as
 * long as the child `sleep infinity` lives; the inhibitor disappears with the child.
 */
export function keepAwakeCommand(platform = process.platform) {
  if (platform !== "linux") return null;
  return {
    exe: "systemd-inhibit",
    args: ["--what=idle:sleep", "--who=opencode-infinite", "--why=Infinite tunnel active", "--mode=block", "sleep", "infinity"],
  };
}

/**
 * Start the keep-awake inhibitor (Linux only). Returns { stop() } or null when there is
 * nothing to start (other platform, systemd-inhibit missing, spawn failed). Never throws,
 * and the child is not detached, so it goes away with the controller.
 */
export function startKeepAwake({ platform = process.platform } = {}) {
  const cmd = keepAwakeCommand(platform);
  if (!cmd) return null;
  const exe = cmd.exe === "systemd-inhibit" ? which("systemd-inhibit") : "";
  if (!exe) return null;
  try {
    const child = spawnHidden(exe, cmd.args, { env: envWithoutProxy() });
    if (!child || child.spawnError) return null;
    let stopped = false;
    return {
      child,
      stop() {
        if (stopped) return;
        stopped = true;
        killChild(child);
      },
    };
  } catch {
    return null;
  }
}

export function runText(exe, args, timeoutMs = 5000, env) {
  try {
    return execFileSync(exe, args, {
      timeout: timeoutMs,
      windowsHide: true,
      encoding: "utf8",
      env: env || process.env,
    });
  } catch {
    return "";
  }
}

/**
 * Run a helper program and capture its exit code plus both streams. Never throws: a
 * non-zero exit, a spawn failure or a timeout all come back as { ok: false } with
 * whatever output there was. stdin is closed right away (empty input) so a CLI that
 * would prompt reads EOF instead of hanging.
 */
export function runCapture(exe, args, { timeoutMs = 15000, env, input } = {}) {
  try {
    const out = execFileSync(exe, args, {
      timeout: timeoutMs,
      windowsHide: true,
      encoding: "utf8",
      env: env || process.env,
      input: input || "",
      stdio: ["pipe", "pipe", "pipe"],
    });
    return { ok: true, code: 0, out: String(out), err: "", timedOut: false };
  } catch (e) {
    const out = e && e.stdout !== undefined && e.stdout !== null ? String(e.stdout) : "";
    const err = e && e.stderr !== undefined && e.stderr !== null ? String(e.stderr) : "";
    const code = e && typeof e.status === "number" ? e.status : -1;
    return { ok: false, code, out, err, timedOut: Boolean(e && e.signal), message: String((e && e.message) || "") };
  }
}

/** STATE of a Windows service (RUNNING, STOPPED, START_PENDING, ...) or "" when unknown. */
export function windowsServiceState(name) {
  if (process.platform !== "win32") return "";
  const r = runCapture("sc.exe", ["query", name], { timeoutMs: 5000 });
  const m = `${r.out}\n${r.err}`.match(/STATE\s*:\s*\d+\s+([A-Z_]+)/);
  return m ? m[1] : "";
}

/**
 * Make sure a Windows service is running, starting it when it is stopped. Used for
 * WindscribeService / MullvadVPN, which are Manual-start services that the desktop app
 * would normally start for us.
 */
export async function ensureWindowsService(name, { waitMs = 8000 } = {}) {
  if (process.platform !== "win32") return { ok: true, state: "" };
  let st = windowsServiceState(name);
  if (st === "RUNNING") return { ok: true, state: st };
  if (!st) return { ok: false, state: "", message: `The Windows service ${name} is not installed.` };
  const start = runCapture("sc.exe", ["start", name], { timeoutMs: 15000 });
  const text = `${start.out}\n${start.err}`;
  if (start.code !== 0 && !/already running/i.test(text) && !/START_PENDING|RUNNING/.test(text)) {
    return { ok: false, state: st, message: `The Windows service ${name} could not be started (sc exit ${start.code}).` };
  }
  const deadline = Date.now() + waitMs;
  do {
    await sleep(300);
    st = windowsServiceState(name);
    if (st === "RUNNING") return { ok: true, state: st };
  } while (Date.now() < deadline);
  return { ok: false, state: st, message: `The Windows service ${name} did not start (state ${st || "unknown"}).` };
}

/** Is a process with this image name running (Windows tasklist; false elsewhere)? */
export function processRunning(imageName) {
  if (process.platform !== "win32") return false;
  const r = runCapture("tasklist.exe", ["/FI", `IMAGENAME eq ${imageName}`, "/NH"], { timeoutMs: 5000 });
  return `${r.out}\n${r.err}`.toLowerCase().includes(String(imageName).toLowerCase());
}

/** Force-terminate every process with this image name (Windows only). */
export function killProcess(imageName) {
  if (process.platform !== "win32") return false;
  runCapture("taskkill.exe", ["/IM", imageName, "/F"], { timeoutMs: 6000 });
  return true;
}

// PowerShell script that keeps hiding every visible top-level window of one process.
// Windscribe's Qt app ignores SW_HIDE at startup, so its window is hidden right after it
// appears; the loop covers a window that is created a moment after the process starts.
const HIDE_WINDOWS_SCRIPT = (name, timeoutMs) => `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class OcInfWinHide {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int cmd);
  public static int Hide(uint target) {
    int n = 0;
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pid == target && IsWindowVisible(h)) { ShowWindow(h, 0); n++; }
      return true;
    }, IntPtr.Zero);
    return n;
  }
}
"@
$end = [DateTime]::Now.AddMilliseconds(${Math.max(1000, Math.floor(timeoutMs))})
while ([DateTime]::Now -lt $end) {
  foreach ($p in Get-Process -Name '${name}' -ErrorAction SilentlyContinue) { [void][OcInfWinHide]::Hide([uint32]$p.Id) }
  Start-Sleep -Milliseconds 120
}
`;

/** The encoded PowerShell used by hideProcessWindows (exported for tests). */
export function hideWindowsCommand(imageBaseName, timeoutMs = 12000) {
  const safe = String(imageBaseName || "").replace(/[^A-Za-z0-9_.-]/g, "");
  if (!safe) return null;
  const script = HIDE_WINDOWS_SCRIPT(safe, timeoutMs);
  return { exe: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")] };
}

/**
 * Hide the main window of a desktop app that has no headless mode (Windscribe). Runs a
 * hidden PowerShell loop for a few seconds; non-blocking and a no-op off Windows.
 */
export function hideProcessWindows(imageBaseName, { timeoutMs = 12000 } = {}) {
  if (process.platform !== "win32") return false;
  const cmd = hideWindowsCommand(imageBaseName, timeoutMs);
  if (!cmd) return false;
  const ps = process.env.SystemRoot
    ? path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : "powershell.exe";
  try {
    spawnHidden(ps, cmd.args, { env: envWithoutProxy() });
    return true;
  } catch {
    return false;
  }
}

/**
 * Environment for helper programs that talk to their own local service (mullvad,
 * windscribe-cli, LANTERN IPC). OpenCode runs with HTTP(S)_PROXY pointing at our own
 * proxy, and those apps honour it: Windscribe's wsnet tries to tunnel its login API
 * through it and fails with an SSL error. Strip every proxy variable.
 */
export function envWithoutProxy(env = process.env) {
  const out = { ...env };
  for (const key of Object.keys(out)) {
    if (/^(https?|ftp)_proxy$|^(all|no)_proxy$/i.test(key)) delete out[key];
  }
  return out;
}
