import { describe, expect, it, vi } from "vitest";
import type { TextHighlightSettings } from "../../shared/protocol/text-highlights.js";
import { TextHighlightStore } from "./TextHighlightStore.js";

const current = { enabled: true, revision: 2, rules: [] };
const request = { enabled: false, expectedRevision: 2, rules: [] };
const saved = { enabled: false, revision: 3, rules: [] };

function pendingSettings() {
  let resolve!: (value: TextHighlightSettings) => void;
  const promise = new Promise<TextHighlightSettings>(done => { resolve = done; });
  return { promise, resolve };
}

describe("TextHighlightStore", () => {
  it("keeps the same library for a repeated revision and ignores resolved old requests", async () => {
    const pending = pendingSettings();
    const readTextHighlights = vi.fn().mockResolvedValueOnce(current)
      .mockResolvedValueOnce({ ...current }).mockReturnValueOnce(pending.promise);
    const store = new TextHighlightStore({ readTextHighlights, updateTextHighlights: async () => saved });
    const changed = vi.fn();
    store.subscribe(changed);
    await store.refresh();
    await store.refresh();
    expect(changed).toHaveBeenCalledOnce();
    const loading = store.refresh();
    await store.save(request);
    pending.resolve(current);
    await loading;
    expect(store.getSnapshot().settings).toBe(saved);
  });

  it("keeps a newer remote change that arrived during a save", async () => {
    const pending = pendingSettings();
    const remote = { ...current, revision: 4 };
    const store = new TextHighlightStore({
      readTextHighlights: async () => remote, updateTextHighlights: () => pending.promise,
    });
    const saving = store.save(request);
    await store.refresh();
    expect(store.getSnapshot().saving).toBe(true);
    pending.resolve(saved);
    await saving;
    expect(store.getSnapshot()).toEqual({ settings: remote, saving: false });
  });

  it("reloads after conflict and keeps confirmed rules through a failed read", async () => {
    const conflict = new Error("Conflict");
    const readTextHighlights = vi.fn().mockResolvedValueOnce(current).mockResolvedValueOnce(saved)
      .mockRejectedValueOnce(new Error("Offline")).mockResolvedValueOnce({ ...saved });
    const store = new TextHighlightStore({ readTextHighlights, updateTextHighlights: async () => { throw conflict; } });
    await store.refresh();
    await expect(store.save(request)).rejects.toBe(conflict);
    expect(store.getSnapshot()).toEqual({ settings: saved, saving: false });
    await store.refresh();
    expect(store.getSnapshot().settings).toBe(saved);
    expect(store.getSnapshot().error).toBeTruthy();
    await store.refresh();
    expect(store.getSnapshot().settings).toBe(saved);
    expect(store.getSnapshot().error).toBeUndefined();
  });

  it("coalesces overlapping hints and publishes only the follow-up read", async () => {
    const read = pendingSettings();
    const readTextHighlights = vi.fn().mockReturnValueOnce(read.promise).mockResolvedValueOnce(saved);
    const store = new TextHighlightStore({ readTextHighlights, updateTextHighlights: vi.fn() });
    const changed = vi.fn();
    store.subscribe(changed);
    const first = store.refresh();
    const second = store.refresh();
    const third = store.refresh();
    expect(readTextHighlights).toHaveBeenCalledOnce();
    read.resolve(current);
    await Promise.all([first, second, third]);
    expect(readTextHighlights).toHaveBeenCalledTimes(2);
    expect(changed).toHaveBeenCalledOnce();
    expect(store.getSnapshot().settings).toBe(saved);
  });

  it("replaces stuck reads on reconnect and releases failed saves before recovery completes", async () => {
    const stalled = pendingSettings();
    const recovery = pendingSettings();
    const readTextHighlights = vi.fn().mockReturnValueOnce(stalled.promise)
      .mockResolvedValueOnce(current).mockReturnValueOnce(recovery.promise);
    const store = new TextHighlightStore({
      readTextHighlights, updateTextHighlights: async () => { throw new Error("offline"); },
    });
    const first = store.refresh();
    await store.refresh({ replace: true });
    expect(readTextHighlights.mock.calls[0]![0].aborted).toBe(true);
    expect(store.getSnapshot().settings).toBe(current);
    await expect(store.save(request)).rejects.toThrow("offline");
    expect(store.getSnapshot().saving).toBe(false);
    expect(readTextHighlights).toHaveBeenCalledTimes(3);
    stalled.resolve({ ...current, revision: 10 });
    await first;
    expect(store.getSnapshot().settings).toBe(current);
    recovery.resolve(saved);
    await recovery.promise;
    expect(store.getSnapshot().settings).toBe(saved);
  });

  it("cancels pending reads and prevents late results after a connection switch", async () => {
    const read = pendingSettings();
    const readTextHighlights = vi.fn((_signal?: AbortSignal) => read.promise);
    const store = new TextHighlightStore({ readTextHighlights, updateTextHighlights: vi.fn() });
    const first = store.refresh();
    store.dispose();
    expect(readTextHighlights.mock.calls[0]![0]?.aborted).toBe(true);
    read.resolve(current);
    await first;
    expect(store.getSnapshot().settings).toBeUndefined();
  });
});
