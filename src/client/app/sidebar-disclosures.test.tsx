// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sidebarShelfDisclosureKey, useSidebarDisclosure, useSidebarDisclosures } from "./sidebar-disclosures.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("sidebar disclosure storage", () => {
  it.each(["shelves", "flat:time", "flat:state", "flat:none", "flat:project"])(
    "migrates Parked disclosure state in %s",
    (category) => {
      const key = `sedes-sidebar-disclosures@1:${category}`;
      localStorage.setItem(key, JSON.stringify({ settled: false, snoozed: true }));
      const hook = renderHook(() => useSidebarDisclosures(category));
      expect(hook.result.current[0]).toEqual({ parked: false, snoozed: true });
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ parked: false, snoozed: true });
    },
  );

  it("restores the new Settled disclosure independently of the original Parked setting", () => {
    const key = "sedes-sidebar-disclosures@1:shelves";
    localStorage.setItem(key, JSON.stringify({ settled: false }));
    const hook = renderHook(() => useSidebarDisclosure("shelves", sidebarShelfDisclosureKey("settled"), false));
    act(() => hook.result.current[1](true));
    hook.unmount();
    const restored = renderHook(() => useSidebarDisclosures("shelves"));
    expect(restored.result.current[0]).toEqual({ parked: false, "recently-settled": true });
  });

  it("restores explicit choices and isolates categories and entity IDs", () => {
    const first = renderHook(() => useSidebarDisclosure("projects", "one", true));
    act(() => first.result.current[1](false));
    first.unmount();
    const restored = renderHook(() => useSidebarDisclosure("projects", "one", true));
    expect(restored.result.current[0]).toBe(false);
    expect(renderHook(() => useSidebarDisclosure("projects", "two", true)).result.current[0]).toBe(true);
    expect(renderHook(() => useSidebarDisclosure("stacks", "one", true)).result.current[0]).toBe(true);
  });

  it("merges disclosures across mounted consumers and receives storage changes", () => {
    const first = renderHook(() => useSidebarDisclosure("projects", "one", true));
    const second = renderHook(() => useSidebarDisclosure("projects", "two", true));
    act(() => first.result.current[1](false));
    act(() => second.result.current[1](false));
    expect(JSON.parse(localStorage.getItem("sedes-sidebar-disclosures@1:projects")!)).toEqual({ one: false, two: false });
    act(() => {
      localStorage.clear();
      window.dispatchEvent(new StorageEvent("storage", { key: null }));
    });
    expect(first.result.current[0]).toBe(true);
    expect(second.result.current[0]).toBe(true);
  });

  it("ignores invalid stored values and remains usable if writes are unavailable", () => {
    localStorage.setItem("sedes-sidebar-disclosures@1:projects", '{"one":false,"two":"false"}');
    const hook = renderHook(() => useSidebarDisclosures("projects"));
    expect(hook.result.current[0]).toEqual({ one: false });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("storage blocked"); });
    act(() => hook.result.current[1]({ one: true }));
    expect(hook.result.current[0]).toEqual({ one: true });
  });
});
