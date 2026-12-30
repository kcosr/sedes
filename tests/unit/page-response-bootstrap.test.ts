// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "parse5";
import { capturePageDocument, renderPageDocument } from "../../src/server/pages/html-policy.js";
import { PAGE_RESPONSE_MAX_BYTES } from "../../src/shared/protocol/pages.js";

const channel = "1234567890123456";
const requestId = "capture-request-0001";
const frames: HTMLIFrameElement[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const frame of frames.splice(0)) frame.remove();
});

function targetFrame() {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  frames.push(frame);
  const target = frame.contentWindow as Window & typeof globalThis;
  target.TextEncoder = TextEncoder;
  target.location.hash = `channel=${channel}`;
  target.name = channel;
  const messages: Array<Record<string, unknown>> = [];
  vi.spyOn(target.parent, "postMessage").mockImplementation(value => messages.push(value));
  const listeners = new Map<string, EventListener[]>();
  vi.spyOn(target, "addEventListener").mockImplementation((name, handler) => {
    listeners.set(name, [...listeners.get(name) ?? [], handler as EventListener]);
  });
  const emit = (type: string, event: object) => listeners.get(type)?.forEach(handler => handler(event as Event));
  return { target, messages, emit };
}

function bootstrap(kind: "page" | "file" = "page", h = targetFrame()) {
  const wrapper = new DOMParser().parseFromString(
    renderPageDocument(capturePageDocument(parse("<p>Arbitrary controls</p>")), kind), "text/html",
  );
  const html = JSON.parse(wrapper.querySelector("#sedes-page-document")!.textContent!) as string;
  h.target.document.documentElement.innerHTML = html;
  h.target.eval(h.target.document.querySelector("script")!.textContent!);
  const api = (h.target as typeof h.target & { sedes: { onSubmit: (producer: unknown) => void } }).sedes;
  const request = (data: Record<string, unknown> = {}, options: object = {}) => h.emit("message", {
    source: h.target.parent, isTrusted: true,
    data: { type: "sedes:page-submit-request", channel, requestId, ...data }, ...options,
  });
  return { ...h, api, request };
}

function wrapper(withHostChannel = true, kind: "page" | "file" = "page") {
  const h = targetFrame();
  if (!withHostChannel) h.target.location.hash = "";
  h.target.document.documentElement.innerHTML = renderPageDocument(capturePageDocument(parse("<p>Page</p>")), kind);
  const frameListeners = new Map<string, EventListener>();
  vi.spyOn(h.target.HTMLIFrameElement.prototype, "addEventListener").mockImplementation((name, handler) => {
    frameListeners.set(name, handler as EventListener);
  });
  h.target.eval(h.target.document.querySelectorAll("script")[1]!.textContent!);
  const child = h.target.document.querySelector("iframe")!;
  const childPost = vi.spyOn(child.contentWindow!, "postMessage").mockImplementation(() => {});
  const fromChild = (data: Record<string, unknown>, source: unknown = child.contentWindow) =>
    h.emit("message", { source, data: { channel, ...data } });
  const fromHost = (data: Record<string, unknown> = {}, source: unknown = h.target.parent) =>
    h.emit("message", { source, data: { type: "sedes:page-submit-request", channel, requestId, ...data } });
  const load = () => frameListeners.get("load")?.(new Event("load"));
  return { ...h, child, childPost, fromChild, fromHost, load };
}

function escapeBootstrap(kind: "page" | "file") {
  const h = targetFrame();
  const port1 = { postMessage: vi.fn(), close: vi.fn() }, port2 = {};
  const pending: (() => void)[] = [];
  Object.defineProperty(h.target, "MessageChannel", { value: class { port1 = port1; port2 = port2; } });
  Object.defineProperty(h.target, "setTimeout", { value: (run: () => void) => pending.push(run) });
  const focused = vi.spyOn(h.target.document, "hasFocus").mockReturnValue(true);
  bootstrap(kind, h);
  expect(h.target.parent.postMessage).toHaveBeenCalledExactlyOnceWith({ type: "sedes:page-escape-port", channel }, "*", [port2]);
  const press = (init: KeyboardEventInit = {}) => {
    const event = new h.target.KeyboardEvent("keydown", { key: "Escape", cancelable: true, ...init });
    // jsdom creates only synthetic events. Keep the actual native getters and simulate the browser's trust bit.
    h.emit("keydown", new Proxy(event, { get: (target, name) => name === "isTrusted" || Reflect.get(target, name) }));
    return event;
  };
  return { ...h, port1, press, focused, flush: () => pending.splice(0).forEach(run => run()) };
}

describe("sandbox Escape relay", () => {
  it.each(["page", "file"] as const)("sends one private signal only for trusted plain Escape in a focused %s", kind => {
    const h = escapeBootstrap(kind);
    h.emit("keydown", new h.target.KeyboardEvent("keydown", { key: "Escape" }));
    for (const init of [
      { key: "Enter" }, { isComposing: true }, { keyCode: 229 }, { repeat: true },
      { ctrlKey: true }, { altKey: true }, { shiftKey: true }, { metaKey: true },
    ]) h.press(init);
    h.press().preventDefault();
    h.flush();
    h.press();
    h.focused.mockReturnValue(false);
    h.flush();
    expect(h.port1.postMessage).not.toHaveBeenCalled();
    h.focused.mockReturnValue(true);
    h.press();
    h.flush();
    expect(h.port1.postMessage).toHaveBeenCalledExactlyOnceWith(null);
    h.press();
    h.emit("pagehide", {});
    h.flush();
    expect(h.port1.close).toHaveBeenCalledOnce();
    expect(h.port1.postMessage).toHaveBeenCalledOnce();
  });

  it("lets dialogs, menus and search controls consume Escape even when they close before the next task", () => {
    const h = escapeBootstrap("file");
    const body = h.target.document.body;
    body.innerHTML = '<dialog open></dialog>';
    h.press();
    body.innerHTML = '<button aria-haspopup="menu" aria-expanded="true">Menu</button>';
    h.press();
    body.innerHTML = '<input type="search" value="search">';
    const field = body.querySelector("input")!;
    field.focus();
    h.press();
    field.value = "";
    h.flush();
    expect(h.port1.postMessage).not.toHaveBeenCalled();
    h.press();
    h.flush();
    expect(h.port1.postMessage).toHaveBeenCalledExactlyOnceWith(null);
  });

  it("accepts plain Escape on the focused wrapper before entering the document", () => {
    const h = wrapper();
    const focused = vi.spyOn(h.target.document, "hasFocus").mockReturnValue(true);
    const press = (overrides = {}) => h.emit("keydown", { key: "Escape", isTrusted: true, ...overrides });
    press();
    h.load();
    for (const flag of [
      "defaultPrevented", "isComposing", "repeat", "altKey", "ctrlKey", "shiftKey", "metaKey",
    ]) press({ [flag]: true });
    press({ keyCode: 229 });
    press({ isTrusted: false });
    press({ key: "Enter" });
    focused.mockReturnValue(false);
    press();
    expect(h.messages).toEqual([{ type: "sedes:page-wrapper-ready", channel }]);
    focused.mockReturnValue(true);
    press();
    h.emit("pagehide", {});
    press();
    expect(h.messages.slice(1)).toEqual([{ type: "sedes:page-escape", channel }]);
  });

  it.each(["page", "file"] as const)("accepts only the first %s child port while the live frame has focus", kind => {
    const h = wrapper(true, kind);
    const port = { onmessage: undefined as ((event: { data: unknown }) => void) | undefined, close: vi.fn() };
    const other = { ...port };
    const bind = (ports: unknown[], options = {}) => h.emit("message", {
      source: h.child.contentWindow, data: { type: "sedes:page-escape-port", channel }, isTrusted: true, ports, ...options,
    });
    bind([other], { source: h.target.parent });
    bind([other], { isTrusted: false });
    bind([other], { data: { type: "sedes:page-escape-port", channel: "wrong" } });
    bind([port]);
    bind([other]);
    expect(other.onmessage).toBeUndefined();
    const signal = port.onmessage!;
    h.load();
    signal({ data: null });
    h.child.focus();
    h.fromChild({ type: "sedes:page-escape" });
    signal({ data: "Escape" });
    expect(h.messages).toEqual([{ type: "sedes:page-wrapper-ready", channel }]);
    signal({ data: null });
    expect(h.messages.at(-1)).toEqual({ type: "sedes:page-escape", channel });
    h.load();
    expect(port.close).toHaveBeenCalledOnce();
    signal({ data: null });
    expect(h.messages.at(-1)).toEqual({ type: "sedes:page-error", channel });
  });
});

describe("page response bootstrap", () => {
  it("keeps Files sizing and navigation guards but omits Page response registration and relay", () => {
    expect(bootstrap("file").api).toBeUndefined();
    const h = wrapper(true, "file");
    h.fromChild({ type: "sedes:page-submit-ready" });
    h.fromHost();
    h.fromChild({ type: "sedes:page-submit-response", requestId, text: "ignored" });
    h.fromChild({ type: "sedes:page-size", height: 123, viewportHeight: -1 });
    h.fromChild({ type: "sedes:page-size", height: 123, viewportHeight: 640 });
    expect(h.childPost).not.toHaveBeenCalled();
    expect(h.messages).toEqual([
      { type: "sedes:page-wrapper-ready", channel },
      { type: "sedes:page-size", channel, height: 123, viewportHeight: 640 },
    ]);
    h.load();
    h.load();
    expect(h.messages.at(-1)).toEqual({ type: "sedes:page-error", channel });
  });

  it("installs a frozen registration API and evaluates only a host capture once", () => {
    const h = bootstrap(), producer = vi.fn(() => "  User selections\n");
    expect(Object.isFrozen(h.api)).toBe(true);
    expect(Object.getOwnPropertyDescriptor(h.target, "sedes")).toMatchObject({ writable: false, configurable: false });
    expect(() => h.api.onSubmit("text")).toThrow("synchronous text producer");
    h.api.onSubmit(producer);
    expect(producer).not.toHaveBeenCalled();
    expect(h.messages).toEqual([{ type: "sedes:page-submit-ready", channel }]);
    h.request({}, { source: h.target });
    h.request({ channel: "forged-channel" });
    h.request({ requestId: "bad" });
    h.request({}, { isTrusted: false });
    expect(producer).not.toHaveBeenCalled();
    h.request();
    h.request();
    expect(producer).toHaveBeenCalledOnce();
    expect(h.messages.at(-1)).toEqual({ type: "sedes:page-submit-response", channel, requestId, text: "  User selections\n" });
  });

  it("uses the current registered producer and captures text before later edits", () => {
    const h = bootstrap(), old = vi.fn(() => "Old");
    let selection = "Selected";
    h.api.onSubmit(old);
    h.api.onSubmit(() => selection);
    h.request();
    selection = "Edited later";
    expect(old).not.toHaveBeenCalled();
    expect(h.messages.at(-1)?.text).toBe("Selected");
    h.request({ requestId: "capture-request-0002" });
    expect(h.messages.at(-1)?.text).toBe("Edited later");
  });

  it.each([
    [() => " \n\t", "invalid_response"],
    [() => 42, "invalid_response"],
    [() => Promise.resolve("async"), "invalid_response"],
    [() => { throw new Error("private page error"); }, "producer_failed"],
    [() => "😀".repeat(PAGE_RESPONSE_MAX_BYTES / 4 + 1), "response_too_large"],
    [() => "a".repeat(PAGE_RESPONSE_MAX_BYTES + 1), "response_too_large"],
  ])("rejects invalid producers with bounded error codes", (producer, error) => {
    const h = bootstrap();
    h.api.onSubmit(producer);
    h.request();
    expect(h.messages.at(-1)).toEqual({ type: "sedes:page-submit-response", channel, requestId, error });
  });

  it("accepts the exact UTF-8 limit using captured intrinsics", () => {
    const h = bootstrap(), text = "😀".repeat(PAGE_RESPONSE_MAX_BYTES / 4);
    h.api.onSubmit(() => text);
    h.target.String.prototype.trim = () => { throw new Error("authored override"); };
    h.target.TextEncoder = class {} as typeof TextEncoder;
    h.request();
    expect(h.messages.at(-1)?.text).toBe(text);
  });

  it("invalidates the producer on unload", () => {
    const h = bootstrap(), producer = vi.fn(() => "Late");
    h.api.onSubmit(producer);
    h.emit("pagehide", {});
    h.request();
    h.api.onSubmit(producer);
    expect(producer).not.toHaveBeenCalled();
    expect(h.messages.at(-1)).toEqual({ type: "sedes:page-submit-unavailable", channel });
  });
});

describe("trusted page response wrapper", () => {
  it("keeps screenshot preview registration inert without a host channel", () => {
    const h = wrapper(false);
    expect(h.child.name).toBe("");
    h.fromChild({ type: "sedes:page-submit-ready", channel: "" });
    h.fromHost({ channel: "" });
    h.fromChild({ type: "sedes:page-submit-response", channel: "", requestId, text: "Preview response" });
    expect(h.childPost).not.toHaveBeenCalled();
    expect(h.messages).toEqual([]);
  });

  it("relays only the bound child's response to an outstanding host capture", () => {
    const h = wrapper();
    expect(h.child.name).toBe(channel);
    h.fromHost();
    expect(h.childPost).not.toHaveBeenCalled();
    h.fromChild({ type: "sedes:page-submit-ready" }, {});
    h.fromChild({ type: "sedes:page-submit-ready", channel: "wrong-channel" });
    expect(h.messages).toHaveLength(1);
    h.fromChild({ type: "sedes:page-submit-ready" });
    expect(h.messages.at(-1)).toEqual({ type: "sedes:page-submit-ready", channel });
    const count = h.messages.length;
    h.fromChild({ type: "sedes:page-submit-response", requestId, text: "Unsolicited" });
    h.fromHost({}, h.child.contentWindow);
    h.fromHost({ channel: "wrong-channel" });
    expect(h.messages).toHaveLength(count);
    expect(h.childPost).not.toHaveBeenCalled();
    h.fromHost();
    h.fromHost();
    expect(h.childPost).toHaveBeenCalledExactlyOnceWith({ type: "sedes:page-submit-request", channel, requestId }, "*");
    h.fromChild({ type: "sedes:page-submit-response", requestId, text: "Spoof" }, {});
    h.fromChild({ type: "sedes:page-submit-response", requestId: "wrong-request", text: "Wrong" });
    h.fromChild({ type: "sedes:page-submit-response", requestId, text: "Captured" });
    h.fromChild({ type: "sedes:page-submit-response", requestId, text: "Duplicate" });
    expect(h.messages.slice(count)).toEqual([{ type: "sedes:page-submit-response", channel, requestId, text: "Captured" }]);
  });

  it("allows a fresh capture after a timed-out request and ignores late replies", () => {
    const h = wrapper();
    h.fromChild({ type: "sedes:page-submit-ready" });
    h.fromHost();
    const nextId = "capture-request-0002";
    h.fromHost({ requestId: nextId });
    const count = h.messages.length;
    h.fromChild({ type: "sedes:page-submit-response", requestId, text: "Late" });
    expect(h.messages).toHaveLength(count);
    h.fromChild({ type: "sedes:page-submit-response", requestId: nextId, text: "Current" });
    expect(h.messages.at(-1)?.text).toBe("Current");
  });

  it.each([
    [{ text: " \n" }, "invalid_response"],
    [{ text: 123 }, "invalid_response"],
    [{ text: "😀".repeat(PAGE_RESPONSE_MAX_BYTES / 4 + 1) }, "response_too_large"],
    [{ error: "producer_failed" }, "producer_failed"],
  ])("validates child content before forwarding", (content, error) => {
    const h = wrapper();
    h.fromChild({ type: "sedes:page-submit-ready" });
    h.fromHost();
    h.fromChild({ type: "sedes:page-submit-response", requestId, ...content });
    expect(h.messages.at(-1)).toEqual({ type: "sedes:page-submit-response", channel, requestId, error });
  });

  it.each(["unload", "navigation"])("retains the frame guard and invalidates capture on %s", (reason) => {
    const h = wrapper();
    h.fromChild({ type: "sedes:page-submit-ready" });
    h.fromHost();
    const childSource = h.child.contentWindow;
    if (reason === "unload") h.fromChild({ type: "sedes:page-submit-unavailable" });
    else { h.load(); h.load(); }
    expect(h.child.isConnected).toBe(false);
    expect(h.messages.at(-1)).toEqual({ type: "sedes:page-error", channel });
    const count = h.messages.length;
    h.fromChild({ type: "sedes:page-submit-response", requestId, text: "Late" }, childSource);
    h.fromHost({ requestId: "capture-request-0002" });
    expect(h.messages).toHaveLength(count);
    expect(h.childPost).toHaveBeenCalledOnce();
  });
});
