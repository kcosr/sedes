// @vitest-environment jsdom
import { useRef, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { PageContentHeight } from "../conversation/page-frame-layout.js";
import { INLINE_PREVIEW_INSPECT } from "./inline-touch-scroll.js";
import { useInlinePageGestures } from "./useInlinePageGestures.js";

afterEach(cleanup);

function mount(viewportWidth = 300) {
  const activate = vi.fn();
  const inspect = vi.fn();
  function Preview({ active = false, ready = true, visible = true }) {
    const viewportRef = useRef<HTMLDivElement>(null);
    const [zoom, setZoom] = useState<number>();
    const [height, setHeight] = useState<PageContentHeight>(200);
    const { handlers, reportHeight } = useInlinePageGestures({
      viewportRef,
      inline: true,
      ready,
      visible,
      interactive: active,
      fitScale: 0.5,
      zoom,
      setZoom,
      setHeight,
      onActivate: activate,
    });
    return (
      <div style={{ overflowY: "auto" }} data-testid="messages">
        <div
          ref={viewportRef}
          {...handlers}
          data-testid="page"
          style={{ height: height === "viewport" ? 640 : height }}
        >
          <div data-scale={zoom ?? "fit"} />
        </div>
        <button onClick={() => reportHeight(350)}>Report height</button>
        <button onClick={() => reportHeight("viewport")}>Use viewport</button>
      </div>
    );
  }
  const { getByTestId, getByRole, rerender, unmount } = render(<Preview />);
  const page = getByTestId("page");
  const chat = getByTestId("messages");
  const canvas = page.firstElementChild as HTMLElement;
  const captures = new Set<number>();
  Object.assign(page, {
    setPointerCapture: (id: number) => captures.add(id),
    hasPointerCapture: (id: number) => captures.has(id),
    releasePointerCapture: (id: number) => captures.delete(id),
  });
  Object.defineProperties(page, {
    clientWidth: { value: viewportWidth },
    clientHeight: { value: 200 },
    scrollWidth: { get: () => 600 * (Number(canvas.dataset.scale) || 0.5) },
    scrollHeight: { get: () => 400 * (Number(canvas.dataset.scale) || 0.5) },
    getBoundingClientRect: {
      value: () => ({ left: 0, top: 0, width: viewportWidth, height: 200 }),
    },
  });
  Object.defineProperty(canvas, "getBoundingClientRect", {
    value: () => ({ width: page.scrollWidth, height: page.scrollHeight }),
  });
  Object.defineProperties(chat, {
    clientHeight: { value: 500 },
    scrollHeight: { value: 900 },
  });
  chat.addEventListener(INLINE_PREVIEW_INSPECT, inspect);
  const touch = (
    type: "pointerDown" | "pointerUp" | "pointerCancel" | "pointerMove",
    id: number,
    x: number,
    y = 40,
  ) =>
    fireEvent[type](page, {
      pointerType: "touch",
      isPrimary: id === 1,
      pointerId: id,
      clientX: x,
      clientY: y,
      button: 0,
    });
  return {
    chat,
    page,
    canvas,
    captures,
    touch,
    activate,
    inspect,
    unmount,
    reportHeight: () =>
      fireEvent.click(getByRole("button", { name: "Report height" })),
    reportViewport: () =>
      fireEvent.click(getByRole("button", { name: "Use viewport" })),
    update: (props: { active?: boolean; ready?: boolean; visible?: boolean }) =>
      rerender(<Preview {...props} />),
  };
}

it("waits until the gesture ends to switch back to the available height", () => {
  const { page, touch, reportHeight, reportViewport } = mount();
  touch("pointerDown", 1, 100);
  reportHeight();
  reportViewport();
  expect(page.style.height).toBe("200px");
  touch("pointerUp", 1, 100);
  expect(page.style.height).toBe("640px");
});

it("anchors the moving pinch midpoint, promotes one finger to pan, then accepts a fresh tap", () => {
  const { page, chat, canvas, touch, reportHeight, inspect, activate } =
    mount();
  touch("pointerDown", 1, 100);
  touch("pointerDown", 2, 200);
  reportHeight();
  touch("pointerMove", 2, 300);
  expect(inspect).toHaveBeenCalledTimes(1);
  expect(canvas.dataset.scale).toBe("1");
  expect(page.scrollLeft).toBe(100);
  expect(page.scrollTop).toBe(40);
  touch("pointerDown", 3, 225);
  touch("pointerCancel", 3, 225);
  touch("pointerUp", 2, 300);
  touch("pointerMove", 1, 97, 38);
  expect(page.scrollLeft).toBe(103);
  expect(page.scrollTop).toBe(42);
  touch("pointerMove", 1, 80, 20);
  expect(page.scrollLeft).toBe(120);
  expect(page.scrollTop).toBe(60);
  expect(inspect).toHaveBeenCalledOnce();
  expect(chat.scrollTop).toBe(0);
  expect(page.style.height).toBe("200px");
  touch("pointerUp", 1, 80, 20);
  expect(page.style.height).toBe("350px");
  fireEvent.click(page, { detail: 1 });
  expect(activate).not.toHaveBeenCalled();

  touch("pointerDown", 1, 100);
  touch("pointerMove", 1, 103, 46);
  touch("pointerUp", 1, 103, 46);
  fireEvent.lostPointerCapture(page, { pointerId: 1 });
  fireEvent.click(page, { detail: 1 });
  expect(activate).toHaveBeenCalledOnce();
  expect(page.scrollLeft).toBe(120);
  expect(page.scrollTop).toBe(60);
});

it("accounts for the margins of a centered page and pans with a new drag", () => {
  const { chat, page, touch, activate } = mount(400);
  touch("pointerDown", 1, 150);
  touch("pointerDown", 2, 250);
  touch("pointerMove", 2, 350);
  // Center 200 is 150 px into the narrow canvas. At 2x that point is
  // 300 px into the canvas and should stay under the new center at 250.
  expect(page.scrollLeft).toBe(50);
  touch("pointerUp", 2, 350);
  touch("pointerUp", 1, 150);

  touch("pointerDown", 1, 70);
  touch("pointerMove", 1, 40);
  touch("pointerUp", 1, 40);
  fireEvent.click(page, { detail: 1 });
  expect(page.scrollLeft).toBe(80);
  expect(chat.scrollTop).toBe(0);
  expect(activate).not.toHaveBeenCalled();
});

it("uses the pending canvas size and clamped offsets for batched pinch moves", () => {
  const { page, canvas, touch } = mount(400);
  touch("pointerDown", 1, 150);
  touch("pointerDown", 2, 250);
  act(() => {
    touch("pointerMove", 2, 260);
    // This intermediate 330 px canvas is still centered. Scroll left must
    // stay at zero and the remaining 35 px margin must be used just once.
    touch("pointerMove", 2, 350);
    expect(canvas.dataset.scale).toBe("fit");
  });
  expect(canvas.dataset.scale).toBe("1");
  expect(page.scrollLeft).toBeCloseTo(((205 - 35) * 600) / 330 - 250);
  expect(page.scrollTop).toBeCloseTo(40);
});

it("clamps an intermediate move to the far edge before the next pinch move", () => {
  const { page, touch } = mount(400);
  touch("pointerDown", 1, 280);
  touch("pointerDown", 2, 380);
  act(() => {
    touch("pointerMove", 1, 180);
    // Content under the old midpoint would be at 560 - 280 = 280, but
    // 600 px of content in a 400 px viewport can scroll only 200 px.
    touch("pointerMove", 2, 390);
  });
  expect(page.scrollLeft).toBeCloseTo((200 + 280) * 1.05 - 285);
});

it("keeps panning with the remaining finger when it moves before layout commits", () => {
  const { page, chat, canvas, touch } = mount();
  touch("pointerDown", 1, 100);
  touch("pointerDown", 2, 200);
  act(() => {
    touch("pointerMove", 2, 300);
    touch("pointerUp", 2, 300);
    touch("pointerMove", 1, 97, 38);
    expect(canvas.dataset.scale).toBe("fit");
  });
  expect(canvas.dataset.scale).toBe("1");
  expect(page.scrollLeft).toBe(103);
  expect(page.scrollTop).toBe(42);
  touch("pointerMove", 1, 80, 20);
  expect(page.scrollLeft).toBe(120);
  expect(page.scrollTop).toBe(60);
  expect(chat.scrollTop).toBe(0);
});

it("snaps a pinch near Fit, waits for a fresh swipe and routes it to Chat", () => {
  const { chat, canvas, page, touch, activate } = mount();
  touch("pointerDown", 1, 100);
  touch("pointerDown", 2, 200);
  touch("pointerMove", 2, 260);
  touch("pointerMove", 2, 204);
  expect(canvas.dataset.scale).toBe("0.52");
  touch("pointerUp", 2, 204);
  expect(canvas.dataset.scale).toBe("fit");
  touch("pointerMove", 1, 100, 10);
  touch("pointerUp", 1, 100, 10);
  expect(chat.scrollTop).toBe(0);
  touch("pointerDown", 1, 100, 90);
  touch("pointerMove", 1, 100, 20);
  expect(chat.scrollTop).toBe(70);
  touch("pointerCancel", 1, 100, 20);
  fireEvent.click(page, { detail: 1 });
  expect(activate).not.toHaveBeenCalled();
});

it("keeps zoom and offsets through interaction and releases gestures on deactivation", () => {
  const { page, canvas, captures, touch, activate, update, unmount } = mount();
  fireEvent.keyDown(page, { key: "+" });
  expect(canvas.dataset.scale).toBe("0.75");
  fireEvent.keyDown(page, { key: "ArrowRight" });
  expect(page.scrollLeft).toBe(115);
  fireEvent.keyDown(page, { key: "Enter" });
  expect(activate).toHaveBeenCalledOnce();
  touch("pointerDown", 1, 50);
  expect(captures.size).toBe(1);
  update({ active: true });
  expect(captures.size).toBe(0);
  expect(fireEvent.wheel(page, { ctrlKey: true, deltaY: -100 })).toBe(true);
  touch("pointerDown", 1, 100);
  touch("pointerDown", 2, 200);
  touch("pointerMove", 2, 300);
  update({ active: false });
  expect(canvas.dataset.scale).toBe("0.75");
  expect(page.scrollLeft).toBe(115);
  expect(page.scrollTop).toBe(50);
  touch("pointerDown", 1, 40);
  update({ visible: false });
  expect(captures.size).toBe(0);
  update({ ready: false });
  expect(canvas.dataset.scale).toBe("fit");
  expect(page.scrollLeft).toBe(0);
  expect(page.scrollTop).toBe(0);
  update({ ready: true });
  touch("pointerDown", 1, 40);
  unmount();
  expect(captures.size).toBe(0);
});

it("reserves only modified wheel input and keeps zoom bounded by Fit and 400%", () => {
  const { chat, page, canvas, inspect } = mount();
  const scrollChat = vi.fn();
  chat.addEventListener("wheel", scrollChat);
  expect(fireEvent.wheel(page, { deltaY: -50 })).toBe(true);
  expect(scrollChat).toHaveBeenCalledOnce();
  fireEvent.keyDown(page, { key: "-" });
  expect(fireEvent.wheel(page, { ctrlKey: true, deltaY: 100 })).toBe(false);
  expect(inspect).not.toHaveBeenCalled();
  expect(fireEvent.wheel(page, { ctrlKey: true, deltaY: -50 })).toBe(false);
  expect(Number(canvas.dataset.scale)).toBeGreaterThan(0.5);
  expect(fireEvent.wheel(page, { metaKey: true, deltaY: 1000 })).toBe(false);
  expect(canvas.dataset.scale).toBe("fit");
  for (let i = 0; i < 16; i++) fireEvent.keyDown(page, { key: "+" });
  expect(canvas.dataset.scale).toBe("4");
  inspect.mockClear();
  fireEvent.keyDown(page, { key: "+" });
  expect(fireEvent.wheel(page, { metaKey: true, deltaY: -100 })).toBe(false);
  expect(inspect).not.toHaveBeenCalled();
  expect(scrollChat).toHaveBeenCalledOnce();
  fireEvent.keyDown(page, { key: "0" });
  expect(canvas.dataset.scale).toBe("fit");
});
