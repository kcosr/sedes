import { describe, expect, it, vi } from "vitest";
import {
  codexThreadResumeMethod,
  codexThreadTurnsListMethod,
} from "../../src/server/backends/codex/codex-c1-protocol.js";
import {
  codexThreadStartMethod,
  decodeCodexC2Notification,
} from "../../src/server/backends/codex/codex-c2-protocol.js";
import { CodexSharedClientFacade } from "../../src/server/backends/codex/codex-client-facade.js";
import { CodexRuntimeSessions } from "../../src/server/backends/codex/runtime/codex-runtime-sessions.js";

const turn = {
  id: "turn-1", clientTurnId: null, rootTurnId: "turn-1", status: "completed", error: null,
  startedAt: 1, completedAt: 2, durationMs: 1_000, items: [], itemsView: "notLoaded",
};
const page = { data: [turn], nextCursor: null, backwardsCursor: "turn-head" };
const thread = {
  id: "thread-1", sessionId: "session-1", extra: {}, forkedFromId: null,
  parentThreadId: null, attachedToThreadId: null, preview: "Preview", ephemeral: false,
  section: null, sectionEnteredAt: null, projectId: null, historyMode: "paginated",
  modelProvider: "openai", model: null, reasoningEffort: null, createdAt: 1, updatedAt: 2,
  recencyAt: 2, status: { type: "idle" }, path: "/native/rollout.jsonl", cwd: "/workspace",
  cliVersion: "0.179.0", source: "appServer", canAcceptDirectInput: true, threadSource: null,
  agentNickname: null, agentRole: null, gitInfo: null, name: "Fixture", turns: [],
};
const resume = {
  thread, model: "gpt-5.6", modelProvider: "openai", serviceTier: "default",
  cwd: thread.cwd, runtimeWorkspaceRoots: [thread.cwd], instructionSources: [],
  approvalPolicy: "never", approvalsReviewer: "user", sandbox: { type: "readOnly", networkAccess: false },
  activePermissionProfile: null, reasoningEffort: "low", multiAgentMode: "explicitRequestOnly",
  initialTurnsPage: page, turnsBackwardsCursor: "turn-head", itemsBackwardsCursor: "item-head",
};

function withMetadata(...records: unknown[]) {
  const metadata = {
    data: records.map((record, firstSeenOrdinal) => ({
      turnId: turn.id, sourceItemId: "item-1", firstSeenOrdinal, record,
    })),
    nextCursor: null,
  };
  return { ...page, itemsRevision: "revision-1", data: [{ ...turn, metadata }] };
}

const toolCall = {
  type: "mcpToolCall", server: "example", tool: "list", pluginId: "plugin-1",
  appContext: { connectorId: "app-1", linkId: "link-1" }, resourceUri: "ui://example",
  requiresFullItem: true, hasExplicitResourceActivities: true,
  resources: [{ id: "resource-1", url: "/file", title: "File", activities: ["read"] }],
  providers: [{ id: "provider-1", title: "Provider", delayMinutes: 2, icons: [{ src: "/icon" }] }],
};
const browserCard = {
  type: "browserTool", computerUseChrome: false, surface: {
    kind: "browserUse", history: { browser_id: "browser-1", provider: "example" },
    openTabs: [{ id: 1, title: "Private tab" }], webMcpCalls: [{ kind: "invokeTool", name: "list" }],
  },
};

describe("Codex 0.179.0 paginated history", () => {
  it.each([{}, { itemsRevision: null }, { itemsRevision: "opaque:revision" }])(
    "projects only headers and cursors from list and resume with %j",
    (revision) => {
      expect(codexThreadTurnsListMethod.decodeResult({ ...page, ...revision })).toEqual(page);
      const empty = { data: [], nextCursor: null, backwardsCursor: null };
      expect(codexThreadTurnsListMethod.decodeResult({ ...empty, ...revision })).toEqual(empty);
      const response = codexThreadResumeMethod.decodeResult({ ...resume, ...revision });
      expect(response.initialTurnsPage).toEqual(page);
      expect(response).not.toHaveProperty("itemsRevision");
    },
  );

  it.each(["", "x".repeat(513), 1, {}])("rejects malformed top-level revisions", (itemsRevision) => {
    expect(() => codexThreadTurnsListMethod.decodeResult({ ...page, itemsRevision })).toThrow();
    expect(() => codexThreadResumeMethod.decodeResult({ ...resume, itemsRevision })).toThrow();
  });

  it("keeps the resume initial page closed and verifies unloaded items before dropping them", () => {
    expect(() => codexThreadResumeMethod.decodeResult({
      ...resume, initialTurnsPage: { ...page, itemsRevision: "misplaced" },
    })).toThrow();
    expect(() => codexThreadTurnsListMethod.decodeResult({ ...page, unknownField: "unexpected" })).toThrow();
    const image = {
      type: "imageGeneration", id: "image-1", status: "completed", revisedPrompt: null,
      imageRef: { turnId: turn.id, itemId: "image-1", index: 0, width: 32, height: 32, sourceKey: null },
      failure: null, transparentBackground: null, generationId: null,
    };
    expect(() => codexThreadTurnsListMethod.decodeResult({
      ...page, data: [{ ...turn, items: [image] }],
    })).toThrow();
    expect(() => codexThreadTurnsListMethod.encodeParams({
      threadId: thread.id, itemsView: "notLoaded", deferImages: true,
    })).toThrow();
  });

  it("never reuses an earlier resume revision when reconstructing a retained session", async () => {
    let sequence = 0;
    const request = vi.fn(async method => {
      const responses: Record<string, unknown> = {
        "thread/read": { thread },
        "thread/turns/list": withMetadata({ type: "command" }),
        "thread/items/list": { data: [], nextCursor: null, backwardsCursor: null },
      };
      return { result: method.decodeResult(responses[method.method]), generation: 1, inboundSequence: ++sequence };
    });
    const client = new CodexSharedClientFacade({
      current: () => ({ generation: 1, request: async () => undefined as never, requestWithReceipt: request }),
      latestGeneration: () => 1, retireGeneration: async () => {},
    });
    client.updateLifecycle({ state: "ready", generation: 1 });
    const sessions = new CodexRuntimeSessions(client);
    sessions.observeResult("thread/resume", { ...resume, itemsRevision: "old-revision" }, 1);
    const receipt = await sessions.reattach(thread.id, { timeoutMilliseconds: 1_000 });
    expect(receipt?.result.initialTurnsPage).toEqual(page);
    expect(receipt?.result).not.toHaveProperty("itemsRevision");
  });

  it("validates and discards all new metadata kinds without interpreting thread activity", () => {
    const data = withMetadata(
      { type: "command" }, { type: "reasoning" }, { type: "commentary" },
      { type: "fileEdits", cwd: thread.cwd, files: [{ path: "file.md", renamedTo: null, added: 2, removed: 1 }] },
      { type: "agent", activity: { type: "lifecycle", kind: "started", agentThreadId: "a", agentPath: "/root/a" } },
      { type: "agent", activity: { type: "participant", receiverIndex: 0, threadId: "a" } },
      { type: "agent", activity: {
        type: "collaboration", senderThreadId: "b", tool: "sendInput", status: "completed",
        assignmentPreview: "A task", assignmentPreviewDeferred: false,
      } },
      { type: "generatedImage", status: "failed", fileId: "file-1",
        failure: { type: "usageLimitExceeded", limitId: "images", resetsAt: 10 } },
      { type: "toolCard", card: browserCard },
      { ...toolCall, card: { type: "site", receipt: {
        deployment: { id: "site-1", mcp_connection: {} },
        schedule_suggestion: { title: "Daily", schedule: "daily" },
      } } },
    );
    expect(codexThreadTurnsListMethod.decodeResult(data)).toEqual(page);
  });

  it.each([
    { type: "page", pageId: "page-1", activity: "read", title: "Title" },
    { type: "drive", urls: ["/file"], mimeType: "text/plain" },
    { type: "siteSchedule", automation: { id: "a", title: "Title", is_enabled: true, schedule: "daily" } },
    { type: "browserTool", surface: { kind: "computerUse", app: { kind: "appId", appId: "app-1" } }, computerUseChrome: false },
    { type: "environmentReview" },
    { type: "createdTask", kind: "local", threadId: "source", clientThreadId: "client", hostId: "host" },
    { type: "automationView", automationId: "automation-1" },
    { type: "automationDelete", automationId: "a", status: "deleted",
      snapshot: { kind: "cron", name: "Example", rrule: "daily" } },
    { type: "environmentSetup", name: "Example", access: "private", networkEnabled: true, success: true,
      repositories: [], secretNames: [], networkDomains: ["example.invalid"] },
  ])("keeps $type cards private", (card) => {
    expect(codexThreadTurnsListMethod.decodeResult(withMetadata({ type: "toolCard", card }))).toEqual(page);
  });

  it("discards provider IDs including URL-based resource IDs and empty display fields", () => {
    const url = "https://example.invalid/" + "a".repeat(600);
    const data = withMetadata(
      { ...toolCall, providers: [{ id: "", title: "Provider" }], resources: [{ id: url, url, activities: ["read"] }] },
      { type: "toolCard", card: { ...browserCard, surface: {
        kind: "browserUse", backend: "chrome", extensionInstanceId: "", browserId: url,
        history: { browser_id: url, provider: "chrome" },
      } } },
      { type: "toolCard", card: { ...browserCard, surface: {
        kind: "computerUse", app: { kind: "appId", appId: "" },
      } } },
      { ...toolCall, card: { type: "page", pageId: url, activity: "read" } },
      { ...toolCall, card: { type: "site", projectId: "", receipt: {
        id: "", version_id: url, deployment: { project_id: "" },
      } } },
      { ...toolCall, card: { type: "siteSchedule", automation: {
        id: url, title: "Title", is_enabled: true, schedule: "daily",
      } } },
    );
    expect(codexThreadTurnsListMethod.decodeResult(data)).toEqual(page);
  });

  it.each([
    { type: "reasoning", ignored: true },
    { type: "fileEdits", files: [{ path: "f", added: 2 ** 54 }] },
    { type: "generatedImage", status: "completed", fileId: "x".repeat(513) },
    { type: "agent", activity: { type: "participant", threadId: "a", receiverIndex: 2 ** 54 } },
    { type: "agent", activity: { type: "participant", threadId: "x".repeat(513), receiverIndex: 0 } },
    { type: "toolCard", card: { ...browserCard, surface: { ...browserCard.surface, openTabs: [{ id: 1, extra: true }] } } },
    { type: "toolCard", card: { ...browserCard, surface: { kind: "computerUse", app: { kind: "appId", appId: 1 } } } },
    { ...toolCall, card: { type: "site", receipt: { mcp_connection: { token: "unreviewed" } } } },
    { ...toolCall, providers: [{ id: 1, title: "Provider" }] },
    { ...toolCall, resources: [{ id: "", url: "/file", activities: ["read"] }] },
    { ...toolCall, providers: [{ id: "p", title: "Provider", icons: [{ src: "example", extra: true }] }] },
    { ...toolCall, resources: Array.from({ length: 10_001 }, () => ({ id: "r", url: "/file", activities: [] })) },
  ])("rejects malformed or unbounded $type metadata", (record) => {
    expect(() => codexThreadTurnsListMethod.decodeResult(withMetadata(record))).toThrow();
  });

  it("preserves the gateway spend-limit error from live and saved turns", () => {
    const error = {
      message: "Limit reached", additionalDetails: null, codexErrorInfo: "gatewaySpendLimitExceeded",
      misalignment: null,
    };
    const params = { threadId: thread.id, turnId: turn.id, willRetry: false, error };
    expect(decodeCodexC2Notification("error", params)).toEqual(params);
    expect(codexThreadTurnsListMethod.decodeResult({
      ...page, data: [{ ...turn, status: "failed", error }],
    }).data[0]?.error).toEqual(error);
  });

  it("keeps isolated dynamic tools outside the thread start request contract", () => {
    const params = { ephemeral: true, isolatedDynamicTools: true };
    expect(() => codexThreadStartMethod.encodeParams(params)).toThrow();
  });
});
