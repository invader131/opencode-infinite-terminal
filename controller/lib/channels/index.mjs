// Mode metadata (labels and descriptions) and the
// channel registry.
import direct from "./direct.mjs";
import auto from "./auto.mjs";
import warp from "./warp.mjs";
import tor from "./tor.mjs";
import psiphon from "./psiphon.mjs";
import urnetwork from "./urnetwork.mjs";
import pool, { socks5Channel } from "./pool.mjs";
import lantern from "./lantern.mjs";
import mullvad from "./mullvad.mjs";
import windscribe from "./windscribe.mjs";

// Mode order: AUTO, WARP, TOR, PROXY, SOCKS, MULLVAD,
// WINDSCRIBE, PSIPHON, LANTERN, URNETWORK, NONE. basic = shown in the bottom bar menu.
export const MODE_INFO = [
  {
    id: "auto",
    label: "Auto",
    group: "basic",
    description:
      "Tries WARP, Psiphon and Lantern in that order and uses the first that works. When a route runs out of clean IPs, moves to the next one.",
  },
  { id: "warp", label: "WARP", group: "advanced", description: "Cloudflare WARP tunnel, built into OpenCode." },
  { id: "tor", label: "Tor", group: "advanced", description: "Tor network. Changes exit node on rotation." },
  { id: "proxy", label: "Proxy", group: "advanced", description: "Your proxy list, or the free list when empty." },
  { id: "socks5", label: "SOCKS5", group: "advanced", description: "Your SOCKS5 servers through a local bridge." },
  {
    id: "mullvad",
    label: "Mullvad",
    group: "advanced",
    description: "Mullvad VPN through its CLI. Whole-PC VPN: every app on this PC goes through Mullvad while this mode is on. Changes relay on rotation.",
  },
  {
    id: "windscribe",
    label: "Windscribe",
    group: "advanced",
    description: "Windscribe through its CLI, no window. Whole-PC VPN: every app on this PC goes through Windscribe while this mode is on. Changes location on rotation.",
  },
  { id: "psiphon", label: "Psiphon", group: "advanced", description: "Psiphon network. Changes exit country on rotation." },
  {
    id: "lantern",
    label: "Lantern",
    group: "advanced",
    description: "Lantern network, via its local proxy: only OpenCode is routed. Changes server on rotation.",
  },
  { id: "urnetwork", label: "URnetwork", group: "advanced", description: "URnetwork. Residential exits. Free account created on first use." },
  { id: "none", label: "None", group: "basic", description: "Direct connection, no proxy." },
];

export function modeInfo(name) {
  return MODE_INFO.find((m) => m.id === name) || MODE_INFO.find((m) => m.id === "none");
}

const CHANNELS = {
  none: direct,
  auto,
  warp,
  tor,
  proxy: pool,
  socks5: socks5Channel,
  psiphon,
  lantern,
  urnetwork,
  mullvad,
  windscribe,
};

export function getChannel(name) {
  return CHANNELS[name] || null;
}
