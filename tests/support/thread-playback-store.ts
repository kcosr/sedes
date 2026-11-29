import { ThreadPlaybackStore } from "../../src/client/stores/ThreadPlaybackStore.js";
import type { ThreadPlaybackOverride } from "../../src/shared/protocol/thread-playback.js";

export function testThreadPlaybackStore() {
  let revision = 0;
  const overrides: Record<string, ThreadPlaybackOverride> = {};
  const read = async () => ({ revision, overrides: { ...overrides } });
  function check(expected: number) {
    if (revision !== expected) throw new Error("Thread playback changed.");
    revision++;
  }
  return new ThreadPlaybackStore({
    readThreadPlaybackOverrides: read,
    async setThreadPlaybackOverride(id, override, expected) {
      check(expected);
      if (override) overrides[id] = override;
      else delete overrides[id];
      return read();
    },
    async resetThreadPlaybackOverrides(expected) {
      check(expected);
      for (const id of Object.keys(overrides)) delete overrides[id];
      return read();
    },
  });
}
