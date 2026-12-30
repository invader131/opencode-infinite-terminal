// Marker for the whole-PC VPN modes (Mullvad, Windscribe). While one of them is connected
// every app on the PC goes through the VPN, so the controller must be able to tell on its
// next start that it was the one that turned the tunnel on: a controller that crashed in
// Mullvad/Windscribe mode leaves the tunnel up, and the next run (in any other mode) drops
// it instead of silently keeping the whole PC tunnelled.
import fs from "node:fs";
import path from "node:path";
import { dataDir } from "../state.mjs";

export function wholePcMarkerPath() {
  return path.join(dataDir(), "wholepc.json");
}

/** { mode, at } of the whole-PC tunnel this tool turned on, or null. */
export function readWholePcMarker() {
  try {
    const raw = JSON.parse(fs.readFileSync(wholePcMarkerPath(), "utf8"));
    if (raw && typeof raw.mode === "string" && raw.mode) return { mode: raw.mode, at: Number(raw.at) || 0 };
    return null;
  } catch {
    return null;
  }
}

export function writeWholePcMarker(mode) {
  try {
    fs.mkdirSync(dataDir(), { recursive: true });
    fs.writeFileSync(wholePcMarkerPath(), JSON.stringify({ mode, at: Date.now() }), "utf8");
    return true;
  } catch {
    return false;
  }
}

export function clearWholePcMarker(mode) {
  try {
    if (mode) {
      const cur = readWholePcMarker();
      if (cur && cur.mode !== mode) return false;
    }
    fs.rmSync(wholePcMarkerPath(), { force: true });
    return true;
  } catch {
    return false;
  }
}
