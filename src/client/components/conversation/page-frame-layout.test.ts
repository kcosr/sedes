import { describe, expect, it } from "vitest";
import { pageFrameLayout, pageFrameMessage } from "./page-frame-layout.js";

describe("page viewport presentation", () => {
  it("preserves authored viewport pixels when scaling between clients", () => {
    const panel = { documentView: true, contentHeight: 400 };
    expect(pageFrameLayout({ width: 1200, height: 800 }, { width: 300, height: 750 }, panel)).toMatchObject({
      width: 1200,
      height: 800,
      scale: 0.25,
      displayWidth: 300,
      displayHeight: 200,
    });
    expect(pageFrameLayout({ width: 390, height: 844 }, { width: 900, height: 400 }, panel)).toMatchObject({
      width: 390,
      height: 844,
      scale: 1,
      displayWidth: 390,
      displayHeight: 844,
    });
    const scaled = pageFrameLayout({ width: 1200 }, { width: 300, height: 450 }, { ...panel, zoom: 0.5 });
    expect(scaled).toMatchObject({ width: 1200, height: 1800, fitScale: 0.25, fittedHeight: 450, displayHeight: 900 });
  });

  it("uses the available width only when the author left sizing implicit", () => {
    expect(pageFrameLayout({}, { width: 360, height: 640 }, { documentView: false, contentHeight: 230 })).toMatchObject({
      width: 360,
      height: 230,
      scale: 1,
      displayWidth: 360,
      displayHeight: 230,
    });
    const area = { width: 760, height: 640 };
    expect(pageFrameLayout({}, area, { documentView: false, contentHeight: 12_000 }).height).toBe(8192);
    expect(pageFrameLayout({ height: 600 }, area, { documentView: true, contentHeight: 250 }).height).toBe(600);
    expect(pageFrameLayout({}, area, { documentView: false, contentHeight: 28 }).height).toBe(28);
  });

  it("starts at the available height and only shrinks to compact content in Chat", () => {
    const area = { width: 390, height: 514 };
    expect(pageFrameLayout({}, area, { documentView: false }).height).toBe(514);
    const panel = { width: 520, height: 948 };
    expect(pageFrameLayout({}, panel, { documentView: true }).height).toBe(948);
    expect(pageFrameLayout({}, panel, { documentView: true, contentHeight: 28 }).height).toBe(948);
    expect(pageFrameLayout({}, panel, { documentView: true, contentHeight: 2500 }).height).toBe(2500);
  });

  it("accepts an Escape request only from the exact frame and channel", () => {
    const source = {} as Window;
    const data = { type: "sedes:page-escape", channel: "secret" };
    expect(pageFrameMessage({ source, data }, source, "secret")).toEqual({ kind: "escape" });
    expect(pageFrameMessage({ source, data }, {} as Window, "secret")).toBeUndefined();
    expect(pageFrameMessage({ source, data }, source, "other")).toBeUndefined();
    expect(pageFrameMessage({ source: null, data }, null, "secret")).toBeUndefined();
  });

  it("accepts bounded resize messages only from the exact frame and channel", () => {
    const source = {} as Window;
    const valid = { type: "sedes:page-size", channel: "secret", viewportHeight: 640, height: 320.2 };
    for (const viewportHeight of [undefined, "240", 0, 1.5, Infinity, 8193]) {
      expect(pageFrameMessage({ source, data: { ...valid, viewportHeight } }, source, "secret")).toBeUndefined();
    }
    expect(pageFrameMessage({ source, data: valid }, source, "secret")).toEqual(
      { kind: "size", viewportHeight: 640, height: 321 },
    );
    expect(
      pageFrameMessage({ source: {} as Window, data: valid }, source, "secret"),
    ).toBeUndefined();
    expect(
      pageFrameMessage({ source, data: valid }, source, "other"),
    ).toBeUndefined();
    expect(
      pageFrameMessage(
        { source, data: { ...valid, height: Infinity } },
        source,
        "secret",
      ),
    ).toBeUndefined();
    expect(
      pageFrameMessage(
        { source, data: { ...valid, height: 1e8 } },
        source,
        "secret",
      ),
    ).toEqual({ kind: "size", viewportHeight: 640, height: 8192 });
    expect(
      pageFrameMessage(
        { source, data: { ...valid, height: 28 } },
        source,
        "secret",
      ),
    ).toEqual({ kind: "size", viewportHeight: 640, height: 28 });
    expect(
      pageFrameMessage(
        { source, data: { type: "sedes:page-error", channel: "secret" } },
        source,
        "secret",
      ),
    ).toEqual({ kind: "error" });
    expect(
      pageFrameMessage(
        { source, data: { type: "sedes:page-error", channel: "other" } },
        source,
        "secret",
      ),
    ).toBeUndefined();
    expect(pageFrameMessage({ source, data: { type: "sedes:page-wrapper-ready", channel: "secret" } }, source, "secret"))
      .toEqual({ kind: "wrapper-ready" });
    expect(pageFrameMessage({ source: {} as Window, data: { type: "sedes:page-wrapper-ready", channel: "secret" } }, source, "secret"))
      .toBeUndefined();
  });
});
