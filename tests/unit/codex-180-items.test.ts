import { describe, expect, it } from "vitest";
import {
  codexThreadItemsListMethod,
  codexThreadReadMethod,
} from "../../src/server/backends/codex/codex-c1-protocol.js";
import { codexTurnStartMethod, decodeCodexC2Notification } from "../../src/server/backends/codex/codex-c2-protocol.js";
import { projectCodexHistory } from "../../src/server/backends/codex/codex-history-projector.js";

const threadId = "thread-1";
const turnId = "turn-1";
const answer = {
  type: "agentMessage", id: "answer", text: "Authored answer", phase: "final_answer",
  moderation: null, memoryCitation: null, delivery: null, questions: null,
};
const output = {
  type: "functionCallOutput", id: "output", name: "tool", namespace: null, output: "private result",
};
const location = { environmentId: "private-machine", workspaceRoots: ["/private/repo"] };
const turn = {
  id: turnId, clientTurnId: null, rootTurnId: null, itemsView: "full", status: "completed",
  error: null, startedAt: 1, completedAt: 2, durationMs: 1_000,
};

function itemPage(item: unknown) {
  return codexThreadItemsListMethod.decodeResult({
    data: [{ turnId, item, startedAtMs: 1, completedAtMs: 2 }],
    nextCursor: null, backwardsCursor: null,
  });
}

function snapshot(items: unknown[]) {
  const { thread } = codexThreadReadMethod.decodeResult({ thread: {
    id: threadId, sessionId: "session-1", extra: {}, forkedFromId: null, parentThreadId: null,
    attachedToThreadId: null, preview: "", ephemeral: false, section: null, sectionEnteredAt: null,
    projectId: null, historyMode: "legacy", modelProvider: "openai", model: null, reasoningEffort: null,
    createdAt: 1, updatedAt: 2, recencyAt: 2, status: { type: "idle" }, path: "/native/rollout.jsonl",
    cwd: "/workspace", cliVersion: "0.180.0", source: "appServer", canAcceptDirectInput: true,
    threadSource: null, agentNickname: null, agentRole: null, gitInfo: null, name: null,
    turns: [{ ...turn, items }],
  } });
  const scope = { tenantId: "tenant", principalId: "principal" };
  return projectCodexHistory(thread, {
    ...scope, backendInstanceId: "codex", nativeThreadId: threadId,
    toolProvenanceKey: new Uint8Array(32), correlationAncestorThreadIds: [],
  }, new Map(), {
    scope, applicationThreadId: "app-thread", verifiedPublicationKeys: new Set(),
    outputArtifacts: {
      findImage: () => undefined,
      publishImage: async () => { throw new Error("unexpected image publication"); },
    },
  }).snapshot;
}

describe("Codex 0.180.0 item metadata", () => {
  it.each([
    answer,
    { ...answer, fileEnvironment: null },
    { ...answer, fileEnvironment: location },
    { ...answer, fileEnvironment: { ...location, cwd: null, workspaceRoots: [] } },
    { ...answer, fileEnvironment: { ...location, cwd: "C:\\repo\\src", workspaceRoots: ["C:\\repo"] } },
    output,
    { ...output, kind: null },
    { ...output, isSteer: true },
    { ...output, kind: "toolResult", isSteer: false },
    { ...output, kind: "delegation" },
    { ...output, kind: "automation", isSteer: true },
  ])("accepts live and paginated %j", (item) => {
    const params = { threadId, turnId, item };
    expect(decodeCodexC2Notification("item/started", { ...params, startedAtMs: 1 }).item).toEqual(item);
    expect(decodeCodexC2Notification("item/completed", { ...params, completedAtMs: 2 }).item).toEqual(item);
    const completed = { threadId, turn: { ...turn, items: [item] } };
    expect(decodeCodexC2Notification("turn/completed", completed)).toEqual(completed);
    expect(itemPage(item).data[0]?.item).toEqual(item);
  });

  it("keeps standalone tool output receive-only", () => {
    expect(() => codexTurnStartMethod.encodeParams({
      threadId, input: [],
      toolOutput: { name: "tool", namespace: null, output: "text", kind: "automation" },
    })).toThrow();
  });

  it("projects the same authored reply with and without private file and delivery metadata", () => {
    const current = snapshot([
      { ...output, kind: "automation", isSteer: true },
      { ...answer, fileEnvironment: { ...location, cwd: "/private/repo/src" } },
    ]);
    expect(current).toEqual(snapshot([output, answer]));
    expect(Object.values(current.itemsById)).toMatchObject([{ semanticKind: "assistant_message" }]);
    expect(JSON.stringify(current)).toContain(answer.text);
  });

  it("accepts the metadata bounds without interpreting paths on this host", () => {
    const item = { ...answer, fileEnvironment: {
      environmentId: "e".repeat(512),
      cwd: "/" + "x".repeat(32_767),
      workspaceRoots: Array.from({ length: 1_000 }, (_, index) => "/root-" + index),
    } };
    expect(itemPage(item).data[0]?.item).toEqual(item);
  });

  it.each([
    { environmentId: "machine" },
    { workspaceRoots: [] },
    { ...location, environmentId: "" },
    { ...location, environmentId: "x".repeat(513) },
    { ...location, cwd: 123 },
    { ...location, cwd: "/bad\0path" },
    { ...location, cwd: "x".repeat(32_769) },
    { ...location, workspaceRoots: [null] },
    { ...location, workspaceRoots: [""] },
    { ...location, workspaceRoots: Array.from({ length: 1_001 }, () => "/repo") },
    { ...location, unexpected: true },
  ])("rejects invalid file environment %# in live notifications and paged history", (fileEnvironment) => {
    const item = { ...answer, fileEnvironment };
    expect(() => decodeCodexC2Notification("item/completed", { threadId, turnId, item, completedAtMs: 2 })).toThrow();
    expect(() => itemPage(item)).toThrow();
  });

  it.each([
    { kind: "unknown" }, { kind: 1 }, { isSteer: null }, { isSteer: "true" }, { unexpected: true },
  ])("rejects invalid output fields %j", (fields) => {
    const item = { ...output, ...fields };
    expect(() => decodeCodexC2Notification("item/started", { threadId, turnId, item, startedAtMs: 1 })).toThrow();
    expect(() => itemPage(item)).toThrow();
  });
});
