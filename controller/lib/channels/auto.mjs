// Auto mode: WARP -> Psiphon -> Lantern, first that works; when a route
// runs out of clean IPs, moves to the next one. No public free-proxy fall-through.
import { getChannel } from "./index.mjs";
import { exitKey, usedIpsNow } from "../state.mjs";

const ORDER = ["warp", "psiphon", "lantern"];
let currentRoute = "";

export function resetAutoState() {
  currentRoute = "";
}

async function routes(ctx) {
  const out = [];
  for (const name of ORDER) {
    const ch = getChannel(name);
    if (!ch) continue;
    let ok = false;
    try {
      ok = await ch.available(ctx);
    } catch {
      ok = false;
    }
    if (ok) out.push(ch);
  }
  return out;
}

// Same bookkeeping as the engine: exact match on used IPs, /64 prefix match on burned
// IPs (the gateway counts IPv6 allowances per /64), and the current exit counts as used.
// Auto runs inside the engine's rotation, so an exit it accepts must be one the engine
// will accept too — otherwise the rotation loops on an IP it is about to reject.
function isUsed(ctx, ip) {
  if (!ip) return true;
  const full = String(ip).trim().toLowerCase();
  const cur = ctx.state.current && ctx.state.current.ip ? String(ctx.state.current.ip).trim().toLowerCase() : "";
  if (full === cur) return true;
  // Expired records (older than 24 h) are reusable, so only the live ones count here.
  const t = Date.now();
  if (usedIpsNow(ctx.state.usedIps, t).some((u) => u.toLowerCase() === full)) return true;
  const key = exitKey(full);
  return usedIpsNow(ctx.state.burned, t).some((b) => exitKey(b) === key);
}

async function connect(ctx, { reuse } = {}) {
  const list = await routes(ctx);
  let last = { ok: false, message: "Auto has no route to try on this computer." };
  for (const ch of list) {
    last = await ch.connect(ctx, { reuse: reuse !== false && currentRoute === ch.name });
    if (last.ok) {
      currentRoute = ch.name;
      ctx.state.lastVpn.AUTO = ch.name;
      ctx.save();
      return last;
    }
  }
  return last;
}

async function rotate(ctx) {
  const list = await routes(ctx);
  if (!list.length) return { ok: false, exhausted: true, message: "Auto has no route to try on this computer." };
  const startIdx = Math.max(0, list.findIndex((c) => c.name === currentRoute));
  const ordered = [...list.slice(startIdx), ...list.slice(0, startIdx)];
  let last = { ok: false, message: "Auto could not find an unused IP on any route." };
  for (const ch of ordered) {
    // Two tries on the same route before moving on: a fresh exit or a new registration.
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await ch.rotate(ctx);
      last = res;
      if (res.ok) {
        if (!isUsed(ctx, res.ip) && res.ip !== ctx.state.current?.ip) {
          currentRoute = ch.name;
          ctx.state.lastVpn.AUTO = ch.name;
          ctx.save();
          return res;
        }
        continue; // same or already used IP: try this route once more, then move on
      }
      break;
    }
  }
  return { ok: false, exhausted: true, message: `Auto tried ${ordered.map((c) => c.name).join(", ")} and none produced an unused IP.` };
}

export default {
  name: "auto",
  async available() {
    return true;
  },
  connect,
  rotate,
  async stop(ctx) {
    for (const ch of await routes(ctx)) {
      try {
        await ch.stop(ctx);
      } catch { /* ignore */ }
    }
  },
};
