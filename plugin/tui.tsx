/** @jsxImportSource @opentui/solid */
// OpenCode Infinite for the terminal: menu, footer status and free-limit auto-rotate.
// Talks to the local egress controller (controller/infinite-controller.mjs) on 127.0.0.1:41081.
import { Plugin } from "@opencode/plugin/tui"
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  apiBase,
  readToken,
  footerText,
  freeLimitEvent,
  createFreeLimitGate,
  statusSummary,
  historyText,
  usedIpsText,
  parseProxyLines,
  validCountry,
  validAttempts,
} from "./lib.mjs"

type ApiResult = { ok: boolean; status: number; json: any; error?: string }

export default Plugin.define({
  id: "opencode-infinite-terminal",
  setup(context: any) {
    const debug = context?.options?.debug === true || process.env.OPENCODE_INFINITE_DEBUG === "1"
    const debugLog = () => path.join(process.env.TEMP || os.tmpdir(), "opencode", "infinite-plugin.log")
    function dbg(...parts: any[]) {
      if (!debug) return
      try {
        const dir = path.dirname(debugLog())
        fs.mkdirSync(dir, { recursive: true })
        fs.appendFileSync(debugLog(), `[${new Date().toISOString()}] ${parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ")}\n`, "utf8")
      } catch { /* ignore */ }
    }
    dbg("setup", { version: context.app && context.app.version, debug, options: context.options })
    const [memo, setMemo] = context.storage.memory("infinite.memo", {
      initial: { footer: "Infinite …", status: null as any },
    })

    // ---------- controller API ----------
    const base = () => apiBase(process.env)
    async function api(method: string, p: string, body?: any, timeoutMs = 20000): Promise<ApiResult> {
      const token = readToken(process.env)
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), timeoutMs)
      try {
        const headers: Record<string, string> = {}
        if (token) headers["Authorization"] = `Bearer ${token}`
        if (body !== undefined) headers["Content-Type"] = "application/json"
        const res = await fetch(base() + p, {
          method,
          headers,
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: ctrl.signal,
        })
        const text = await res.text()
        let json: any = null
        try { json = JSON.parse(text) } catch { /* not json */ }
        if (p !== "/status") dbg("api", method, p, res.status, body === undefined ? "" : body)
        return { ok: res.ok, status: res.status, json }
      } catch (e: any) {
        dbg("api-error", method, p, String((e && e.message) || e))
        return { ok: false, status: 0, json: null, error: String((e && e.message) || e) }
      } finally {
        clearTimeout(timer)
      }
    }

    async function fetchStatus(timeoutMs = 1500): Promise<any | null> {
      const r = await api("GET", "/status", undefined, timeoutMs)
      if (r.ok && r.json && r.json.ok) return r.json
      return null
    }

    function applyMemo(status: any | null) {
      setMemo((d: any) => {
        d.status = status
        d.footer = footerText(status)
      })
    }

    // The controller follows this OpenCode process: registering its PID keeps the
    // controller (and the tunnels it started) alive; when this process ends - or the
    // cleanup below unregisters it - the controller shuts down and takes the tunnels
    // with it, so nothing keeps running in the background after the window is closed.
    let registered = false
    async function registerClient() {
      if (registered || stopped) return
      const r = await api("POST", "/clients/register", { pid: process.pid }, 4000)
      if (r.ok) registered = true
    }

    let stopped = false
    let pollTimer: any = null
    let polling = false
    async function refresh(force = false) {
      if (stopped || (polling && !force)) return
      polling = true
      try {
        const st = await fetchStatus()
        applyMemo(st)
        if (st) void registerClient()
      } catch (e: any) {
        // Never let a stray failure reject a floating refresh() and stop the poller.
        dbg("refresh error", String((e && e.message) || e))
      } finally {
        polling = false
      }
    }
    if (memo.status && memo.status.settings) applyMemo(memo.status)
    else if (memo.status) applyMemo(memo.status)
    void refresh()
    pollTimer = setInterval(() => { void refresh() }, 2500)
    if (pollTimer && typeof pollTimer.unref === "function") pollTimer.unref()

    // ---------- toasts / dialogs ----------
    const toast = (message: string, variant: "info" | "success" | "warning" | "error" = "info", sessionID?: string, duration = 5000) => {
      context.ui.toast.show({ title: "OpenCode Infinite", message, variant, duration, sessionID })
    }
    const controllerOff = () =>
      context.ui.dialog.alert({
        title: "OpenCode Infinite",
        message:
          "The Infinite controller is not running.\n\n" +
          "Start it with:  opencode-infinite ensure\n" +
          `or launch opencode through the installed wrapper (${process.platform === "win32" ? "opencode.cmd" : "opencode"}), which starts it for you.`,
      })

    async function copyText(text: string): Promise<boolean> {
      if (process.platform === "win32") {
        const ok = await new Promise<boolean>((resolve) => {
          try {
            const child = spawn("clip.exe", [], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true })
            child.on("error", () => resolve(false))
            child.on("close", (code: number | null) => resolve(code === 0))
            child.stdin.end(text, "utf8")
          } catch {
            resolve(false)
          }
        })
        if (ok) return true
      }
      try {
        const b64 = Buffer.from(text, "utf8").toString("base64")
        process.stdout.write(`\x1b]52;c;${b64}\x07`)
        return true
      } catch {
        return false
      }
    }

    async function copyDiagnostics() {
      const r = await api("GET", "/diagnostics", undefined, 4000)
      if (!r.ok || !r.json || !r.json.ok) {
        await context.ui.dialog.alert({ title: "OpenCode Infinite", message: "Could not read the diagnostics: the controller is not running." })
        return
      }
      const text = r.json.text || ""
      const copied = await copyText(text)
      if (copied) {
        toast("Diagnostics copied to the clipboard.", "success")
      } else {
        await context.ui.dialog.alert({ title: "Diagnostics", message: text })
      }
    }

    // ---------- actions ----------
    async function changeIp(reason = "manual") {
      const st = await fetchStatus(4000)
      if (!st) {
        await controllerOff()
        return { ok: false, message: "controller off" }
      }
      if (st.rotating) {
        toast("Already changing the IP…", "info", undefined, 3000)
      } else {
        toast(`Changing the IP (${st.modeInfo ? st.modeInfo.label : st.mode})…`, "info", undefined, 3000)
      }
      const r = await api("POST", "/rotate", { reason }, 20 * 60 * 1000)
      void refresh(true)
      const res = r.json
      if (!r.ok || !res) {
        await context.ui.dialog.alert({ title: "Change IP", message: "The controller did not answer." })
        return { ok: false, message: "no answer" }
      }
      if (res.status) applyMemo(res.status)
      if (res.ok) {
        toast(`New IP ${res.ip} · ${res.message}`, "success", undefined, 5000)
      } else {
        await context.ui.dialog.alert({ title: "Change IP", message: res.message || "Could not get a new IP." })
      }
      return res
    }

    async function statusScreen() {
      for (;;) {
        const st = await fetchStatus(4000)
        if (!st) {
          await controllerOff()
          return
        }
        applyMemo(st)
        await context.ui.dialog.alert({ title: "Status", message: statusSummary(st) })
        const choice = await context.ui.dialog.select({
          title: "Status",
          options: [
            { title: "Change IP", value: "newip", description: "Free limit reached? Same connection, a different IP, checked before it is used." },
            { title: "Copy diagnostics", value: "diag", description: "Copies the mode, the options and this route list as text, ready to paste in a report." },
            { title: "Back", value: "back" },
          ],
        })
        if (!choice || choice === "back") return
        if (choice === "newip") await changeIp("manual")
        else if (choice === "diag") await copyDiagnostics()
      }
    }

    async function connectionMenu() {
      for (;;) {
        const st = await fetchStatus(4000)
        if (!st) {
          await controllerOff()
          return
        }
        const modesRes = await api("GET", "/modes", undefined, 4000)
        const modes: any[] = (modesRes.ok && modesRes.json && modesRes.json.modes) || []
        const advanced = Boolean(st.settings.advanced)
        const options: any[] = []
        for (const m of modes) {
          if (!advanced && m.group !== "basic") continue
          options.push({
            title: m.label,
            value: m.id,
            description: m.available ? m.description : `${m.description} (not installed)`,
            disabled: !m.available,
          })
        }
        options.push({
          title: advanced ? "Fewer" : "Advanced",
          value: "__advanced",
          description: advanced ? "Show only Auto and None" : "Show every connection mode here, not only in Status",
          category: "Options",
        })
        options.push({ title: "Back", value: "__back", category: "Options" })
        const choice = await context.ui.dialog.select({ title: "Connection", options, current: st.settings.mode })
        dbg("connection choice", choice)
        if (!choice || choice === "__back") return
        if (choice === "__advanced") {
          await api("PUT", "/settings", { advanced: !advanced }, 4000)
          continue
        }
        const label = (modes.find((m) => m.id === choice) || {}).label || choice
        toast(`${label}: connecting…`, "info", undefined, 4000)
        const r = await api("POST", "/mode", { mode: choice }, 10 * 60 * 1000)
        void refresh(true)
        const res = r.json
        if (res && res.status) applyMemo(res.status)
        if (res && res.ok) {
          toast(`${label}: ${res.message || "connected"}`, "success", undefined, 5000)
        } else {
          await context.ui.dialog.alert({ title: `${label}`, message: (res && res.message) || "No answer from the controller." })
        }
      }
    }

    async function settingsMenu() {
      for (;;) {
        const st = await fetchStatus(4000)
        if (!st) {
          await controllerOff()
          return
        }
        const s = st.settings
        const o = (b: boolean) => (b ? "on" : "off")
        const proxyCount = parseProxyLines(s.proxies).length
        const sockCount = parseProxyLines(s.socks).length
        const options = [
          { title: `Auto-rotate on free limit: ${o(s.autoRotate)}`, value: "autoRotate", description: "Rotates the IP when a limit error shows up or the connection drops. Keeps your session." },
          { title: `Auto-rotate attempts: ${s.attempts}`, value: "attempts", description: "How many new IPs Auto-rotate tries, each checked on a temporary session, before it stops and tells you. 15 to 50, default 15." },
          { title: `Rotate until it works: ${o(s.rotateForever)}`, value: "rotateForever", description: "Keeps changing the IP until one works, instead of stopping at the attempts limit." },
          { title: `Fast mode: ${o(s.fast)}`, value: "fast", description: 'Rotation never hands back an IP this run already used, so a new IP only comes back after it is known to be fresh. Fast mode has no extra check to skip and behaves the same on or off.' },
          { title: `Goal recovery: ${o(s.goalRecovery)}`, value: "goalRecovery", description: 'Off by default. Resumes a paused /goal after Auto-rotate finds a working IP only when it paused from "Free usage limit reached". Manual pauses, stops, and other errors stay paused.' },
          { title: `Status detail: ${o(s.verbose)}`, value: "verbose", description: "On: IP, timings and what was resumed. Off: the connection and a one-word state." },
          { title: `Advanced mode: ${o(s.advanced)}`, value: "advanced", description: "Show every connection mode here, not only in Status. Off: only Auto and None show." },
          { title: `Exit country: ${s.country || "any"}`, value: "country", description: "Two letters, like ES or DE, for proxies from that country. Leave empty for any country." },
          { title: `WARP engine: ${s.warpEngine}`, value: "warpEngine", description: "Automatic: the Cloudflare app when it is installed, the built-in tunnel otherwise." },
          { title: `Proxies: ${proxyCount ? proxyCount + " in the list" : "free list"}`, value: "proxies", description: "Your proxy list, or the free list when empty. host:port or host:port:user:pass, separated by commas or spaces." },
          { title: `SOCKS5 servers: ${sockCount ? sockCount + " in the list" : "none"}`, value: "socks", description: "Your SOCKS5 servers through a local bridge. host:port or host:port:user:pass, separated by commas or spaces." },
          { title: "Used IPs", value: "used", description: "IPs already used since the last reset. Clear them to let them be picked again." },
          { title: "Recent connection changes", value: "history", description: "The last ten changes on this computer. Nothing is sent anywhere." },
          { title: "Restore defaults", value: "reset", description: "Puts back the free proxy list, turns Auto-rotate on and Fast mode off." },
          { title: "Back", value: "__back" },
        ]
        const choice = await context.ui.dialog.select({ title: "Settings", options })
        dbg("settings choice", choice)
        if (!choice || choice === "__back") return

        if (["autoRotate", "rotateForever", "fast", "goalRecovery", "verbose", "advanced"].includes(choice)) {
          const r = await api("PUT", "/settings", { [choice]: !s[choice] }, 6000)
          if (!r.ok) toast((r.json && (r.json.error || (r.json.errors || []).join(" "))) || "Could not save the setting.", "error", undefined, 6000)
          continue
        }
        if (choice === "attempts") {
          const v = await context.ui.dialog.prompt({ title: "Auto-rotate attempts", description: "15 to 50, default 15.", value: String(s.attempts) })
          if (v === undefined) continue
          const checked = validAttempts(v)
          if (!checked.ok) {
            await context.ui.dialog.alert({ title: "Auto-rotate attempts", message: checked.error })
            continue
          }
          const r = await api("PUT", "/settings", { attempts: checked.value }, 6000)
          if (!r.ok) await context.ui.dialog.alert({ title: "Auto-rotate attempts", message: (r.json && r.json.error) || "Could not save." })
          continue
        }
        if (choice === "country") {
          const v = await context.ui.dialog.prompt({ title: "Exit country", description: "Two letters, like ES or DE. Leave empty for any country.", value: s.country || "" })
          if (v === undefined) continue
          const checked = validCountry(v)
          if (!checked.ok) {
            await context.ui.dialog.alert({ title: "Exit country", message: checked.error })
            continue
          }
          const r = await api("PUT", "/settings", { country: checked.value }, 6000)
          if (!r.ok) await context.ui.dialog.alert({ title: "Exit country", message: (r.json && r.json.error) || "Could not save." })
          continue
        }
        if (choice === "warpEngine") {
          const pick = await context.ui.dialog.select({
            title: "WARP engine",
            current: s.warpEngine,
            options: [
              { title: "Automatic", value: "auto", description: "The Cloudflare app when it is installed, the built-in tunnel otherwise." },
              { title: "Built into OpenCode", value: "builtin", description: "Nothing to install: the tunnel registers itself and changes the IP on rotation." },
              { title: "Cloudflare app", value: "client", description: "Uses the installed WARP client and its proxy on port 40000. Needs the Cloudflare WARP service running." },
            ],
          })
          if (!pick) continue
          await api("PUT", "/settings", { warpEngine: pick }, 6000)
          continue
        }
        if (choice === "proxies" || choice === "socks") {
          const key = choice
          const currentList = (key === "proxies" ? s.proxies : s.socks) || ""
          const v = await context.ui.dialog.prompt({
            title: key === "proxies" ? "Proxies" : "SOCKS5 servers",
            description: "host:port or host:port:user:pass, separated by commas or spaces. Empty keeps the free list (proxies) or none (SOCKS5).",
            value: currentList.replace(/\s+/g, " ").trim(),
          })
          if (v === undefined) continue
          const r = await api("PUT", "/settings", { [key]: v }, 6000)
          if (!r.ok) await context.ui.dialog.alert({ title: key === "proxies" ? "Proxies" : "SOCKS5 servers", message: (r.json && r.json.error) || "Could not save." })
          else toast("Saved.", "success", undefined, 2500)
          continue
        }
        if (choice === "used") {
          const st2 = await fetchStatus(4000)
          if (!st2) continue
          if (!st2.usedIpsCount) {
            await context.ui.dialog.alert({ title: "Used IPs", message: "No used IPs yet." })
            continue
          }
          await context.ui.dialog.alert({ title: "Used IPs", message: usedIpsText(st2) })
          const yes = await context.ui.dialog.confirm({
            title: "Used IPs",
            message: `Clear ${st2.usedIpsCount} used IP${st2.usedIpsCount === 1 ? "" : "s"}${st2.burnedCount ? ` (and ${st2.burnedCount} burned)` : ""} so they can be picked again?`,
            label: { confirm: "Clear", cancel: "Keep" },
          })
          if (yes) {
            await api("POST", "/used-ips/clear", {}, 6000)
            void refresh(true)
            toast("Used IPs cleared.", "success", undefined, 2500)
          }
          continue
        }
        if (choice === "history") {
          const st2 = await fetchStatus(4000)
          await context.ui.dialog.alert({ title: "Recent connection changes", message: historyText(st2) })
          continue
        }
        if (choice === "reset") {
          const yes = await context.ui.dialog.confirm({
            title: "Restore defaults",
            message: 'Puts back the free proxy list, turns Auto-rotate on and Fast mode off, and clears used IPs and history. Your connection mode stays as it is.',
            label: { confirm: "Restore", cancel: "Cancel" },
          })
          if (yes) {
            await api("POST", "/settings/reset", {}, 6000)
            void refresh(true)
            toast("Defaults restored.", "success", undefined, 2500)
          }
          continue
        }
      }
    }

    // ---------- main menu ----------
    let menuOpen = false
    async function openMenu() {
      if (menuOpen) return
      menuOpen = true
      try {
        for (;;) {
          const options = [
            { title: "Status", value: "status", description: "What works on this computer, and the fix if something does not." },
            { title: "Change IP", value: "newip", description: "Free limit reached? Same connection, a different IP, checked before it is used. Keeps your chat and your sign-in." },
            { title: "Connection", value: "connection", description: "What works on this computer. Pick the mode the IP changes through." },
            { title: "Settings", value: "settings", description: "Auto-rotate, attempts, fast mode, goal recovery, lists and exit country." },
            { title: "Copy diagnostics", value: "diagnostics", description: "Copies the mode, the options and this route list as text, ready to paste in a report." },
            { title: "Close", value: "__close" },
          ]
          const choice = await context.ui.dialog.select({ title: "OpenCode Infinite", options, placeholder: "Infinite" })
          dbg("main choice", choice)
          if (!choice || choice === "__close") return
          if (choice === "status") await statusScreen()
          else if (choice === "newip") await changeIp("manual")
          else if (choice === "connection") await connectionMenu()
          else if (choice === "settings") await settingsMenu()
          else if (choice === "diagnostics") await copyDiagnostics()
        }
      } catch (e: any) {
        dbg("menu error", String((e && e.stack) || e))
        toast(`OpenCode Infinite: ${String((e && e.message) || e)}`, "error", undefined, 8000)
      } finally {
        menuOpen = false
        void refresh(true)
      }
    }

    // ---------- free-limit auto-rotate ----------
    const gate = createFreeLimitGate()
    const busySessions = new Set<string>()

    async function resumeSession(sessionID: string, settings: any): Promise<boolean> {
      try {
        if (settings && settings.goalRecovery) {
          try {
            await context.client.session.command({ sessionID, name: "goal", text: "resume" })
            toast("Goal resumed.", "success", sessionID, 4000)
            return true
          } catch {
            toast("Goal recovery could not resume /goal; sending the resume message instead.", "warning", sessionID, 5000)
          }
        }
        const text = (settings && settings.resumeMessage) || "continue"
        await context.client.session.prompt({ sessionID, text })
        return true
      } catch (e: any) {
        toast(`The IP changed, but resuming the chat failed: ${String((e && e.message) || e)}. Press Enter to continue.`, "error", sessionID, 9000)
        return false
      }
    }

    // Sleeps that teardown can cancel, so a plugin that is closing does not stay alive
    // on a retry timer and never calls the controller after cleanup.
    const pendingDelays = new Set<() => void>()
    const delay = (ms: number) => new Promise<void>((resolve) => {
      const cancel = () => { clearTimeout(timer); pendingDelays.delete(cancel); resolve() }
      const timer = setTimeout(() => { pendingDelays.delete(cancel); resolve() }, ms)
      pendingDelays.add(cancel)
    })
    // Errors that another rotation cannot fix: stop instead of retrying forever.
    const HARD_ROTATE_FAILURE = /Pick a connection mode|not installed|is missing|Psiphon is not running|must be set|Add SOCKS5|no route|Unknown (connection )?mode|shutting down|no usable/i
    const RETRY_DELAYS = [3000, 8000, 15000, 30000, 60000, 120000]
    // A Tor rotation can legitimately run for hours; only the controller ending the
    // request (it is shutting down) should end this wait. The connection itself closes
    // at once if the controller dies, so a very long abort timer is safe.
    const ROTATE_TIMEOUT_MS = 12 * 60 * 60 * 1000
    const pendingBySession = new Map<string, any>()

    async function onFreeLimit(info: any) {
      if (!info) return
      if (busySessions.has(info.sessionID)) {
        // Already rotating for this session: keep the newest event and handle it after
        // the current rotation instead of dropping it.
        pendingBySession.set(info.sessionID, info)
        return
      }
      if (!gate.accept(info)) return
      busySessions.add(info.sessionID)
      let resumedOk = false
      try {
        let st = await fetchStatus(4000)
        if (!st) {
          toast("Free usage limit reached, but the Infinite controller is off. Start it with opencode-infinite ensure.", "warning", info.sessionID, 9000)
          return
        }
        if (!st.settings || !st.settings.autoRotate) return
        const prevIp = st.current && st.current.ip ? String(st.current.ip) : ""
        const label = (st.modeInfo && st.modeInfo.label) || st.mode
        toast(`Free limit reached. Changing the ${label} IP…`, "info", info.sessionID, 5000)
        // Rotate until a new IP is in place. With "rotate until it works" on, a failed
        // rotation or the circuit breaker pause is retried with backoff instead of
        // leaving the chat stalled; with it off, one controller rotation is the budget.
        let res: any = null
        for (let attempt = 0; ; attempt++) {
          if (stopped) return
          const r = await api("POST", "/rotate", { reason: "free-limit" }, ROTATE_TIMEOUT_MS)
          if (stopped) return
          void refresh(true)
          res = r.json
          if (!r.ok && r.status === 0) {
            toast("Auto-rotate failed: the controller did not answer.", "error", info.sessionID, 9000)
            return
          }
          if (!r.ok || !res) res = { ok: false, message: (res && res.error) || `the controller answered ${r.status}.` }
          if (res.status) applyMemo(res.status)
          if (res.ok) break
          const msg = String(res.message || "could not get a new IP.")
          if (HARD_ROTATE_FAILURE.test(msg) || st.settings.rotateForever === false) {
            toast(`Auto-rotate failed: ${msg}`, "error", info.sessionID, 9000)
            return
          }
          const pausedUntil = Number(res.status && res.status.breaker && res.status.breaker.pausedUntil) || 0
          let wait = RETRY_DELAYS[Math.min(attempt, RETRY_DELAYS.length - 1)]
          if (res.paused && pausedUntil > Date.now()) wait = pausedUntil - Date.now() + 2000
          toast(`Still on a limited IP: ${msg}. Trying again in ${Math.max(1, Math.round(wait / 1000))}s…`, "warning", info.sessionID, Math.min(wait, 8000))
          await delay(wait)
          if (stopped) return
        }
        // Only resume once the status shows the connection is up on a different IP:
        // sending "continue" through the old limited route would fail at once.
        const fresh = async () => {
          const s = await fetchStatus(4000)
          const ip = s && s.connected && s.current && s.current.ip ? String(s.current.ip) : ""
          return s && ip && (!prevIp || ip.toLowerCase() !== prevIp.toLowerCase()) ? s : null
        }
        let freshSt = await fresh()
        if (!freshSt) {
          await delay(1500)
          if (stopped) return
          freshSt = await fresh()
        }
        st = freshSt || st
        const newIp = st && st.current && st.current.ip ? String(st.current.ip) : ""
        if (st && st.connected && newIp && (!prevIp || newIp.toLowerCase() !== prevIp.toLowerCase())) {
          toast(`New IP ${res.ip || newIp} · ${res.message}. Resuming the chat…`, "success", info.sessionID, 5000)
          resumedOk = await resumeSession(info.sessionID, st.settings)
        } else {
          toast(`New IP ${res.ip || "?"} reported, but the connection is not showing it yet. Press Enter to continue.`, "warning", info.sessionID, 9000)
        }
      } catch (e: any) {
        toast(`Auto-rotate failed: ${String((e && e.message) || e)}`, "error", info.sessionID, 9000)
      } finally {
        // If the resumed turn fails on the new IP with the same message id, handle it again.
        if (resumedOk) gate.forgetSession(info.sessionID)
        busySessions.delete(info.sessionID)
        const next = pendingBySession.get(info.sessionID)
        if (next) {
          pendingBySession.delete(info.sessionID)
          if (!stopped) void onFreeLimit(next)
        }
      }
    }

    const onEvent = (event: any) => {
      const info = freeLimitEvent(event)
      if (info) void onFreeLimit(info)
    }
    const stopStep = context.data.on("session.step.failed", onEvent)
    const stopExec = context.data.on("session.execution.failed", onEvent)

    // ---------- commands ----------
    const commands: any[] = [
      {
        id: "infinite.menu",
        title: "Infinite menu",
        description: "Status, Change IP, connection mode, settings and diagnostics.",
        group: "OpenCode Infinite",
        bind: "ctrl+alt+i",
        palette: true,
        slash: { name: "infinite", aliases: ["inf"] },
        suggested: false,
        run: () => openMenu(),
      },
    ]
    if (debug) {
      commands.push({
        id: "infinite.simulate",
        title: "Infinite: simulate a free-limit failure",
        description: "Runs the auto-rotate handler for the active session as if the free usage limit was reached.",
        group: "OpenCode Infinite",
        palette: true,
        run: async () => {
          const route = context.ui.router.current()
          let sessionID = route && route.type === "session" ? route.sessionID : ""
          if (!sessionID) {
            const tabs = context.ui.tabs.list()
            const active = tabs.find((t: any) => t.active)
            if (active) sessionID = active.sessionID
          }
          if (!sessionID) {
            await context.ui.dialog.alert({ title: "OpenCode Infinite", message: "Open a chat first, then run infinite.simulate." })
            return
          }
          const simId = `sim-${Date.now()}`
          const info = { type: "session.step.failed", sessionID, messageID: simId, kind: "step", key: `step:${sessionID}:${simId}` }
          void onFreeLimit(info)
        },
      })
    }
    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands,
      bindings: debug ? ["infinite.menu", "infinite.simulate"] : ["infinite.menu"],
    }))

    // ---------- footer ----------
    const offHome = context.ui.slot({ append: "home.footer.status", render: () => <text>{memo.footer}</text> })
    const offPrompt = context.ui.slot({ append: "prompt.footer.status", render: () => <text>{memo.footer}</text> })

    return () => {
      stopped = true
      if (pollTimer) clearInterval(pollTimer)
      for (const cancel of [...pendingDelays]) cancel()
      pendingBySession.clear()
      try { offHome() } catch { /* ignore */ }
      try { offPrompt() } catch { /* ignore */ }
      try { stopStep() } catch { /* ignore */ }
      try { stopExec() } catch { /* ignore */ }
      if (registered) {
        registered = false
        void api("POST", "/clients/unregister", { pid: process.pid }, 2000)
      }
    }
  },
})
