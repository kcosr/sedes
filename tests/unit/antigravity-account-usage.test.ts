import { describe, expect, it } from "vitest";
import { antigravityAccountUsageModelKeys, projectAntigravityQuota } from "../../src/server/backends/antigravity/account-usage-projection.js";
import { supportsAntigravityQuota } from "../../src/server/backends/antigravity/host/account-usage-probe.js";

const reset = "2026-12-08T12:39:27Z";
const epoch = "1970-01-01T00:00:00Z";
function row(id: string, window: string, remaining_fraction: number, reset_time = reset) {
  return { id, window, remaining_fraction, reset_time };
}
const gemini = [row("gemini-weekly", "weekly", .74), row("gemini-5h", "5h", .88)];
const thirdParty = [row("3p-weekly", "weekly", 1, epoch), row("3p-5h", "5h", 1, epoch)];
const report = (a = gemini, b = thirdParty) => ({ num_turns: 0, status: "SUCCESS",
  command: { name: "usage", data: { groups: [{ buckets: a }, { buckets: b }] } } });

describe("Antigravity profile quota", () => {
  it("projects complete family windows in limiting order and omits unset reset times", () => {
    const observed = projectAntigravityQuota(report(), 10)!;
    expect(observed.windows.map(w => [w.scope, w.remainingPercent, w.durationMinutes, w.resetsAt])).toEqual([
      [{ kind: "model", key: "antigravity:gemini", label: "Gemini" }, 74, 10_080, Date.parse(reset)],
      [{ kind: "model", key: "antigravity:gemini", label: "Gemini" }, 88, 300, Date.parse(reset)],
      [{ kind: "model", key: "antigravity:third-party", label: "Claude and GPT" }, 100, 10_080, null],
      [{ kind: "model", key: "antigravity:third-party", label: "Claude and GPT" }, 100, 300, null],
    ]);
    expect(projectAntigravityQuota(report([gemini[0]!, row("gemini-5h", "5h", 0)]), 10)?.windows[0]?.remainingPercent).toBe(0);
  });
  it("rejects missing, duplicate or malformed periods independently for each family", () => {
    for (const rows of [[gemini[0]!], [...gemini, gemini[0]!], [gemini[0]!, row("gemini-5h", "weekly", .5)],
      [gemini[0]!, row("gemini-5h", "5h", 1.01)], [gemini[0]!, row("gemini-5h", "5h", .5, "invalid")]]) {
      expect(projectAntigravityQuota(report(rows), 10)?.windows.map(window => window.remainingPercent)).toEqual([100, 100]);
    }
    expect(projectAntigravityQuota(report([], []), 10)).toBeNull();
    expect(() => projectAntigravityQuota({ ...report(), num_turns: 1 }, 10)).toThrow();
    expect(() => projectAntigravityQuota({ ...report(), conversation_id: "a-session" }, 10)).toThrow();
  });
  it("matches direct ACP model slugs and leaves ambiguous or unknown models unassigned", () => {
    for (const id of ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-3.8-flash"]) expect(antigravityAccountUsageModelKeys(id)).toEqual(["antigravity:gemini"]);
    for (const id of ["claude-sonnet-5-5", "claude-opus-5-5-high", "gpt-oss-120b", "gpt-5.4"]) {
      expect(antigravityAccountUsageModelKeys(id)).toEqual(["antigravity:third-party"]);
    }
    for (const id of ["gemini-pro-orchestrator-neon", "gemini-pro-orchestrator", "gemini-pro-orchestrator-argon", "gemini-4-orchestrator", "custom-gpt-5", "Claude Opus", null]) {
      expect(antigravityAccountUsageModelKeys(id)).toBeUndefined();
    }
    expect(antigravityAccountUsageModelKeys("gemini-4-neon", "Orchestrator (Neon)")).toBeUndefined();
    expect(supportsAntigravityQuota("1.5.14")).toBe(false);
    expect(supportsAntigravityQuota("1.5.15")).toBe(true);
    expect(supportsAntigravityQuota("1.5.22")).toBe(true);
    expect(supportsAntigravityQuota("1.5.23")).toBe(false);
  });
});
