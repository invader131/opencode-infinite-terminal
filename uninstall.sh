#!/usr/bin/env bash
# OpenCode Infinite (terminal) uninstaller for Linux.
#
# Stops the controller, removes the PATH block from ~/.bashrc / ~/.zshrc, removes the
# plugins entry from cli.json (backing it up first), deletes the installed plugin and the
# app. Settings and logs in the data folder are kept unless --purge is given.
# Running it twice is safe.
#
# Usage: bash uninstall.sh [--purge]
set -euo pipefail

PURGE=0
usage() {
  echo "Usage: bash uninstall.sh [--purge]"
  echo "  --purge   also remove the data folder (settings, logs, used IPs, API token)"
}
for arg in "$@"; do
  case "$arg" in
    --purge) PURGE=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $arg" >&2; usage >&2; exit 2 ;;
  esac
done

step() { printf '== %s\n' "$1"; }
ok() { printf '   %s\n' "$1"; }
warn() { printf '   WARNING: %s\n' "$1" >&2; }

PLUGIN_ENTRY="./plugins/opencode-infinite-terminal"
API_PORT=41081
case "${XDG_DATA_HOME:-}" in
  /*) DATA_BASE="$XDG_DATA_HOME" ;;
  *) DATA_BASE="$HOME/.local/share" ;;
esac
case "${XDG_CONFIG_HOME:-}" in
  /*) CONFIG_BASE="$XDG_CONFIG_HOME" ;;
  *) CONFIG_BASE="$HOME/.config" ;;
esac
ROOT="$DATA_BASE/opencode-infinite-terminal"
APP_DIR="$ROOT/app"
BIN_DIR="$ROOT/bin"
USER_CONFIG="$CONFIG_BASE/opencode"
PLUGIN_DIR="$USER_CONFIG/plugins/opencode-infinite-terminal"
CLI_JSON="$USER_CONFIG/cli.json"

# ---------------------------------------------------------------------------
# 1. Stop the controller
# ---------------------------------------------------------------------------
step "Stopping the controller"
STOP_RESULT="unknown"
if command -v node >/dev/null 2>&1; then
  STOP_RESULT="$(node -e '
const fs = require("fs");
const http = require("http");
const [port, tokenFile] = process.argv.slice(1);
let token = "";
try { token = fs.readFileSync(tokenFile, "utf8").trim(); } catch {}
function health() {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port: Number(port), path: "/health", timeout: 800 }, (res) => {
      let d = "";
      res.on("data", (c) => (d += c));
      res.on("end", () => {
        try {
          const j = JSON.parse(d);
          resolve(Boolean(j && j.ok && j.name === "opencode-infinite-terminal"));
        } catch { resolve(false); }
      });
    });
    req.on("timeout", () => { req.destroy(); resolve(false); });
    req.on("error", () => resolve(false));
  });
}
function post(path) {
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: Number(port),
        path,
        method: "POST",
        timeout: 3000,
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "Content-Length": 2 },
      },
      (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); },
    );
    req.on("timeout", () => { req.destroy(); resolve(0); });
    req.on("error", () => resolve(0));
    req.end("{}");
  });
}
(async () => {
  if (!(await health())) { console.log("not-running"); return; }
  await post("/shutdown");
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (!(await health())) { console.log("stopped"); return; }
  }
  console.log("still-running");
})();
' "$API_PORT" "$ROOT/api-token" 2>/dev/null || echo "unknown")"
fi
case "$STOP_RESULT" in
  stopped) ok "controller stopped" ;;
  not-running) ok "controller was not running" ;;
  *)
    # Fall back to the pid file, but only when that PID is still our controller.
    if [ -f "$ROOT/controller.pid" ]; then
      pid="$(sed -n 's/.*"pid"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$ROOT/controller.pid" | head -n 1)"
      if [ -n "$pid" ] && [ -r "/proc/$pid/cmdline" ] && tr '\0' ' ' < "/proc/$pid/cmdline" | grep -q 'infinite-controller'; then
        kill "$pid" 2>/dev/null || true
        ok "controller pid $pid stopped"
      else
        ok "controller was not running"
      fi
    else
      ok "controller was not running"
    fi
    ;;
esac

# ---------------------------------------------------------------------------
# 2. PATH block in the shell rc files
# ---------------------------------------------------------------------------
step "Removing the PATH block from the shell rc files"
for rc in "$HOME/.bashrc" "$HOME/.zshrc"; do
  if [ ! -f "$rc" ]; then
    continue
  fi
  if grep -q '# >>> opencode-infinite >>>' "$rc"; then
    tmp="$(mktemp)"
    awk '
      $0 == "# >>> opencode-infinite >>>" { skip = 1; next }
      $0 == "# <<< opencode-infinite <<<" { skip = 0; next }
      skip != 1 { print }
    ' "$rc" > "$tmp"
    mv "$tmp" "$rc"
    ok "cleaned $rc"
  fi
done

# ---------------------------------------------------------------------------
# 3. Remove the plugins entry from cli.json
# ---------------------------------------------------------------------------
step "Removing the plugin entry from cli.json"
if command -v node >/dev/null 2>&1; then
  CLI_RESULT="$(node -e '
const fs = require("fs");
const [file, entry] = process.argv.slice(1);
let text = "";
try { text = fs.readFileSync(file, "utf8"); } catch { process.stdout.write("missing"); process.exit(0); }
let cfg;
try { cfg = JSON.parse(text); } catch { process.stdout.write("invalid"); process.exit(0); }
if (!cfg || typeof cfg !== "object" || !Array.isArray(cfg.plugins) || !cfg.plugins.includes(entry)) {
  process.stdout.write("absent");
  process.exit(0);
}
const stamp = new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 17);
fs.copyFileSync(file, file + ".bak-infinite-terminal-" + stamp);
cfg.plugins = cfg.plugins.filter((p) => p !== entry);
fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n", "utf8");
process.stdout.write("removed");
' "$CLI_JSON" "$PLUGIN_ENTRY" 2>/dev/null || echo "failed")"
  case "$CLI_RESULT" in
    removed) ok "removed $PLUGIN_ENTRY" ;;
    absent|missing) ok "entry was not present" ;;
    invalid) warn "cli.json is not valid JSON; remove \"$PLUGIN_ENTRY\" from its plugins list by hand" ;;
    *) warn "could not update cli.json; remove \"$PLUGIN_ENTRY\" from its plugins list by hand" ;;
  esac
else
  warn "node was not found; remove \"$PLUGIN_ENTRY\" from $CLI_JSON by hand"
fi

# ---------------------------------------------------------------------------
# 4. Remove the installed files
# ---------------------------------------------------------------------------
step "Removing the installed files"
rm -rf "$PLUGIN_DIR"
rm -rf "$APP_DIR"
rm -f "$BIN_DIR/opencode" "$BIN_DIR/opencode-infinite" "$ROOT/install.json"
if [ "$PURGE" = "1" ]; then
  rm -rf "$ROOT"
  ok "removed $ROOT (settings, logs, used IPs and the API token)"
else
  rmdir "$BIN_DIR" 2>/dev/null || true
  ok "app and plugin removed; settings and logs kept in $ROOT (use --purge to remove them)"
fi

echo
echo "OpenCode Infinite Terminal is uninstalled."
echo "Open a new terminal so PATH no longer points at the removed shim folder."
echo
