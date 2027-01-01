import { join } from "node:path";
import { app, Menu, nativeImage, Tray, type NativeImage } from "electron";
import type { DesktopData } from "./desktop-contract.js";

interface TrayActions {
  reveal(): void;
  openMain(): void;
  pin(value: boolean): void;
}

// A tiny high-contrast numeral for the notification area. Keep the full count
// in the tooltip and menu when the compact badge reaches 9+.
const digits = [
  "111101101101111", "010110010010111", "111001111100111", "111001111001111",
  "101101111001001", "111100111001111", "111100111101111", "111001010010010",
  "111101111101111", "111101111001111", "000010111010000",
];

function drawBadge(buffer: Buffer, scale: number, count: number, live: boolean, partial: boolean) {
  const glyphs = count > 9 || partial ? [Math.min(count, 9), 10] : count ? [count] : [];
  for (let y = 0; y < 9; y++) {
    for (let x = 0; x < 10; x++) {
      if ((y === 0 || y === 8) && (x === 0 || x === 9)) continue;
      const col = x - (glyphs.length > 1 ? 1 : 3);
      const digit = glyphs[Math.floor(col / 4)];
      const ink = digit !== undefined && col % 4 < 3 && digits[digit]?.[(y - 2) * 3 + col % 4] === "1";
      // NativeImage's bitmap on supported Windows/Linux desktops uses BGRA.
      const pixel = ink ? 0xff14151a : live ? 0xffff888e : 0xff94c5ff;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          buffer.writeUInt32LE(pixel, 4 * (((y + 7) * scale + dy) * 16 * scale + (x + 6) * scale + dx));
        }
      }
    }
  }
}

function trayIcon(mark: NativeImage, count: number, live: boolean, partial: boolean): NativeImage {
  const image = nativeImage.createEmpty();
  const mac = process.platform === "darwin";
  for (const scale of [1, 2]) {
    const width = 16 * scale;
    const bitmap = mac
      ? mark.resize({ width: 20 * scale }).crop({ x: 2 * scale, y: 2 * scale, width, height: width }).toBitmap()
      : mark.resize({ width }).toBitmap();
    if (mac) {
      // The bundled Sedes mark is a light glyph on a dark tile. Extract the
      // glyph as a monochrome alpha mask so macOS can tint it for the menu bar.
      for (let i = 0; i < bitmap.length; i += 4) {
        const alpha = Math.max(0, Math.min(255, Math.round((bitmap[i + 1]! - 32) * 1.2)));
        bitmap.fill(0, i, i + 3);
        bitmap[i + 3] = alpha;
      }
    } else if (count || live || partial) {
      drawBadge(bitmap, scale, count, live, partial);
    }
    image.addRepresentation({ width, height: width, scaleFactor: scale, buffer: bitmap });
  }
  if (mac) image.setTemplateImage(true);
  return image;
}

export function createActivityTray(actions: TrayActions) {
  const mark = nativeImage.createFromPath(join(app.getAppPath(), "app", "sedes-mark.png"));
  if (mark.isEmpty()) throw new Error("Sedes tray image unavailable.");
  const tray = new Tray(trayIcon(mark, 0, false, false));
  const mac = process.platform === "darwin";
  let menu: Menu;
  let lastIcon = "0:false:false", lastMenu = "";
  tray.on("click", actions.reveal);
  // Attaching a permanent context menu on macOS takes over primary clicks.
  if (mac) tray.on("right-click", () => tray.popUpContextMenu(menu));

  function update(data: DesktopData | null, pinned: boolean) {
    const counts = data?.activity?.counts;
    const count = counts ? counts.waiting + counts.failed + counts.unread : 0;
    const partial = data?.activity?.partial ?? false;
    const voice = data?.voice;
    const live = voice?.phase === "recording" ? "Recording"
      : voice?.phase === "call" ? voice.muted ? "Call muted" : "In call" : "";
    const summary = counts
      ? `${count} need${count === 1 ? "s" : ""} attention · ${counts.unread} unread · ${counts.running} running${partial ? " (partial)" : ""}`
      : "Activity unavailable";
    const label = live ? `${live} · ${summary}` : summary;
    const key = `${label}:${pinned}`;
    if (lastMenu === key) return;

    tray.setToolTip(`Sedes · ${label}`);
    if (mac) {
      tray.setTitle((live ? "● " : "") + (counts ? String(count) + (partial ? "+" : "") : "–"), { fontType: "monospacedDigit" });
    } else {
      const icon = `${Math.min(10, count)}:${Boolean(live)}:${partial}`;
      if (lastIcon !== icon) {
        tray.setImage(trayIcon(mark, count, Boolean(live), partial));
        lastIcon = icon;
      }
    }
    menu = Menu.buildFromTemplate([
      { label, enabled: false },
      { label: "Needs attention", click: actions.reveal },
      { label: "Pin widget", type: "checkbox", checked: pinned, click: () => actions.pin(!pinned) },
      { type: "separator" },
      { label: "Open Sedes", click: actions.openMain },
      { label: "Quit Sedes", click: () => app.quit() },
    ]);
    // Linux StatusNotifierItem hosts require the menu to be set again after changes.
    if (!mac) tray.setContextMenu(menu);
    lastMenu = key;
  }

  return { tray, update };
}
