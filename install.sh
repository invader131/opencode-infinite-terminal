#!/usr/bin/env bash
# OpenCode Infinite (terminal) installer for Linux (Fedora and other distributions).
#
# Copies the controller, plugin and launchers into
#   ${XDG_DATA_HOME:-$HOME/.local/share}/opencode-infinite-terminal/{app,bin}
# installs the TUI plugin into
#   ${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugins/opencode-infinite-terminal
# adds it to cli.json (backing cli.json up first), prepends the shim folder to PATH in
# ~/.bashrc (and ~/.zshrc when present) inside a marked block, and starts the controller.
#
# It never touches ~/.config/opencode/opencode.json.
#
# Usage: bash install.sh [--no-path] [--no-start]
set -euo pipefail

NO_PATH=0
NO_START=0
usage() {
  echo "Usage: bash install.sh [--no-path] [--no-start]"
  echo "  --no-path   do not change PATH in ~/.bashrc / ~/.zshrc"
  echo "  --no-start  do not start the controller after installing"
}

for arg in "$@"; do
  case "$arg" in
    --no-path) NO_PATH=1 ;;
    --no-start) NO_START=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $arg" >&2; usage >&2; exit 2 ;;
  esac
done

step() { printf '== %s\n' "$1"; }
ok() { printf '   %s\n' "$1"; }
warn() { printf '   WARNING: %s\n' "$1" >&2; }

PLUGIN_ENTRY="./plugins/opencode-infinite-terminal"
API_PORT=41081
DISTRO_NAME="Linux"
DISTRO_ID=""
if [ -r /etc/os-release ]; then
  # shellcheck disable=SC1091
  . /etc/os-release || true
  DISTRO_NAME="${PRETTY_NAME:-Linux}"
  DISTRO_ID="${ID:-}"
fi

SRC="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
for need in controller/infinite-controller.mjs plugin/tui.tsx plugin/lib.mjs bin/opencode.sh bin/opencode-infinite.sh package.json; do
  if [ ! -f "$SRC/$need" ]; then
    echo "This does not look like the opencode-infinite-terminal folder (missing $need). Run install.sh from the folder that contains controller/, plugin/ and bin/." >&2
    exit 1
  fi
done

# ---------------------------------------------------------------------------
# 0. Node.js
# ---------------------------------------------------------------------------
step "Checking Node.js"
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 20 or newer is required." >&2
  echo "  Fedora:  sudo dnf install nodejs" >&2
  echo "  Others:  https://nodejs.org  (or NodeSource: https://github.com/nodesource/distributions)" >&2
  exit 1
fi
NODE_BIN="$(command -v node)"
NODE_VERSION="$("$NODE_BIN" --version 2>/dev/null || echo v0)"
NODE_MAJOR="${NODE_VERSION#v}"
NODE_MAJOR="${NODE_MAJOR%%.*}"
case "$NODE_MAJOR" in ''|*[!0-9]*) NODE_MAJOR=0 ;; esac
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "Node.js 20 or newer is required (found $NODE_VERSION at $NODE_BIN)." >&2
  echo "  Fedora:  sudo dnf module reset nodejs && sudo dnf module install nodejs:20   (or NodeSource)" >&2
  echo "  Others:  https://github.com/nodesource/distributions" >&2
  exit 1
fi
ok "node $NODE_VERSION ($NODE_BIN)"

VERSION="$(node -e 'try { process.stdout.write(String(require(process.argv[1]).version || "0.1.0")) } catch { process.stdout.write("0.1.0") }' "$SRC/package.json" 2>/dev/null || echo 0.1.0)"

# ---------------------------------------------------------------------------
# 1. Paths
# ---------------------------------------------------------------------------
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

# Validate cli.json before anything on disk changes.
if [ -f "$CLI_JSON" ]; then
  if ! node -e 'const fs=require("fs"); const t=fs.readFileSync(process.argv[1],"utf8"); if (t.trim()) JSON.parse(t);' "$CLI_JSON" 2>/dev/null; then
    echo "cli.json is not valid JSON ($CLI_JSON). Fix it by hand and run install.sh again. Nothing was changed." >&2
    exit 1
  fi
fi

# ---------------------------------------------------------------------------
# 2. Copy the app
# ---------------------------------------------------------------------------
step "Copying the controller, plugin and launchers to $APP_DIR"
mkdir -p "$ROOT"
rm -rf "$APP_DIR"
mkdir -p "$APP_DIR"
cp -R "$SRC/controller" "$SRC/plugin" "$SRC/package.json" "$APP_DIR/"
mkdir -p "$BIN_DIR"
# The launchers live in bin/ (the folder that goes on PATH).
install -m 755 "$SRC/bin/opencode.sh" "$BIN_DIR/opencode"
install -m 755 "$SRC/bin/opencode-infinite.sh" "$BIN_DIR/opencode-infinite"
ok "app version $VERSION"

# ---------------------------------------------------------------------------
# 3. Install the TUI plugin
# ---------------------------------------------------------------------------
step "Installing the TUI plugin into $PLUGIN_DIR"
mkdir -p "$USER_CONFIG/plugins"
rm -rf "$PLUGIN_DIR"
mkdir -p "$PLUGIN_DIR"
cp "$SRC/plugin/tui.tsx" "$SRC/plugin/lib.mjs" "$PLUGIN_DIR/"
ok "tui.tsx and lib.mjs copied"

# ---------------------------------------------------------------------------
# 4. Enable the plugin in cli.json (never opencode.json)
# ---------------------------------------------------------------------------
step "Enabling the plugin in cli.json"
CLI_RESULT="$(node -e '
const fs = require("fs");
const path = require("path");
const [file, entry] = process.argv.slice(1);
let text = "";
try { text = fs.readFileSync(file, "utf8"); } catch { text = ""; }
let cfg = {};
if (text.trim()) {
  try { cfg = JSON.parse(text); } catch { process.stdout.write("invalid"); process.exit(0); }
}
if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) cfg = {};
const plugins = Array.isArray(cfg.plugins) ? cfg.plugins.slice() : [];
if (plugins.includes(entry)) { process.stdout.write("already"); process.exit(0); }
let backup = "";
if (text.trim()) {
  const stamp = new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 17);
  backup = file + ".bak-infinite-terminal-" + stamp;
  fs.copyFileSync(file, backup);
}
plugins.push(entry);
cfg.plugins = plugins;
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n", "utf8");
process.stdout.write("added " + backup);
' "$CLI_JSON" "$PLUGIN_ENTRY" 2>/dev/null || echo "failed")"
CLI_BACKUP=""
case "$CLI_RESULT" in
  already) ok "plugin entry already present" ;;
  added*) CLI_BACKUP="${CLI_RESULT#added }"; if [ -n "$CLI_BACKUP" ]; then ok "added; backup at $(basename "$CLI_BACKUP")"; else ok "added (cli.json was created)"; fi ;;
  invalid) echo "cli.json is not valid JSON ($CLI_JSON). Fix it by hand and run install.sh again." >&2; exit 1 ;;
  *) warn "could not update cli.json; add \"$PLUGIN_ENTRY\" to its plugins list by hand" ;;
esac

# ---------------------------------------------------------------------------
# 5. PATH: our shim folder first, inside a marked block in the shell rc files
# ---------------------------------------------------------------------------
step "Updating PATH"
PATH_CHANGED=0
if [ "$NO_PATH" = "1" ]; then
  ok "skipped (--no-path)"
else
  PATH_DIR="$BIN_DIR"
  case "$BIN_DIR" in
    "$HOME"/*) PATH_DIR="\$HOME/${BIN_DIR#"$HOME"/}" ;;
  esac
  for rc in "$HOME/.bashrc" "$HOME/.zshrc"; do
    if [ "$rc" = "$HOME/.zshrc" ] && [ ! -f "$rc" ]; then
      continue
    fi
    touch "$rc"
    if grep -q '# >>> opencode-infinite >>>' "$rc"; then
      tmp="$(mktemp)"
      awk '
        $0 == "# >>> opencode-infinite >>>" { skip = 1; next }
        $0 == "# <<< opencode-infinite <<<" { skip = 0; next }
        skip != 1 { print }
      ' "$rc" > "$tmp"
      mv "$tmp" "$rc"
    fi
    {
      printf '%s\n' "# >>> opencode-infinite >>>"
      printf 'export PATH="%s:$PATH"\n' "$PATH_DIR"
      printf '%s\n' "# <<< opencode-infinite <<<"
    } >> "$rc"
    PATH_CHANGED=1
    ok "PATH block in $rc ($PATH_DIR first)"
  done
  if [ "$PATH_CHANGED" = "0" ]; then
    warn "no shell rc file found; add $BIN_DIR to your PATH by hand"
  fi
fi

# ---------------------------------------------------------------------------
# 6. wireproxy (WARP's built-in tunnel)
# ---------------------------------------------------------------------------
step "Checking the WARP tunnel helper (wireproxy)"
WIREPROXY_NOTE="missing"
if [ -x "$BIN_DIR/wireproxy" ]; then
  WIREPROXY_NOTE="already present"
  ok "already present in $BIN_DIR"
elif command -v wireproxy >/dev/null 2>&1; then
  WIREPROXY_NOTE="on PATH"
  ok "wireproxy found on PATH"
else
  ok "not installed: install.sh does not download a Linux wireproxy build."
  ok "WARP's built-in tunnel needs a wireproxy binary in $BIN_DIR (or on PATH);"
  ok "every other mode works without it."
fi

# ---------------------------------------------------------------------------
# 7. Start the controller and check it answers
# ---------------------------------------------------------------------------
step "Starting the OpenCode Infinite controller"
HEALTH_OK=0
if [ "$NO_START" = "1" ]; then
  ok "skipped (--no-start)"
else
  CTL="$APP_DIR/controller/infinite-controller.mjs"
  # Restart a controller left over from an older install so the new files are used.
  "$NODE_BIN" "$CTL" stop >/dev/null 2>&1 || true
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30; do
    if ! node -e '
      fetch("http://127.0.0.1:" + process.argv[1] + "/health")
        .then((r) => r.json())
        .then((j) => process.exit(j && j.ok ? 0 : 1), () => process.exit(1));
    ' "$API_PORT" >/dev/null 2>&1; then
      break
    fi
    sleep 0.25
  done
  if "$NODE_BIN" "$CTL" ensure; then
    HPID="$(node -e '
      fetch("http://127.0.0.1:" + process.argv[1] + "/health")
        .then((r) => r.json())
        .then((j) => { if (j && j.ok && j.name === "opencode-infinite-terminal") console.log(String(j.pid || "unknown")); })
        .catch(() => {});
    ' "$API_PORT" 2>/dev/null || true)"
    if [ -n "$HPID" ]; then
      HEALTH_OK=1
      ok "controller running (pid $HPID)"
    else
      warn "127.0.0.1:$API_PORT answered, but it is not the OpenCode Infinite controller"
    fi
  else
    warn "the controller did not start. Run 'opencode-infinite status' for details, or check $ROOT/controller.log."
  fi
fi

# ---------------------------------------------------------------------------
# 8. Record what was installed
# ---------------------------------------------------------------------------
INSTALLED_AT="$(date -Iseconds 2>/dev/null || date)"
PATH_FLAG=false
if [ "$PATH_CHANGED" = "1" ]; then PATH_FLAG=true; fi
if ! node -e '
const fs = require("fs");
const [file, ...kv] = process.argv.slice(1);
const o = {};
for (let i = 0; i < kv.length; i += 2) {
  const v = kv[i + 1];
  o[kv[i]] = v === "true" ? true : v === "false" ? false : v;
}
fs.writeFileSync(file, JSON.stringify(o, null, 2) + "\n", "utf8");
' "$ROOT/install.json" \
  version "$VERSION" installedAt "$INSTALLED_AT" appDir "$APP_DIR" binDir "$BIN_DIR" \
  pluginDir "$PLUGIN_DIR" cliJsonEntry "$PLUGIN_ENTRY" cliJsonBackup "$CLI_BACKUP" \
  pathChanged "$PATH_FLAG" wireproxy "$WIREPROXY_NOTE" node "$NODE_VERSION" \
  platform "$DISTRO_ID" 2>/dev/null; then
  warn "could not write install.json"
fi

# ---------------------------------------------------------------------------
# Done
# ---------------------------------------------------------------------------
echo
echo "OpenCode Infinite Terminal $VERSION is installed on $DISTRO_NAME."
echo
echo "  opencode            launches OpenCode through the Infinite controller"
echo "  opencode-infinite   status | ensure | stop | serve"
echo "  /infinite           inside OpenCode: Status, Change IP, Connection, Settings"
echo "  Ctrl+Alt+I          opens the same menu"
echo
if [ "$PATH_CHANGED" = "1" ] && [ "$NO_PATH" != "1" ]; then
  echo "Open a NEW terminal (or run: source ~/.bashrc) so the updated PATH is picked up."
fi
echo "Settings and logs live in $ROOT; the app is in $APP_DIR."
echo
