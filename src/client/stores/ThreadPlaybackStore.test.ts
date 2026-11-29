import { describe, expect, it, vi } from "vitest";
import type { ThreadPlaybackOverrides } from "../../shared/protocol/thread-playback.js";
import { ThreadPlaybackStore } from "./ThreadPlaybackStore.js";

describe("ThreadPlaybackStore", () => {
  it("refreshes the remounted reader after a remote edit while the menu is closed", async () => {
    let finish!: (value: ThreadPlaybackOverrides) => void;
    const first = new Promise<ThreadPlaybackOverrides>(resolve => { finish = resolve; });
    const latest = { revision: 2, overrides: {} };
    const read = vi.fn().mockReturnValueOnce(first).mockResolvedValueOnce(latest);
    const store = new ThreadPlaybackStore({ readThreadPlaybackOverrides: read,
      setThreadPlaybackOverride: vi.fn(), resetThreadPlaybackOverrides: vi.fn() });
    const closeFirstMenu = store.subscribe(() => {});
    void store.refresh();
    closeFirstMenu();
    store.invalidate();
    const observed: number[] = [];
    const closeSecondMenu = store.subscribe(() => { observed.push(store.getSnapshot().data!.revision); });
    const remount = store.refresh();
    finish({ revision: 1, overrides: { a: { readAloud: "messages", announceEvents: false } } });
    await remount;
    expect(read).toHaveBeenCalledTimes(2);
    expect(observed).toEqual([2]);
    expect(store.getSnapshot().data).toEqual(latest);
    closeSecondMenu();
    store.dispose();
  });

  it("coalesces invalidations received during a read and keeps a newer saved revision", async () => {
    let finish!: (value: ThreadPlaybackOverrides) => void;
    const first = new Promise<ThreadPlaybackOverrides>(resolve => { finish = resolve; });
    const override = { readAloud: "messages", announceEvents: false } as const;
    const newer = { revision: 2, overrides: { a: override } };
    const read = vi.fn().mockReturnValueOnce(first).mockResolvedValueOnce(newer);
    const store = new ThreadPlaybackStore({ readThreadPlaybackOverrides: read,
      setThreadPlaybackOverride: vi.fn().mockResolvedValue(newer), resetThreadPlaybackOverrides: vi.fn() });
    const unsubscribe = store.subscribe(() => {});
    const pending = store.refresh();
    store.invalidate();
    store.invalidate();
    await store.set("a", override, 1);
    const observed: number[] = [];
    const observe = store.subscribe(() => { observed.push(store.getSnapshot().data!.revision); });
    finish({ revision: 1, overrides: {} });
    await pending;
    expect(read).toHaveBeenCalledTimes(2);
    expect(observed).not.toContain(1);
    expect(store.getSnapshot().data).toEqual(newer);
    observe();
    unsubscribe();
    store.invalidate();
    expect(read).toHaveBeenCalledTimes(2);
    store.dispose();
  });
});
