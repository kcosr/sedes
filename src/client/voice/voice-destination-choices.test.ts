import { describe, expect, it } from "vitest";
import { normalizedApplicationThreadSummary } from "../../../tests/support/normalized-thread-snapshot.js";
import { voiceDestinationChoices } from "./voice-destination-choices.js";

const thread = (id: string, hour: number) => normalizedApplicationThreadSummary({
  id, title: { text: id }, workspaceId: "local", lastActivityAt: new Date(Date.UTC(2026, 0, 1, hour)).toISOString(),
});
const saved = { ...thread("inbox", 0), workspaceId: "personal", inventoryState: "parked" as const };
const viewed = thread("android", 1);
const a = thread("a", 4), b = thread("b", 4), old = thread("old", 2);
const inventory = [old, b, viewed, a, saved];
const locations = new Map([
  ["local", { project: "Sedes", environment: "Workstation" }],
  ["personal", { project: "Notes", environment: "Phone" }],
]);
const query = { search: "", defaultThreadId: saved.id, viewedThreadId: viewed.id, locations };

describe("voice destination choices", () => {
  it("pins the saved and viewed threads, then orders live inventory by last activity and ID", () => {
    const choices = voiceDestinationChoices(inventory, query);
    expect(choices.map(({ thread: { id }, isDefault, isViewed }) => [id, isDefault, isViewed])).toEqual([
      ["inbox", true, false], ["android", false, true], ["a", false, false], ["b", false, false], ["old", false, false],
    ]);
    const updated = inventory.map(row => row.id === old.id ? thread(old.id, 9) : row);
    expect(voiceDestinationChoices(updated, query).map(row => row.thread.id)).toEqual(["inbox", "android", "old", "a", "b"]);
  });
  it("shows a shared default and viewed destination once, including when a search matches its environment", () => {
    expect(voiceDestinationChoices(inventory, { ...query, search: " PhOne ", viewedThreadId: saved.id }))
      .toEqual([{ thread: saved, isDefault: true, isViewed: true }]);
  });
  it("hides unmatched shortcuts and finds titles, projects and backends from Home", () => {
    const choose = (search: string) => voiceDestinationChoices(inventory, { ...query, search, viewedThreadId: null });
    expect(choose("Notes").map(row => row.thread.id)).toEqual(["inbox"]);
    expect(choose("android")).toEqual([{ thread: viewed, isDefault: false, isViewed: false }]);
    expect(choose("Pi")).toHaveLength(inventory.length);
    expect(choose("missing")).toEqual([]);
  });
  it("omits unavailable, snoozed and archived candidates even when they are shortcuts", () => {
    expect(voiceDestinationChoices([
      { ...saved, available: false }, { ...viewed, inventoryState: "snoozed" }, { ...old, inventoryState: "archived" }, a,
    ], query)).toEqual([{ thread: a, isDefault: false, isViewed: false }]);
  });

  it("finds a thread by its workspace path as well as the project name shown in its row", () => {
    const catalog = {
      projects: [], environments: [], executionTargets: [],
      workspaces: [{ id: "personal", environmentId: "phone", projectId: "notes", label: { text: "Inbox" },
        displayPath: { text: "/work/personal/inbox" }, available: true as const }],
    };
    for (const search of ["/WORK/PERSONAL", "Notes"]) {
      expect(voiceDestinationChoices(inventory, { ...query, catalog, search }).map(row => row.thread.id)).toEqual(["inbox"]);
    }
  });
});
