# OpenCode Infinite for the terminal

The terminal OpenCode CLI with the OpenCode Infinite experience: a **Connection** menu
(URnetwork, Psiphon, WARP, Tor, Proxy, SOCKS5, Auto, None), the **Settings** that go with it
(auto-rotate, attempts, fast mode, goal recovery, exit country, WARP engine, lists), a live
status in the footer, and **automatic rotation on the free usage limit**.

It is a companion for the stock CLI, not a patch of OpenCode:

- **Egress controller** (`controller/`): a zero-dependency Node daemon that owns the connection
  modes, rotates the exit IP and serves a loopback HTTP proxy (`127.0.0.1:41080`).
- **TUI plugin** (`plugin/`): `/infinite` (alias `/inf`, or `Ctrl+Alt+I`) opens the menu; the
  footer shows the connection; a `provider.free-limit` error rotates the IP and resumes the
  chat with `continue`.
- **Launcher** (`bin/opencode.cmd` on Windows, `bin/opencode.sh` on Linux): starts the
  controller, points the process at the proxy and runs the stock CLI with a private server
  (`--standalone`).

Nothing in `~/.config/opencode/opencode.json` is touched.

## Quick start

On Windows 10/11 x64 with Node.js 20+ and OpenCode CLI 2.6.x installed:

```powershell
git clone https://github.com/invader131/opencode-infinite-terminal
cd opencode-infinite-terminal
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

On Linux (Fedora 40+ and other distributions) with Node.js 20+ and the OpenCode CLI installed
(see [Linux / Fedora](#linux--fedora)):

```bash
git clone https://github.com/invader131/opencode-infinite-terminal
cd opencode-infinite-terminal
bash install.sh
```

Open a new terminal and run `opencode`; `/infinite` (or `Ctrl+Alt+I`) opens the Connection menu.
The sections below cover requirements, modes, settings, how it works, troubleshooting and
uninstall.

## Features

| Feature | Behavior |
| --- | --- |
| Infinite menu: Status · Change IP · Connection ▸ · Settings ▸ · Copy diagnostics | `/infinite` or `Ctrl+Alt+I` |
| Connection modes: Auto · URnetwork · Psiphon · WARP · Tor · Proxy · SOCKS5 · None (+ Lantern, Mullvad, Windscribe) | Lantern works through its local proxy with a split tunnel that keeps the PC direct; Mullvad and Windscribe are the only modes that tunnel the whole PC (no window, dropped when OpenCode closes) |
| Settings: auto-rotate, attempts 15–50, rotate until it works, fast mode, goal recovery, status detail, advanced mode, exit country, WARP engine, proxies, SOCKS5, used IPs, history, restore defaults | Defaults: auto-rotate on, 15 attempts, rotate until it works on, fast mode off, goal recovery off |
| Rotate on the free usage limit, resume with `continue` | A `provider.free-limit` error rotates and resumes the chat |
| Auto-rotate circuit breaker | Pauses after 10 IP changes in a row for 3 minutes; a manual Change IP resets it |
| Footer status | `Psiphon ready` / `Psiphon changing IP…` / `Infinite off`; Status detail adds IP, timings and the last message |
| Interface | No GUI window; the CLI and its config are the interface |

The proxied server is per launch: `opencode.cmd` adds `--standalone` to interactive launches so
the whole CLI process (and its requests) run behind the loopback proxy. Subcommands
(`opencode run …`, `opencode mcp list`, …) pass through with the same proxy environment
without `--standalone`.

## Requirements

- Windows 10/11, x64, or Linux (Fedora 40+; other distributions work the same way — see
  [Linux / Fedora](#linux--fedora)).
- **Node.js 20 or newer** (the controller is plain ESM, no packages). On Fedora:
  `sudo dnf install nodejs`.
- **OpenCode CLI 2.6.x** at `%LOCALAPPDATA%\OpenCode\bin\opencode.exe` on Windows, or on
  `PATH` / `~/.opencode/bin/opencode` on Linux (the CLI is what the plugin API in this project
  targets; tested with 2.6.1).
- Optional per mode (Windows paths below; Linux notes in [Linux / Fedora](#linux--fedora)):
  - **Psiphon**: the Psiphon app is running, or `psiphon-tunnel-core.exe` in
    `%LOCALAPPDATA%\Programs\Psiphon3` / on `PATH` / at `OPENCODE_PSIPHON_CORE`.
  - **WARP**: `wireproxy.exe` v1.1.3 — `install.ps1` downloads the pinned release (SHA-256
    verified). With the Cloudflare WARP client installed and its
    service running, WARP engine `client` uses `warp-cli` on port 40000 instead.
  - **Tor**: `tor.exe` — looked up in this folder, Tor Browser, `PATH` or
    `OPENCODE_INFINITE_TOR`. When direct relay connections are blocked, the controller starts its
    WARP tunnel (or Psiphon) and runs Tor through it as `HTTPSProxy`, so Tor still builds its own
    circuit and picks the exit node.
  - **URnetwork**: a free account is created on first use. The service currently answers
    hosted-proxy requests with a Pro-plan notice; the mode then says so and suggests Psiphon,
    WARP, Auto or a proxy list.
  - **Lantern**: the installed Lantern service (`LanternSvc`, `%ProgramFiles%\Lantern`). The
    controller drives it headless over its named-pipe IPC and sends OpenCode through the local
    proxy on `127.0.0.1:14986`. Lantern itself always connects a system TUN, so the channel
    switches Lantern's split tunnel to include-mode for `node.exe` and `opencode.exe` only (the
    processes that carry OpenCode's traffic) and puts the old settings back on stop; a helper
    process outside the list (`curl.exe`) checks after every connect that the PC still goes
    direct, and Lantern is disconnected if it does not.
  - **Mullvad**: the installed Mullvad app (`mullvad.exe` + the `MullvadVPN` service, started
    by the controller when needed; on Linux the `mullvad` CLI and `mullvad-daemon` service)
    and a logged-in Mullvad account (`mullvad account login`).
    Mullvad only connects as a system TUN, so this mode tunnels the whole PC — allowed for
    Mullvad and Windscribe only. Nothing of the Mullvad GUI is opened; connect, relay change
    and disconnect go through the CLI, and the tunnel is dropped when another mode is chosen
    or the controller stops.
  - **Windscribe**: the installed Windscribe app (`windscribe-cli.exe` + `WindscribeService`)
    and a logged-in Windscribe account (free plan works; rotation stays on free locations).
    Its CLI needs the Qt app behind it, which has no headless mode, so the controller starts
    the app hidden and hides its window as soon as it appears; no window or tray icon is
    shown. This mode tunnels the whole PC; on stop it disconnects, closes the app and stops
    the service again.

## Install

From the repository root (see [Quick start](#quick-start) for the clone step):

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

The installer:

1. copies `controller\`, `plugin\` and `package.json` to
   `%LOCALAPPDATA%\opencode-infinite-terminal\app`, and the launchers
   (`opencode.cmd`, `opencode-infinite.cmd`) to `%LOCALAPPDATA%\opencode-infinite-terminal\bin`;
2. installs the plugin to `%USERPROFILE%\.config\opencode\plugins\opencode-infinite-terminal`
   (`tui.tsx` + `lib.mjs`);
3. adds `"./plugins/opencode-infinite-terminal"` to `~/.config/opencode/cli.json` and backs the
   file up as `cli.json.bak-infinite-terminal-<timestamp>` first;
4. prepends `%LOCALAPPDATA%\opencode-infinite-terminal\bin` to your **user** PATH;
5. installs `wireproxy.exe` (SHA-256 checked);
6. starts the controller and checks `GET /health`.

Options: `-NoPath`, `-NoStart`, `-NoWireproxy`.

Open a **new** terminal after installing. `opencode` in a new shell resolves to the shim.

## Linux / Fedora

```bash
bash install.sh              # add --no-path / --no-start like the Windows switches
```

The Linux installer does the same job with XDG paths:

1. checks Node.js 20+ (Fedora hint: `sudo dnf install nodejs`) and the source files;
2. copies `controller/`, `plugin/` and `package.json` to
   `${XDG_DATA_HOME:-~/.local/share}/opencode-infinite-terminal/app`, and the bash launchers
   to `.../opencode-infinite-terminal/bin/opencode` and `.../bin/opencode-infinite`;
3. installs the plugin to `${XDG_CONFIG_HOME:-~/.config}/opencode/plugins/opencode-infinite-terminal`;
4. adds `"./plugins/opencode-infinite-terminal"` to `~/.config/opencode/cli.json` (backup
   `cli.json.bak-infinite-terminal-<timestamp>` first, never `opencode.json`);
5. puts the shim folder first on `PATH` with a marked block (`# >>> opencode-infinite >>>`)
   in `~/.bashrc` (and `~/.zshrc` when present; re-running replaces the block, never duplicates it);
6. starts the controller and checks `GET /health`.

The `opencode` shim skips its own folder when it looks for the real CLI, so it never calls
itself; the real CLI is taken from `$OPENCODE_INFINITE_EXE`, `~/.opencode/bin/opencode`, or the
first other `opencode` on `PATH`. Subcommands (`opencode run …`, `opencode mcp list`, …) pass
through with the proxy environment; interactive launches add `--standalone`.

What works on Linux:

| Feature | Linux |
| --- | --- |
| Controller, proxy, API, owner watch, TUI plugin, modes UI, used-IP expiry, rotation | Yes (same code) |
| Auto, None, Proxy, SOCKS5, URnetwork | Yes |
| Tor | Yes: `sudo dnf install tor`, then the `tor` on `PATH` (and `/usr/share/tor` GeoIP files) is used; relays through WARP/Psiphon as on Windows |
| WARP | Built-in engine needs a `wireproxy` binary: put a Linux `wireproxy` build in `${XDG_DATA_HOME:-~/.local/share}/opencode-infinite-terminal/bin` or on `PATH` (the installer does not download one). Engine `client` uses `warp-cli` when installed |
| Psiphon | Needs a `psiphon-tunnel-core` binary: our data folder's `bin`, `PATH`, or `OPENCODE_PSIPHON_CORE` (config uses `ClientPlatform: Linux`) |
| Mullvad | Yes, through the `mullvad` CLI; the controller starts `mullvad-daemon` with `systemctl` when it is down |
| Lantern, Windscribe | Windows only (Lantern's service/IPC and the Windscribe app); the mode says it is not installed instead of failing silently |

While the controller runs on Linux it holds `systemd-inhibit --what=idle:sleep --mode=block`
(together with its child `sleep infinity`), so the PC does not blank, lock or suspend while
OpenCode is active; the inhibitor goes away with the controller. Start the controller with
`--no-keep-awake` (or `opencode-infinite serve --no-keep-awake`) to opt out.

Uninstall: `bash uninstall.sh` (keeps settings and logs) or `bash uninstall.sh --purge`
(removes the data folder too).

## Use

```powershell
opencode                  # normal launch, through the Infinite controller
opencode C:\path\to\dir  # interactive in another folder
opencode run "..."        # subcommands pass through (proxy env is still set)
opencode-infinite status # mode, connection, settings
opencode-infinite stop   # stop the controller now
```

- **Nothing runs in the background.** The controller follows OpenCode: the TUI plugin
  registers its OpenCode process (`POST /clients/register`), and a process scan for
  `opencode.exe` / `opencode-window.exe` backs it up. When the last OpenCode window closes
  (or crashes), the controller stops its tunnel helper (Psiphon core, WARP wireproxy, Tor,
  ...) and exits within a few seconds. It refuses new rotations while shutting down, and a
  hard 15 s cap ends the process if a channel stop does not answer. `opencode-infinite serve
  --keep-alive` opts out and keeps it running independently.

- Set `OPENCODE_INFINITE_DISABLE=1` to start the stock CLI untouched.
- `OPENCODE_INFINITE_NO_STANDALONE=1` keeps the shim from adding `--standalone`.
- `OPENCODE_INFINITE_HOME` points the controller and plugin at a different data folder.

Inside OpenCode:

- `/infinite` or `Ctrl+Alt+I` — **Status** (with Change IP / Copy diagnostics), **Change IP**,
  **Connection** (pick the mode: Auto, None; press **Advanced** for every mode), **Settings**,
  **Copy diagnostics**, **Close**.
- The footer shows the connection in the prompt footer and the home footer.
- When a request fails with `provider.free-limit` (by error type, or by the
  "free usage limit" message when a provider only reports the text):
  1. the chat is left alone while the controller changes the IP (`POST /rotate`, reason
     `free-limit`); the controller rejects any IP it already used or burned (IPv6 compared
     by `/64`) for 24 hours: every used/burned IP is stored with the time it was used and
     the time it expires, and after 24 hours it is cleared and can be reused again;
  2. with **Rotate until it works** on, a failed rotation or the 3-minute circuit-breaker
     pause is retried with backoff (3 s → 2 min) until a new IP is in place; with it off,
     one rotation (up to **Attempts**) is the budget;
  3. after a successful rotation the plugin checks `/status` shows a connected, different
     IP before it sends your resume message (`continue` by default) to the same session, so
     the blocked turn is retried on the new IP, never on the old one;
  4. with **Goal recovery** on, it first tries `/goal resume`;
  5. a second failure for the same assistant message, or the run-level summary of the same
     failure, does not rotate twice — unless a resume was actually sent and the continued
     turn failed again on the new IP, which rotates once more.

## Modes

| Mode | What it does | Rotation |
| --- | --- | --- |
| **Auto** | Tries WARP, Psiphon and Lantern in that order | rotates the current route, switches after two duplicate/failed attempts, stops when every engine is exhausted |
| **URnetwork** | Hosted residential HTTP proxy from the bringyour API (free account created on first use, proxy removed on rotation) | new proxy client, previous one removed |
| **Psiphon** | Psiphon network: uses the Psiphon app's local proxy when running, otherwise starts `psiphon-tunnel-core` with its own region list | new exit region (previous one skipped; pinned to the exit country when set), best server fallback |
| **WARP** | Cloudflare WARP tunnel: built-in engine keeps one WireGuard profile (`warp\warp-profile.json`, migrated from an older `wireproxy.conf`) and runs `wireproxy.exe` on `127.0.0.1:41010`; engine `client` uses `warp-cli` on port 40000 | built-in rotates the saved profile across Cloudflare endpoints, skips endpoints that give an exit IP already used (IPv6 compared by its `/64`), and only asks Cloudflare for a new registration when every endpoint is spent or none answers (15 min cooldown after HTTP 429); client reconnects |
| **Tor** | Own `tor.exe` with a private torrc on SOCKS `127.0.0.1:41050`, control `127.0.0.1:41051`; if direct relay connections are blocked, relay links go through `HTTPSProxy 127.0.0.1:41010` (WARP) or `41200` (Psiphon) | new circuit |
| **Proxy** | Your proxy list, or the free list when empty | next usable proxy in the list |
| **SOCKS5** | Your SOCKS5 servers through the local bridge | next server |
| **Lantern** | Installed Lantern service driven headless over its IPC; OpenCode goes through Lantern's local proxy on `127.0.0.1:14986`. Lantern's split tunnel runs in include-mode for `node.exe` and `opencode.exe` only, so everything else on the PC still goes direct; after each connect a `curl.exe` probe confirms the PC exit IP is not the tunnel exit (otherwise Lantern is disconnected) | next server tag from Lantern's list, skipping a server that keeps the same exit IP |
| **Mullvad** | Whole-PC VPN through the Mullvad CLI and daemon, no Mullvad window. Starts `MullvadVPN` when it is stopped; the exit is verified with a direct probe through the tunnel. Needs a logged-in account | picks another WireGuard relay (inside the exit country when set, never the one connected now), reconnects and refuses the same exit IP |
| **Windscribe** | Whole-PC VPN through `windscribe-cli`; the Qt app is started hidden and its window hidden as soon as it appears. Starts `WindscribeService` when it is stopped; the exit is verified with a direct probe through the tunnel. Needs a logged-in account | disconnects and connects to another free, enabled location (not the current city), verifies a new exit IP; on stop it disconnects, closes the app and stops the service |
| **None** | Direct connection, no proxy. | — |

The controller never falls back to public free proxies from Auto.

## Settings (defaults)

| Setting | Default | Meaning |
| --- | --- | --- |
| Auto-rotate on free limit | on | Rotate on a limit error or a dropped connection |
| Auto-rotate attempts | 15 | New IPs to try (15–50) before giving up |
| Rotate until it works | on | Keep rotating instead of stopping at the attempts limit |
| Fast mode | off | No separate check to skip; a rotation never hands back an IP this run already used (fast mode included) |
| Goal recovery | off | Resume a paused `/goal` only when it paused from the free limit |
| Status detail | off | Show IP, timings and what was resumed in the footer/status |
| Advanced mode | off | Show every connection mode in Connection (otherwise Auto and None) |
| Exit country | any | Two letters (ES, DE, …) for proxies/Psiphon/Tor from that country |
| WARP engine | auto | Built-in tunnel first (rotates the saved profile across endpoints without registering each time); the Cloudflare app (`client`) only as a fallback or when chosen |
| Proxies | free list | `host:port` or `host:port:user:pass`, separated by commas or spaces |
| SOCKS5 servers | empty | Same format |
| Resume message | `continue` | Sent to the session after a successful rotation |

Used IPs (clearable), the last ten connection changes and "Restore defaults" live in Settings
too. Each used or burned IP is a dated record in `state.json` (`ip`, `at`, `expiresAt`): it
stays off limits for 24 hours and is then cleared automatically (on load, before every
rotation, on `/status` and on the once-a-minute health tick) so it can be picked again. The
Used IPs dialog shows when each address is ready to reuse. Changing the mode saves it; the
controller re-applies the saved mode on start. Clearing
Used IPs also forgets the WARP endpoints that were set aside for handing out those IPs;
Restore defaults forgets them as well. The WARP endpoint memory (which endpoint to try next
and which ones gave a used IP) is kept in `state.json` under `warp`. A burned IP also burns
its IPv6 `/64` prefix, because the gateway counts the free-model allowance per `/64`. After
Cloudflare answers a registration with HTTP 429 the controller remembers it
(`warp.regBlockedUntil`) and keeps rotating the saved profile without asking for 15 minutes.
A rotation that cannot get a new IP restores the previous WARP tunnel.

## How it works

```
opencode.cmd
  └─ node controller\infinite-controller.mjs ensure        (starts it if needed; it exits when OpenCode closes)
  └─ opencode.exe --standalone        HTTP(S)_PROXY=http://127.0.0.1:41080
        ├─ TUI + plugin ── /status /rotate /mode /settings ──► 127.0.0.1:41081 (Bearer token)
        └─ model requests ────────────────────────────────────► 127.0.0.1:41080 forward proxy
                                                                   └─ Psiphon / WARP / URnetwork / … → internet
```

- Ports: proxy `41080`, control API `41081`, WARP wireproxy `41010`, Tor SOCKS/control
  `41050`/`41051`, Psiphon core HTTP `41200`. None of these collide with common Tor/Privoxy
  defaults (9050/8118).
- Requests to loopback hosts bypass the proxy; everything else goes through the active
  channel. With no channel the proxy answers `502`.
- The proxy and API listen on `127.0.0.1` only. The API requires
  `Authorization: Bearer <token>`; the token is a random 32-byte hex string in
  `api-token` under the data folder.

### Files

On Linux `%LOCALAPPDATA%\opencode-infinite-terminal` is `${XDG_DATA_HOME:-~/.local/share}/opencode-infinite-terminal`,
`%USERPROFILE%\.config\opencode` is `${XDG_CONFIG_HOME:-~/.config}/opencode`, the launchers are
`bin\opencode.cmd` / `bin\opencode-infinite.cmd` on Windows and `bin/opencode` /
`bin/opencode-infinite` (bash) on Linux, and `wireproxy.exe` is `wireproxy` there.

- `%LOCALAPPDATA%\opencode-infinite-terminal\app\` — installed controller, plugin and package.json.
- `%LOCALAPPDATA%\opencode-infinite-terminal\bin\` — `opencode.cmd`, `opencode-infinite.cmd`,
  `wireproxy.exe` (on PATH).
- `%LOCALAPPDATA%\opencode-infinite-terminal\` — state: `state.json` (settings, session proxy
  used IPs, history), `api-token`, `urnetwork.json` (account — **secret**),
  `psiphon.config.json`, `psiphon\`, `warp\warp-profile.json` (WARP credentials — **secret**),
  `warp\wireproxy.conf`, `warp\wireproxy.log`, `tor\`, `wholepc.json` (which whole-PC VPN,
  Mullvad or Windscribe, this tool turned on — removed on stop), `controller.log`,
  `install.json`, `controller.pid`.
- `%USERPROFILE%\.config\opencode\plugins\opencode-infinite-terminal\` — the installed plugin.
- `%USERPROFILE%\.config\opencode\cli.json` — the `plugins` entry (backup kept per change).

## Troubleshooting

- **Another VPN is connected** — it does not take the terminal over. `opencode.cmd`
  clears any inherited `HTTP(S)_PROXY` / `ALL_PROXY`, starts the controller without them, then
  pins the CLI and its MCP servers to the controller (`127.0.0.1:41080`). The Windows system
  proxy is not used by any of this: with a VPN's `ProxyEnable=1` in place the CLI still loaded
  all skills and MCP servers and nothing reached the system-proxy port.
  The controller only talks through its own channel (WARP/Psiphon/…), so the exit IP stays
  Infinite's. If a TUN VPN blocks that channel's transport, the status says not connected and
  the proxy answers `502` instead of leaking through the VPN. If the launcher prints
  `OpenCode Infinite: egress controller did not start`, the stock CLI ran without Infinite and
  the system network carried it — check `opencode-infinite status` and reopen.
- **`opencode` still opens the old launcher** — open a new terminal (the PATH change applies to
  new shells). Check `where opencode` lists
  `%LOCALAPPDATA%\opencode-infinite-terminal\bin\opencode.cmd` first.
- **"Infinite off" in the footer** — the controller was not running when OpenCode started. Run
  `opencode-infinite ensure`, then reopen the menu. `opencode-infinite status` shows the mode
  and the last error; `%LOCALAPPDATA%\opencode-infinite-terminal\controller.log` has details.
- **Psiphon says the app picks its own exit** — the Psiphon app is running and listening;
  change the region in the app to get a new IP, or close the app so the controller starts its
  own Psiphon core.
- **WARP says Cloudflare refused a registration (HTTP 429)** — Cloudflare is rate-limiting new
  WARP registrations from this network. Normal rotations do not register: the built-in engine
  reuses the saved profile (`warp\warp-profile.json`) across Cloudflare endpoints, and a
  registration is only tried when every endpoint is spent or none answers. After a 429 it
  waits 15 minutes before asking again (`warp.regBlockedUntil` in `state.json`). Meanwhile
  pick another mode if every endpoint already gave an IP that hit the free limit today — the
  gateway allowance resets at 00:00 UTC.
- **URnetwork asks for Pro** — URnetwork's hosted proxies are a Pro feature now; the mode says
  so instead of failing silently. Pick Psiphon, WARP, Auto or Proxy.
- **Tor does not connect** — relays are blocked on some networks. The controller tries direct
  connections for 20 s, then restarts Tor over its WARP tunnel (or Psiphon) as `HTTPSProxy`; if no
  helper tunnel starts either, it says so. Use another mode.
- **Diagnostics** — Status → Copy diagnostics (or the menu's Copy diagnostics) puts the mode,
  settings, route history and last error on the clipboard; secrets (tokens, account files) are
  never included.
- **WARP keeps landing on the same used IPs** — the built-in engine used to call `warp-cli`
  first (the Cloudflare app only ever hands out two addresses) and register new credentials on
  every rotation. It now prefers the built-in tunnel, keeps one profile, starts each rotation
  on the Cloudflare endpoint after the one that last worked, and sets an endpoint aside for
  30 minutes when it hands back an exit IP already used this run (IPv6 addresses are compared
  by their `/64`, the gateway's free-allowance key). A free-limit report burns the previous
  `/64` for the run, and an endpoint whose exit came from a burned `/64` is skipped too.
  Endpoint order lives in `state.json` (`warp.cursor`, `warp.endpoint`, `warp.spent`);
  **Used IPs → Clear** and **Restore defaults** reset the set-aside endpoints.
- **A rotation is slow** — a rotation waits for the new tunnel to answer (about 3–10 s per
  attempt; Psiphon and WARP can take longer, and WARP tries another endpoint when the first
  one answers with an IP this run already used).
- **Auto-rotate keeps changing IPs and the free limit stays** — the provider is limiting the
  account or device, not the IP. Each rotation still resumes the chat, and the controller
  pauses for 3 minutes after 10 IP changes in a row; switch model (`/models`) or upgrade if it
  keeps coming back.

## Security notes

- No third-party npm packages: the controller, plugin helpers and tests use only Node built-ins.
- Listener sockets are bound to `127.0.0.1`; the control API is token-protected, the proxy
  serves loopback callers only.
- `api-token` and `urnetwork.json` are written with user-only permissions where the filesystem
  allows it, never logged, never printed in status or diagnostics, and excluded from the
  repository (`.gitignore`).
- The installer changes only `cli.json` (`plugins`), the user PATH, and its own folders.

## Uninstall

```powershell
powershell -ExecutionPolicy Bypass -File .\uninstall.ps1          # keeps settings and logs
powershell -ExecutionPolicy Bypass -File .\uninstall.ps1 -Purge   # removes everything
```

```bash
bash uninstall.sh          # Linux: keeps settings and logs
bash uninstall.sh --purge  # Linux: removes the data folder too
```

Uninstall stops the controller, removes the shim folder from the user PATH (Windows) or the
marked block from `~/.bashrc` / `~/.zshrc` (Linux), removes the `plugins` entry (and its own
entry from `plugins`) in `cli.json`, deletes the installed plugin and app files. Running it
twice is safe.

## Development

```powershell
node --test tests/        # state, net, channels, engine, servers, controller, plugin helpers
```

Layout: `controller/infinite-controller.mjs` (daemon + CLI), `controller/lib/` (state, net,
proc, engine, proxy-server, api-server, channels), `plugin/` (tui.tsx + lib.mjs), `bin/`
(launchers), `tests/`.
