import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { Point, Rectangle } from "electron";
import type { DesktopPreferences, DesktopSize } from "./desktop-contract.js";
import { validPreferences } from "./desktop-policy.js";

// Device-local preferences are deliberately independent of any connected session.
// The anchor is the top center of the rail, in device-independent screen pixels.
export interface DesktopLayout {
  preferences: DesktopPreferences;
  anchor?: Point;
}

export function readLayout(file: string): DesktopLayout {
  const preferences: DesktopPreferences = {
    enabled: false, pinned: true, hideWhenFocused: false, hideTitles: false, voiceExpanded: false,
  };
  try {
    const saved = JSON.parse(readFileSync(file, "utf8"));
    if (!validPreferences(saved.preferences, false) ||
        Object.keys(saved.preferences).length !== Object.keys(preferences).length) return { preferences };
    const { anchor } = saved;
    if (!anchor) return { preferences: saved.preferences };
    if ([anchor.x, anchor.y].every(n => Number.isSafeInteger(n) && Math.abs(n) < 1_000_000)) {
      return { preferences: saved.preferences, anchor: { x: anchor.x, y: anchor.y } };
    }
  } catch {
    // A fresh installation or an unreadable preference file keeps the widget off.
  }
  return { preferences };
}

export function saveLayout(file: string, layout: DesktopLayout): void {
  const temporary = file + ".tmp";
  try {
    writeFileSync(temporary, JSON.stringify(layout), { mode: 0o600 });
    renameSync(temporary, file);
  } catch (error) {
    try { rmSync(temporary, { force: true }); } catch { /* Best effort. */ }
    console.warn("[sedes] Could not save desktop widget preferences.", error);
  }
}

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(value, high));

/** Keep the actual window tight to its content. The drawer grows towards the
 * larger free space and shifts the rail only when neither side has room. */
export function widgetPlacement(area: Rectangle, size: DesktopSize, anchor?: Point) {
  const width = Math.min(area.width, size.width);
  const height = Math.min(area.height, size.baseHeight + size.drawerHeight);
  const center = anchor?.x ?? area.x + area.width - 210;
  const top = anchor?.y ?? area.y + 24;
  const above = top - area.y > area.y + area.height - top - size.baseHeight;
  return {
    above,
    bounds: {
      x: clamp(center - Math.floor(width / 2), area.x, area.x + area.width - width),
      y: clamp(top - (above ? size.drawerHeight : 0), area.y, area.y + area.height - height),
      width, height,
    },
  };
}
