#!/usr/bin/env bash
# OpenCode Infinite terminal launcher (Linux, and other Unix-like systems).
#
# Starts the local egress controller (if it is not running), points this process at
# its loopback proxy and runs the stock OpenCode CLI. Interactive launches get
# --standalone so the TUI keeps the OpenCode Infinite plugin from cli.json.
#
# Set OPENCODE_INFINITE_DISABLE=1 to run the stock CLI untouched.
# Set OPENCODE_INFINITE_NO_STANDALONE=1 to skip adding --standalone.
# Set OPENCODE_INFINITE_EXE to point at the OpenCode CLI binary yourself.
#
# Installed as <data>/opencode-infinite-terminal/bin/opencode (first on PATH); this
# script never resolves to itself: PATH entries whose opencode resolves to this same
# file are skipped.
set -u

SELF="$(readlink -f "${BASH_SOURCE[0]}" 2>/dev/null || printf '%s' "${BASH_SOURCE[0]}")"

# find_real_opencode: print the path of the stock OpenCode CLI, not this shim.
find_real_opencode() {
  if [ -n "${OPENCODE_INFINITE_EXE:-}" ] && [ -x "$OPENCODE_INFINITE_EXE" ]; then
    printf '%s\n' "$OPENCODE_INFINITE_EXE"
    return 0
  fi
  # The official installer puts the CLI in ~/.opencode/bin.
  if [ -x "$HOME/.opencode/bin/opencode" ] && [ ! -d "$HOME/.opencode/bin/opencode" ]; then
    printf '%s\n' "$HOME/.opencode/bin/opencode"
    return 0
  fi
  local dir cand
  while IFS= read -r dir; do
    [ -n "$dir" ] || continue
    [ -x "$dir/opencode" ] || continue
    [ -d "$dir/opencode" ] && continue
    cand="$(readlink -f "$dir/opencode" 2>/dev/null || printf '%s' "$dir/opencode")"
    [ "$cand" = "$SELF" ] && continue
    printf '%s\n' "$dir/opencode"
    return 0
  done < <(printf '%s' "${PATH:-}" | tr ':' '\n')
  return 1
}

OC_EXE="$(find_real_opencode || true)"

case "${XDG_DATA_HOME:-}" in
  /*) DATA_BASE="$XDG_DATA_HOME" ;;
  *) DATA_BASE="$HOME/.local/share" ;;
esac
ROOT="$DATA_BASE/opencode-infinite-terminal"
CTL="$ROOT/app/controller/infinite-controller.mjs"

run_plain() {
  if [ -z "$OC_EXE" ]; then
    printf '%s\n' "OpenCode Infinite: the OpenCode CLI (opencode) was not found on PATH. Install it or set OPENCODE_INFINITE_EXE." >&2
    exit 127
  fi
  exec "$OC_EXE" "$@"
}

run_interactive() {
  if [ "${OPENCODE_INFINITE_NO_STANDALONE:-}" = "1" ]; then
    run_plain "$@"
  fi
  if [ -z "$OC_EXE" ]; then
    run_plain "$@"
  fi
  exec "$OC_EXE" --standalone "$@"
}

# 1. Disabled, no CLI, or an info-only invocation: hand over to the stock CLI as is.
if [ "${OPENCODE_INFINITE_DISABLE:-}" = "1" ] || [ -z "$OC_EXE" ]; then
  run_plain "$@"
fi
case "${1:-}" in
  --help|-h|--version|-v|--completions|--wizard) run_plain "$@" ;;
esac

if [ ! -f "$CTL" ] || ! command -v node >/dev/null 2>&1; then
  run_plain "$@"
fi

# 2. Another VPN client or a proxy wrapper can leave HTTP(S)_PROXY / ALL_PROXY in the
# shell. Clear them first so the controller starts without them, and the CLI only ever
# sees the controller's proxy below.
unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy ALL_PROXY all_proxy

if ! node "$CTL" ensure >/dev/null 2>&1; then
  # The controller did not answer: still run the CLI, but say that it is not behind
  # Infinite (otherwise the system's own network would carry it).
  printf '%s\n' "OpenCode Infinite: egress controller did not start - starting the stock CLI without the Infinite proxy." >&2
  run_plain "$@"
fi

export HTTP_PROXY="http://127.0.0.1:41080"
export HTTPS_PROXY="http://127.0.0.1:41080"
export http_proxy="http://127.0.0.1:41080"
export https_proxy="http://127.0.0.1:41080"
export NO_PROXY="localhost,127.0.0.1,::1"
export no_proxy="localhost,127.0.0.1,::1"

# 3. Subcommands run as-is; everything else is an interactive launch.
case "${1:-}" in
  "")
    run_interactive ;;
  upgrade|update|uninstall|acp|api|debug|auth|mcp|plugin|models|stats|mini|run|session|service|serve|reload|machine|pair)
    run_plain "$@" ;;
  *)
    run_interactive "$@" ;;
esac
