#!/usr/bin/env bash
# OpenCode Infinite controller helper (Linux): status, ensure, stop, serve.
set -u

usage() {
  echo "Usage: opencode-infinite <serve|ensure|status|stop> [--port-proxy N] [--port-api N] [--home DIR]"
  echo
  echo "  serve     run the controller in this window"
  echo "  ensure    start it in the background if it is not running"
  echo "  status    show the mode, connection and settings"
  echo "  stop      stop the background controller"
}

if [ "$#" -eq 0 ]; then
  usage
  exit 2
fi
case "$1" in
  -h|--help) usage; exit 0 ;;
esac

case "${XDG_DATA_HOME:-}" in
  /*) DATA_BASE="$XDG_DATA_HOME" ;;
  *) DATA_BASE="$HOME/.local/share" ;;
esac
CTL="$DATA_BASE/opencode-infinite-terminal/app/controller/infinite-controller.mjs"

if [ ! -f "$CTL" ]; then
  echo "OpenCode Infinite Terminal is not installed." >&2
  echo "Run 'bash install.sh' from the opencode-infinite-terminal folder first." >&2
  exit 1
fi
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js was not found on PATH. Install Node.js 20 or newer." >&2
  exit 1
fi
exec node "$CTL" "$@"
