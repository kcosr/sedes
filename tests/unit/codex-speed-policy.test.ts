import { describe, expect, it } from "vitest";
import { codexExperimentalFeatureListMethod } from "../../src/server/backends/codex/codex-c2-protocol.js";
import type { CodexSharedClientFacade } from "../../src/server/backends/codex/codex-client-facade.js";
import { readCodexSpeedEnablement } from "../../src/server/backends/codex/codex-speed-policy.js";

const names = ["fast_mode", "ultrafast_mode", "step_model_switching"];
const threadId = "native-thread";
const catalog = [
  { name: "another_feature", stage: "stable", enabled: true, defaultEnabled: true },
  { name: "step_model_switching", stage: "underDevelopment", enabled: true, defaultEnabled: false },
  { name: "fast_mode", stage: "stable", enabled: false, defaultEnabled: true },
  { name: "ultrafast_mode", stage: "stable", enabled: true, defaultEnabled: false },
];

type List = typeof codexExperimentalFeatureListMethod;

function discovery(pages: unknown[]) {
  const requests: unknown[] = [];
  const client = {
    lifecycleSnapshot: () => ({ state: "ready", generation: 4 }),
    async requestWithReceipt(method: List, params: Parameters<List["encodeParams"]>[0]) {
      expect(method.method).toBe("experimentalFeature/list");
      requests.push(method.encodeParams(params));
      return { generation: 4, inboundSequence: requests.length, result: method.decodeResult(pages.shift()) };
    },
  } as unknown as CodexSharedClientFacade;
  return {
    requests,
    result: readCodexSpeedEnablement({ client, nativeThreadId: threadId, connectionGeneration: 4 }),
  };
}

describe("Codex Speed discovery", () => {
  it("requests just the thread's three Speed flags and reads their enabled state", async () => {
    const { result, requests } = discovery([{ data: catalog.slice(1), nextCursor: null }]);
    await expect(result).resolves.toEqual({ fastEnabled: false, ultrafastEnabled: true, stepSwitchingEnabled: true });
    expect(requests).toEqual([{ threadId, names, limit: 1_000 }]);
  });

  it("retains the filter across full catalog pages from a server that ignores it", async () => {
    const { result, requests } = discovery([
      { data: catalog.slice(0, 2), nextCursor: "more" },
      { data: catalog.slice(2), nextCursor: null },
    ]);
    await expect(result).resolves.toEqual({ fastEnabled: false, ultrafastEnabled: true, stepSwitchingEnabled: true });
    expect(requests).toEqual([{ threadId, names, limit: 1_000 }, { threadId, names, limit: 1_000, cursor: "more" }]);
  });

  it("still checks for duplicate names beyond the requested flags", async () => {
    const { result } = discovery([
      { data: catalog, nextCursor: "more" },
      { data: [catalog[0]], nextCursor: null },
    ]);
    await expect(result).rejects.toThrow("codex_feature_catalog_duplicate");
  });

  it("rejects unscoped, unfiltered, altered and compact requests", () => {
    for (const params of [
      { names }, { threadId: "", names }, { threadId }, { threadId, names: null },
      { threadId, names: names.slice(1) }, { threadId, names: [...names, "other"] },
      { threadId, names: ["other", "ultrafast_mode", "step_model_switching"] },
      { threadId, names: ["fast_mode", "fast_mode", "step_model_switching"] },
      { threadId, names, compact: true },
    ]) {
      expect(() => codexExperimentalFeatureListMethod.encodeParams(params as never))
        .toThrow("codex_app_server_client_request_params_invalid");
    }
  });

  it("rejects unsolicited compact states even with ordinary data present", () => {
    for (const data of [[], catalog]) {
      expect(() => codexExperimentalFeatureListMethod.decodeResult({
        data, states: [["fast_mode", "stable", true, true]], nextCursor: null,
      })).toThrow("codex_app_server_client_request_result_invalid");
    }
  });
});
