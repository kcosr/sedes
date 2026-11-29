import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const metadata = { schemaVersion: 6, event: "turn.completed", notificationId: "test-id", title: "Done", message: "Thread", thread: { title: "Thread" } };
function run(payload: unknown) {
  return spawnSync("python3", ["scripts/notifications/sedes-notify-assistant.py", "--dry-run"], { input: JSON.stringify(payload), encoding: "utf8" });
}
describe("Assistant notification hook", () => {
  it.each([["turn.progress", "provisional"], ["turn.partial", "partial"]])("accepts %s progress and nonblocking questions with fixed speak-only delivery", (event, phase) => {
    const progress = run({ ...metadata, event, progress: { phase, itemId: "item", text: "Checking results." } });
    expect(progress.status).toBe(0);
    expect(JSON.parse(progress.stdout)).toMatchObject({ voiceMode: "speak", ttsText: expect.stringContaining("Checking results.") });
    expect(run({ ...metadata, event: "question.requested" }).status).toBe(0);
    expect(run({ ...metadata, schemaVersion: 4 }).status).toBe(1);
    expect(run({ ...metadata, event, progress: { itemId: "item", text: "No phase" } }).status).toBe(1);
    expect(run({ ...metadata, event, progress: { phase: phase === "partial" ? "provisional" : "partial", itemId: "item", text: "Wrong phase" } }).status).toBe(1);
  });
  it.each([
    ["Summary ready", "Two issues were fixed."],
    ["Reply ready", "Here is the original reply."],
  ])("speaks the selected reading with its supplied title %s", (title, summaryText) => {
    const result = run({ ...metadata, event: "turn.summary_published", title, summaryText });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ title: "Sedes: " + title, ttsText: title + ". Thread. " + summaryText });
    expect(run({ ...metadata, schemaVersion: 5 }).status).toBe(1);
  });
  it("gives a summary event with a blank title a spoken label", () => {
    const result = run({ ...metadata, event: "turn.summary_published", title: "  ", summaryText: "Done." });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ title: "Sedes: Reply ready", ttsText: "Reply ready. Thread. Done." });
  });
  it("speaks selected sections in provisional, partial, unclassified, final order regardless of key order", () => {
    const result = run({ ...metadata, assistantResult: {
      final: { text: "Final answer." },
      unclassified: { text: "Unclassified response." },
      partial: { text: "A substantive finding." },
      provisional: { text: "Progress update." },
    } });
    expect(result.status).toBe(0);
    const base = JSON.parse(run(metadata).stdout).ttsText;
    expect(JSON.parse(result.stdout).ttsText).toBe(base + " Progress update. A substantive finding. Unclassified response. Final answer.");
  });
  it.each([
    [{ partial: { text: "Partial only." } }, "Partial only."],
    [{ final: { text: "Final only." } }, "Final only."],
    [{ provisional: { text: "Progress." }, final: { text: "Done." } }, "Progress. Done."],
    [{ unclassified: { text: "Grok response." } }, "Grok response."],
  ])("speaks only supplied sections %j", (assistantResult, expected) => {
    const result = run({ ...metadata, assistantResult });
    expect(result.status).toBe(0);
    const base = JSON.parse(run(metadata).stdout).ttsText;
    expect(JSON.parse(result.stdout).ttsText).toBe(base + " " + expected);
  });
  it.each([{}, { final: null }, { provisional: null, unclassified: { text: "" }, final: { text: "   " } }])("uses metadata speech when selected sections have no text %j", (assistantResult) => {
    const result = run({ ...metadata, assistantResult });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).ttsText).toBe(JSON.parse(run(metadata).stdout).ttsText);
  });
  it("accepts truncation metadata and preserves final text", () => {
    const result = run({ ...metadata, assistantResult: { provisional: null, final: { text: "Shortened…", truncation: { truncated: true, retainedBytes: 12, reason: "byte_limit" } }, unclassified: null } });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).ttsText).toContain("Shortened…");
  });
  it("rejects the obsolete version and obsolete response shape", () => {
    expect(run({ ...metadata, schemaVersion: 1 }).status).toBe(1);
    expect(run({ ...metadata, schemaVersion: 2 }).status).toBe(1);
    expect(run({ ...metadata, assistantResult: { text: "Old aggregate" } }).status).toBe(1);
  });
});
