import { boundValue } from "../../../server/conversations/payload-policy.js";
// @vitest-environment jsdom

import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import type {
  AssociatedTask,
  NormalizedDraft,
  NormalizedThreadSnapshot,
} from "../../../shared/index.js";
import { composerTaskInputUtf8Bytes, MAXIMUM_THREAD_INPUT_BYTES } from "../../../shared/index.js";
import type {
  PendingComposerTransfer,
  ThreadClientState,
  ThreadClientStore,
} from "../../stores/ThreadClientStore.js";
import { DeliveryRecoveryRequiredError } from "../../stores/ThreadClientStore.js";
import { Composer } from "./Composer.js";
import { composerText, replaceComposerText, setComposerCaret } from "./composer-test-dom.js";
import { NativeVoiceStore } from "../../voice/NativeVoiceStore.js";
import { fakeVoicePlugin, recordingRecovery, voiceComposerHandoffSnapshot, voiceSnapshot, VOICE_CONNECTION } from "../../voice/native-voice-test-fixture.js";
const voiceForTests = vi.hoisted(() => ({ current: null as NativeVoiceStore | null }));
vi.mock("../../voice/VoiceProvider.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../voice/VoiceProvider.js")>(),
  useNativeVoice: () => voiceForTests.current,
}));
import { ChatViewVisibilityContext } from "./chat-view-visibility.js";
import { VoiceComposerTargetContext } from "../../voice/voice-composer-target.js";
import { CodexTuiTerminalControlContext } from "../../provider-features/codex-tui.js";
import {
  ComposerDraftCoordinator,
  ComposerDraftProvider,
  useComposerDraftStaging,
} from "../../context-excerpts/coordinator.js";
import type { ContextExcerpt } from "../../../shared/index.js";
import {
  setDiagnosticCategoryEnabled,
  setPromptsPlacement,
  setMobileComposerRefocusAfterSend,
  setRightOptionFocusesComposer,
  setShowPromptsTab,
} from "../../app/settings.js";
import type { ApplicationClientStore } from "../../stores/ApplicationClientStore.js";
import { ApiError } from "../../api/ApiClient.js";
import {
  TASK_DRAG_MIME,
  TaskDragProvider,
  useTaskDrag,
} from "../../tasks/task-drag.js";
import type { NormalizedApplicationSnapshot } from "../../../shared/index.js";
import type { NormalizedApplicationThreadSummary } from "../../../shared/index.js";
import { ThreadDragProvider, useThreadDrag } from "../../threads/thread-drag.js";
import { formatInlineThreadReferenceText, readThreadReferenceBody } from "../../../shared/thread-references.js";

import {
  clearDiagnostics,
  readDiagnostics,
  exportDiagnostics,
} from "../../app/diagnostics.js";

afterEach(() => {
  clearDiagnostics();
  cleanup();
  voiceForTests.current?.dispose();
  voiceForTests.current = null;
  localStorage.clear();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    },
  );
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
});

function openComposerOptions() {
  const options = screen.getByRole("button", { name: "Composer options" });
  if (options.getAttribute("aria-expanded") === "false") fireEvent.click(options);
  return options;
}

function getSkillTrigger() {
  openComposerOptions();
  return screen.getByRole("button", { name: "Choose skill" });
}

function holdNextDelivery(store: FakeComposerStore, updatedAt?: string) {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  store.deliver.mockImplementationOnce(async (mode, draft) => {
    await gate;
    return {
      resolvedDeliveryMode: mode,
      draft: { text: "", contextExcerpts: [], taskReferences: [], attachments: [],
        revision: draft.revision + 1, ...(updatedAt && { updatedAt }) },
    };
  });
  return release;
}

class FakeComposerStore {
  readonly threadId = "thread-1";
  state: ThreadClientState;
  readonly resumeQueue = vi.fn<ThreadClientStore["resumeQueue"]>(async () => undefined);
  readonly deliver = vi.fn(
    async (
      mode: "submit" | "steer" | "queue",
      draft: NormalizedDraft,
      operationId: string,
    ): ReturnType<ThreadClientStore["deliver"]> => ({
      ...(mode === "steer" ? this.markSteering(operationId) : {}),
      resolvedDeliveryMode: mode,
      draft: {
        text: "",
        contextExcerpts: [],
        attachments: [],
        taskReferences: [],
        revision: draft.revision + 1,
        updatedAt: "2026-07-30T15:01:00.000Z",
      },
    }),
  );
  readonly listSkills = vi.fn(async () => ({
    skills: [
      {
        id: "skill-review",
        name: { text: "review" },
        displayName: { text: "Review Changes" },
        reference: "$review",
        aliases: ["old-directory"],
        description: { text: "Review the current changes" },
      },
      {
        id: "skill-tests",
        name: { text: "tests" },
        reference: "$tests",
      },
    ],
  }));
  readonly saveDraft = vi.fn(
    async (draft: {
      text: string;
      selectedSkillId?: string;
      contextExcerpts: NormalizedDraft["contextExcerpts"];
      attachments: NormalizedDraft["attachments"];
      taskReferences: NormalizedDraft["taskReferences"];
      revision: number;
    }) => ({
      ...draft,
      revision: draft.revision + 1,
      updatedAt: "2026-07-30T15:01:00.000Z",
    }),
  );
  readonly registerDraftFlush = vi.fn(
    (_flush: () => Promise<NormalizedDraft | undefined>) => () => undefined,
  );
  readonly uploadComposerAttachment = vi.fn(
    async (id: string, file: File, _signal: AbortSignal) =>
      file.type === "image/png"
        ? {
            id,
            fileName: file.name,
            kind: "image" as const,
            mediaType: "image/png" as const,
            byteSize: file.size,
          }
        : {
            id,
            fileName: file.name,
            kind: "file" as const,
            mediaType: "application/octet-stream" as const,
            byteSize: file.size,
          },
  );
  readonly loadComposerAttachmentContent = vi.fn(
    async (_id: string, _signal?: AbortSignal) =>
      new Blob([], { type: "image/png" }),
  );
  readonly #listeners = new Set<() => void>();

  constructor(snapshot: NormalizedThreadSnapshot, draft: string) {
    this.state = {
      status: "ready",
      connection: "connected",
      authoritative: true,
      actionPending: false,
      pendingComposerTransfers: [],
      pendingServerSubmissions: [],
      pendingQueuedSteers: [],
      historyLoading: false,
      forkAttempts: {},
      questionRequests: [],
      questionRevision: 0,
    questionStatuses: {},
      questionInboxOpenRevision: 0,
      questionInboxConsumedOpenRevision: 0,
      questionInboxClosedQuestionKeys: [],
      questionStatus: "ready",
      questionDrafts: {},
      pendingQuestionIds: [],
      pendingQuestionReplies: [],
      bookmarks: [],
      bookmarkRevision: 0,
      bookmarkStatus: "ready",
      pendingBookmarkTurnIds: [],
      snapshot: {
        ...snapshot,
        draft: {
          text: draft,
          contextExcerpts: [],
          attachments: [],
          taskReferences: [],
          revision: 1,
        },
      },
      stashes: [],
    };
  }

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  updateDeliveryPreference = vi.fn(async (mode: "steer" | "queue", expectedRevision: number) => {
    const snapshot = this.state.snapshot!;
    this.replace({snapshot: {...snapshot, thread: {...snapshot.thread, deliveryPreference: {mode, revision: expectedRevision + 1}}}});
  });
  refreshDeliveryPreference = vi.fn(async () => undefined);

  getSnapshot = () => this.state;
  stageComposerTransfer = vi.fn(
    (
      operationId: string,
      mode: "submit" | "steer" | "queue",
      draft: NormalizedDraft,
      capturedPresentation: PendingComposerTransfer["capturedPresentation"] = {},
    ) => {
      const transfer: PendingComposerTransfer = {
        operationId,
        mode,
        captured: draft,
        capturedPresentation,
        startedAt: Date.now(),
        presentationSequence: this.state.pendingComposerTransfers.length + 1,
        baselineThreadRevision:
          this.state.snapshot?.thread?.threadRevision ?? 0,
        baselineOrderedTurnIds: [],
        baselineTailTurnItemIds: [],
        acceptanceEvidence: "none",
        presentation:
          mode === "submit"
            ? "transcript"
            : mode === "steer"
              ? "pending_steer"
              : "pending_queue",
        requestState: "saving",
        authorityState: "client_only",
        ...(mode === "steer" ? { steerPhase: "sending" as const } : {}),
        rollbackRequired: false,
        rollbackApplied: false,
        lateMaterializationRequiresComposerReconciliation: false,
        retainTombstoneAfterRollback: false,
      };
      this.replace({
        pendingComposerTransfers: [
          ...this.state.pendingComposerTransfers,
          transfer,
        ],
      });
    },
  );
  abandonComposerTransfer = vi.fn((operationId: string) => {
    this.replace({
      pendingComposerTransfers: this.state.pendingComposerTransfers.filter(
        (transfer) => transfer.operationId !== operationId,
      ),
    });
  });
  acknowledgeComposerTransferRollback = vi.fn((operationId: string) => {
    const transfer = this.state.pendingComposerTransfers.find(
      (candidate) => candidate.operationId === operationId,
    );
    if (transfer?.retainTombstoneAfterRollback) {
      this.updateTransfer(operationId, {
        rollbackRequired: false,
        rollbackApplied: true,
      });
    } else {
      this.abandonComposerTransfer(operationId);
    }
  });
  acknowledgeLateComposerTransferReconciliation = vi.fn(
    (operationId: string) => {
      this.abandonComposerTransfer(operationId);
    },
  );
  stash = vi.fn(async (_draft: NormalizedDraft): Promise<NormalizedDraft> => ({
    text: "",
    contextExcerpts: [],
    attachments: [],
    taskReferences: [],
    revision: 2,
  }));
  deleteStash = vi.fn(async (_stashId: string): Promise<void> => undefined);
  restoreStash = vi.fn(async (): Promise<NormalizedDraft> => ({
    text: "restored",
    contextExcerpts: [],
    attachments: [],
    taskReferences: [],
    revision: 2,
  }));
  restoreQueuedInput = vi.fn(
    async (
      _queuedInputId: string,
      draft: NormalizedDraft,
    ): Promise<NormalizedDraft> => ({
      text: "restored queued input",
      contextExcerpts: [],
      attachments: [],
      taskReferences: [],
      revision: draft.revision + 1,
    }),
  );

  replace(next: Partial<ThreadClientState>): void {
    this.state = { ...this.state, ...next };
    for (const listener of this.#listeners) listener();
  }

  updateTransfer(
    operationId: string,
    patch: Partial<PendingComposerTransfer>,
  ): void {
    this.replace({
      pendingComposerTransfers: this.state.pendingComposerTransfers.map(
        (transfer) =>
          transfer.operationId === operationId
            ? { ...transfer, ...patch }
            : transfer,
      ),
    });
  }

  private markSteering(operationId: string): Record<string, never> {
    const pendingComposerTransfers = this.state.pendingComposerTransfers.map(
      (transfer) =>
        transfer.operationId === operationId
          ? { ...transfer, steerPhase: "steering" as const }
          : transfer,
    );
    this.replace({ pendingComposerTransfers });
    return {};
  }

  replaceDraft(
    draft: Omit<
      NormalizedDraft,
      "contextExcerpts" | "attachments" | "taskReferences"
    > & {
      contextExcerpts?: NormalizedDraft["contextExcerpts"];
      attachments?: NormalizedDraft["attachments"];
      taskReferences?: NormalizedDraft["taskReferences"];
    },
  ): void {
    this.replace({
      snapshot: {
        ...this.state.snapshot!,
        draft: {
          ...draft,
          contextExcerpts: draft.contextExcerpts ?? [],
          attachments: draft.attachments ?? [],
          taskReferences: draft.taskReferences ?? [],
        },
      },
    });
  }
}

function type(text: string): Promise<void> {
  return replaceComposerText(screen.getByRole("textbox"), text);
}

function snapshot(
  runState: "idle" | "running" | "stopping" = "idle",
  submitAvailable = true,
): NormalizedThreadSnapshot {
  return {
    thread: { id: "thread-1", targetId: "target-1" },
    runState,
    draft: {
      text: "",
      contextExcerpts: [],
      attachments: [],
      taskReferences: [],
      revision: 1,
    },
    queue: [],
    composerCommands: [],
    usage: { context: { usedTokens: 0, windowTokens: 100 } },
    attention: { automationContexts: [] },
    capabilities: {
      backend: { label: { text: "Pi" } },
      interactionMode: "interactive",
      runState,
      revision: "composer-test",
      deliveryModes: [
        { id: "submit", steerTarget: null, label: { text: "Send" }, available: submitAvailable },
      ],
      operations: [],
      settings: [],
      composerActions: [],
      nonblockingQuestions: false,
      providerOutputArtifacts: { nativeImage: false },
      composerAttachments: {
        fileStaging: { availability: "available" },
        nativeImage: { availability: "available" },
        policy: {
          maximumAttachments: 8,
          maximumImages: 4,
          maximumAggregateBytes: 67_108_864,
          maximumFileBytes: 26_214_400,
          maximumImageBytes: 16_777_216,
          maximumImagePixels: 40_000_000,
          maximumImageDimension: 16_384,
          imageMediaTypes: [
            "image/png",
            "image/jpeg",
            "image/gif",
            "image/webp",
          ],
        },
      },
      interactions: [],
      providerFeatures: [],
      history: { available: true, paginated: false },
      automation: {
        available: false,
        canAttach: false,
        canRunNow: false,
        canCloneOnRun: false,
      },
    },
  } as unknown as NormalizedThreadSnapshot;
}

function retryPendingSnapshot(): NormalizedThreadSnapshot {
  const pending = snapshot();
  pending.runState = "starting";
  pending.capabilities.runState = "starting";
  pending.capabilities.deliveryModes.push(
    { id: "queue", steerTarget: null, label: { text: "Queue" }, available: false },
    { id: "steer", steerTarget: "turn", label: { text: "Steer" }, available: false },
  );
  pending.capabilities.operations = [{ id: "interrupt", label: { text: "Stop" }, destructive: true,
    available: true, parameters: { kind: "none" } }];
  return pending;
}

function pressEnter(store: FakeComposerStore): void {
  fireEvent.keyDown(screen.getByRole("textbox"), {
    key: "Enter",
    code: "Enter",
    shiftKey: false,
  });
}

const contextExcerpt: ContextExcerpt = {
  id: "523c40d9-da35-4e28-ae02-c858f03217f4",
  excerpt: "const answer = 42;",
  source: {
    kind: "workspace_file",
    rootId: "primary",
    path: "src/answer.ts",
    revision: "revision-1",
  },
  locator: { kind: "line_range", startLine: 7, endLine: 7 },
};

const consumedContextExcerpt: ContextExcerpt = {
  ...contextExcerpt,
  id: "24a715f8-2088-427b-b50d-246382a87211",
  excerpt: "const prior = 1;",
  source: {
    kind: "workspace_file",
    rootId: "primary",
    path: "src/prior.ts",
    revision: "revision-1",
  },
};

const conversationContextExcerpt: ContextExcerpt = {
  id: "8a45389e-dfd1-4bef-9615-1f9d06e3af5a",
  excerpt: "Use the earlier settled response.",
  source: {
    kind: "conversation_message",
    itemId: "normalized-assistant-item-1",
    itemRevision: 5,
  },
  locator: {
    kind: "text_quote",
    prefix: "Before ",
    suffix: " after.",
  },
};

function seedContextExcerpt(
  store: FakeComposerStore,
  excerpt: ContextExcerpt,
): void {
  store.state = {
    ...store.state,
    snapshot: {
      ...store.state.snapshot!,
      draft: {
        ...store.state.snapshot!.draft,
        contextExcerpts: [excerpt],
      },
    },
  };
}

function ContextExcerptFixture({
  note,
  excerpt = contextExcerpt,
}: {
  readonly note?: string;
  readonly excerpt?: ContextExcerpt;
}) {
  const staging = useComposerDraftStaging();
  return (
    <button
      type="button"
      onClick={() => staging?.stage({ ...excerpt, ...(note ? { note } : {}) })}
    >
      Attach fixture
    </button>
  );
}

function ImmediateContextExcerptFixture({
  excerpt,
}: {
  readonly excerpt: ContextExcerpt;
}) {
  const staging = useComposerDraftStaging();
  const [reason, setReason] = useState<string>();
  return (
    <>
      <button
        type="button"
        onClick={() => {
          const result = staging?.attachAndSubmit(excerpt);
          setReason(result && !result.ok ? result.reason : undefined);
        }}
      >
        Attach and send fixture
      </button>
      {reason && <span role="alert">{reason}</span>}
    </>
  );
}

function TaskReferenceFixture() {
  const staging = useComposerDraftStaging();
  return (
    <button
      type="button"
      onClick={() =>
        staging?.stageTaskReference({
          taskId: "84f9a3b0-9c14-456d-b08d-58d325d869d0",
          titleSnapshot: "Fallback title",
        })
      }
    >
      Attach task fixture
    </button>
  );
}

const emptyThreadCatalog = { projects: [], environments: [], workspaces: [], threads: [] };

function applicationStore(
  tasks: readonly Record<string, unknown>[],
  authoritative = true,
): ApplicationClientStore {
  const state = {
    status: "ready" as const,
    connection: "connected" as const,
    authoritative,
    search: "",
    visibleThreads: [],
    snapshot: { ...emptyThreadCatalog, tasks, executionTargets: [], accountUsages: [] },
  };
  return {
    subscribe: () => () => undefined,
    getSnapshot: () => state,
    getTasks: () => tasks,
  } as unknown as ApplicationClientStore;
}

function applicationStoreWithPrompts(): ApplicationClientStore {
  const applicationState = {
    status: "ready" as const,
    connection: "connected" as const,
    authoritative: true,
    search: "",
    visibleThreads: [],
    snapshot: { ...emptyThreadCatalog, tasks: [], executionTargets: [], accountUsages: [] },
  };
  const promptState = {
    status: "ready" as const,
    library: {
      revision: 1,
      items: [
        {
          id: "cfa296f1-61a9-4072-9f10-f983a8b9475f",
          title: "Review changes",
          text: "Review the current changes.",
          position: 0,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    },
    updateAvailable: false,
    pendingMutation: false,
  };
  return {
    subscribe: () => () => undefined,
    getSnapshot: () => applicationState,
    refresh: vi.fn(async () => undefined),
    cannedPrompts: {
      subscribe: () => () => undefined,
      getSnapshot: () => promptState,
      load: vi.fn(async () => undefined),
      refresh: vi.fn(async () => undefined),
      revalidate: vi.fn(async () => undefined),
      applyAvailableUpdate: vi.fn(() => false),
    },
  } as unknown as ApplicationClientStore;
}

function refreshableApplicationStore(
  initialTasks: readonly Record<string, unknown>[],
  refreshedTasks: readonly Record<string, unknown>[],
): ApplicationClientStore & { refresh: ReturnType<typeof vi.fn> } {
  const listeners = new Set<() => void>();
  let state = {
    status: "ready" as const,
    connection: "connected" as const,
    authoritative: true,
    search: "",
    visibleThreads: [],
    snapshot: { ...emptyThreadCatalog, tasks: initialTasks, executionTargets: [], accountUsages: [] },
  };
  const refresh = vi.fn(async () => {
    state = { ...state, snapshot: { ...state.snapshot, tasks: refreshedTasks } };
    for (const listener of listeners) listener();
  });
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => state,
    refresh,
  } as unknown as ApplicationClientStore & {
    refresh: ReturnType<typeof vi.fn>;
  };
}

function renderTaskComposerWithApplicationStore(
  store: FakeComposerStore,
  taskStore: ApplicationClientStore,
) {
  return render(
    <ComposerDraftProvider threadId="thread-1" workspaceId="workspace-1">
      <TaskReferenceFixture />
      <Composer
        store={store as unknown as ThreadClientStore}
        applicationStore={taskStore}
      />
    </ComposerDraftProvider>,
  );
}

function renderTaskComposer(
  store: FakeComposerStore,
  tasks: readonly Record<string, unknown>[],
  authoritative = true,
) {
  return render(
    <ComposerDraftProvider threadId="thread-1" workspaceId="workspace-1">
      <TaskReferenceFixture />
      <Composer
        store={store as unknown as ThreadClientStore}
        applicationStore={applicationStore(tasks, authoritative)}
      />
    </ComposerDraftProvider>,
  );
}

function renderComposerWithContext(
  store: FakeComposerStore,
  note?: string,
  excerpt?: ContextExcerpt,
): ReturnType<typeof render> {
  return render(
    <ComposerDraftProvider threadId="thread-1" workspaceId="workspace-1">
      <ContextExcerptFixture note={note} excerpt={excerpt} />
      <Composer store={store as unknown as ThreadClientStore} />
    </ComposerDraftProvider>,
  );
}

function dispatchWindowKeyDown(init: KeyboardEventInit): KeyboardEvent {
  const event = createEvent.keyDown(window, init) as KeyboardEvent;
  fireEvent(window, event);
  return event;
}

function TaskDragTestSource({ task }: { readonly task: AssociatedTask }) {
  const taskDrag = useTaskDrag();
  return (
    <button
      type="button"
      draggable
      aria-label="Task drag source"
      onDragStart={(event) => taskDrag?.beginTaskDrag(task, event.dataTransfer)}
      onDragEnd={() => taskDrag?.endTaskDrag()}
    >
      Task
    </button>
  );
}

const referencedThread = {
  id: "616946aa-4574-41f7-bd70-d3a9edd56dbd", title: { text: "Other thread" },
  workspaceId: "reference-workspace",
  backend: { brand: "claude" },
  runState: "idle", backingState: "bound", automations: { totalCount: 0, enabledCount: 0, pausedCount: 0, exhaustedCount: 0, inFlightCount: 0, attentionCount: 0, revision: 0 },
  attention: { wake: false, automationContext: null, unseenCompletion: false, queueFailure: false },
  inventoryState: "active", groupId: null, groupAssignmentRevision: 0,
} as NormalizedApplicationThreadSummary;
const selectedThreadReference = { threadId: referencedThread.id, title: referencedThread.title.text };

const referenceCatalog = {
  projects: [{ id: "reference-project", name: "Sedes", revision: 0 }],
  workspaces: [{ id: "reference-workspace", projectId: "reference-project", environmentId: "reference-environment", label: { text: "Sedes" }, displayPath: { text: "/work/sedes" }, available: true }],
  environments: [{ id: "reference-environment", kind: "local", label: { text: "Local" }, available: true }],
};
const referenceLocationDescription = "Project: Sedes. Environment: Local";

function referenceApplication(threads = [referencedThread], descendants: readonly NormalizedApplicationThreadSummary[] = [], catalog = referenceCatalog, unloaded: readonly NormalizedApplicationThreadSummary[] = []) {
  const snapshot = { threads, groups: [], tasks: [], executionTargets: [], accountUsages: [], ...catalog } as unknown as NormalizedApplicationSnapshot;
  const state = { status: "ready", connection: "connected", authoritative: true, search: "", visibleThreads: [], snapshot, descendantPages: { loaded: { descendants: descendants.map((thread) => ({ thread })) } } };
  const api = { listMentionCandidates: vi.fn(async (_sourceId: string, { scope, query, cursor }: { scope: "project" | "all"; query?: string; cursor?: string }) => {
    const candidates = [...new Map([...descendants, ...threads, ...unloaded].map(thread => [thread.id, thread])).values()].filter(thread => {
      const location = catalog.workspaces.find(workspace => workspace.id === thread.workspaceId);
      const project = catalog.projects.find(item => item.id === location?.projectId);
      const environment = catalog.environments.find(item => item.id === location?.environmentId);
      return thread.inventoryState !== "archived" && (scope === "all" || location?.projectId === "reference-project") &&
        [thread.title.text, thread.backend.brand, project?.name, location?.label.text, environment?.label.text]
          .some(value => value?.toLowerCase().includes(query?.toLowerCase() ?? ""));
    });
    const start = Number(cursor ?? 0);
    return { threads: candidates.slice(start, start + 30), nextCursor: start + 30 < candidates.length ? String(start + 30) : undefined };
  }) };
  return { snapshot, api, store: { api, getSnapshot: () => state, subscribe: () => () => undefined } as unknown as ApplicationClientStore };
}

async function openReferenceSuggestions(query = "") {
  const input = screen.getByRole("textbox");
  setComposerCaret(input, 0);
  await userEvent.keyboard(`@${query}`);
  await waitFor(() => expect(screen.queryByText("Searching threads…")).not.toBeInTheDocument());
  return input;
}

function inlineReferenceNodes() {
  return Array.from(screen.getByRole("textbox").querySelectorAll("[data-thread-reference-id]"));
}

function ThreadDragTestSource() {
  const drag = useThreadDrag();
  return <button draggable onDragStart={(event) => drag?.beginThreadDrag(referencedThread.id, event.dataTransfer)}
    onDragEnd={() => drag?.endThreadDrag()}>Drag thread</button>;
}

describe("composer account usage", () => {
  it("shows the cached quota for the thread target without changing send availability", () => {
    const current = snapshot();
    current.capabilities.backend.label.text = "Codex";
    const store = new FakeComposerStore(current, "Ask");
    const application = referenceApplication();
    application.snapshot.executionTargets = [{
      id: "target-1", backendInstanceId: "codex-one", environmentId: "remote", available: true,
      label: { text: "Codex remote" }, backend: { label: { text: "Codex" }, brand: "codex" },
      workspaceExecution: { kind: "direct_only" },
    }];
    const entry = {
      capturedAt: Date.now(), accountId: null, plan: null, includedUsageAllowed: false,
      windows: [{ scope: { kind: "account" as const }, remainingPercent: 0, durationMinutes: 10_080, resetsAt: null }],
      backendInstanceId: "codex-one", executionEnvironmentId: "remote",
    };
    application.snapshot.accountUsages = [
      { ...entry, backendInstanceId: "codex-two", windows: [{ ...entry.windows[0]!, remainingPercent: 90 }] },
      entry,
    ];
    render(<Composer store={store as unknown as ThreadClientStore} applicationStore={application.store} />);
    expect(screen.getByRole("button", { name: /Codex included usage: 0% remaining/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
    expect(store.deliver).not.toHaveBeenCalled();
  });
});

describe("thread references", () => {
  it("distinguishes repeated titles by project and environment while retaining the selected thread identity", async () => {
    const first = { ...referencedThread, title: { text: "Speech next" } };
    const second = { ...first, id: "616946aa-4574-41f7-bd70-d3a9edd56dbe", workspaceId: "speech-workspace" };
    const catalog = {
      projects: [...referenceCatalog.projects, { id: "speech-project", name: "Speech", revision: 0 }],
      environments: [...referenceCatalog.environments, { id: "speech-environment", kind: "ssh", label: { text: "aw-personal" }, available: true }],
      workspaces: [...referenceCatalog.workspaces, { id: "speech-workspace", projectId: "speech-project", environmentId: "speech-environment", label: { text: "Speech" }, displayPath: { text: "/work/speech" }, available: true }],
    };
    const store = new FakeComposerStore(snapshot(), "Ask");
    render(<Composer store={store as unknown as ThreadClientStore} applicationStore={referenceApplication([first], [], catalog, [second]).store} />);
    const input = await openReferenceSuggestions();
    expect(screen.getAllByRole("option", { name: "Speech next" })).toHaveLength(1);
    await userEvent.keyboard("{ArrowUp}{ArrowRight}");
    await waitFor(() => expect(screen.getAllByRole("option", { name: "Speech next" })).toHaveLength(2));
    const options = screen.getAllByRole("option", { name: "Speech next" });
    expect(options[0]).toHaveAccessibleDescription(referenceLocationDescription);
    expect(options[1]).toHaveAccessibleDescription("Project: Speech. Environment: aw-personal");
    expect(options[1]).toHaveAttribute("title", "Speech next · Speech · aw-personal");
    expect(within(options[1]!).getByText("Speech")).toBeVisible();
    expect(within(options[1]!).getByText("aw-personal")).toBeVisible();
    await userEvent.keyboard("{ArrowDown}{Enter}");
    await waitFor(() => expect(inlineReferenceNodes()).toHaveLength(1));
    expect(input).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(store.deliver).toHaveBeenCalled());
    expect(readThreadReferenceBody(store.deliver.mock.calls[0]![1].text).parts).toEqual([
      { threadId: second.id, title: "Speech next", brand: "claude", project: "Speech", environment: "aw-personal" }, "Ask",
    ]);
  });

  it("restores the project query and highlighted All threads action after editing the global query", async () => {
    const application = referenceApplication();
    render(<Composer store={new FakeComposerStore(snapshot(), "Ask") as unknown as ThreadClientStore} applicationStore={application.store} />);
    const input = await openReferenceSuggestions("Other");
    await userEvent.keyboard("{ArrowUp}{Enter}");
    expect(await screen.findByRole("button", { name: "Back to current project" })).toBeVisible();
    await userEvent.keyboard("X");
    expect(await screen.findByText("No matching active threads")).toBeVisible();
    await userEvent.keyboard("{ArrowLeft}");
    expect(await screen.findByRole("option", { name: "Other thread" })).toBeVisible();
    expect(composerText(input)).toBe("@OtherAsk");
    expect(screen.getByRole("option", { name: "All threads…" })).toHaveAttribute("aria-selected", "true");
    expect(input).toHaveFocus();
  });

  it.each(["sEdEs", "LOCAL"])("filters @ suggestions by the displayed project or environment: %s", async (query) => {
    render(<Composer store={new FakeComposerStore(snapshot(), "Ask") as unknown as ThreadClientStore} applicationStore={referenceApplication().store} />);
    const input = await openReferenceSuggestions(query);
    expect(screen.getByRole("option", { name: "Other thread" })).toHaveAccessibleDescription(referenceLocationDescription);
    expect(input).toHaveFocus();
  });

  it("reopens suggestions for a fresh @ after deleting an active mention at the same position", async () => {
    render(<Composer store={new FakeComposerStore(snapshot(), "Ask") as unknown as ThreadClientStore} applicationStore={referenceApplication().store} />);
    const input = await openReferenceSuggestions("Local");
    expect(await screen.findByRole("option", { name: "Other thread" })).toBeVisible();
    await userEvent.keyboard("{Backspace>6}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Reference a thread" })).not.toBeInTheDocument());
    expect(composerText(input)).toBe("Ask");
    await userEvent.keyboard("@Sedes");
    expect(input).toHaveAttribute("aria-expanded", "true");
    expect(await screen.findByRole("option", { name: "Other thread" })).toBeVisible();
    expect(input).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(inlineReferenceNodes()[0]).toHaveTextContent("Other thread");
    expect(composerText(input)).toMatch(/Other thread.*Ask$/u);
  });

  it("uses sidebar folder hints and updates labels and matching after the catalog changes", async () => {
    const catalog = {
      ...referenceCatalog,
      workspaces: [...referenceCatalog.workspaces, { ...referenceCatalog.workspaces[0]!, id: "context-workspace", label: { text: "sedes-context" }, displayPath: { text: "/work/sedes-context" } }],
    };
    const thread = { ...referencedThread, workspaceId: "context-workspace" };
    const store = new FakeComposerStore(snapshot(), "Ask");
    const view = render(<Composer store={store as unknown as ThreadClientStore} applicationStore={referenceApplication([thread], [], catalog).store} />);
    await openReferenceSuggestions("sedes-context");
    expect(screen.getByRole("option", { name: "Other thread" })).toHaveAccessibleDescription("Project: Sedes › sedes-context. Environment: Local");
    view.rerender(<Composer store={store as unknown as ThreadClientStore} applicationStore={referenceApplication([thread], [], {
      ...catalog,
      projects: [{ ...catalog.projects[0]!, name: "Renamed project" }],
      environments: [{ ...catalog.environments[0]!, label: { text: "Renamed environment" } }],
    }).store} />);
    expect(await screen.findByRole("option", { name: "Other thread" })).toHaveAccessibleDescription("Project: Renamed project › sedes-context. Environment: Renamed environment");
    await userEvent.keyboard("{Backspace>13}Renamed");
    expect(await screen.findByRole("option", { name: "Other thread" })).toBeVisible();
  });

  it("updates the sidebar status indicator before the provider icon using the shared priority", async () => {
    const store = new FakeComposerStore(snapshot(), "Keep this text");
    const backgroundWork = { agents: 1, commands: 1, other: 0 };
    const attention = { ...referencedThread.attention, unseenCompletion: true };
    const automations = { totalCount: 1, enabledCount: 1, pausedCount: 0,
      exhaustedCount: 0, inFlightCount: 0, attentionCount: 0, revision: 0 };
    const active = { ...referencedThread, runState: "running" as const, backgroundWork, attention, automations };
    const view = render(<Composer store={store as unknown as ThreadClientStore} applicationStore={referenceApplication([active]).store} />);
    const input = await openReferenceSuggestions();
    const assertStatus = async (kind: string, label: string) => {
      const option = await screen.findByRole("option", { name: "Other thread" });
      expect(option.firstElementChild).toHaveAttribute("data-glyph", kind);
      expect(option.children[1]).toHaveAttribute("data-backend-brand", "claude");
      expect(option).toHaveAccessibleDescription(`${label}. ${referenceLocationDescription}`);
      expect(input).toHaveFocus();
      expect(composerText(input)).toBe("@Keep this text");
    };
    const update = (thread: NormalizedApplicationThreadSummary) => view.rerender(
      <Composer store={store as unknown as ThreadClientStore} applicationStore={referenceApplication([thread]).store} />,
    );
    await assertStatus("running", "Running");
    update({ ...active, runState: "failed" });
    await assertStatus("failed", "Failed");
    update({ ...active, runState: "waiting_for_approval" });
    await assertStatus("waiting", "Waiting for approval");
    const completed = { ...active, runState: "idle" as const };
    update(completed);
    await assertStatus("unseen", "Finished while you were away · 1 subagent, 1 command still running");
    const acknowledged = { ...completed, attention: referencedThread.attention };
    update(acknowledged);
    await assertStatus("background-agents", "Background work · 1 subagent, 1 command");
    update({ ...acknowledged, backgroundWork: { agents: 0, commands: 1, other: 0 } });
    await assertStatus("background-commands", "Background command running");
    update({ ...acknowledged, backgroundWork: { agents: 0, commands: 0, other: 0 } });
    await assertStatus("automation", "Automation");
    update({ ...acknowledged, backgroundWork: { agents: 0, commands: 0, other: 0 }, automations: { ...automations, enabledCount: 0, pausedCount: 1 } });
    await assertStatus("automation-paused", "Automation 1 paused");
  });

  it.each([
    { connection: "reconnecting" as const, authoritative: true },
    { connection: "connected" as const, authoritative: false },
  ])("hides stale background activity while retaining unacknowledged completion: %j", async (availability) => {
    const store = new FakeComposerStore(snapshot(), "Ask");
    const background = { ...referencedThread, backgroundWork: { agents: 1, commands: 1, other: 0 } };
    const application = (thread: NormalizedApplicationThreadSummary) => {
      const app = referenceApplication([thread]);
      vi.spyOn(app.store, "getSnapshot").mockReturnValue({ ...app.store.getSnapshot(), ...availability });
      return app.store;
    };
    const view = render(<Composer store={store as unknown as ThreadClientStore} applicationStore={application(background)} />);
    const input = await openReferenceSuggestions();
    const option = screen.getByRole("option", { name: "Other thread" });
    expect(option.firstElementChild).toBeEmptyDOMElement();
    expect(option).toHaveAccessibleDescription(referenceLocationDescription);
    view.rerender(<Composer store={store as unknown as ThreadClientStore} applicationStore={application({
      ...background, attention: { ...background.attention, unseenCompletion: true },
    })} />);
    expect(await screen.findByRole("option", { name: "Other thread" })).toHaveAccessibleDescription(`Finished while you were away. ${referenceLocationDescription}`);
    expect(screen.getByRole("option", { name: "Other thread" }).firstElementChild).toHaveAttribute("data-glyph", "unseen");
    expect(input).toHaveFocus();
  });

  it("shows provider icons and navigates @ suggestions in the composer, wrapping both ways", async () => {
    vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
    const second = { ...referencedThread, id: "616946aa-4574-41f7-bd70-d3a9edd56dbe", title: { text: "Second thread" }, backend: { ...referencedThread.backend, brand: "codex" as const } };
    const third = { ...referencedThread, id: "616946aa-4574-41f7-bd70-d3a9edd56dbf", title: { text: "Third thread" } };
    const store = new FakeComposerStore(snapshot(), "Keep this text");
    render(<Composer store={store as unknown as ThreadClientStore} applicationStore={referenceApplication([referencedThread, second, third]).store} />);
    const input = await openReferenceSuggestions();
    expect(input).toHaveFocus();
    expect(screen.queryByRole("searchbox", { name: "Search threads" })).not.toBeInTheDocument();
    const dialog = screen.getByRole("dialog", { name: "Reference a thread" });
    expect(dialog).not.toHaveTextContent(referencedThread.id);
    const first = within(dialog).getByRole("option", { name: "Other thread" });
    expect(first.firstElementChild).toHaveClass("flat-row-glyph");
    expect(first.firstElementChild).toBeEmptyDOMElement();
    expect(first.children[1]).toHaveAttribute("data-backend-brand", "claude");
    await userEvent.keyboard("{ArrowDown}{ArrowDown}");
    const last = within(dialog).getByRole("option", { name: "Third thread" });
    expect(last).toHaveAttribute("aria-selected", "true");
    expect(input).toHaveAttribute("aria-activedescendant", last.id);
    expect(input).toHaveFocus();
    await userEvent.keyboard("{ArrowUp}");
    const choice = within(dialog).getByRole("option", { name: "Second thread" });
    expect(choice).toHaveAttribute("aria-selected", "true");
    expect(input).toHaveAttribute("aria-activedescendant", choice.id);
    await userEvent.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
    expect(first).toHaveAttribute("aria-selected", "true");
    expect(input).toHaveAttribute("aria-activedescendant", first.id);
    await userEvent.keyboard("{ArrowUp}{ArrowUp}");
    expect(last).toHaveAttribute("aria-selected", "true");
    expect(input).toHaveAttribute("aria-activedescendant", last.id);
    expect(input).toHaveFocus();
    await userEvent.keyboard("{ArrowUp}");
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(inlineReferenceNodes()[0]).toHaveTextContent("Second thread");
    expect(composerText(input)).toMatch(/Second thread.*Keep this text$/u);
  });

  it("keeps mouse hover and keyboard selection on the same row", async () => {
    vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
    const second = { ...referencedThread, id: "616946aa-4574-41f7-bd70-d3a9edd56dbe", title: { text: "Hovered thread" } };
    render(<Composer store={new FakeComposerStore(snapshot(), "Keep this text") as unknown as ThreadClientStore} applicationStore={referenceApplication([referencedThread, second]).store} />);
    const input = await openReferenceSuggestions();
    const choice = screen.getByRole("option", { name: "Hovered thread" });
    await userEvent.hover(choice);
    expect(input).toHaveFocus();
    expect(input).toHaveAttribute("aria-activedescendant", choice.id);
    expect(choice).toHaveAttribute("aria-selected", "true");
    await userEvent.keyboard("{Enter}");
    expect(inlineReferenceNodes()[0]).toHaveTextContent("Hovered thread");
    expect(composerText(input)).toBe("Hovered threadKeep this text");
  });

  it("filters numeric mentions against visible thread details", async () => {
    const wrongSprint = { ...referencedThread, id: "216946aa-4574-41f7-bd70-d3a9edd56dbd", title: { text: "Sprint 3 planning" } };
    const desiredSprint = { ...referencedThread, id: "616946aa-4574-41f7-bd70-d3a9edd56dbe", title: { text: "Sprint 2 planning" } };
    render(<Composer store={new FakeComposerStore(snapshot(), "Ask") as unknown as ThreadClientStore} applicationStore={referenceApplication([wrongSprint, desiredSprint]).store} />);
    await openReferenceSuggestions("2");
    expect(screen.queryByRole("option", { name: "Sprint 3 planning" })).not.toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Sprint 2 planning" })).toBeVisible();
  });

  it("lists the first 30 matching threads and finds matches past them", async () => {
    const threads = Array.from({ length: 45 }, (_, index) => ({
      ...referencedThread,
      id: `616946aa-4574-41f7-bd70-${String(index).padStart(12, "0")}`,
      title: { text: index === 44 ? "Rare migration" : `Routine thread ${index}` },
    }));
    render(<Composer store={new FakeComposerStore(snapshot(), "Ask") as unknown as ThreadClientStore} applicationStore={referenceApplication(threads).store} />);
    await openReferenceSuggestions();
    const dialog = screen.getByRole("dialog", { name: "Reference a thread" });
    expect(within(dialog).getAllByRole("option")).toHaveLength(32);
    expect(within(dialog).queryByRole("option", { name: "Rare migration" })).not.toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("option", { name: "More threads…" }));
    expect(await within(dialog).findByRole("option", { name: "Rare migration" })).toBeVisible();
    await userEvent.keyboard("rare");
    await waitFor(() => expect(within(dialog).getAllByRole("option").map((option) => option.textContent)).toEqual([
      expect.stringContaining("Rare migration"), expect.stringContaining("All threads…"),
    ]));
  });

  it("keeps mobile filtering and focus in the composer", async () => {
    render(<Composer store={new FakeComposerStore(snapshot(), "Ask ") as unknown as ThreadClientStore} applicationStore={referenceApplication().store} />);
    const input = screen.getByRole("textbox");
    input.focus();
    setComposerCaret(input, 4);
    await userEvent.keyboard("@missing");
    expect(input).toHaveFocus();
    expect(screen.queryByRole("searchbox", { name: "Search threads" })).not.toBeInTheDocument();
    expect(await screen.findByText("No matching active threads")).toBeVisible();
    await userEvent.keyboard("{Backspace>7}CLAUDE");
    expect(await screen.findByRole("option", { name: "Other thread" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Reference a thread" })).not.toBeInTheDocument());
    expect(input).toHaveFocus();
    expect(composerText(input)).toBe("Ask @CLAUDE");
  });

  it("preserves an outside input's focus when dismissing the reference picker", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    render(<><input aria-label="Sidebar search" /><Composer store={store as unknown as ThreadClientStore} applicationStore={referenceApplication().store} /></>);
    const input = screen.getByRole("textbox", { name: "Message Pi" });
    input.focus();
    await userEvent.keyboard("@Other");
    expect(await screen.findByRole("dialog", { name: "Reference a thread" })).toBeVisible();
    const focus = vi.spyOn(input, "focus");
    const outside = screen.getByRole("textbox", { name: "Sidebar search" });
    await userEvent.click(outside);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Reference a thread" })).not.toBeInTheDocument());
    expect(outside).toHaveFocus();
    expect(focus).not.toHaveBeenCalled();
  });
  it("prefers current archived state over a stale loaded descendant", async () => {
    const store = new FakeComposerStore(snapshot(), "Ask");
    const current = { ...referencedThread, inventoryState: "archived" as const };
    render(<Composer store={store as unknown as ThreadClientStore} applicationStore={referenceApplication([current], [referencedThread]).store} />);
    await openReferenceSuggestions();
    expect(await screen.findByText("No matching active threads")).toBeInTheDocument();
  });
  it.each(["", "x".repeat(1024)])("bounds imported thread titles before creating a reference", async (title) => {
    const store = new FakeComposerStore(snapshot(), "Ask");
    render(<Composer store={store as unknown as ThreadClientStore} applicationStore={referenceApplication([{ ...referencedThread, title: { text: title } }]).store} />);
    await openReferenceSuggestions();
    const dialog = await screen.findByRole("dialog", { name: "Reference a thread" });
    fireEvent.click(within(dialog).getByRole("option", {name: title || "Untitled thread"}));
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(store.deliver).toHaveBeenCalled());
    expect(readThreadReferenceBody(store.deliver.mock.calls[0]![1].text).parts[0]).toMatchObject({ title: title ? title.slice(0, 512) : "Untitled thread" });
  });
  it("restores inline references and delivers text edits in their original positions", async () => {
    const value = formatInlineThreadReferenceText(["Before ", selectedThreadReference, " after"]);
    const store = new FakeComposerStore(snapshot(), value);
    render(<Composer store={store as unknown as ThreadClientStore} applicationStore={referenceApplication().store} />);
    const input = screen.getByRole("textbox");
    expect(inlineReferenceNodes()[0]).toHaveTextContent("Other thread");
    setComposerCaret(input, 0);
    await userEvent.keyboard("Read ");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(store.deliver).toHaveBeenCalled());
    expect(readThreadReferenceBody(store.deliver.mock.calls[0]![1].text).parts).toEqual(["Read Before ", selectedThreadReference, " after"]);
  });

  it("permits a reference-only prompt and deletes its atom in one keystroke", async () => {
    const store = new FakeComposerStore(snapshot(), formatInlineThreadReferenceText([selectedThreadReference]));
    render(<Composer store={store as unknown as ThreadClientStore} applicationStore={referenceApplication().store} />);
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
    screen.getByRole("textbox").focus();
    await userEvent.keyboard("{Backspace}");
    expect(inlineReferenceNodes()).toHaveLength(0);
    expect(composerText(screen.getByRole("textbox"))).toBe("");
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
  });

  it("selects an @ reference by keyboard and preserves the text after the caret", async () => {
    const store = new FakeComposerStore(snapshot(), "Compare  and keep this");
    render(<Composer store={store as unknown as ThreadClientStore} applicationStore={referenceApplication().store} />);
    const input = screen.getByRole("textbox");
    input.focus();
    setComposerCaret(input, 8);
    await userEvent.keyboard("@Other");
    expect(await screen.findByRole("option", { name: /Other thread/ })).toBeVisible();
    expect(input).toHaveFocus();
    expect(screen.queryByRole("searchbox", { name: "Search threads" })).not.toBeInTheDocument();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Reference a thread" })).not.toBeInTheDocument());
    expect(composerText(input)).toMatch(/^Compare Other thread.* and keep this$/u);
    expect(inlineReferenceNodes()[0]).toHaveTextContent("Other thread");
    await waitFor(() => {
      expect(input).toHaveFocus();
      expect(input.contains(document.getSelection()?.focusNode ?? null)).toBe(true);
    });
  });

  it("does not treat email text as a mention and Escape leaves a cancelled mention unchanged", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    render(<Composer store={store as unknown as ThreadClientStore} applicationStore={referenceApplication().store} />);
    const input = screen.getByRole("textbox");
    await replaceComposerText(input, "user@example.com");
    expect(screen.queryByRole("dialog", { name: "Reference a thread" })).not.toBeInTheDocument();
    await replaceComposerText(input, "");
    input.focus();
    await userEvent.keyboard("Ask @Other");
    expect(await screen.findByRole("option", { name: /Other thread/ })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Reference a thread" })).not.toBeInTheDocument());
    expect(composerText(input)).toBe("Ask @Other");
    expect(inlineReferenceNodes()).toHaveLength(0);
  });

  it("keeps character-by-character package names intact and dismissal sticks for that token", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    render(<Composer store={store as unknown as ThreadClientStore} applicationStore={referenceApplication().store} />);
    const input = screen.getByRole("textbox");
    input.focus();
    await userEvent.keyboard("npm i @types/node");
    expect(composerText(input)).toBe("npm i @types/node");
    expect(input).toHaveFocus();
    await userEvent.keyboard("{Escape}More");
    expect(composerText(input)).toBe("npm i @types/nodeMore");
    expect(input).toHaveFocus();
    expect(screen.queryByRole("dialog", { name: "Reference a thread" })).not.toBeInTheDocument();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(store.deliver).toHaveBeenCalled());
    expect(store.deliver.mock.calls[0]![1].text).toBe("npm i @types/nodeMore");
  });

  it.each(["Enter", "Tab"])("confirms a pending search with %s without submitting the raw query", async (key) => {
    const store = new FakeComposerStore(snapshot(), "");
    const application = referenceApplication();
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    application.api.listMentionCandidates.mockImplementation(async () => {
      await pending;
      return { threads: [referencedThread], nextCursor: undefined };
    });
    render(<Composer store={store as unknown as ThreadClientStore} applicationStore={application.store} />);
    const input = screen.getByRole("textbox");
    input.focus();
    await userEvent.keyboard(`Compare @Other{${key}}`);
    expect(store.deliver).not.toHaveBeenCalled();
    expect(input).toHaveFocus();
    await act(async () => { finish(); });
    await waitFor(() => expect(inlineReferenceNodes()).toHaveLength(1));
    expect(composerText(input)).toBe("Compare Other thread");
    expect(store.deliver).not.toHaveBeenCalled();
  });

  it("discards an early confirmation when the user changes the query", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    const application = referenceApplication();
    render(<Composer store={store as unknown as ThreadClientStore} applicationStore={application.store} />);
    const input = screen.getByRole("textbox");
    input.focus();
    await userEvent.keyboard("@O{Enter}ther");
    expect(await screen.findByRole("option", { name: "Other thread" })).toBeVisible();
    expect(inlineReferenceNodes()).toHaveLength(0);
    expect(composerText(input)).toBe("@Other");
    expect(store.deliver).not.toHaveBeenCalled();
  });

  it("retries a failed search on Enter and keeps the draft in the composer", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    const application = referenceApplication();
    application.api.listMentionCandidates.mockRejectedValue(new Error("Unavailable"));
    render(<Composer store={store as unknown as ThreadClientStore} applicationStore={application.store} />);
    const input = screen.getByRole("textbox");
    input.focus();
    await userEvent.keyboard("Compare @Other");
    expect(await screen.findByRole("option", { name: "Retry search" })).toHaveAttribute("aria-selected", "true");
    application.api.listMentionCandidates.mockResolvedValue({ threads: [referencedThread], nextCursor: undefined });
    await userEvent.keyboard("{Enter}");
    expect(await screen.findByRole("option", { name: "Other thread" })).toBeVisible();
    expect(store.deliver).not.toHaveBeenCalled();
    expect(composerText(input)).toBe("Compare @Other");
  });

  it("submits a settled unmatched @ token normally without converting it into a reference", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    render(<Composer store={store as unknown as ThreadClientStore} applicationStore={referenceApplication().store} />);
    screen.getByRole("textbox").focus();
    await userEvent.keyboard("npm i @types/node");
    expect(await screen.findByText("No matching active threads")).toBeVisible();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(store.deliver).toHaveBeenCalled());
    expect(store.deliver.mock.calls[0]![1].text).toBe("npm i @types/node");
    expect(screen.queryByRole("dialog", { name: "Reference a thread" })).not.toBeInTheDocument();
  });

  it("does not open a reference list for pasted mentions or in TUI mode", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    const view = render(<Composer store={store as unknown as ThreadClientStore} applicationStore={referenceApplication().store} />);
    const input = screen.getByRole("textbox");
    await replaceComposerText(input, "Paste @Other", { inputType: "insertFromPaste" });
    expect(screen.queryByRole("dialog", { name: "Reference a thread" })).not.toBeInTheDocument();
    view.unmount();
    render(<CodexTuiTerminalControlContext.Provider value={tuiControl()}>
      <Composer store={new FakeComposerStore(snapshot(), "") as unknown as ThreadClientStore} applicationStore={referenceApplication().store} />
    </CodexTuiTerminalControlContext.Provider>);
    screen.getByRole("textbox").focus();
    await userEvent.keyboard("npm i @types/node");
    expect(composerText(screen.getByRole("textbox"))).toBe("npm i @types/node");
    expect(screen.queryByRole("dialog", { name: "Reference a thread" })).not.toBeInTheDocument();
  });

  it("copies a thread drag into the composer without grouping or navigating", () => {
    const store = new FakeComposerStore(snapshot(), "Keep body");
    const application = referenceApplication();
    render(<ThreadDragProvider store={application.store} snapshot={application.snapshot}>
      <ThreadDragTestSource /><Composer store={store as unknown as ThreadClientStore} applicationStore={application.store} />
    </ThreadDragProvider>);
    const values = new Map<string, string>();
    const types: string[] = [];
    const transfer = { types, items: [], files: [], setData: (type: string, value: string) => { types.push(type); values.set(type, value); }, getData: (type: string) => values.get(type) ?? "" } as unknown as DataTransfer;
    fireEvent.dragStart(screen.getByRole("button", { name: "Drag thread" }), { dataTransfer: transfer });
    const composer = screen.getByTestId("composer");
    fireEvent.dragEnter(composer, { dataTransfer: transfer });
    expect(composer).toHaveClass("thread-drag-active");
    fireEvent.drop(composer, { dataTransfer: transfer });
    expect(inlineReferenceNodes()[0]).toHaveTextContent("Other thread");
    expect(inlineReferenceNodes()[0]).toHaveAttribute(
      "aria-description",
      "claude · Project: Sedes · Environment: Local",
    );
    expect(composerText(screen.getByRole("textbox"))).toContain("Keep body");
    expect(store.deliver).not.toHaveBeenCalled();
  });

  it("keeps a removed reference drop error inside the composer", () => {
    const store = new FakeComposerStore(snapshot(), "Keep body");
    const application = referenceApplication();
    render(<ThreadDragProvider store={application.store} snapshot={application.snapshot}>
      <ThreadDragTestSource /><Composer store={store as unknown as ThreadClientStore} applicationStore={application.store} />
    </ThreadDragProvider>);
    const values = new Map<string, string>();
    const types: string[] = [];
    const transfer = { types, items: [], files: [], setData: (type: string, value: string) => { types.push(type); values.set(type, value); }, getData: (type: string) => values.get(type) ?? "" } as unknown as DataTransfer;
    fireEvent.dragStart(screen.getByRole("button", { name: "Drag thread" }), { dataTransfer: transfer });
    const state = application.store.getSnapshot();
    vi.spyOn(application.store, "getSnapshot").mockReturnValue({ ...state, snapshot: { ...application.snapshot, threads: [] } });
    const composer = screen.getByTestId("composer");
    fireEvent.drop(composer, { dataTransfer: transfer });
    const message = "That thread is no longer available to reference.";
    expect(within(composer).getByRole("alert")).toHaveTextContent(message);
    expect(screen.queryByRole("alert", { name: "Thread drop failed" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getAllByRole("status").some((status) => status.textContent?.includes(message))).toBe(true);
    expect(composerText(screen.getByRole("textbox"))).toBe("Keep body");
    expect(store.deliver).not.toHaveBeenCalled();
  });

  it("retains reference bytes when stashing and restores their chips", async () => {
    const value = formatInlineThreadReferenceText(["Saved body", selectedThreadReference]);
    const store = new FakeComposerStore(snapshot(), value);
    render(<Composer store={store as unknown as ThreadClientStore} applicationStore={referenceApplication().store} />);
    fireEvent.click(screen.getByRole("button", { name: "Stash prompt" }));
    await waitFor(() => expect(store.stash).toHaveBeenCalledOnce());
    expect(store.stash.mock.calls[0]![0].text).toBe(value);
    expect(inlineReferenceNodes()).toHaveLength(0);
    act(() => store.replaceDraft({ text: value, revision: 3 }));
    await waitFor(() => expect(inlineReferenceNodes()[0]).toHaveTextContent("Other thread"));
    expect(composerText(screen.getByRole("textbox"))).toMatch(/^Saved bodyOther thread/u);
  });

  it("queues a draft containing only a thread reference during an active turn", async () => {
    const active = snapshot("running");
    active.capabilities.deliveryModes = [{ id: "queue", steerTarget: null, label: { text: "Queue" }, available: true }];
    const value = formatInlineThreadReferenceText([selectedThreadReference]);
    const store = new FakeComposerStore(active, value);
    render(<Composer store={store as unknown as ThreadClientStore} applicationStore={referenceApplication().store} />);
    fireEvent.click(screen.getByRole("button", { name: "Send as Queue" }));
    await waitFor(() => expect(store.deliver).toHaveBeenCalled());
    expect(store.deliver.mock.calls[0]![0]).toBe("queue");
    expect(store.deliver.mock.calls[0]![1].text).toBe(value);
  });

  it("uses visible body indexes when adding a saved prompt at the caret", async () => {
    const value = formatInlineThreadReferenceText(["BeforeAfter", selectedThreadReference]);
    const store = new FakeComposerStore(snapshot(), value);
    render(<Composer store={store as unknown as ThreadClientStore} applicationStore={applicationStoreWithPrompts()} />);
    const input = screen.getByRole("textbox");
    setComposerCaret(input, 6);
    fireEvent.click(screen.getByRole("button", { name: "Open saved prompts" }));
    fireEvent.click(await screen.findByRole("button", { name: "Add prompt to composer: Review changes" }));
    expect(composerText(input)).toContain("Before\n\nReview the current changes.\n\nAfter");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(store.deliver).toHaveBeenCalled());
    expect(readThreadReferenceBody(store.deliver.mock.calls[0]![1].text).parts).toEqual(["Before\n\nReview the current changes.\n\nAfter", selectedThreadReference]);
  });

  it("requires Chat for thread references instead of dropping them in TUI", () => {
    const store = new FakeComposerStore(snapshot(), formatInlineThreadReferenceText(["Ask", selectedThreadReference]));
    render(<CodexTuiTerminalControlContext.Provider value={tuiControl()}>
      <Composer store={store as unknown as ThreadClientStore} />
    </CodexTuiTerminalControlContext.Provider>);
    expect(screen.getByText("Switch to Chat to send thread references.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send draft to TUI" })).toBeDisabled();
  });
});

describe("task references", () => {
  const task: AssociatedTask = {
    id: "84f9a3b0-9c14-456d-b08d-58d325d869d0",
    scope: { kind: "global" },
    associatedProjectId: null,
    title: "Current task title",
    details: "Current details",
    pinned: false,
    backlog: false,
    files: [],
    completedAt: null,
    revision: 2,
    createdAt: "2026-08-01T10:00:00.000Z",
    updatedAt: "2026-08-02T10:00:00.000Z",
  };

  it.each([15, 16])("admits only the sixteenth task when the draft already has %i", async (count) => {
    const existing = Array.from({ length: count }, (_, index) => ({
      ...task, id: `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`, title: `Task ${index + 1}`,
    }));
    const store = new FakeComposerStore(snapshot(), "Keep this text");
    const taskReferences = existing.map(item => ({ taskId: item.id, titleSnapshot: item.title }));
    store.replaceDraft({ text: "Keep this text", taskReferences, revision: 1 });
    renderTaskComposer(store, [...existing, task]);
    fireEvent.click(screen.getByRole("button", { name: "Attach task fixture" }));
    expect(within(screen.getByRole("list", { name: "Attached tasks" })).getAllByRole("listitem")).toHaveLength(16);
    expect(composerText(screen.getByRole("textbox"))).toBe("Keep this text");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(store.deliver).toHaveBeenCalled());
    expect(store.deliver.mock.calls[0]![1].taskReferences).toEqual(count === 15
      ? [...taskReferences, { taskId: task.id, titleSnapshot: "Fallback title" }]
      : taskReferences);
  });

  it("copies a dragged task into the prompt without moving it", () => {
    const store = new FakeComposerStore(snapshot(), "keep this text");
    const taskStore = applicationStore([task]);
    const applicationSnapshot = {
      tasks: [task],
      threads: [],
      workspaces: [],
      environments: [],
      groups: [],
      forkOrigins: [],
      lineagePlacements: [],
      lineageFamilies: [],
      executionTargets: [],
      advisories: [], accountUsages: [],
      defaultNewThreadTargetId: null,
    } as unknown as NormalizedApplicationSnapshot;
    render(
      <TaskDragProvider store={taskStore} snapshot={applicationSnapshot}>
        <ComposerDraftProvider threadId="thread-1" workspaceId="workspace-1">
          <Composer
            store={store as unknown as ThreadClientStore}
            applicationStore={taskStore}
          />
        </ComposerDraftProvider>
      </TaskDragProvider>,
    );
    const encoded = JSON.stringify({
      version: 1,
      taskId: task.id,
      revision: task.revision,
    });
    const dataTransfer = {
      types: [TASK_DRAG_MIME],
      items: [],
      files: [],
      dropEffect: "none",
      getData: vi.fn((type: string) =>
        type === TASK_DRAG_MIME ? encoded : "",
      ),
    } as unknown as DataTransfer;
    const composer = screen.getByTestId("composer");

    fireEvent.dragEnter(composer, { dataTransfer });
    expect(composer).toHaveClass("task-drag-active");
    fireEvent.drop(composer, { dataTransfer });

    expect(screen.getByLabelText("Attached tasks")).toHaveTextContent(
      "Current task title",
    );
    expect(composerText(screen.getByRole("textbox"))).toBe("keep this text");
    expect(taskStore.moveTask).toBeUndefined();
  });

  it("clears its task drop treatment when a drag is cancelled", async () => {
    const store = new FakeComposerStore(snapshot(), "keep this text");
    const taskStore = applicationStore([task]);
    const applicationSnapshot = {
      tasks: [task],
      threads: [],
      workspaces: [],
      environments: [],
      groups: [],
      forkOrigins: [],
      lineagePlacements: [],
      lineageFamilies: [],
      executionTargets: [],
      advisories: [], accountUsages: [],
      defaultNewThreadTargetId: null,
    } as unknown as NormalizedApplicationSnapshot;
    render(
      <TaskDragProvider store={taskStore} snapshot={applicationSnapshot}>
        <TaskDragTestSource task={task} />
        <ComposerDraftProvider threadId="thread-1" workspaceId="workspace-1">
          <Composer
            store={store as unknown as ThreadClientStore}
            applicationStore={taskStore}
          />
        </ComposerDraftProvider>
      </TaskDragProvider>,
    );
    const values = new Map<string, string>();
    const types: string[] = [];
    const dataTransfer = {
      effectAllowed: "none",
      dropEffect: "none",
      types,
      items: [],
      files: [],
      setData: vi.fn((type: string, value: string) => {
        values.set(type, value);
        if (!types.includes(type)) types.push(type);
      }),
      getData: vi.fn((type: string) => values.get(type) ?? ""),
    } as unknown as DataTransfer;
    const source = screen.getByRole("button", { name: "Task drag source" });
    const composer = screen.getByTestId("composer");

    fireEvent.dragStart(source, { dataTransfer });
    fireEvent.dragEnter(composer, { dataTransfer });
    expect(composer).toHaveClass("task-drag-active");
    fireEvent.dragEnd(source, { dataTransfer });

    await waitFor(() => expect(composer).not.toHaveClass("task-drag-active"));
  });

  it("stages a task-only chip without changing text and sends it", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    renderTaskComposer(store, [task]);
    fireEvent.click(
      screen.getByRole("button", { name: "Attach task fixture" }),
    );

    expect(composerText(screen.getByRole("textbox"))).toBe("");
    expect(screen.getByText("Current task title")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(store.deliver).toHaveBeenCalled());
    expect(store.deliver.mock.calls[0]?.[1].taskReferences).toEqual([
      {
        taskId: "84f9a3b0-9c14-456d-b08d-58d325d869d0",
        titleSnapshot: "Fallback title",
      },
    ]);
  });

  it("shows an authoritative missing task and blocks delivery", () => {
    const store = new FakeComposerStore(snapshot(), "");
    renderTaskComposer(store, []);
    fireEvent.click(
      screen.getByRole("button", { name: "Attach task fixture" }),
    );

    expect(screen.getByText("Fallback title")).toBeInTheDocument();
    expect(screen.getByText("Missing task")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
  });

  it("uses live completion and checking states without replacing the draft snapshot", () => {
    const completedStore = new FakeComposerStore(snapshot(), "");
    const completedView = renderTaskComposer(completedStore, [
      {
        ...task,
        title: "Renamed after attachment",
        completedAt: "2026-08-03T10:00:00.000Z",
      },
    ]);
    fireEvent.click(
      screen.getByRole("button", { name: "Attach task fixture" }),
    );

    const completedChip = completedView.container.querySelector(
      '[aria-label="Attached tasks"] [data-state="completed"]',
    );
    expect(completedChip).toHaveTextContent("Renamed after attachment");
    expect(completedStore.state.snapshot?.draft.taskReferences).toEqual([]);

    completedView.unmount();
    const checkingStore = new FakeComposerStore(snapshot(), "");
    const checkingView = renderTaskComposer(checkingStore, [], false);
    fireEvent.click(
      screen.getByRole("button", { name: "Attach task fixture" }),
    );
    expect(
      checkingView.container.querySelector(
        '[aria-label="Attached tasks"] [data-state="checking"]',
      ),
    ).toHaveTextContent("Fallback title");
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
  });

  it("labels a task-only stash with its snapshot title and task count", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    store.replace({
      stashes: [
        {
          id: "task-stash",
          text: "",
          contextExcerpts: [],
          attachments: [],
          taskReferences: [
            {
              taskId: task.id,
              titleSnapshot: "Task title at stash time",
            },
            {
              taskId: "22222222-2222-4222-8222-222222222222",
              titleSnapshot: "Second task title",
            },
          ],
          createdAt: "2026-08-03T10:00:00.000Z",
        },
        {
          id: "blank-title-task-stash",
          text: "",
          contextExcerpts: [],
          attachments: [],
          taskReferences: [
            {
              taskId: "11111111-1111-4111-8111-111111111111",
              titleSnapshot: "   ",
            },
          ],
          createdAt: "2026-08-03T09:00:00.000Z",
        },
      ],
    });
    render(<Composer store={store as unknown as ThreadClientStore} />);

    fireEvent.click(
      screen.getByRole("button", { name: "Open 2 stashed prompts" }),
    );
    const stash = await screen.findByRole("button", {
      name: /Task title at stash time/u,
    });
    expect(stash).toHaveTextContent("Task title at stash time");
    expect(stash).toHaveTextContent("2 tasks");
    expect(stash).not.toHaveTextContent("Empty prompt");
    expect(
      screen.getByRole("button", { name: /^1 task/u }),
    ).not.toHaveTextContent("Empty prompt");
  });

  it("adopts a renamed server descriptor and consumes it by identity through stash", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    store.saveDraft.mockImplementationOnce(async (draft) => ({
      ...draft,
      taskReferences: [
        {
          taskId: task.id,
          titleSnapshot: "Canonical title after rename",
        },
      ],
      revision: draft.revision + 1,
      updatedAt: "2026-08-03T10:00:00.000Z",
    }));
    renderTaskComposer(store, [task]);
    fireEvent.click(
      screen.getByRole("button", { name: "Attach task fixture" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Stash prompt" }));

    await waitFor(() => expect(store.stash).toHaveBeenCalledOnce());
    expect(store.stash.mock.calls[0]?.[0].taskReferences).toEqual([
      {
        taskId: task.id,
        titleSnapshot: "Canonical title after rename",
      },
    ]);
    expect(screen.queryByLabelText("Attached tasks")).not.toBeInTheDocument();
  });

  it("keeps a canonical rename clean through a retained delivery receipt", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    store.saveDraft.mockImplementationOnce(async (draft) => ({
      ...draft,
      taskReferences: [
        {
          taskId: task.id,
          titleSnapshot: "Canonical title after rename",
        },
      ],
      revision: draft.revision + 1,
      updatedAt: "2026-08-03T10:00:00.000Z",
    }));
    store.deliver.mockImplementationOnce(async (mode, draft) => ({
      resolvedDeliveryMode: mode,
      draft: { ...draft, revision: draft.revision + 1, updatedAt: "2026-08-03T10:01:00.000Z" },
    }));
    const view = renderTaskComposer(store, [task]);
    fireEvent.click(
      screen.getByRole("button", { name: "Attach task fixture" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    await waitFor(() => expect(store.deliver).toHaveBeenCalledOnce());
    view.unmount();
    expect(store.saveDraft).toHaveBeenCalledOnce();
  });

  it.each(["save", "delivery"] as const)(
    "refreshes stale task availability after unresolved %s",
    async (phase) => {
      const store = new FakeComposerStore(snapshot(), "");
      const taskStore = refreshableApplicationStore([task], []);
      const unresolved = new ApiError(
        409,
        "task_reference_unresolved",
        "The task no longer exists.",
        false,
      );
      if (phase === "save") {
        store.saveDraft.mockRejectedValueOnce(unresolved);
      } else {
        store.deliver.mockRejectedValueOnce(unresolved);
      }
      renderTaskComposerWithApplicationStore(store, taskStore);
      fireEvent.click(
        screen.getByRole("button", { name: "Attach task fixture" }),
      );
      expect(
        document.querySelector('[data-state="available"]'),
      ).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));

      await waitFor(() => expect(taskStore.refresh).toHaveBeenCalledOnce());
      expect(screen.getByText("Missing task")).toBeInTheDocument();
      expect(
        screen.getByText("Remove the missing task before sending."),
      ).toBeInTheDocument();
      expect(
        screen.queryByText("This draft changed in another client"),
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Send message" }),
      ).toBeDisabled();
    },
  );
});

describe("Composer delivery guards", () => {
  it("uses the same delivery selector while idle and during a turn", async () => {
    const store = new FakeComposerStore(snapshot(), "draft");
    render(<Composer store={store as unknown as ThreadClientStore} />);
    expect(openComposerOptions()).toHaveAttribute("aria-expanded", "true");
    const trigger = screen.getByRole("button", { name: "Steer delivery mode" });
    expect(trigger).toHaveTextContent("Steer");
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("menuitemradio", {name: "Queue"}));
    expect(store.updateDeliveryPreference).toHaveBeenCalledWith("queue", 0);
    expect(screen.getByRole("button", {name: "Send message"})).toBeEnabled();
    expect(store.deliver).not.toHaveBeenCalled();

    const running = snapshot("running", false);
    running.capabilities.deliveryModes.push(
      { id: "steer", steerTarget: "turn", label: { text: "Steer" }, available: true },
      { id: "queue", steerTarget: null, label: { text: "Queue" }, available: true },
    );
    act(() => store.replace({
      snapshot: {
        ...store.state.snapshot!,
        runState: running.runState,
        capabilities: running.capabilities,
      },
    }));
    expect(screen.getByRole("button", { name: "Queue delivery mode" })).toBe(trigger);
    expect(trigger).toHaveTextContent("Queue");
    expect(screen.getByRole("button", { name: "Send as Queue" })).toBeEnabled();
  });

  it.each(["click", "Enter"] as const)("sends through %s during a retry delay without changing the busy delivery preference", async action => {
    const pending = retryPendingSnapshot();
    pending.thread.deliveryPreference = { mode: "queue", revision: 1 };
    const store = new FakeComposerStore(pending, "Replace the delayed retry with this input");
    render(<Composer store={store as unknown as ThreadClientStore} />);
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
    expect(screen.getByRole("button", { name: /^Stop$/ })).toBeEnabled();
    openComposerOptions();
    expect(screen.getByRole("button", { name: "Queue delivery mode" })).toHaveTextContent("Queue");
    expect(screen.queryByRole("button", { name: "Send as Queue" })).not.toBeInTheDocument();
    if (action === "click") fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    else pressEnter(store);
    await waitFor(() => expect(store.deliver).toHaveBeenCalledWith("submit",
      expect.objectContaining({ text: "Replace the delayed retry with this input" }), expect.any(String)));
    expect(store.state.snapshot?.thread.deliveryPreference?.mode).toBe("queue");
  });

  it.each(["", "Send this once"])(
    "chooses and remembers Queue with draft %j",
    async (text) => {
      const active = snapshot("running");
      active.capabilities.deliveryModes = [
        { id: "steer", steerTarget: "turn" as const, label: { text: "Steer" }, available: true },
        { id: "queue", steerTarget: null, label: { text: "Queue" }, available: true },
      ];
      const store = new FakeComposerStore(active, text);
      const view = render(
        <Composer store={store as unknown as ThreadClientStore} />,
      );
      openComposerOptions();
      fireEvent.keyDown(screen.getByRole("button", { name: "Steer delivery mode" }), {
        key: "ArrowDown",
      });
      fireEvent.click(await screen.findByRole("menuitemradio", { name: "Queue" }));
      expect(store.state.snapshot?.thread.deliveryPreference?.mode).toBe("queue");
      expect(store.deliver).not.toHaveBeenCalled();
      expect(composerText(screen.getByRole("textbox", { name: "Message Pi" }))).toBe(
        text,
      );
      if (text) {
        fireEvent.click(screen.getByRole("button", { name: "Send as Queue" }));
        await waitFor(() => expect(store.deliver).toHaveBeenCalledOnce());
        expect(store.deliver.mock.calls[0]?.[0]).toBe("queue");
      } else {
        view.unmount();
        render(<Composer store={store as unknown as ThreadClientStore} />);
      }
      expect(screen.queryByRole("button", { name: "Send as Queue" })).not.toBeInTheDocument();
      await type("Next queued message");
      expect(screen.getByRole("button", { name: "Send as Queue" })).toBeEnabled();
    },
  );

  it("offers delivery modes as radio items and explains an unavailable one", async () => {
    const active = { ...snapshot("running"), runState: "starting" as const };
    active.capabilities.deliveryModes = [
      {
        id: "steer",
        steerTarget: "turn" as const,
        label: { text: "Steer" },
        available: false,
        unavailableReason: { text: "The turn is still starting." },
      },
      { id: "queue", steerTarget: null, label: { text: "Queue" }, available: true },
    ];
    const store = new FakeComposerStore(active, "draft");
    render(<Composer store={store as unknown as ThreadClientStore} />);
    openComposerOptions();
    const trigger = screen.getByRole("button", { name: "Steer delivery mode" });
    fireEvent.keyDown(trigger, { key: "ArrowDown" });

    const group = await screen.findByRole("group", { name: "Delivery mode" });
    const [steer, queue] = within(group).getAllByRole("menuitemradio");
    expect(steer).toHaveAttribute("aria-checked", "true");
    expect(steer).toHaveAttribute("aria-disabled", "true");
    expect(steer).toHaveAttribute("title", "The turn is still starting.");
    expect(within(steer!).getByText("Unavailable")).toHaveAttribute(
      "data-slot",
      "dropdown-menu-item-value",
    );
    expect(queue).toHaveAttribute("aria-checked", "false");

    fireEvent.click(queue!);
    expect(store.state.snapshot?.thread.deliveryPreference?.mode).toBe("queue");
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(
      await screen.findByRole("menuitemradio", { name: "Queue" }),
    ).toHaveAttribute("aria-checked", "true");
  });

  it("preserves Steer through temporary unavailability and keeps Queue selectable", async () => {
    const active = { ...snapshot("running"), runState: "starting" as const };
    active.capabilities.deliveryModes = [
      { id: "steer", steerTarget: "turn" as const, label: { text: "Steer" }, available: false },
      { id: "queue", steerTarget: null, label: { text: "Queue" }, available: true },
    ];
    const store = new FakeComposerStore(active, "draft");
    render(<Composer store={store as unknown as ThreadClientStore} />);
    expect(screen.getByRole("button", { name: "Send as Steer" })).toBeDisabled();
    openComposerOptions();
    fireEvent.keyDown(screen.getByRole("button", { name: "Steer delivery mode" }), {
      key: "ArrowDown",
    });
    expect(
      await screen.findByRole("menuitemradio", { name: "Queue" }),
    ).not.toHaveAttribute("aria-disabled", "true");
    fireEvent.keyDown(screen.getByRole("menuitemradio", { name: "Queue" }), {
      key: "Escape",
    });
    const running = {
      ...store.state.snapshot!,
      runState: "running" as const,
      capabilities: {
        ...active.capabilities,
        deliveryModes: active.capabilities.deliveryModes.map((mode) => ({
          ...mode,
          available: true,
        })),
      },
    };
    act(() => store.replace({ snapshot: running }));
    expect(screen.getByRole("button", { name: "Send as Steer" })).toBeEnabled();
    expect(store.state.snapshot?.thread.deliveryPreference).toBeUndefined();
  });

  const unconfirmedSteerRow = (index: number) => ({
    id: `steer-row-${index}`,
    deliveryOperationId: `steer-${index}`,
    resolvedDeliveryMode: "steer" as const,
    requestedDeliveryMode: "steer" as const,
    sequence: index,
    origin: "user" as const,
    isHead: index === 1,
    state: "dispatching" as const,
    deliveryMode: "steer" as const,
    attachmentCount: 0,
    taskCount: 0,
    preview: { text: `Earlier steer ${index}` },
    createdAt: "2026-07-30T15:00:00.000Z",
  });
  const unconfirmedSteerTransfer = (index: number): PendingComposerTransfer => ({
    operationId: `steer-${index}`,
    mode: "steer",
    captured: {
      text: `Earlier steer ${index}`,
      contextExcerpts: [],
      attachments: [],
      taskReferences: [],
      revision: index,
    },
    capturedPresentation: {},
    startedAt: index,
    presentationSequence: index,
    baselineThreadRevision: 1,
    baselineOrderedTurnIds: [],
    baselineTailTurnItemIds: [],
    acceptanceEvidence: "durably_queued",
    presentation: "pending_steer",
    requestState: "receipt_received",
    authorityState: "queue_owned",
    queuedInputId: `steer-row-${index}`,
    steerPhase: "steering",
    rollbackRequired: false,
    rollbackApplied: false,
    lateMaterializationRequiresComposerReconciliation: false,
    retainTombstoneAfterRollback: false,
  });

  const waitingInput = (index: number): NormalizedThreadSnapshot["queue"][number] => ({
    ...unconfirmedSteerRow(index), id: `queued-${index}`, deliveryOperationId: `send-${index}`,
    requestedDeliveryMode: "queue", resolvedDeliveryMode: "queue", state: "pending", deliveryMode: undefined,
    preview: { text: `Follow-up ${index}` },
  });

  function pausedSnapshot(): NormalizedThreadSnapshot {
    const paused = snapshot("idle");
    paused.thread.threadRevision = 7;
    paused.thread.queuePause = { id: "stop-id", canResume: true };
    paused.queue = [waitingInput(1), waitingInput(2)];
    return paused;
  }

  it.each(["click", "Enter"])("queues a draft via %s without resuming during a provider-initiated turn", async action => {
    const active = snapshot("running");
    const paused = pausedSnapshot();
    active.thread = { ...paused.thread, deliveryPreference: { mode: "steer", revision: 3 } };
    active.queue = paused.queue;
    active.capabilities.deliveryModes = [
      { id: "steer", steerTarget: "conversation", label: { text: "Steer" }, available: true },
      { id: "queue", steerTarget: null, label: { text: "Queue" }, available: true },
    ];
    const store = new FakeComposerStore(active, "");
    render(<Composer store={store as unknown as ThreadClientStore} />);
    expect(screen.getByTestId("queue-paused")).toHaveTextContent(/^Paused$/);
    pressEnter(store);
    expect(store.resumeQueue).not.toHaveBeenCalled();
    await type("Later correction");
    const send = screen.getByRole("button", { name: "Send as Queue" });
    expect(send).toBeEnabled();
    if (action === "click") fireEvent.click(send);
    else pressEnter(store);
    await waitFor(() => expect(store.deliver).toHaveBeenCalledExactlyOnceWith(
      "queue", expect.objectContaining({ text: "Later correction" }), expect.any(String),
      { kind: "preference", revision: 3 },
    ));
    expect(store.resumeQueue).not.toHaveBeenCalled();
    expect(store.updateDeliveryPreference).not.toHaveBeenCalled();
  });

  it.each(["click", "Enter"])("resumes a paused queue via %s without staging a blank message", async action => {
    const store = new FakeComposerStore(pausedSnapshot(), "");
    const onImmediateSend = vi.fn();
    render(<Composer store={store as unknown as ThreadClientStore} onImmediateSend={onImmediateSend} />);
    expect(screen.getByTestId("queue-paused")).toHaveTextContent("Paused");
    expect(screen.getByText("Follow-up 1")).toBeVisible();
    expect(screen.getByText("Follow-up 2")).toBeVisible();
    const send = screen.getByRole("button", { name: "Send 2 waiting messages" });
    expect(send).toBeEnabled();
    if (action === "click") fireEvent.click(send);
    else pressEnter(store);
    await waitFor(() => expect(store.resumeQueue).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ pauseId: "stop-id", expectedThreadRevision: 7 }),
      expect.objectContaining({ text: "", revision: 1 }),
      expect.any(String),
    ));
    expect(store.saveDraft).not.toHaveBeenCalled();
    expect(store.stageComposerTransfer).not.toHaveBeenCalled();
    expect(store.deliver).not.toHaveBeenCalled();
    expect(onImmediateSend).not.toHaveBeenCalled();
  });

  it.each(["click", "Enter"])("appends the exact saved draft and resumes a paused queue via %s", async action => {
    const store = new FakeComposerStore(pausedSnapshot(), "");
    render(<Composer store={store as unknown as ThreadClientStore} />);
    await type("New correction");
    expect(store.resumeQueue).not.toHaveBeenCalled();
    expect(store.deliver).not.toHaveBeenCalled();
    const send = screen.getByRole("button", { name: "Send draft with 2 waiting messages" });
    expect(send).toBeEnabled();
    if (action === "click") fireEvent.click(send);
    else pressEnter(store);
    await waitFor(() => expect(store.deliver).toHaveBeenCalledExactlyOnceWith(
      "queue", expect.objectContaining({ text: "New correction", revision: 2 }),
      expect.any(String), { kind: "resume_queue", pauseId: "stop-id", expectedThreadRevision: 7 },
    ));
    expect(store.resumeQueue).not.toHaveBeenCalled();
    expect(store.updateDeliveryPreference).not.toHaveBeenCalled();
  });

  it("counts only waiting members and resumes past visible nonblocking failures", async () => {
    const paused = pausedSnapshot();
    paused.queue = [
      { ...waitingInput(1), state: "failed", resolvedDeliveryMode: "steer", nonBlockingFailure: true },
      { ...waitingInput(2), state: "failed", origin: "agent_result", failureReason: "not_sent", nonBlockingFailure: true },
      { ...waitingInput(3), batchMembers: ["First", "Second", "Third"].map(id => ({
        queuedInputId: id, deliveryOperationId: `op-${id}`, preview: { text: id },
      })) },
    ];
    const store = new FakeComposerStore(paused, "");
    render(<Composer store={store as unknown as ThreadClientStore} />);
    expect(screen.getByText("Delivery not confirmed")).toBeVisible();
    expect(screen.getByText("Delivery failed")).toBeVisible();
    expect(screen.getByRole("button", { name: "Send 3 waiting messages" })).toBeEnabled();
    expect(screen.getByTestId("queue-paused")).toHaveTextContent("Press Send to resume");
    pressEnter(store);
    await waitFor(() => expect(store.resumeQueue).toHaveBeenCalledOnce());
    expect(store.deliver).not.toHaveBeenCalled();
  });

  it("allows an empty resume at capacity but blocks partial drafts and appends without room", async () => {
    const paused = pausedSnapshot();
    paused.queue = Array.from({ length: 500 }, (_, index) => waitingInput(index + 1));
    const store = new FakeComposerStore(paused, "");
    render(<Composer store={store as unknown as ThreadClientStore} />);
    expect(screen.getByRole("button", { name: "Send 500 waiting messages" })).toBeEnabled();
    await type("A new draft");
    expect(screen.getByRole("button", { name: "Send draft with 500 waiting messages" })).toBeDisabled();
    pressEnter(store);
    expect(store.deliver).not.toHaveBeenCalled();
    expect(store.resumeQueue).not.toHaveBeenCalled();
  });

  it("leaves a draft containing only an unannotated excerpt in place while paused", () => {
    const store = new FakeComposerStore(pausedSnapshot(), "");
    store.replaceDraft({ text: "", contextExcerpts: [contextExcerpt], revision: 2 });
    render(<Composer store={store as unknown as ThreadClientStore} />);
    expect(screen.getByRole("button", { name: "Send 2 waiting messages" })).toBeDisabled();
    pressEnter(store);
    expect(store.resumeQueue).not.toHaveBeenCalled();
    expect(store.deliver).not.toHaveBeenCalled();
  });

  it("prevents a second Send while resuming and preserves newly typed text", async () => {
    const store = new FakeComposerStore(pausedSnapshot(), "");
    let release!: () => void;
    store.resumeQueue.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    render(<Composer store={store as unknown as ThreadClientStore} />);
    pressEnter(store);
    await waitFor(() => expect(store.resumeQueue).toHaveBeenCalledOnce());
    pressEnter(store);
    await type("Later words");
    expect(screen.getByRole("button", { name: "Send draft with 2 waiting messages" })).toBeDisabled();
    await act(async () => release());
    expect(screen.getByRole("textbox")).toHaveTextContent("Later words");
    expect(store.resumeQueue).toHaveBeenCalledOnce();
    expect(store.deliver).not.toHaveBeenCalled();
  });

  it("waits for confirmation of settlement or recovery before a paused Send", () => {
    const paused = pausedSnapshot();
    paused.thread.queuePause = { id: "stop-id", canResume: false };
    const store = new FakeComposerStore(paused, "");
    render(<Composer store={store as unknown as ThreadClientStore} />);
    const send = screen.getByRole("button", { name: "Send 2 waiting messages" });
    expect(send).toBeDisabled();
    pressEnter(store);
    expect(store.resumeQueue).not.toHaveBeenCalled();
    const unavailable = pausedSnapshot();
    unavailable.capabilities.deliveryModes[0]!.available = false;
    act(() => store.replace({ snapshot: unavailable }));
    expect(send).toBeDisabled();
    const failed = pausedSnapshot();
    failed.queue.unshift({ ...waitingInput(0), state: "failed", failureReason: "not_sent", resolvedDeliveryMode: "steer" });
    act(() => store.replace({ snapshot: failed }));
    expect(send).toBeDisabled();
    expect(screen.getByTestId("queue-paused")).toHaveTextContent("Restore this input");
  });

  it("uses a preference changed on another client to steer past waiting Queue and Submit entries", async () => {
    const active = snapshot("running");
    active.thread.deliveryPreference = { mode: "queue", revision: 3 };
    active.queue = [waitingInput(1), { ...waitingInput(2), resolvedDeliveryMode: "submit" }];
    active.capabilities.deliveryModes = [
      { id: "steer", steerTarget: "conversation", label: { text: "Steer" }, available: true },
      { id: "queue", steerTarget: null, label: { text: "Queue" }, available: true },
    ];
    const store = new FakeComposerStore(active, "Course correction");
    render(<Composer store={store as unknown as ThreadClientStore} />);
    expect(screen.getByRole("button", { name: "Send as Queue" })).toBeEnabled();
    act(() => store.replace({ snapshot: { ...store.state.snapshot!,
      thread: { ...active.thread, deliveryPreference: { mode: "steer", revision: 4 } },
    } }));
    expect(screen.getByRole("button", { name: "Send as Steer" })).toBeEnabled();
    pressEnter(store);
    await waitFor(() => expect(store.deliver).toHaveBeenCalledWith(
      "steer", expect.objectContaining({ text: "Course correction" }), expect.any(String), { kind: "preference", revision: 4 },
    ));
    expect(screen.getByText("Follow-up 1")).toBeVisible();
    expect(screen.getByText("Follow-up 2")).toBeVisible();
    expect(store.updateDeliveryPreference).not.toHaveBeenCalled();
  });

  it.each(["idle", "running"] as const)("allows keyboard delivery while %s with a failed report still visible", async runState => {
    const active = snapshot(runState);
    if (runState === "running") {
      active.capabilities.deliveryModes = [
        { id: "steer", steerTarget: "turn", label: { text: "Steer" }, available: true },
        { id: "queue", steerTarget: null, label: { text: "Queue" }, available: true },
      ];
    }
    const report = {
      ...waitingInput(1), origin: "agent_result" as const, state: "failed" as const, failureReason: "not_sent" as const,
      inputOrigin: { kind: "agent_result" as const, callbackId: "callback", sourceThreadId: "agent", sourceThreadLabel: { text: "Worker" } },
    };
    active.queue = [report];
    const store = new FakeComposerStore(active, "Continue");
    const onImmediateSend = vi.fn();
    render(<Composer store={store as unknown as ThreadClientStore} onImmediateSend={onImmediateSend} />);
    const send = screen.getByRole("button", { name: runState === "running" ? "Send as Steer" : "Send message" });
    if (runState === "running") {
      expect(send).toBeDisabled();
      pressEnter(store);
      expect(store.deliver).not.toHaveBeenCalled();
    }
    act(() => store.replace({ snapshot: { ...store.state.snapshot!, queue: [{ ...report, nonBlockingFailure: true }] } }));
    expect(send).toBeEnabled();
    pressEnter(store);
    await waitFor(() => expect(store.deliver).toHaveBeenCalledOnce());
    expect(store.deliver.mock.calls[0]?.[0]).toBe(runState === "running" ? "steer" : "submit");
    expect(onImmediateSend).toHaveBeenCalledTimes(runState === "idle" ? 1 : 0);
    expect(screen.getByRole("button", { name: "Retry agent result: Follow-up 1" })).toBeEnabled();
  });

  it.each(["retry_wait", "uncertain", "failed"] as const)("admits another Steer during automatic recovery (%s)", async state => {
    const active = snapshot("running");
    active.capabilities.deliveryModes = [
      { id: "steer", steerTarget: "turn", label: { text: "Steer" }, available: true },
      { id: "queue", steerTarget: null, label: { text: "Queue" }, available: true },
    ];
    active.queue = [{
      ...unconfirmedSteerRow(1), state, deliveryMode: state === "uncertain" ? "steer" : undefined,
      nonBlockingFailure: state === "failed" ? true : undefined,
      diagnostic: { text: "The device did not respond." },
    }];
    const store = new FakeComposerStore(active, "Another correction");
    render(<Composer store={store as unknown as ThreadClientStore} />);
    expect(screen.getByText(state === "failed" ? "Delivery not confirmed" : "Pending steer")).toBeVisible();
    expect(screen.queryByTestId("queue-paused")).toBeNull();
    expect(screen.getByRole("button", { name: "Send as Steer" })).toBeEnabled();
    pressEnter(store);
    await waitFor(() => expect(store.deliver).toHaveBeenCalledOnce());
    expect(store.deliver.mock.calls[0]?.[0]).toBe("steer");
    expect(screen.getByText("Earlier steer 1")).toBeVisible();
  });

  it("rechecks Steer against queue changes without disabling a full queue's head promotion", () => {
    const active = snapshot("running");
    active.capabilities.deliveryModes = [
      { id: "steer", steerTarget: "turn", label: { text: "Steer" }, available: true },
      { id: "queue", steerTarget: null, label: { text: "Queue" }, available: true },
    ];
    const store = new FakeComposerStore(active, "Course correction");
    const { container } = render(<Composer store={store as unknown as ThreadClientStore} />);
    const send = screen.getByRole("button", { name: "Send as Steer" });
    const setQueue = (queue: NormalizedThreadSnapshot["queue"]) => act(() => store.replace({
      snapshot: { ...store.state.snapshot!, queue },
    }));
    const ordinary = waitingInput(1);
    for (const row of [
      { ...ordinary, state: "failed" as const },
      { ...ordinary, state: "retry_wait" as const },
      { ...ordinary, state: "dispatching" as const, deliveryMode: "submit" as const },
      { ...ordinary, state: "uncertain" as const, deliveryMode: "submit" as const },
      { ...ordinary, origin: "automatic_retry" as const, inputOrigin: { kind: "automatic_retry" as const } },
    ]) {
      setQueue([row]);
      expect(send).toBeDisabled();
      pressEnter(store);
    }
    expect(store.deliver).not.toHaveBeenCalled();
    setQueue([ordinary, { ...unconfirmedSteerRow(2), state: "pending", deliveryMode: undefined }]);
    expect(send).toBeEnabled();
    setQueue([ordinary, ...Array.from({ length: 499 }, (_, index) =>
      ({ ...waitingInput(index + 2), origin: "automation" as const }))]);
    expect(send).toBeDisabled();
    expect(send.title).toContain("queue is full");
    expect(container.querySelector(".pending-input-steer")).toBeEnabled();
    setQueue([ordinary]);
    expect(send).toBeEnabled();
  });

  it("keeps Steer and Queue available while two earlier Steers await materialization", async () => {
    const active = snapshot("running");
    active.capabilities.deliveryModes = [
      { id: "steer", steerTarget: "turn" as const, label: { text: "Steer" }, available: true },
      { id: "queue", steerTarget: null, label: { text: "Queue" }, available: true },
    ];
    active.queue = [unconfirmedSteerRow(1), unconfirmedSteerRow(2)];
    const store = new FakeComposerStore(active, "Third steer");
    store.replace({
      pendingComposerTransfers: [
        unconfirmedSteerTransfer(1),
        unconfirmedSteerTransfer(2),
      ],
    });
    render(<Composer store={store as unknown as ThreadClientStore} />);

    expect(screen.getAllByText("Steering")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Send as Steer" })).toBeEnabled();
    openComposerOptions();
    fireEvent.keyDown(screen.getByRole("button", { name: "Steer delivery mode" }), {
      key: "ArrowDown",
    });
    expect(
      await screen.findByRole("menuitemradio", { name: "Queue" }),
    ).not.toHaveAttribute("aria-disabled", "true");
    fireEvent.keyDown(screen.getByRole("menuitemradio", { name: "Queue" }), {
      key: "Escape",
    });

    fireEvent.click(screen.getByRole("button", { name: "Send as Steer" }));
    await waitFor(() =>
      expect(store.deliver).toHaveBeenCalledWith(
        "steer",
        expect.objectContaining({ text: "Third steer" }),
        expect.any(String),
        { kind: "preference", revision: 0 },
      ),
    );
  });

  it("sends at idle behind unconfirmed Steers when the server offers Send", async () => {
    const idle = snapshot("idle");
    idle.queue = [unconfirmedSteerRow(1), unconfirmedSteerRow(2)];
    const store = new FakeComposerStore(idle, "Next turn");
    store.replace({
      pendingComposerTransfers: [
        unconfirmedSteerTransfer(1),
        unconfirmedSteerTransfer(2),
      ],
    });
    render(<Composer store={store as unknown as ThreadClientStore} />);

    const send = screen.getByRole("button", { name: "Send message" });
    expect(send).toBeEnabled();
    fireEvent.click(send);
    await waitFor(() =>
      expect(store.deliver).toHaveBeenCalledWith(
        "submit",
        expect.objectContaining({ text: "Next turn" }),
        expect.any(String),
      ),
    );
  });

  it("keeps Send disabled at idle behind unconfirmed Steers when the server withholds it", () => {
    const idle = snapshot("idle", false);
    idle.queue = [unconfirmedSteerRow(1), unconfirmedSteerRow(2)];
    const store = new FakeComposerStore(idle, "Next turn");
    store.replace({
      pendingComposerTransfers: [
        unconfirmedSteerTransfer(1),
        unconfirmedSteerTransfer(2),
      ],
    });
    render(<Composer store={store as unknown as ThreadClientStore} />);

    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
  });

  it("uses Queue when Steer is unsupported without replacing the saved preference", async () => {
    const active = snapshot("running");
    active.thread.deliveryPreference = { mode: "steer", revision: 2 };
    active.capabilities.deliveryModes = [
      { id: "queue", steerTarget: null, label: { text: "Queue" }, available: true },
    ];
    const store = new FakeComposerStore(active, "draft");
    const view = render(
      <Composer store={store as unknown as ThreadClientStore} />,
    );
    expect(screen.getByRole("button", { name: "Send as Queue" })).toBeEnabled();
    openComposerOptions();
    const trigger = screen.getByRole("button", { name: "Queue delivery mode" });
    expect(trigger).toHaveTextContent("Queue");
    fireEvent.keyDown(trigger, {
      key: "ArrowDown",
    });
    const queue = await screen.findByRole("menuitemradio", { name: "Queue" });
    expect(queue).toHaveAttribute("aria-checked", "true");
    expect(
      screen.queryByRole("menuitemradio", { name: "Steer" }),
    ).not.toBeInTheDocument();
    fireEvent.click(queue);
    expect(store.updateDeliveryPreference).not.toHaveBeenCalled();
    expect(store.state.snapshot?.thread.deliveryPreference?.mode).toBe("steer");
    view.unmount();
    active.capabilities.deliveryModes.push({
      id: "steer",
      steerTarget: "turn" as const,
      label: { text: "Steer" },
      available: true,
    });
    render(
      <Composer
        store={
          new FakeComposerStore(active, "draft") as unknown as ThreadClientStore
        }
      />,
    );
    expect(screen.getByRole("button", { name: "Send as Steer" })).toBeEnabled();
  });

  it("preserves local typing and activity while run-state action capabilities catch up", async () => {
    const active = snapshot("running");
    active.capabilities.deliveryModes = [{ id: "steer", steerTarget: "turn" as const, label: { text: "Steer" }, available: true }];
    const store = Object.assign(new FakeComposerStore(active, "draft"), { awaitingRunStateCapabilities: false });
    const { container } = render(<Composer store={store as unknown as ThreadClientStore} />);
    const input = screen.getByRole("textbox");
    input.focus();
    act(() => {
      store.awaitingRunStateCapabilities = true;
      store.replace({ authoritative: false });
    });
    expect(input).toHaveAttribute("contenteditable", "true");
    expect(input).toHaveFocus();
    expect(container.querySelector(".input-activity-bar")).toHaveClass("visible");
    expect(screen.getByRole("button", { name: "Send as Steer" })).toBeDisabled();
    await replaceComposerText(input, "kept typing");
    expect(composerText(input)).toBe("kept typing");
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    act(() => {
      store.awaitingRunStateCapabilities = false;
      store.replace({ authoritative: true });
    });
    expect(input).toHaveFocus();
    expect(screen.getByRole("button", { name: "Send as Steer" })).toBeEnabled();
    expect(store.deliver).not.toHaveBeenCalled();
  });

  it("shows activity optimistically from Send until the submitted message settles", () => {
    const store = new FakeComposerStore(snapshot("idle"), "");
    const { container } = render(
      <Composer store={store as unknown as ThreadClientStore} />,
    );
    const activityBar = container.querySelector(".input-activity-bar");
    expect(activityBar).not.toHaveClass("visible");
    const draft = { text: "Start", contextExcerpts: [], attachments: [], taskReferences: [], revision: 1 };
    act(() => store.stageComposerTransfer("submit-in-flight", "submit", draft));
    expect(activityBar).toHaveClass("visible");
    act(() => store.updateTransfer("submit-in-flight", { requestState: "request_failed" }));
    expect(activityBar).not.toHaveClass("visible");
    act(() => store.updateTransfer("submit-in-flight", { requestState: "receipt_received" }));
    expect(activityBar).toHaveClass("visible");
    act(() => store.updateTransfer("submit-in-flight", { authorityState: "materialized" }));
    expect(activityBar).not.toHaveClass("visible");
    // Queued input is waiting, not being worked on.
    act(() => store.stageComposerTransfer("queued", "queue", draft));
    expect(activityBar).not.toHaveClass("visible");
  });

  it("suppresses stale activity while reconnecting until live authority returns", () => {
    const store = new FakeComposerStore(snapshot("running"), "");
    const { container } = render(
      <Composer store={store as unknown as ThreadClientStore} />,
    );
    const activityBar = container.querySelector(".input-activity-bar");

    expect(activityBar).toHaveClass("visible");

    act(() => {
      store.replace({ connection: "reconnecting", authoritative: false });
    });
    expect(activityBar).not.toHaveClass("visible");

    act(() => store.replace({ connection: "connected" }));
    expect(activityBar).not.toHaveClass("visible");

    act(() => store.replace({ authoritative: true }));
    expect(activityBar).toHaveClass("visible");
  });

  it("keeps a healthy submit queue row visible while Codex TUI hides the transcript", () => {
    const queuedSnapshot: NormalizedThreadSnapshot = {
      ...snapshot(),
      queue: [
        {
          id: "queued-submit",
          deliveryOperationId: "submit-operation",
          sequence: 1,
          state: "dispatching",
          deliveryMode: "submit",
          resolvedDeliveryMode: "submit",
          origin: "user",
          isHead: true,
          preview: { text: "Immediate submit" },
          attachmentCount: 0,
          taskCount: 0,
          createdAt: "2026-08-08T01:00:00.000Z",
        },
      ],
    };
    const store = new FakeComposerStore(queuedSnapshot, "Immediate submit");
    store.stageComposerTransfer(
      "submit-operation",
      "submit",
      store.state.snapshot!.draft,
    );

    const view = render(
      <ChatViewVisibilityContext.Provider value={false}>
        <Composer store={store as unknown as ThreadClientStore} />
      </ChatViewVisibilityContext.Provider>,
    );

    expect(
      document.querySelector('[data-delivery-operation-id="submit-operation"]'),
    ).toHaveTextContent("Sending");

    view.rerender(
      <ChatViewVisibilityContext.Provider value>
        <Composer store={store as unknown as ThreadClientStore} />
      </ChatViewVisibilityContext.Provider>,
    );
    expect(screen.queryByTestId("pending-input-strip")).not.toBeInTheDocument();
  });

  it("persists an empty dirty draft, blocks same-tab edits, and installs a structured queued input", async () => {
    // A focus attempt made inside the restoration promise would run against a
    // disabled editor and be lost before React commits the unlocked state.
    vi.stubGlobal(
      "requestAnimationFrame",
      vi.fn((callback: FrameRequestCallback) => {
        callback(0);
        return 1;
      }),
    );
    const queuedSnapshot: NormalizedThreadSnapshot = {
      ...snapshot(),
      queue: [
        {
          id: "queued-1",
          deliveryOperationId: "delivery-queued-1",
          sequence: 1,
          state: "pending",
          resolvedDeliveryMode: "queue",
          origin: "user",
          isHead: true,
          preview: { text: "Restore this prompt" },
          attachmentCount: 1,
          taskCount: 0,
          createdAt: "2026-08-08T01:00:00.000Z",
        },
      ],
    };
    const store = new FakeComposerStore(queuedSnapshot, "clear me");
    let releaseRestore!: (draft: NormalizedDraft) => void;
    store.restoreQueuedInput.mockImplementation(
      () =>
        new Promise<NormalizedDraft>((resolve) => {
          releaseRestore = resolve;
        }),
    );
    render(<Composer store={store as unknown as ThreadClientStore} />);
    await type("");

    fireEvent.click(
      screen.getByRole("button", {
        name: "Restore queued input to composer: Restore this prompt",
      }),
    );

    await waitFor(() =>
      expect(store.restoreQueuedInput).toHaveBeenCalledWith(
        "queued-1",
        expect.objectContaining({
          text: "",
          contextExcerpts: [],
          attachments: [],
          revision: 2,
        }),
      ),
    );
    expect(store.saveDraft).toHaveBeenCalledWith(
      expect.objectContaining({ text: "", revision: 1 }),
    );
    const textbox = screen.getByRole("textbox");
    expect(textbox).toHaveAttribute("contenteditable", "false");
    await userEvent.type(textbox, "must not be lost");
    expect(composerText(textbox)).toBe("");
    // jsdom permits a click to focus contenteditable="false". Begin the
    // restore outside the editor to check when automatic focus returns.
    textbox.blur();

    act(() => store.replace({ authoritative: false }));
    await act(async () =>
      releaseRestore({
        text: "restored with structure",
        selectedSkillId: "skill-review",
        contextExcerpts: [contextExcerpt],
        taskReferences: [],
        attachments: [
          {
            id: "d0739b85-4f1b-4c40-b364-51e5093f128b",
            fileName: "diagram.png",
            kind: "image",
            mediaType: "image/png",
            byteSize: 128,
          },
        ],
        revision: 3,
      }),
    );

    expect(composerText(textbox)).toBe("restored with structure");
    expect(textbox).toHaveAttribute("contenteditable", "false");
    expect(textbox).not.toHaveFocus();
    expect(screen.getByTestId("selected-skill")).toHaveTextContent(
      "Review Changes",
    );
    expect(screen.getByText("answer.ts")).toBeInTheDocument();
    expect(screen.getByText("diagram.png")).toBeInTheDocument();
    act(() => store.replace({ authoritative: true }));
    expect(textbox).toHaveAttribute("contenteditable", "true");
    await waitFor(() => expect(textbox).toHaveFocus());
  });

  it("does not overwrite a retained pending-Steer recovery draft when Restore looks empty", () => {
    const queuedSnapshot: NormalizedThreadSnapshot = {
      ...snapshot("running"),
      queue: [
        {
          id: "queued-1",
          deliveryOperationId: "delivery-queued-1",
          sequence: 1,
          state: "pending",
          resolvedDeliveryMode: "queue",
          origin: "user",
          isHead: true,
          preview: { text: "Restore this prompt" },
          attachmentCount: 0,
          taskCount: 0,
          createdAt: "2026-08-08T01:00:00.000Z",
        },
      ],
    };
    const store = new FakeComposerStore(queuedSnapshot, "Retained by Pi");
    store.replaceDraft({
      text: "Retained by Pi",
      attachments: [
        {
          id: "d0739b85-4f1b-4c40-b364-51e5093f128b",
          fileName: "retained.png",
          kind: "image",
          mediaType: "image/png",
          byteSize: 128,
        },
      ],
      revision: 1,
    });
    store.state = {
      ...store.state,
      pendingComposerTransfers: [
        {
          operationId: "pending-steer-1",
          mode: "steer",
          captured: store.state.snapshot!.draft,
          capturedPresentation: {},
          startedAt: Date.now(),
          presentationSequence: 1,
          baselineThreadRevision: 0,
          baselineOrderedTurnIds: [],
          baselineTailTurnItemIds: [],
          acceptanceEvidence: "accepted",
          presentation: "pending_steer",
          requestState: "receipt_received",
          authorityState: "client_only",
          steerPhase: "steering",
          rollbackRequired: false,
          rollbackApplied: false,
          lateMaterializationRequiresComposerReconciliation: false,
          retainTombstoneAfterRollback: false,
        },
      ],
    };

    render(<Composer store={store as unknown as ThreadClientStore} />);

    expect(composerText(screen.getByRole("textbox"))).toBe("");
    const restore = screen.getByRole("button", {
      name: "Restore queued input to composer: Restore this prompt",
    });
    expect(restore).toBeDisabled();
    expect(restore).toHaveAttribute(
      "title",
      "Wait for the retained delivery draft to settle before restoring a queued input.",
    );
    fireEvent.click(restore);
    expect(store.saveDraft).not.toHaveBeenCalled();
    expect(store.restoreQueuedInput).not.toHaveBeenCalled();
    expect(store.state.snapshot?.draft.text).toBe("Retained by Pi");
    expect(store.state.snapshot?.draft.attachments).toHaveLength(1);
  });

  it("uploads a picked file before linking and delivering its durable reference", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    const { container } = render(
      <Composer store={store as unknown as ThreadClientStore} />,
    );
    const file = new File(["payload"], "notes.bin", {
      type: "application/octet-stream",
    });

    fireEvent.change(container.querySelector('input[type="file"]')!, {
      target: { files: [file] },
    });

    await screen.findByText("notes.bin");
    await waitFor(() =>
      expect(store.uploadComposerAttachment).toHaveBeenCalledOnce(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(store.deliver).toHaveBeenCalledOnce());
    expect(store.deliver.mock.calls[0]![1].attachments).toEqual([
      expect.objectContaining({ fileName: "notes.bin", byteSize: file.size }),
    ]);
  });

  it("keeps the verified local thumbnail while draft linking is delayed", async () => {
    vi.useFakeTimers();
    try {
      const createObjectURL = vi.fn(() => "blob:composer-local-preview");
      vi.stubGlobal("URL", {
        ...URL,
        createObjectURL,
        revokeObjectURL: vi.fn(),
      });
      const store = new FakeComposerStore(snapshot(), "");
      let releaseSave!: () => void;
      store.saveDraft.mockImplementation(
        (draft) =>
          new Promise((resolve) => {
            releaseSave = () =>
              resolve({
                ...draft,
                revision: draft.revision + 1,
                updatedAt: "2026-07-30T15:01:00.000Z",
              });
          }),
      );
      const { container } = render(
        <Composer store={store as unknown as ThreadClientStore} />,
      );
      const file = new File(
        [
          new Uint8Array([
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0x49,
            0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1,
          ]),
        ],
        "preview.png",
        { type: "image/png" },
      );

      fireEvent.change(container.querySelector('input[type="file"]')!, {
        target: { files: [file] },
      });
      await act(async () => vi.advanceTimersByTimeAsync(0));
      expect(store.uploadComposerAttachment).toHaveBeenCalledOnce();
      expect(container.querySelector("img")).toHaveAttribute(
        "src",
        "blob:composer-local-preview",
      );

      await act(async () => vi.advanceTimersByTimeAsync(2_000));
      expect(store.saveDraft).toHaveBeenCalledOnce();
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      expect(container.querySelector("img")).toHaveAttribute(
        "src",
        "blob:composer-local-preview",
      );
      expect(store.loadComposerAttachmentContent).not.toHaveBeenCalled();

      await act(async () => releaseSave());
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an admitted native picker selection across stream suspension and orders Skill before Attach", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    const { container } = render(
      <Composer store={store as unknown as ThreadClientStore} />,
    );
    const skillButton = getSkillTrigger();
    const attachmentButton = screen.getByRole("button", {
      name: "Attach files",
    });
    expect(
      skillButton.compareDocumentPosition(attachmentButton) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);

    fireEvent.click(attachmentButton);
    act(() => {
      store.replace({ connection: "reconnecting", authoritative: false });
    });
    expect(attachmentButton).toBeDisabled();

    fireEvent.change(container.querySelector('input[type="file"]')!, {
      target: { files: [new File(["payload"], "resume.bin")] },
    });

    await screen.findByText("resume.bin");
    await waitFor(() =>
      expect(store.uploadComposerAttachment).toHaveBeenCalledOnce(),
    );
    expect(
      screen.queryByText("The message composer is unavailable."),
    ).not.toBeInTheDocument();
  });

  it("accepts focused paste and composer drop without replacing prompt text", async () => {
    const store = new FakeComposerStore(snapshot(), "keep this text");
    render(<Composer store={store as unknown as ThreadClientStore} />);
    const input = screen.getByRole("textbox");

    fireEvent.paste(input, {
      clipboardData: {
        files: [new File(["one"], "pasted.bin")],
        getData: () => "",
      },
    });
    await screen.findByText("pasted.bin");

    fireEvent.drop(screen.getByTestId("composer"), {
      dataTransfer: {
        files: [new File(["two"], "dropped.bin")],
        items: [{ kind: "file" }],
      },
    });
    await screen.findByText("dropped.bin");

    expect(composerText(input)).toBe("keep this text");
    expect(store.uploadComposerAttachment).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["its name", "photo.png"],
    ["its path", "/Users/me/Pictures/photo.png"],
    ["its file URL", "file:///C:/Users/me/My%20Pictures/photo.png"],
    ["its Windows path", "C:\\Users\\me\\photo.png"],
  ])("pastes a copied file as an attachment without %s as text", async (_label, text) => {
    const store = new FakeComposerStore(snapshot(), "keep this text");
    render(<Composer store={store as unknown as ThreadClientStore} />);
    const input = screen.getByRole("textbox");

    const pasted = fireEvent.paste(input, {
      clipboardData: {
        files: [new File(["png"], "photo.png", { type: "image/png" })],
        getData: (type: string) => (type === "text/plain" ? text : ""),
      },
    });

    expect(pasted).toBe(false);
    await waitFor(() =>
      expect(store.uploadComposerAttachment).toHaveBeenCalledOnce(),
    );
    expect(composerText(input)).toBe("keep this text");
  });

  it("inserts accompanying clipboard text when pasting a file", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    render(<Composer store={store as unknown as ThreadClientStore} />);
    const input = screen.getByRole("textbox");

    fireEvent.paste(input, {
      clipboardData: {
        files: [new File(["png"], "cells.png", { type: "image/png" })],
        getData: (type: string) =>
          type === "text/plain" ? "Region\tRevenue\nNorth\t42" : "",
      },
    });

    expect(composerText(input)).toBe("Region\tRevenue\nNorth\t42");
    await waitFor(() =>
      expect(store.uploadComposerAttachment).toHaveBeenCalledOnce(),
    );
  });

  it("rejects a fifth image before upload while retaining the four-image allowance", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    const { container } = render(
      <Composer store={store as unknown as ThreadClientStore} />,
    );
    const files = Array.from(
      { length: 5 },
      (_, index) =>
        new File([`image-${index}`], `image-${index}.png`, {
          type: "image/png",
        }),
    );

    fireEvent.change(container.querySelector('input[type="file"]')!, {
      target: { files },
    });

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "at most 4 images",
    );
    await waitFor(() =>
      expect(store.uploadComposerAttachment).toHaveBeenCalledTimes(4),
    );
  });

  it("shows active-turn Send for an attachment while it uploads and after it is ready", async () => {
    const running = snapshot("running", false);
    running.capabilities.deliveryModes = [{ id: "queue", steerTarget: null, label: { text: "Queue" }, available: true }];
    const store = new FakeComposerStore(running, "");
    let finishUpload!: () => void;
    const upload = new Promise<void>(resolve => { finishUpload = resolve; });
    const completeUpload = store.uploadComposerAttachment.getMockImplementation()!;
    store.uploadComposerAttachment.mockImplementation(async (...args) => {
      await upload;
      return completeUpload(...args);
    });
    const { container } = render(<Composer store={store as unknown as ThreadClientStore} />);
    const send = { name: "Send as Queue" };
    expect(screen.getByRole("button", { name: "Stop" })).toBeVisible();
    expect(screen.queryByRole("button", send)).not.toBeInTheDocument();

    fireEvent.change(container.querySelector('input[type="file"]')!, {
      target: { files: [new File(["data"], "follow-up.bin")] },
    });
    await screen.findByText("follow-up.bin");
    expect(screen.getByRole("button", send)).toBeDisabled();

    await act(async () => finishUpload());
    await waitFor(() => expect(screen.getByRole("button", send)).toBeEnabled());
    expect(composerText(screen.getByRole("textbox"))).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Remove attachment: follow-up.bin" }));
    expect(screen.queryByRole("button", send)).not.toBeInTheDocument();
  });

  it("blocks delivery and stash until an upload is removed", async () => {
    let uploadSignal: AbortSignal | undefined;
    const store = new FakeComposerStore(snapshot(), "");
    store.replace({
      stashes: [
        {
          id: "stash-during-upload",
          text: "restore later",
          contextExcerpts: [],
          taskReferences: [],
          attachments: [],
          createdAt: "2026-07-30T14:00:00.000Z",
        },
      ],
    });
    store.uploadComposerAttachment.mockImplementation(
      async (_id, _file, signal) => {
        uploadSignal = signal;
        return await new Promise<never>(() => undefined);
      },
    );
    const { container } = render(
      <Composer store={store as unknown as ThreadClientStore} />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Open 1 stashed prompts" }),
    );
    const restoreButton = await screen.findByRole("button", {
      name: /restore later/u,
    });
    expect(restoreButton).toBeEnabled();
    await type("send after removal");
    fireEvent.change(container.querySelector('input[type="file"]')!, {
      target: { files: [new File(["data"], "pending.bin")] },
    });
    await screen.findByText("pending.bin");
    await waitFor(() => expect(uploadSignal).toBeDefined());

    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Open 1 stashed prompts" }),
    ).toBeDisabled();
    expect(restoreButton).toBeDisabled();
    const registeredFlush = store.registerDraftFlush.mock.calls.at(-1)?.[0];
    expect(registeredFlush).toBeDefined();
    await expect(registeredFlush!()).rejects.toThrow(
      "Wait for attachment uploads to finish",
    );
    expect(store.saveDraft).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: "Remove attachment: pending.bin" }),
    );

    expect(uploadSignal?.aborted).toBe(true);
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
    expect(
      screen.getByRole("button", { name: "Open 1 stashed prompts" }),
    ).toBeEnabled();
    expect(
      screen.getByRole("button", { name: /restore later/u }),
    ).toBeEnabled();
  });

  it("stages context into the canonical draft and requires a request before send", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    renderComposerWithContext(store);

    fireEvent.click(screen.getByRole("button", { name: "Attach fixture" }));
    expect(screen.getByText("answer.ts")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();

    await type("Please explain this");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() =>
      expect(store.saveDraft).toHaveBeenCalledWith({
        text: "Please explain this",
        contextExcerpts: [contextExcerpt],
        taskReferences: [],
        attachments: [],
        revision: 1,
      }),
    );
  });

  it("allows an annotated context-only request and removes attached context", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    renderComposerWithContext(store, "Explain the behavior");

    fireEvent.click(screen.getByRole("button", { name: "Attach fixture" }));
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Remove answer.ts" }));
    expect(screen.queryByText("answer.ts")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
  });

  it.each(["submit", "steer", "queue"] as const)("merges a noted excerpt with the draft and uses the composer %s action", async (mode) => {
    const active = snapshot(mode === "submit" ? "idle" : "running");
    if (mode !== "submit") active.thread.deliveryPreference = { mode, revision: 1 };
    active.capabilities.deliveryModes = mode === "submit"
      ? [{ id: "submit", steerTarget: null, label: { text: "Send" }, available: true }]
      : [
          { id: "steer", steerTarget: "turn" as const, label: { text: "Steer" }, available: true },
          { id: "queue", steerTarget: null, label: { text: "Queue" }, available: true },
        ];
    const store = new FakeComposerStore(active, "Review this draft");
    store.replaceDraft({
      text: "Review this draft",
      contextExcerpts: [consumedContextExcerpt],
      revision: 1,
    });
    const immediateExcerpt = {
      ...contextExcerpt,
      note: "Explain this selection.",
    };
    render(
      <ComposerDraftProvider threadId="thread-1" workspaceId="workspace-1">
        <ImmediateContextExcerptFixture excerpt={immediateExcerpt} />
        <Composer store={store as unknown as ThreadClientStore} />
      </ComposerDraftProvider>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Attach and send fixture" }),
    );
    await waitFor(() => expect(store.deliver).toHaveBeenCalledOnce());
    expect(store.deliver.mock.calls[0]?.[0]).toBe(mode);
    expect(store.deliver.mock.calls[0]?.[1]).toMatchObject({
      text: "Review this draft",
      contextExcerpts: [consumedContextExcerpt, immediateExcerpt],
    });
    expect(screen.queryByText("answer.ts")).not.toBeInTheDocument();
  });

  it("keeps the context-excerpt consumer registered while typing", async () => {
    const registerConsumer = vi.spyOn(
      ComposerDraftCoordinator.prototype,
      "registerConsumer",
    );
    const store = new FakeComposerStore(snapshot(), "");
    renderComposerWithContext(store);

    expect(registerConsumer).toHaveBeenCalledOnce();
    await type("Keep this registration stable");
    expect(registerConsumer).toHaveBeenCalledOnce();
  });

  it("rejects an unavailable active-thread delivery without staging or clearing the draft", () => {
    const active = snapshot("running");
    active.capabilities.deliveryModes = [
      { id: "steer", steerTarget: "turn" as const, label: { text: "Steer" }, available: false },
    ];
    const store = new FakeComposerStore(active, "Keep this draft");
    const immediateExcerpt = {
      ...contextExcerpt,
      note: "Explain this selection.",
    };
    render(
      <ComposerDraftProvider threadId="thread-1" workspaceId="workspace-1">
        <ImmediateContextExcerptFixture excerpt={immediateExcerpt} />
        <Composer store={store as unknown as ThreadClientStore} />
      </ComposerDraftProvider>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Attach and send fixture" }),
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The composer’s current send action is unavailable for this thread.",
    );
    expect(store.deliver).not.toHaveBeenCalled();
    expect(screen.queryByText("answer.ts")).not.toBeInTheDocument();
    expect(composerText(screen.getByRole("textbox", { name: "Message Pi" }))).toBe(
      "Keep this draft",
    );
  });

  it("keeps context staged while an earlier delivery is in flight", async () => {
    const store = new FakeComposerStore(snapshot(), "first message");
    const releaseDeliver = holdNextDelivery(store);
    const view = renderComposerWithContext(store);

    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(store.deliver).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "Attach fixture" }));
    expect(screen.getByText("answer.ts")).toBeInTheDocument();

    await act(async () => releaseDeliver());
    expect(screen.getByText("answer.ts")).toBeInTheDocument();
    view.unmount();
    expect(store.saveDraft).toHaveBeenCalledWith({
      text: "",
      contextExcerpts: [contextExcerpt],
      taskReferences: [],
      attachments: [],
      revision: 2,
    });
  });

  it("stages Steer feedback and clears atomically before draft persistence", async () => {
    const active = snapshot("running");
    active.capabilities.deliveryModes = [
      { id: "steer", steerTarget: "turn" as const, label: { text: "Steer" }, available: true },
    ];
    const store = new FakeComposerStore(active, "");
    let releaseSave!: () => void;
    store.saveDraft.mockImplementationOnce(
      (draft) =>
        new Promise((resolve) => {
          releaseSave = () =>
            resolve({
              ...draft,
              revision: draft.revision + 1,
              updatedAt: "2026-07-30T15:01:00.000Z",
            });
        }),
    );
    render(<Composer store={store as unknown as ThreadClientStore} />);

    await type("Steer while the tool runs");
    fireEvent.click(screen.getByRole("button", { name: "Send as Steer" }));
    expect(screen.getByText("Sending steer")).toBeVisible();
    expect(composerText(screen.getByRole("textbox"))).toBe("");
    expect(store.deliver).not.toHaveBeenCalled();

    await waitFor(() => expect(store.saveDraft).toHaveBeenCalledOnce());
    await act(async () => releaseSave());
    await waitFor(() => expect(screen.getByText("Steering")).toBeVisible());
    expect(composerText(screen.getByRole("textbox"))).toBe("");
  });

  it("stages idle Send with one operation ID and clears before draft persistence", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    let releaseSave!: () => void;
    store.saveDraft.mockImplementationOnce(
      (draft) =>
        new Promise((resolve) => {
          releaseSave = () =>
            resolve({
              ...draft,
              revision: draft.revision + 1,
              updatedAt: "2026-08-13T20:00:00.000Z",
            });
        }),
    );
    const releaseThread = vi.fn();
    const retainThreadForSend = vi.fn(() => releaseThread);
    const onImmediateSend = vi.fn();
    render(
      <Composer
        store={store as unknown as ThreadClientStore}
        retainThreadForSend={retainThreadForSend}
        onImmediateSend={onImmediateSend}
      />,
    );

    await type("instant message");

    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    expect(composerText(screen.getByRole("textbox"))).toBe("");
    expect(store.stageComposerTransfer).toHaveBeenCalledOnce();
    expect(store.state.pendingComposerTransfers[0]?.captured.text).toBe(
      "instant message",
    );
    const operationId = store.state.pendingComposerTransfers[0]!.operationId;
    expect(onImmediateSend).toHaveBeenCalledWith(operationId);
    expect(retainThreadForSend).toHaveBeenCalledOnce();
    expect(releaseThread).not.toHaveBeenCalled();
    expect(store.deliver).not.toHaveBeenCalled();

    await waitFor(() => expect(store.saveDraft).toHaveBeenCalledOnce());
    await act(async () => releaseSave());
    await waitFor(() =>
      expect(store.deliver).toHaveBeenCalledWith(
        "submit",
        expect.objectContaining({ text: "instant message" }),
        operationId,
      ),
    );
    expect(releaseThread).toHaveBeenCalledOnce();
  });

  it("discards late dictation without copying content or changing focus", async () => {
    setDiagnosticCategoryEnabled("composer_input", true);
    const store = new FakeComposerStore(snapshot(), "private dictated message");
    render(<Composer store={store as unknown as ThreadClientStore} />);
    const input = screen.getByRole("textbox");
    input.focus();
    fireEvent.compositionStart(input, { data: "private dictated message" });
    const send = screen.getByRole("button", { name: "Send message" });
    fireEvent.pointerDown(send);
    fireEvent.click(send);
    expect(composerText(input)).toBe("");
    expect(input).toHaveFocus();
    fireEvent.compositionEnd(input, { data: "private late sentence" });
    await replaceComposerText(input, "private late sentence", {
      data: "private late sentence",
      inputType: "insertCompositionText",
      isComposing: true,
    });
    await waitFor(() => expect(store.deliver).toHaveBeenCalledOnce());
    expect(composerText(input)).toBe("");
    expect(input).toHaveFocus();
    const events = readDiagnostics().map(({ event }) => event);
    expect(events).toEqual(
      expect.arrayContaining([
        "focus",
        "compositionstart",
        "send_pointerdown",
        "send_click",
        "send_captured",
        "send_cleared",
        "send_refocus",
        "compositionend",
        "input",
        "composition_update_discarded",
      ]),
    );
    expect(events.indexOf("send_cleared")).toBeLessThan(
      events.indexOf("input"),
    );
    expect(
      readDiagnostics().find(({ event }) => event === "send_cleared")?.details
        .domTextCharacters,
    ).toBe(0);
    expect(exportDiagnostics()).not.toContain("private");
    setDiagnosticCategoryEnabled("composer_input", false);
    const count = readDiagnostics().length;
    await replaceComposerText(input, "another message");
    expect(readDiagnostics()).toHaveLength(count);
  });

  it("preserves typing and paste during the guard and accepts composition at 250 ms", async () => {
    let now = 10_000;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      const store = new FakeComposerStore(snapshot(), "send this");
      render(<Composer store={store as unknown as ThreadClientStore} />);
      const input = screen.getByRole("textbox");
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      await replaceComposerText(input, "new", {
        inputType: "insertText",
      });
      await replaceComposerText(input, "new paste", {
        inputType: "insertFromPaste",
      });
      now += 249;
      await replaceComposerText(input, "stale correction", {
        inputType: "insertCompositionText",
        isComposing: true,
      });
      expect(composerText(input)).toBe("new paste");
      expect(input).toHaveFocus();
      now += 1;
      await replaceComposerText(input, "new dictation", {
        inputType: "insertCompositionText",
        isComposing: true,
      });
      expect(composerText(input)).toBe("new dictation");
      await waitFor(() => expect(store.deliver).toHaveBeenCalledOnce());
      expect(composerText(input)).toBe("new dictation");
    } finally {
      clock.mockRestore();
    }
  });

  it("makes post-send mobile composer refocus browser-configurable", () => {
    const refocusingStore = new FakeComposerStore(snapshot(), "first");
    const firstView = render(
      <Composer store={refocusingStore as unknown as ThreadClientStore} />,
    );
    const firstTextbox = screen.getByRole("textbox");
    const firstSend = screen.getByRole("button", { name: "Send message" });
    firstSend.focus();
    fireEvent.click(firstSend);
    expect(firstTextbox).toHaveFocus();

    firstView.unmount();
    setMobileComposerRefocusAfterSend(false);
    const nonRefocusingStore = new FakeComposerStore(snapshot(), "second");
    render(
      <Composer store={nonRefocusingStore as unknown as ThreadClientStore} />,
    );
    const secondTextbox = screen.getByRole("textbox");
    const secondSend = screen.getByRole("button", { name: "Send message" });
    secondSend.focus();
    fireEvent.click(secondSend);
    expect(secondTextbox).not.toHaveFocus();
  });

  it("preserves desktop post-send refocus when the mobile preference is off", () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        matches: query === "(pointer: fine)",
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
    setMobileComposerRefocusAfterSend(false);
    const store = new FakeComposerStore(snapshot(), "desktop");
    render(<Composer store={store as unknown as ThreadClientStore} />);
    const textbox = screen.getByRole("textbox");
    const send = screen.getByRole("button", { name: "Send message" });
    send.focus();
    fireEvent.click(send);
    expect(textbox).toHaveFocus();
  });

  it("snapshots the truthful skill fallback before the catalog resolves", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    store.state = {
      ...store.state,
      snapshot: {
        ...store.state.snapshot!,
        draft: {
          ...store.state.snapshot!.draft,
          selectedSkillId: "skill-review",
        },
      },
    };
    store.listSkills.mockImplementationOnce(() => new Promise(() => undefined));
    render(<Composer store={store as unknown as ThreadClientStore} />);

    expect(screen.getByText("Skill selected")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    expect(store.stageComposerTransfer).toHaveBeenCalledWith(
      expect.any(String),
      "submit",
      expect.objectContaining({ selectedSkillId: "skill-review" }),
      { selectedSkillLabel: "Skill selected" },
    );
  });

  it("stages explicit Queue and clears it in the same committed render", async () => {
    const active = snapshot("running");
    active.capabilities.deliveryModes = [
      { id: "queue", steerTarget: null, label: { text: "Queue" }, available: true },
    ];
    const store = new FakeComposerStore(active, "");
    let releaseSave!: () => void;
    store.saveDraft.mockImplementationOnce(
      (draft) =>
        new Promise((resolve) => {
          releaseSave = () =>
            resolve({
              ...draft,
              revision: draft.revision + 1,
              updatedAt: "2026-08-13T20:00:00.000Z",
            });
        }),
    );
    render(<Composer store={store as unknown as ThreadClientStore} />);

    await type("queue immediately");
    fireEvent.click(screen.getByRole("button", { name: "Send as Queue" }));

    expect(composerText(screen.getByRole("textbox"))).toBe("");
    expect(screen.getByText("queue immediately")).toBeVisible();
    expect(store.stageComposerTransfer).toHaveBeenCalledWith(
      expect.any(String),
      "queue",
      expect.objectContaining({ text: "queue immediately" }),
      {},
    );
    expect(store.deliver).not.toHaveBeenCalled();
    await waitFor(() => expect(store.saveDraft).toHaveBeenCalledOnce());
    await act(async () => releaseSave());
    await waitFor(() => expect(store.deliver).toHaveBeenCalledOnce());
  });

  it("rolls a failed draft save ahead of post-clear text with one exact blank line", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    let rejectSave!: () => void;
    store.saveDraft.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectSave = () => reject(new Error("save failed"));
        }),
    );
    render(<Composer store={store as unknown as ThreadClientStore} />);

    await type("submitted\n");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(composerText(screen.getByRole("textbox"))).toBe("");
    await type("next");
    await waitFor(() => expect(store.saveDraft).toHaveBeenCalledOnce());
    await act(async () => rejectSave());

    await waitFor(() =>
      expect(composerText(screen.getByRole("textbox"))).toBe("submitted\n\n\nnext"),
    );
    expect(store.abandonComposerTransfer).toHaveBeenCalledOnce();
    expect(store.deliver).not.toHaveBeenCalled();
  });

  it("subtracts only unchanged restored IDs after late materialization", async () => {
    const store = new FakeComposerStore(snapshot(), "send with context");
    seedContextExcerpt(store, consumedContextExcerpt);
    let rejectDelivery!: () => void;
    store.deliver.mockImplementationOnce(
      (_mode, _draft, operationId) =>
        new Promise((_resolve, reject) => {
          rejectDelivery = () => {
            store.updateTransfer(operationId, {
              requestState: "request_failed",
              authorityState: "rolled_back_tombstone",
              rollbackRequired: true,
              retainTombstoneAfterRollback: true,
            });
            reject(new Error("request failed after admission was uncertain"));
          };
        }),
    );
    const first = renderComposerWithContext(store);

    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(store.deliver).toHaveBeenCalledOnce());
    await act(async () => rejectDelivery());
    await waitFor(() => expect(screen.getByText("prior.ts")).toBeVisible());

    fireEvent.click(screen.getByRole("button", { name: "Attach fixture" }));
    expect(screen.getByText("answer.ts")).toBeVisible();
    const operationId = store.state.pendingComposerTransfers[0]!.operationId;
    first.unmount();
    renderComposerWithContext(store);
    expect(screen.getByText("prior.ts")).toBeVisible();
    expect(screen.getByText("answer.ts")).toBeVisible();
    act(() => {
      store.updateTransfer(operationId, {
        authorityState: "materialized",
        lateMaterializationRequiresComposerReconciliation: true,
      });
    });

    await waitFor(() =>
      expect(screen.queryByText("prior.ts")).not.toBeInTheDocument(),
    );
    expect(screen.getByText("answer.ts")).toBeVisible();
    expect(
      store.acknowledgeLateComposerTransferReconciliation,
    ).toHaveBeenCalledWith(operationId);
  });

  it("does not mask authority that advances while an unconfirmed Steer draft is retained", async () => {
    const active = snapshot("running");
    active.capabilities.deliveryModes = [
      { id: "steer", steerTarget: "turn" as const, label: { text: "Steer" }, available: true },
    ];
    const store = new FakeComposerStore(active, "uncertain steer");
    store.deliver.mockImplementationOnce(async (_mode, _draft, operationId) => {
      store.updateTransfer(operationId, {
        requestState: "request_failed",
        steerPhase: "unconfirmed",
      });
      throw new Error("connection lost");
    });
    const first = render(
      <Composer store={store as unknown as ThreadClientStore} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Send as Steer" }));
    await waitFor(() =>
      expect(screen.getByText("Steer unconfirmed")).toBeVisible(),
    );
    await type("draft created after clear");
    first.unmount();

    act(() => {
      store.replaceDraft({ text: "new server authority", revision: 2 });
    });
    render(<Composer store={store as unknown as ThreadClientStore} />);

    expect(composerText(screen.getByRole("textbox"))).toBe(
      "draft created after clear",
    );
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "This draft changed in another client",
      ),
    );
  });

  it("protects a mounted ambiguous rollback until exact materialization", async () => {
    const store = new FakeComposerStore(snapshot(), "restore after failure");
    let rejectDelivery!: () => void;
    store.deliver.mockImplementationOnce(
      (_mode, _draft, operationId) =>
        new Promise((_resolve, reject) => {
          rejectDelivery = () => {
            store.updateTransfer(operationId, {
              requestState: "request_failed",
              authorityState: "rolled_back_tombstone",
              rollbackRequired: true,
              retainTombstoneAfterRollback: true,
            });
            reject(new Error("delivery failed"));
          };
        }),
    );
    render(<Composer store={store as unknown as ThreadClientStore} />);

    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(store.deliver).toHaveBeenCalledOnce());
    await act(async () => rejectDelivery());
    await waitFor(() =>
      expect(composerText(screen.getByRole("textbox"))).toBe("restore after failure"),
    );
    const operationId = store.state.pendingComposerTransfers[0]!.operationId;

    act(() => {
      store.replaceDraft({ text: "", revision: 2 });
    });

    await waitFor(() =>
      expect(composerText(screen.getByRole("textbox"))).toBe("restore after failure"),
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
      "This draft changed in another client",
    );
    act(() => {
      store.updateTransfer(operationId, {
        authorityState: "materialized",
        lateMaterializationRequiresComposerReconciliation: true,
      });
    });

    await waitFor(() => expect(composerText(screen.getByRole("textbox"))).toBe(""));
    await waitFor(() =>
      expect(screen.queryByRole("alert")).not.toBeInTheDocument(),
    );
    await type("can deliver after reconciliation");
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
    expect(
      store.acknowledgeLateComposerTransferReconciliation,
    ).toHaveBeenCalledWith(operationId);
  });

  it("protects a remounted ambiguous rollback until exact materialization", async () => {
    const store = new FakeComposerStore(snapshot(), "restore after remount");
    let rejectDelivery!: () => void;
    store.deliver.mockImplementationOnce(
      (_mode, _draft, operationId) =>
        new Promise((_resolve, reject) => {
          rejectDelivery = () => {
            store.updateTransfer(operationId, {
              requestState: "request_failed",
              authorityState: "rolled_back_tombstone",
              rollbackRequired: true,
              retainTombstoneAfterRollback: true,
            });
            reject(new Error("delivery response lost"));
          };
        }),
    );
    const first = render(
      <Composer store={store as unknown as ThreadClientStore} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(store.deliver).toHaveBeenCalledOnce());
    await act(async () => rejectDelivery());
    await waitFor(() =>
      expect(composerText(screen.getByRole("textbox"))).toBe("restore after remount"),
    );
    const operationId = store.state.pendingComposerTransfers[0]!.operationId;
    first.unmount();
    act(() => {
      store.replaceDraft({ text: "", revision: 2 });
    });
    render(<Composer store={store as unknown as ThreadClientStore} />);

    expect(composerText(screen.getByRole("textbox"))).toBe("restore after remount");
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "This draft changed in another client",
      ),
    );
    act(() => {
      store.updateTransfer(operationId, {
        authorityState: "materialized",
        lateMaterializationRequiresComposerReconciliation: true,
      });
    });

    await waitFor(() => expect(composerText(screen.getByRole("textbox"))).toBe(""));
    await waitFor(() =>
      expect(screen.queryByRole("alert")).not.toBeInTheDocument(),
    );
    await type("can deliver after remount reconciliation");
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
    expect(
      store.acknowledgeLateComposerTransferReconciliation,
    ).toHaveBeenCalledWith(operationId);
  });

  it("drops clean-rejection inverse bookkeeping before ordinary remount authority", async () => {
    const store = new FakeComposerStore(snapshot(), "clean rejection");
    store.deliver.mockImplementationOnce(async (_mode, _draft, operationId) => {
      store.updateTransfer(operationId, {
        requestState: "request_failed",
        authorityState: "rolled_back_tombstone",
        rollbackRequired: true,
        retainTombstoneAfterRollback: false,
      });
      throw new ApiError(
        400,
        "invalid_delivery",
        "Delivery was rejected.",
        false,
      );
    });
    const first = render(
      <Composer store={store as unknown as ThreadClientStore} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() =>
      expect(composerText(screen.getByRole("textbox"))).toBe("clean rejection"),
    );
    expect(store.state.pendingComposerTransfers).toEqual([]);
    await type("ordinary draft after rejection");
    first.unmount();

    act(() => {
      store.replaceDraft({ text: "new server authority", revision: 2 });
    });
    render(<Composer store={store as unknown as ThreadClientStore} />);

    expect(composerText(screen.getByRole("textbox"))).toBe("new server authority");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("retains S plus N when a clean rejection settles after unmount", async () => {
    const store = new FakeComposerStore(snapshot(), "pending clean rejection");
    let rejectDelivery!: () => void;
    store.deliver.mockImplementationOnce(
      (_mode, _draft, operationId) =>
        new Promise((_resolve, reject) => {
          rejectDelivery = () => {
            store.updateTransfer(operationId, {
              requestState: "request_failed",
              authorityState: "rolled_back_tombstone",
              rollbackRequired: true,
              retainTombstoneAfterRollback: false,
            });
            reject(
              new ApiError(
                400,
                "invalid_delivery",
                "Delivery was rejected.",
                false,
              ),
            );
          };
        }),
    );
    const first = render(
      <Composer store={store as unknown as ThreadClientStore} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(store.deliver).toHaveBeenCalledOnce());
    await type("next draft");
    first.unmount();
    await act(async () => rejectDelivery());

    render(<Composer store={store as unknown as ThreadClientStore} />);
    expect(composerText(screen.getByRole("textbox"))).toBe(
      "pending clean rejection\n\nnext draft",
    );
  });

  it("retains late inverse state when ambiguous Submit settles after unmount", async () => {
    const store = new FakeComposerStore(snapshot(), "possibly accepted");
    let rejectDelivery!: () => void;
    store.deliver.mockImplementationOnce(
      (_mode, _draft, operationId) =>
        new Promise((_resolve, reject) => {
          rejectDelivery = () => {
            store.updateTransfer(operationId, {
              requestState: "request_failed",
              authorityState: "rolled_back_tombstone",
              rollbackRequired: true,
              retainTombstoneAfterRollback: true,
            });
            reject(new Error("response dropped"));
          };
        }),
    );
    const first = render(
      <Composer store={store as unknown as ThreadClientStore} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(store.deliver).toHaveBeenCalledOnce());
    await type("next draft");
    first.unmount();
    await act(async () => rejectDelivery());

    render(<Composer store={store as unknown as ThreadClientStore} />);
    expect(composerText(screen.getByRole("textbox"))).toBe(
      "possibly accepted\n\nnext draft",
    );
    const operationId = store.state.pendingComposerTransfers[0]!.operationId;
    act(() => {
      store.updateTransfer(operationId, {
        authorityState: "materialized",
        lateMaterializationRequiresComposerReconciliation: true,
      });
    });

    await waitFor(() =>
      expect(composerText(screen.getByRole("textbox"))).toBe("next draft"),
    );
  });

  it("keeps an ambiguous Steer out of the composer and blocks its next-draft autosave", async () => {
    vi.useFakeTimers();
    try {
      const active = snapshot("running");
      active.capabilities.deliveryModes = [
        { id: "steer", steerTarget: "turn" as const, label: { text: "Steer" }, available: true },
      ];
      const store = new FakeComposerStore(active, "uncertain steer");
      store.deliver.mockImplementationOnce(
        async (_mode, _draft, operationId) => {
          store.updateTransfer(operationId, {
            requestState: "request_failed",
            steerPhase: "unconfirmed",
          });
          throw new Error("connection lost");
        },
      );
      const first = render(
        <Composer store={store as unknown as ThreadClientStore} />,
      );

      fireEvent.click(screen.getByRole("button", { name: "Send as Steer" }));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByText("Steer unconfirmed")).toBeVisible();
      expect(composerText(screen.getByRole("textbox"))).toBe("");

      await type("new draft while uncertain");
      await act(async () => vi.advanceTimersByTimeAsync(2_000));
      expect(store.saveDraft).not.toHaveBeenCalled();
      expect(composerText(screen.getByRole("textbox"))).toBe(
        "new draft while uncertain",
      );
      expect(screen.queryByDisplayValue(/uncertain steer/u)).toBeNull();

      const operationId = store.state.pendingComposerTransfers[0]!.operationId;
      first.unmount();
      render(<Composer store={store as unknown as ThreadClientStore} />);
      expect(composerText(screen.getByRole("textbox"))).toBe(
        "new draft while uncertain",
      );
      expect(store.saveDraft).not.toHaveBeenCalled();
      act(() => {
        store.updateTransfer(operationId, {
          authorityState: "rolled_back_tombstone",
          rollbackRequired: true,
        });
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(composerText(screen.getByRole("textbox"))).toBe(
        "uncertain steer\n\nnew draft while uncertain",
      );
      await act(async () => vi.advanceTimersByTimeAsync(2_000));
      expect(store.saveDraft).toHaveBeenCalledTimes(1);
      expect(store.saveDraft).toHaveBeenLastCalledWith(
        expect.objectContaining({
          text: "uncertain steer\n\nnew draft while uncertain",
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });


  it.each(["already unconfirmed", "late recovery response", "queue-owned network failure"])("resumes next-draft autosave after exact abandonment: %s", async (race) => {
    vi.useFakeTimers();
    try {
      const active = snapshot("running");
      active.capabilities.deliveryModes = [{ id: "steer", steerTarget: "conversation", label: { text: "Steer" }, available: true }];
      const store = new FakeComposerStore(active, "abandoned contribution");
      let rejectDelivery!: () => void;
      store.deliver.mockImplementationOnce((_mode, draft, operationId) => new Promise<never>((_resolve, reject) => {
        rejectDelivery = () => {
          store.updateTransfer(operationId, { requestState: "request_failed", steerPhase: "unconfirmed" });
          reject(race === "queue-owned network failure" ? new TypeError("lost response") :
            new DeliveryRecoveryRequiredError(false, { ...draft, text: "", revision: draft.revision + 1 }));
        };
      }));
      render(<Composer store={store as unknown as ThreadClientStore} />);
      fireEvent.click(screen.getByRole("button", { name: "Send as Steer" }));
      await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
      const operationId = store.state.pendingComposerTransfers[0]!.operationId;
      if (race === "queue-owned network failure") {
        act(() => store.updateTransfer(operationId, { authorityState: "queue_owned" }));
      }
      if (race !== "late recovery response") {
        await act(async () => rejectDelivery());
        expect(screen.getByText("Steer unconfirmed")).toBeVisible();
      }
      await type("Only the new draft");
      act(() => store.abandonComposerTransfer(operationId));
      if (race === "late recovery response") await act(async () => rejectDelivery());
      await act(async () => vi.advanceTimersByTimeAsync(2_000));
      expect(screen.queryByText("Steer unconfirmed")).toBeNull();
      expect(composerText(screen.getByRole("textbox"))).toBe("Only the new draft");
      expect(store.saveDraft).toHaveBeenLastCalledWith(expect.objectContaining({ text: "Only the new draft" }));
      expect(store.deliver).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it("keeps Pi's retained draft as the sync base while remounting a blank composer", async () => {
    const active = snapshot("running");
    active.capabilities.deliveryModes = [
      { id: "steer", steerTarget: "turn" as const, label: { text: "Steer" }, available: true },
    ];
    const store = new FakeComposerStore(active, "Retained by Pi");
    store.deliver.mockImplementationOnce(async (_mode, draft, operationId) => {
      store.updateTransfer(operationId, { steerPhase: "steering" });
      return { draft, resolvedDeliveryMode: "steer" };
    });
    const first = render(
      <Composer store={store as unknown as ThreadClientStore} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Send as Steer" }));
    await waitFor(() => expect(composerText(screen.getByRole("textbox"))).toBe(""));
    expect(store.state.snapshot?.draft.text).toBe("Retained by Pi");
    const savesBeforeRemount = store.saveDraft.mock.calls.length;

    first.unmount();
    render(<Composer store={store as unknown as ThreadClientStore} />);
    expect(composerText(screen.getByRole("textbox"))).toBe("");
    expect(store.saveDraft).toHaveBeenCalledTimes(savesBeforeRemount);

    store.replace({
      pendingComposerTransfers: store.state.pendingComposerTransfers.map(
        (transfer) => ({
          ...transfer,
          steerPhase: "unconfirmed" as const,
        }),
      ),
    });
    expect(composerText(screen.getByRole("textbox"))).toBe("");

    await type("The next draft remains editable");
    expect(composerText(screen.getByRole("textbox"))).toBe(
      "The next draft remains editable",
    );
    expect(screen.getByRole("button", { name: "Send as Steer" })).toBeDisabled();
  });

  it("removes sent context but keeps a newly staged excerpt in flight", async () => {
    const store = new FakeComposerStore(snapshot(), "send this");
    seedContextExcerpt(store, consumedContextExcerpt);
    const releaseDeliver = holdNextDelivery(store);
    const view = renderComposerWithContext(store);

    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(store.deliver).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "Attach fixture" }));
    await act(async () => releaseDeliver());

    expect(screen.queryByText("prior.ts")).not.toBeInTheDocument();
    expect(screen.getByText("answer.ts")).toBeInTheDocument();
    view.unmount();
    expect(store.saveDraft).toHaveBeenCalledWith({
      text: "",
      contextExcerpts: [contextExcerpt],
      taskReferences: [],
      attachments: [],
      revision: 2,
    });
  });

  it("uses a recovery draft receipt without resurrecting submitted context", async () => {
    const store = new FakeComposerStore(snapshot(), "recover this");
    seedContextExcerpt(store, consumedContextExcerpt);
    let releaseRecovery!: () => void;
    store.deliver.mockImplementation(
      () =>
        new Promise<never>((_resolve, reject) => {
          releaseRecovery = () =>
            reject(
              new DeliveryRecoveryRequiredError(false, {
                text: "",
                contextExcerpts: [],
                taskReferences: [],
                attachments: [],
                revision: 2,
              }),
            );
        }),
    );
    const view = renderComposerWithContext(store);

    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(store.deliver).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "Attach fixture" }));
    await act(async () => releaseRecovery());

    expect(screen.queryByText("prior.ts")).not.toBeInTheDocument();
    expect(screen.getByText("answer.ts")).toBeInTheDocument();
    view.unmount();
    expect(store.saveDraft).toHaveBeenCalledWith({
      text: "",
      contextExcerpts: [contextExcerpt],
      taskReferences: [],
      attachments: [],
      revision: 2,
    });
  });

  it("removes stashed context but keeps a newly staged excerpt in flight", async () => {
    const store = new FakeComposerStore(snapshot(), "stash this");
    seedContextExcerpt(store, consumedContextExcerpt);
    let releaseStash!: () => void;
    store.stash.mockImplementation(
      () =>
        new Promise<NormalizedDraft>((resolve) => {
          releaseStash = () =>
            resolve({
              text: "",
              contextExcerpts: [],
              taskReferences: [],
              attachments: [],
              revision: 2,
            });
        }),
    );
    const view = renderComposerWithContext(store);

    fireEvent.click(screen.getByRole("button", { name: "Stash prompt" }));
    await waitFor(() => expect(store.stash).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "Attach fixture" }));
    await act(async () => releaseStash());

    expect(screen.queryByText("prior.ts")).not.toBeInTheDocument();
    expect(screen.getByText("answer.ts")).toBeInTheDocument();
    view.unmount();
    expect(store.saveDraft).toHaveBeenCalledWith({
      text: "",
      contextExcerpts: [contextExcerpt],
      taskReferences: [],
      attachments: [],
      revision: 2,
    });
  });

  it("rejects staging when the full composer aggregate would exceed its bound", () => {
    const store = new FakeComposerStore(snapshot(), "x".repeat(262_140));
    renderComposerWithContext(store);

    fireEvent.click(screen.getByRole("button", { name: "Attach fixture" }));
    expect(screen.queryByText("answer.ts")).not.toBeInTheDocument();
  });
  it("focuses the text input when its desktop host requests autofocus", () => {
    const store = new FakeComposerStore(snapshot(), "");
    render(
      <Composer store={store as unknown as ThreadClientStore} autoFocus />,
    );

    expect(screen.getByRole("textbox")).toHaveFocus();
  });

  it.each(["", "keep this draft"])(
    "lets an unhandled Escape blur the composer with draft %j",
    (draft) => {
      const store = new FakeComposerStore(snapshot(), draft);
      render(
        <Composer store={store as unknown as ThreadClientStore} autoFocus />,
      );
      const composer = screen.getByRole("textbox", { name: "Message Pi" });
      expect(composer).toHaveFocus();

      expect(fireEvent.keyDown(composer, { key: "Escape" })).toBe(false);
      expect(composer).not.toHaveFocus();
    },
  );

  it("keeps composer focus when an open overlay owns Escape", () => {
    const store = new FakeComposerStore(snapshot(), "");
    render(
      <Composer store={store as unknown as ThreadClientStore} autoFocus />,
    );
    const composer = screen.getByRole("textbox", { name: "Message Pi" });
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.dataset.state = "open";
    document.body.append(dialog);

    expect(fireEvent.keyDown(composer, { key: "Escape" })).toBe(true);
    expect(composer).toHaveFocus();
  });

  it("advertises sidebar navigation only while the whole composer is empty", () => {
    const emptyStore = new FakeComposerStore(snapshot(), "");
    const emptyView = render(
      <Composer store={emptyStore as unknown as ThreadClientStore} />,
    );
    expect(screen.getByRole("textbox", { name: "Message Pi" })).toHaveAttribute(
      "data-sidebar-navigation-when-empty",
      "true",
    );

    emptyView.unmount();
    const draftStore = new FakeComposerStore(snapshot(), "keep this draft");
    render(<Composer store={draftStore as unknown as ThreadClientStore} />);
    expect(
      screen.getByRole("textbox", { name: "Message Pi" }),
    ).not.toHaveAttribute("data-sidebar-navigation-when-empty");
  });

  it.each([
    ["AltGraph", { key: "AltGraph" }],
    [
      "right-key location",
      {
        key: "Alt",
        location: KeyboardEvent.DOM_KEY_LOCATION_RIGHT,
      },
    ],
    ["AltRight code", { key: "Unidentified", code: "AltRight" }],
  ] as const)(
    "focuses the composer on the initial %s keydown when enabled",
    (_label, init) => {
      setRightOptionFocusesComposer(true);
      const store = new FakeComposerStore(snapshot(), "");
      render(
        <>
          <input aria-label="Other editor" />
          <Composer store={store as unknown as ThreadClientStore} />
        </>,
      );
      screen.getByLabelText("Other editor").focus();

      const event = dispatchWindowKeyDown({
        bubbles: true,
        cancelable: true,
        ...init,
      });

      expect(screen.getByRole("textbox", { name: "Message Pi" })).toHaveFocus();
      expect(event.defaultPrevented).toBe(true);
    },
  );

  it("retains the draft without consuming right Option while the workspace is inactive", () => {
    setRightOptionFocusesComposer(true);
    const store = new FakeComposerStore(snapshot(), "retained draft");
    const content = (active: boolean) => <><input aria-label="Settings field" />
      <Composer active={active} store={store as unknown as ThreadClientStore} /></>;
    const view = render(content(true));
    const draft = screen.getByRole("textbox", { name: "Message Pi" });
    view.rerender(content(false));
    const settings = screen.getByLabelText("Settings field");
    settings.focus();
    const event = dispatchWindowKeyDown({ key: "Alt", code: "AltRight", cancelable: true });
    expect(event.defaultPrevented).toBe(false);
    expect(settings).toHaveFocus();
    view.rerender(content(true));
    expect(screen.getByRole("textbox", { name: "Message Pi" })).toBe(draft);
    expect(composerText(draft)).toBe("retained draft");
    dispatchWindowKeyDown({ key: "Alt", code: "AltRight" });
    expect(draft).toHaveFocus();
  });

  it("applies the right-Option setting immediately without a remount", () => {
    const store = new FakeComposerStore(snapshot(), "");
    render(
      <>
        <input aria-label="Other editor" />
        <Composer store={store as unknown as ThreadClientStore} />
      </>,
    );
    const other = screen.getByLabelText("Other editor");
    other.focus();

    const disabledEvent = dispatchWindowKeyDown({
      key: "Alt",
      code: "AltRight",
      bubbles: true,
      cancelable: true,
    });
    expect(other).toHaveFocus();
    expect(disabledEvent.defaultPrevented).toBe(false);

    setRightOptionFocusesComposer(true);
    dispatchWindowKeyDown({ key: "Alt", code: "AltRight" });
    expect(screen.getByRole("textbox", { name: "Message Pi" })).toHaveFocus();
  });

  it.each([
    ["a repeated right Alt", { key: "Alt", code: "AltRight", repeat: true }],
    [
      "left Alt",
      {
        key: "Alt",
        code: "AltLeft",
        location: KeyboardEvent.DOM_KEY_LOCATION_LEFT,
      },
    ],
  ] as const)("ignores %s", (_label, init) => {
    setRightOptionFocusesComposer(true);
    const store = new FakeComposerStore(snapshot(), "");
    render(
      <>
        <input aria-label="Other editor" />
        <Composer store={store as unknown as ThreadClientStore} />
      </>,
    );
    const other = screen.getByLabelText("Other editor");
    other.focus();

    const event = dispatchWindowKeyDown({
      bubbles: true,
      cancelable: true,
      ...init,
    });

    expect(other).toHaveFocus();
    expect(event.defaultPrevented).toBe(false);
  });

  it("does not focus or consume right Alt when the composer is disabled", () => {
    setRightOptionFocusesComposer(true);
    const store = new FakeComposerStore(snapshot(), "");
    render(
      <>
        <input aria-label="Other editor" />
        <Composer store={store as unknown as ThreadClientStore} disabled />
      </>,
    );
    const other = screen.getByLabelText("Other editor");
    other.focus();

    const event = dispatchWindowKeyDown({
      key: "Alt",
      code: "AltRight",
      bubbles: true,
      cancelable: true,
    });

    expect(other).toHaveFocus();
    expect(screen.getByRole("textbox", { name: "Message Pi" })).toHaveAttribute("contenteditable", "false");
    expect(event.defaultPrevented).toBe(false);
  });


  it.each([false, true])("opens mobile skills for browsing, with keyboard search override %s", async (keyboard) => {
    vi.stubGlobal("matchMedia", vi.fn(() => ({
      matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    })));
    const store = new FakeComposerStore(snapshot(), "");
    render(<Composer store={store as unknown as ThreadClientStore} />);
    const trigger = getSkillTrigger();
    if (keyboard) fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.click(trigger);
    const dialog = await screen.findByRole("dialog", { name: "Choose a skill" });
    const search = screen.getByRole("searchbox", { name: "Search skills" });
    await waitFor(() => expect(keyboard ? search : dialog).toHaveFocus());
    search.focus();
    fireEvent.change(search, { target: { value: "rev" } });
    expect(search).toHaveFocus();
    expect(await screen.findByRole("button", { name: /Review Changes/u })).toBeInTheDocument();
  });

  it("selects and persists a skill independently from the prompt body", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    render(<Composer store={store as unknown as ThreadClientStore} />);

    fireEvent.click(getSkillTrigger());
    fireEvent.click(
      await screen.findByRole("button", { name: /Review Changes/u }),
    );

    expect(screen.getByTestId("selected-skill")).toHaveTextContent(
      "Review Changes",
    );
    expect(screen.queryByText("$review")).not.toBeInTheDocument();
    await type("please inspect");
    pressEnter(store);

    await waitFor(() =>
      expect(store.saveDraft).toHaveBeenCalledWith({
        text: "please inspect",
        selectedSkillId: "skill-review",
        contextExcerpts: [],
        taskReferences: [],
        attachments: [],
        revision: 1,
      }),
    );
    await waitFor(() =>
      expect(store.deliver).toHaveBeenCalledWith(
        "submit",
        expect.objectContaining({
          text: "please inspect",
          selectedSkillId: "skill-review",
          revision: 2,
        }),
        expect.any(String),
      ),
    );
  });

  it("finds an alias in the skill picker and submits the canonical selection", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    render(<Composer store={store as unknown as ThreadClientStore} />);
    await type("/skill OLD-DIRECTORY");
    fireEvent.click(await screen.findByRole("button", { name: /Review Changes/u }));
    expect(screen.getByTestId("selected-skill")).toHaveTextContent("Review Changes");
    await type("please inspect");
    pressEnter(store);
    await waitFor(() => expect(store.deliver).toHaveBeenCalledWith(
      "submit", expect.objectContaining({ text: "please inspect", selectedSkillId: "skill-review" }), expect.any(String),
    ));
  });

  it("sends a selected skill without requiring prompt text", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    render(<Composer store={store as unknown as ThreadClientStore} />);

    fireEvent.click(getSkillTrigger());
    fireEvent.click(
      await screen.findByRole("button", { name: /Review Changes/u }),
    );
    pressEnter(store);

    await waitFor(() =>
      expect(store.saveDraft).toHaveBeenCalledWith({
        text: "",
        selectedSkillId: "skill-review",
        contextExcerpts: [],
        taskReferences: [],
        attachments: [],
        revision: 1,
      }),
    );
    await waitFor(() =>
      expect(store.deliver).toHaveBeenCalledWith(
        "submit",
        expect.objectContaining({
          text: "",
          selectedSkillId: "skill-review",
          revision: 2,
        }),
        expect.any(String),
      ),
    );
  });

  it.each(["steer", "queue"] as const)(
    "offers skill-only %s delivery while a turn is active",
    async (mode) => {
      const active = snapshot("running");
      active.capabilities.deliveryModes = [
        {
          id: mode,
          steerTarget: mode === "steer" ? "turn" : null,
          label: { text: mode === "steer" ? "Steer" : "Queue" },
          available: true,
        },
      ];
      const store = new FakeComposerStore(active, "");
      render(<Composer store={store as unknown as ThreadClientStore} />);

      fireEvent.click(getSkillTrigger());
      fireEvent.click(
        await screen.findByRole("button", { name: /Review Changes/u }),
      );
      fireEvent.click(
        await screen.findByRole("button", {
          name: mode === "steer" ? "Send as Steer" : "Send as Queue",
        }),
      );

      await waitFor(() =>
        expect(store.deliver).toHaveBeenCalledWith(
          mode,
          expect.objectContaining({
            text: "",
            selectedSkillId: "skill-review",
          }),
          expect.any(String),
          { kind: "preference", revision: 0 },
        ),
      );
    },
  );

  it.each(["steer", "queue"] as const)(
    "preserves conversation-message context through %s delivery",
    async (mode) => {
      const active = snapshot("running");
      active.capabilities.deliveryModes = [
        {
          id: mode,
          steerTarget: mode === "steer" ? "turn" : null,
          label: { text: mode === "steer" ? "Steer" : "Queue" },
          available: true,
        },
      ];
      const store = new FakeComposerStore(active, "");
      renderComposerWithContext(store, undefined, conversationContextExcerpt);

      fireEvent.click(screen.getByRole("button", { name: "Attach fixture" }));
      await type("Use the selected message");
      fireEvent.click(
        await screen.findByRole("button", {
          name: mode === "steer" ? "Send as Steer" : "Send as Queue",
        }),
      );

      await waitFor(() =>
        expect(store.deliver).toHaveBeenCalledWith(
          mode,
          expect.objectContaining({
            text: "Use the selected message",
            contextExcerpts: [conversationContextExcerpt],
          }),
          expect.any(String),
          { kind: "preference", revision: 0 },
        ),
      );
    },
  );

  it.each([false, true])("opens skill search from the normalized /skill picker trigger, mobile %s", async (mobile) => {
    vi.stubGlobal("matchMedia", vi.fn(() => ({
      matches: mobile, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    })));
    const store = new FakeComposerStore(snapshot(), "");
    render(<Composer store={store as unknown as ThreadClientStore} />);

    await type("/skill rev");

    expect(
      await screen.findByRole("searchbox", { name: "Search skills" }),
    ).toHaveValue("rev");
    expect(screen.getByRole("searchbox", { name: "Search skills" })).toHaveFocus();
    expect(
      await screen.findByRole("button", { name: /Review Changes/u }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /tests.*\$tests/i }),
    ).not.toBeInTheDocument();
  });

  it("refreshes on picker open while selected-skill hydration uses ordinary reads", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    store.state = {
      ...store.state,
      snapshot: {
        ...store.state.snapshot!,
        draft: { ...store.state.snapshot!.draft, selectedSkillId: "skill-review" },
      },
    };
    render(<Composer store={store as unknown as ThreadClientStore} />);
    await waitFor(() => expect(store.listSkills).toHaveBeenCalledExactlyOnceWith({ refresh: false }));

    fireEvent.click(getSkillTrigger());
    const dialog = await screen.findByRole("dialog", { name: "Choose a skill" });
    const tests = await within(dialog).findByRole("button", { name: /^tests/u });
    expect(store.listSkills).toHaveBeenNthCalledWith(2, { refresh: true });

    fireEvent.click(tests);
    await waitFor(() => expect(store.listSkills).toHaveBeenCalledTimes(3));
    expect(store.listSkills).toHaveBeenLastCalledWith({ refresh: false });
  });

  it("lists skills as menu rows, checks the selected one and moves between rows by arrow keys", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    store.state = {
      ...store.state,
      snapshot: {
        ...store.state.snapshot!,
        draft: {
          ...store.state.snapshot!.draft,
          selectedSkillId: "skill-review",
        },
      },
    };
    render(<Composer store={store as unknown as ThreadClientStore} />);

    fireEvent.click(getSkillTrigger());
    const dialog = await screen.findByRole("dialog", { name: "Choose a skill" });
    const review = await within(dialog).findByRole("button", {
      name: /Review Changes/u,
    });
    const tests = within(dialog).getByRole("button", { name: /^tests/u });
    // The selection is a trailing check (and weight 500), not a wash.
    expect(review).toHaveAttribute("aria-pressed", "true");
    expect(review.querySelector(".lucide-check")).not.toBeNull();
    expect(tests).toHaveAttribute("aria-pressed", "false");
    expect(tests.querySelector(".lucide-check")).toBeNull();
    expect(
      within(review).getByText("Review the current changes"),
    ).toHaveAttribute("data-slot", "skill-item-description");
    expect(dialog.querySelector('[data-slot="popover-arrow"], svg.popover-arrow')).toBeNull();

    const search = within(dialog).getByRole("searchbox", {
      name: "Search skills",
    });
    expect(search).toHaveAttribute("data-slot", "searchable-select-input");
    search.focus();
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(review).toHaveFocus();
    fireEvent.keyDown(review, { key: "ArrowDown" });
    expect(tests).toHaveFocus();
    fireEvent.keyDown(tests, { key: "ArrowDown" });
    expect(review).toHaveFocus();
    fireEvent.keyDown(review, { key: "End" });
    expect(tests).toHaveFocus();
  });

  it("shows skill loading, failure and no-match states as rows, with a retry", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    let rejectSkills!: (error: Error) => void;
    store.listSkills.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectSkills = reject;
        }),
    );
    render(<Composer store={store as unknown as ThreadClientStore} />);

    fireEvent.click(getSkillTrigger());
    const dialog = await screen.findByRole("dialog", { name: "Choose a skill" });
    expect(await within(dialog).findByRole("status")).toHaveTextContent(
      "Loading skills…",
    );

    await act(async () => rejectSkills(new Error("Skills are offline.")));
    const alert = within(dialog).getByRole("alert");
    expect(alert).toHaveAttribute("data-slot", "callout");
    expect(alert).toHaveTextContent("Skills are offline.");
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(
      await within(dialog).findByRole("button", { name: /Review Changes/u }),
    ).toBeInTheDocument();
    expect(store.listSkills).toHaveBeenCalledTimes(2);
    expect(store.listSkills).toHaveBeenNthCalledWith(1, { refresh: true });
    expect(store.listSkills).toHaveBeenNthCalledWith(2, { refresh: true });

    fireEvent.change(within(dialog).getByRole("searchbox", { name: "Search skills" }), {
      target: { value: "nothing like this" },
    });
    expect(within(dialog).getByRole("status")).toHaveTextContent(
      "No matching skills",
    );
  });

  it("lists stashes as rows with a quiet delete and moves between them by arrow keys", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    store.replace({
      stashes: [
        {
          id: "stash-1",
          text: "first idea",
          contextExcerpts: [],
          taskReferences: [],
          attachments: [],
          createdAt: "2026-07-30T14:00:00.000Z",
        },
        {
          id: "stash-2",
          text: "second idea",
          contextExcerpts: [],
          taskReferences: [],
          attachments: [],
          createdAt: "2026-07-30T13:00:00.000Z",
        },
      ],
    });
    render(<Composer store={store as unknown as ThreadClientStore} />);

    fireEvent.click(
      screen.getByRole("button", { name: "Open 2 stashed prompts" }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Stashed prompts",
    });
    expect(dialog).toHaveAccessibleDescription("Saved only for this thread");
    const list = within(dialog).getByRole("list", { name: "Stashed prompts" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    const first = within(list).getByRole("button", { name: /^first idea/u });
    const second = within(list).getByRole("button", { name: /^second idea/u });
    expect(
      within(first).getByText(/· Restore$/u),
    ).toHaveAttribute("data-slot", "stash-item-description");
    const deletes = within(list).getAllByRole("button", {
      name: "Delete stashed prompt",
    });
    expect(deletes).toHaveLength(2);
    expect(deletes[0]).toHaveAttribute("data-variant", "destructive");

    await waitFor(() => expect(first).toHaveFocus());
    fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(second).toHaveFocus();
    fireEvent.keyDown(second, { key: "ArrowDown" });
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: "End" });
    expect(second).toHaveFocus();

    fireEvent.click(deletes[1]!);
    expect(store.deleteStash).toHaveBeenCalledWith("stash-2");
  });

  it("shows an inline empty state with the stash shortcut when nothing is stashed", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    render(<Composer store={store as unknown as ThreadClientStore} />);

    fireEvent.click(screen.getByRole("button", { name: "Stash prompt" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Stashed prompts",
    });
    const empty = within(dialog)
      .getByText("No stashed prompts")
      .closest('[data-slot="empty-state"]');
    expect(empty).toHaveAttribute("data-variant", "inline");
    expect(empty).toHaveTextContent(
      "Write an idea and press Ctrl/⌘+S to put it aside.",
    );
    expect(within(dialog).queryByRole("list")).toBeNull();
    expect(
      within(dialog).queryByRole("button", { name: "Stash current" }),
    ).toBeNull();
  });

  it("does not send with the Enter that confirms an IME composition after compositionend", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    render(<Composer store={store as unknown as ThreadClientStore} />);
    const input = screen.getByRole("textbox");
    input.focus();

    fireEvent.compositionStart(input, { data: "にほ" });
    await type("日本語");
    fireEvent.compositionEnd(input, { data: "日本語" });
    // Safari reports the confirming Enter after compositionend, with
    // isComposing false and the IME's keyCode 229.
    expect(
      fireEvent.keyDown(input, { key: "Enter", code: "Enter", keyCode: 229 }),
    ).toBe(true);
    await act(async () => undefined);
    expect(store.deliver).not.toHaveBeenCalled();
    expect(composerText(input)).toBe("日本語");

    fireEvent.keyDown(input, { key: "Enter", code: "Enter", keyCode: 13 });
    await waitFor(() => expect(store.deliver).toHaveBeenCalledOnce());
  });

  it("leaves IME Enter and arrows to the composition while the command menu is open", async () => {
    const withCommands = snapshot();
    withCommands.composerCommands = [
      { invocation: "/review", source: "prompt" },
      { invocation: "/release", source: "extension" },
    ];
    const store = new FakeComposerStore(withCommands, "");
    render(<Composer store={store as unknown as ThreadClientStore} />);
    const input = screen.getByRole("textbox");

    await type("/re");
    const [review, release] = within(
      screen.getByRole("listbox", { name: "Commands" }),
    ).getAllByRole("option");
    fireEvent.keyDown(input, { key: "ArrowDown", isComposing: true });
    expect(review).toHaveAttribute("data-active", "true");
    expect(release).not.toHaveAttribute("data-active");
    expect(fireEvent.keyDown(input, { key: "Enter", isComposing: true })).toBe(true);
    expect(fireEvent.keyDown(input, { key: "Tab", keyCode: 229 })).toBe(true);
    expect(composerText(input)).toBe("/re");
    expect(screen.getByRole("listbox", { name: "Commands" })).toBeInTheDocument();

    fireEvent.keyDown(input, { key: "Enter" });
    expect(composerText(input)).toBe("/review ");
  });

  it("lists slash commands as menu rows with one active wash", async () => {
    const withCommands = snapshot();
    withCommands.composerCommands = [
      {
        invocation: "/review",
        source: "prompt",
        description: { text: "Review the diff" },
        argumentHint: { text: "[path]" },
      },
      { invocation: "/release", source: "extension" },
    ];
    const store = new FakeComposerStore(withCommands, "");
    render(<Composer store={store as unknown as ThreadClientStore} />);

    await type("/re");
    const listbox = screen.getByRole("listbox", { name: "Commands" });
    const [review, release] = within(listbox).getAllByRole("option");
    expect(review).toHaveAttribute("aria-selected", "true");
    expect(review).toHaveAttribute("data-active", "true");
    expect(release).not.toHaveAttribute("data-active");
    expect(within(review!).getByText("/review")).toHaveClass("font-mono");
    expect(within(review!).getByText("[path]")).toBeInTheDocument();
    expect(within(review!).getByText("Review the diff")).toHaveAttribute(
      "data-slot",
      "command-menu-item-description",
    );
    expect(within(release!).getByText("extension")).toHaveClass("uppercase");

    // The pointer moves the active row rather than adding a second wash.
    fireEvent.pointerMove(release!, { pointerType: "mouse" });
    expect(release).toHaveAttribute("data-active", "true");
    expect(review).not.toHaveAttribute("data-active");
    expect(screen.getByRole("textbox")).toHaveAttribute(
      "aria-activedescendant",
      release!.id,
    );
  });

  it("shares the fail-closed predicate across Enter and the send path", async () => {
    const onImmediateSend = vi.fn();
    const store = new FakeComposerStore(snapshot(), "");
    render(
      <Composer
        store={store as unknown as ThreadClientStore}
        onImmediateSend={onImmediateSend}
      />,
    );

    pressEnter(store);
    expect(store.deliver).not.toHaveBeenCalled();
    expect(onImmediateSend).not.toHaveBeenCalled();

    await type("eligible");
    act(() => store.replace({ actionPending: true }));
    pressEnter(store);

    act(() =>
      store.replace({
        actionPending: false,
        snapshot: snapshot("idle", false),
      }),
    );
    pressEnter(store);

    act(() => store.replace({ snapshot: snapshot("stopping", true) }));
    pressEnter(store);
    expect(store.deliver).not.toHaveBeenCalled();
    expect(onImmediateSend).not.toHaveBeenCalled();

    act(() => store.replace({ snapshot: snapshot() }));
    pressEnter(store);
    // The send path persists the composer-local draft first, then delivers
    // with the revision the server acknowledged.
    await waitFor(() =>
      expect(store.deliver).toHaveBeenCalledWith(
        "submit",
        expect.objectContaining({ text: "eligible", revision: 2 }),
        expect.any(String),
      ),
    );
    expect(onImmediateSend).toHaveBeenCalledTimes(1);
  });

  it("stashes the current prompt without opening the stash popover", async () => {
    const store = new FakeComposerStore(snapshot(), "Save this for later");
    render(<Composer store={store as unknown as ThreadClientStore} />);

    fireEvent.click(screen.getByRole("button", { name: "Stash prompt" }));

    await waitFor(() =>
      expect(store.stash).toHaveBeenCalledWith({
        text: "Save this for later",
        contextExcerpts: [],
        taskReferences: [],
        attachments: [],
        revision: 1,
      }),
    );
    expect(
      screen.queryByRole("dialog", { name: "Stashed prompts" }),
    ).not.toBeInTheDocument();
  });

  it("admits only one stash mutation while the first request is pending", async () => {
    const store = new FakeComposerStore(snapshot(), "Save this once");
    let releaseStash!: (value: NormalizedDraft) => void;
    store.stash.mockImplementation(
      () =>
        new Promise<NormalizedDraft>((resolve) => {
          releaseStash = resolve;
        }),
    );
    render(<Composer store={store as unknown as ThreadClientStore} />);

    const stashButton = screen.getByRole("button", { name: "Stash prompt" });
    fireEvent.click(stashButton);
    fireEvent.click(stashButton);

    await waitFor(() => expect(store.stash).toHaveBeenCalledOnce());
    await act(async () =>
      releaseStash({
        text: "",
        contextExcerpts: [],
        taskReferences: [],
        attachments: [],
        revision: 2,
      }),
    );
  });

  it("merges a restore with the persisted draft without regressing a newer revision or losing new typing", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    store.replace({
      stashes: [
        {
          id: "stash-1",
          text: "restored",
          contextExcerpts: [],
          taskReferences: [],
          attachments: [],
          createdAt: "2026-07-30T14:00:00.000Z",
        },
      ],
    });
    let releaseRestore!: (value: NormalizedDraft) => void;
    store.restoreStash.mockImplementation(
      () =>
        new Promise<NormalizedDraft>((resolve) => {
          releaseRestore = resolve;
        }),
    );
    const view = render(
      <Composer store={store as unknown as ThreadClientStore} />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Open 1 stashed prompts" }),
    );
    const restoreButton = await screen.findByRole("button", {
      name: /restored/u,
    });
    await type("existing");
    fireEvent.click(restoreButton);
    fireEvent.click(restoreButton);

    await waitFor(() =>
      expect(store.restoreStash).toHaveBeenCalledWith(
        "stash-1",
        expect.objectContaining({ text: "existing", revision: 2 }),
      ),
    );
    expect(store.restoreStash).toHaveBeenCalledOnce();

    await type("next idea");
    act(() =>
      store.replaceDraft({ text: "existing\n\nrestored", revision: 4 }),
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    await act(async () =>
      releaseRestore({
        text: "existing\n\nrestored",
        contextExcerpts: [],
        taskReferences: [],
        attachments: [],
        revision: 3,
      }),
    );
    expect(composerText(screen.getByRole("textbox"))).toBe("next idea");

    view.unmount();
    expect(store.saveDraft).toHaveBeenCalledWith({
      text: "next idea",
      contextExcerpts: [],
      taskReferences: [],
      attachments: [],
      revision: 4,
    });
  });

  it("keeps restored context and context staged while the restore is in flight", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    store.replace({
      stashes: [
        {
          id: "stash-1",
          text: "restore selection",
          contextExcerpts: [consumedContextExcerpt],
          taskReferences: [],
          attachments: [],
          createdAt: "2026-07-30T14:00:00.000Z",
        },
      ],
    });
    let releaseRestore!: (value: NormalizedDraft) => void;
    store.restoreStash.mockImplementation(
      () =>
        new Promise<NormalizedDraft>((resolve) => {
          releaseRestore = resolve;
        }),
    );
    const view = renderComposerWithContext(store);

    fireEvent.click(
      screen.getByRole("button", { name: "Open 1 stashed prompts" }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: /restore selection/u }),
    );
    await waitFor(() => expect(store.restoreStash).toHaveBeenCalledOnce());

    fireEvent.click(screen.getByRole("button", { name: "Attach fixture" }));
    await act(async () =>
      releaseRestore({
        text: "restore selection",
        contextExcerpts: [consumedContextExcerpt],
        taskReferences: [],
        attachments: [],
        revision: 2,
      }),
    );

    expect(screen.getByText("prior.ts")).toBeInTheDocument();
    expect(screen.getByText("answer.ts")).toBeInTheDocument();
    view.unmount();
    expect(store.saveDraft).toHaveBeenCalledWith({
      text: "restore selection",
      contextExcerpts: [consumedContextExcerpt, contextExcerpt],
      taskReferences: [],
      attachments: [],
      revision: 2,
    });
  });

  it("keeps keystrokes out of the store and autosaves after two idle seconds", async () => {
    vi.useFakeTimers();
    try {
      const store = new FakeComposerStore(snapshot(), "");
      render(<Composer store={store as unknown as ThreadClientStore} />);
      const notify = vi.fn();
      store.subscribe(notify);

      await type("hello");
      await type("hello world");

      // Typing is composer-local: no store writes, no subscriber churn, no
      // immediate persistence.
      expect(notify).not.toHaveBeenCalled();
      expect(store.saveDraft).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_999);
      });
      expect(store.saveDraft).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(store.saveDraft).toHaveBeenCalledOnce();
      expect(store.saveDraft).toHaveBeenCalledWith({
        text: "hello world",
        contextExcerpts: [],
        taskReferences: [],
        attachments: [],
        revision: 1,
      });
      // Autosave is silent: still no store state churn.
      expect(notify).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("flushes the typed draft on unmount instead of waiting for the debounce", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    const view = render(
      <Composer store={store as unknown as ThreadClientStore} />,
    );

    await type("unsent thought");
    expect(store.saveDraft).not.toHaveBeenCalled();

    view.unmount();
    expect(store.saveDraft).toHaveBeenCalledOnce();
    expect(store.saveDraft).toHaveBeenCalledWith({
      text: "unsent thought",
      contextExcerpts: [],
      taskReferences: [],
      attachments: [],
      revision: 1,
    });
  });

  describe("page lifecycle and autosave retry", () => {
    afterEach(() => {
      Reflect.deleteProperty(document, "visibilityState");
    });

    const hidePage = () => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => "hidden",
      });
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
    };

    it("flushes the typed draft with keepalive when the page is hidden before the debounce", async () => {
      vi.useFakeTimers();
      try {
        const store = new FakeComposerStore(snapshot(), "");
        render(<Composer store={store as unknown as ThreadClientStore} />);

        await type("closing the tab now");
        hidePage();
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });

        expect(store.saveDraft).toHaveBeenCalledOnce();
        expect(store.saveDraft).toHaveBeenCalledWith(
          {
            text: "closing the tab now",
            contextExcerpts: [],
            taskReferences: [],
            attachments: [],
            revision: 1,
          },
          { keepalive: true },
        );

        // The flushed draft is clean, so the debounce has nothing left to do.
        await act(async () => {
          await vi.advanceTimersByTimeAsync(5_000);
        });
        expect(store.saveDraft).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    });

    it("flushes the typed draft when the page is unloaded", async () => {
      const store = new FakeComposerStore(snapshot(), "");
      render(<Composer store={store as unknown as ThreadClientStore} />);

      await type("reloading");
      act(() => {
        window.dispatchEvent(new Event("pagehide"));
      });

      await waitFor(() =>
        expect(store.saveDraft).toHaveBeenCalledWith(
          {
            text: "reloading",
            contextExcerpts: [],
            taskReferences: [],
            attachments: [],
            revision: 1,
          },
          { keepalive: true },
        ),
      );
    });

    it("sends the page-hide save after an in-flight autosave, at the revision it returns", async () => {
      vi.useFakeTimers();
      try {
        const store = new FakeComposerStore(snapshot(), "");
        let finishAutosave!: () => void;
        store.saveDraft.mockImplementationOnce(
          (draft) =>
            new Promise((resolve) => {
              finishAutosave = () =>
                resolve({
                  ...draft,
                  revision: draft.revision + 1,
                  updatedAt: "2026-07-30T15:01:00.000Z",
                });
            }),
        );
        render(<Composer store={store as unknown as ThreadClientStore} />);

        await type("first part");
        await act(async () => {
          await vi.advanceTimersByTimeAsync(2_000);
        });
        expect(store.saveDraft).toHaveBeenCalledOnce();

        await type("first part, then more");
        act(() => {
          window.dispatchEvent(new Event("pagehide"));
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
        // A save names the revision it replaces, so the newer draft waits for
        // the in-flight save's revision instead of guessing it. A page that
        // unloads before that save answers loses the newer edits.
        expect(store.saveDraft).toHaveBeenCalledOnce();

        await act(async () => {
          finishAutosave();
          await vi.advanceTimersByTimeAsync(0);
        });
        expect(store.saveDraft).toHaveBeenCalledTimes(2);
        expect(store.saveDraft).toHaveBeenLastCalledWith(
          {
            text: "first part, then more",
            contextExcerpts: [],
            taskReferences: [],
            attachments: [],
            revision: 2,
          },
          { keepalive: true },
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not save a clean draft when the page is hidden", async () => {
      const store = new FakeComposerStore(snapshot(), "saved");
      render(<Composer store={store as unknown as ThreadClientStore} />);

      hidePage();
      await act(async () => undefined);

      expect(store.saveDraft).not.toHaveBeenCalled();
    });

    it("retries a failed autosave with backoff without another keystroke", async () => {
      vi.useFakeTimers();
      try {
        const store = new FakeComposerStore(snapshot(), "");
        store.saveDraft.mockRejectedValueOnce(new TypeError("Failed to fetch"));
        render(<Composer store={store as unknown as ThreadClientStore} />);

        await type("survive a network blip");
        await act(async () => {
          await vi.advanceTimersByTimeAsync(2_000);
        });
        expect(store.saveDraft).toHaveBeenCalledOnce();

        await act(async () => {
          await vi.advanceTimersByTimeAsync(3_999);
        });
        expect(store.saveDraft).toHaveBeenCalledOnce();

        await act(async () => {
          await vi.advanceTimersByTimeAsync(1);
        });
        expect(store.saveDraft).toHaveBeenCalledTimes(2);
        expect(store.saveDraft).toHaveBeenLastCalledWith({
          text: "survive a network blip",
          contextExcerpts: [],
          taskReferences: [],
          attachments: [],
          revision: 1,
        });

        // The retry succeeded; nothing else is pending.
        await act(async () => {
          await vi.advanceTimersByTimeAsync(60_000);
        });
        expect(store.saveDraft).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("retries a failed autosave promptly once the thread reconnects", async () => {
      vi.useFakeTimers();
      try {
        const store = new FakeComposerStore(snapshot(), "");
        store.saveDraft
          .mockRejectedValueOnce(new TypeError("Failed to fetch"))
          .mockRejectedValueOnce(new TypeError("Failed to fetch"));
        render(<Composer store={store as unknown as ThreadClientStore} />);

        await type("typed before the server restarted");
        await act(async () => {
          await vi.advanceTimersByTimeAsync(2_000);
        });
        act(() => store.replace({ connection: "reconnecting" }));
        await act(async () => {
          await vi.advanceTimersByTimeAsync(4_000);
        });
        expect(store.saveDraft).toHaveBeenCalledTimes(2);

        // The next backoff step is long; reconnecting retries without it.
        act(() => store.replace({ connection: "connected" }));
        await act(async () => {
          await vi.advanceTimersByTimeAsync(2_000);
        });
        expect(store.saveDraft).toHaveBeenCalledTimes(3);
        expect(store.saveDraft).toHaveBeenLastCalledWith({
          text: "typed before the server restarted",
          contextExcerpts: [],
          taskReferences: [],
          attachments: [],
          revision: 1,
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not retry an autosave the server rejected definitively", async () => {
      vi.useFakeTimers();
      try {
        const store = new FakeComposerStore(snapshot(), "");
        store.saveDraft.mockRejectedValueOnce(
          new ApiError(400, "bad_request", "Invalid draft.", false),
        );
        render(<Composer store={store as unknown as ThreadClientStore} />);

        await type("rejected");
        await act(async () => {
          await vi.advanceTimersByTimeAsync(2_000);
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(120_000);
        });
        expect(store.saveDraft).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("adopts server draft changes while the composer is clean", async () => {
    const store = new FakeComposerStore(snapshot(), "original");
    render(<Composer store={store as unknown as ThreadClientStore} />);
    expect(composerText(screen.getByRole("textbox"))).toBe("original");

    act(() => store.replaceDraft({ text: "remote edit", revision: 2 }));

    await waitFor(() =>
      expect(composerText(screen.getByRole("textbox"))).toBe("remote edit"),
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows the conflict banner when the server draft changes while dirty and resolves both ways", async () => {
    const store = new FakeComposerStore(snapshot(), "original");
    render(<Composer store={store as unknown as ThreadClientStore} />);

    await type("local work");
    act(() => store.replaceDraft({ text: "remote edit", revision: 2 }));

    const banner = await screen.findByRole("alert");
    expect(banner).toHaveTextContent(
      "This draft changed in another client. Your local draft is still here.",
    );
    // Local text is preserved while the banner is up.
    expect(composerText(screen.getByRole("textbox"))).toBe("local work");

    // Use latest: adopt the server's text and drop the local edit.
    fireEvent.click(screen.getByRole("button", { name: "Use latest" }));
    expect(composerText(screen.getByRole("textbox"))).toBe("remote edit");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(store.saveDraft).not.toHaveBeenCalled();

    // Keep mine: persist the local text at the server's latest revision.
    await type("mine instead");
    act(() => store.replaceDraft({ text: "remote v2", revision: 3 }));
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "Keep mine" }));

    await waitFor(() =>
      expect(store.saveDraft).toHaveBeenCalledWith({
        text: "mine instead",
        contextExcerpts: [],
        taskReferences: [],
        attachments: [],
        revision: 3,
      }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("alert")).not.toBeInTheDocument(),
    );
    expect(composerText(screen.getByRole("textbox"))).toBe("mine instead");
  });

  it("does not flag our own autosave echo as a conflict", async () => {
    vi.useFakeTimers();
    try {
      const store = new FakeComposerStore(snapshot(), "original");
      render(<Composer store={store as unknown as ThreadClientStore} />);

      await type("local work");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(store.saveDraft).toHaveBeenCalledWith({
        text: "local work",
        contextExcerpts: [],
        taskReferences: [],
        attachments: [],
        revision: 1,
      });

      // The reader keeps typing, then our own save's draft_changed echo
      // lands: it must advance the base revision silently.
      await type("local work plus more");
      act(() => store.replaceDraft({ text: "local work", revision: 2 }));

      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(composerText(screen.getByRole("textbox"))).toBe("local work plus more");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not flag an autosave echo that beats its own PUT response", async () => {
    vi.useFakeTimers();
    try {
      const store = new FakeComposerStore(snapshot(), "original");
      let releaseSave!: (value: {
        text: string;
        contextExcerpts: NormalizedDraft["contextExcerpts"];
        taskReferences: NormalizedDraft["taskReferences"];
        attachments: NormalizedDraft["attachments"];
        revision: number;
        updatedAt: string;
      }) => void;
      store.saveDraft.mockImplementation(
        () =>
          new Promise((resolve) => {
            releaseSave = resolve;
          }),
      );
      render(<Composer store={store as unknown as ThreadClientStore} />);

      await type("local work");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(store.saveDraft).toHaveBeenCalledWith({
        text: "local work",
        contextExcerpts: [],
        taskReferences: [],
        attachments: [],
        revision: 1,
      });

      // The reader keeps typing while the PUT is in flight, then the
      // broadcast of our own save arrives BEFORE the PUT response: it must
      // read as ours, not as a remote change.
      await type("local work plus more");
      act(() => store.replaceDraft({ text: "local work", revision: 2 }));
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();

      await act(async () => {
        releaseSave({
          text: "local work",
          contextExcerpts: [],
          taskReferences: [],
          attachments: [],
          revision: 2,
          updatedAt: new Date().toISOString(),
        });
      });
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(composerText(screen.getByRole("textbox"))).toBe("local work plus more");
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves text typed while a delivery is in flight", async () => {
    const store = new FakeComposerStore(snapshot(), "first message");
    const releaseDeliver = holdNextDelivery(store, "2026-07-30T15:01:00.000Z");
    const view = render(
      <Composer store={store as unknown as ThreadClientStore} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(store.deliver).toHaveBeenCalledOnce());

    // The reader starts the next message while the deliver round-trip is
    // still in flight.
    await type("next message");
    await act(async () => {
      releaseDeliver();
    });

    // The in-flight text is not wiped, and it stays dirty so the autosave
    // (or an unmount flush) persists it.
    expect(composerText(screen.getByRole("textbox"))).toBe("next message");

    // The post-delivery empty-draft echo must not raise a spurious conflict.
    act(() => store.replaceDraft({ text: "", revision: 2 }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(composerText(screen.getByRole("textbox"))).toBe("next message");

    view.unmount();
    await waitFor(() =>
      expect(store.saveDraft).toHaveBeenCalledWith({
        text: "next message",
        contextExcerpts: [],
        taskReferences: [],
        attachments: [],
        revision: 2,
      }),
    );
  });

  it("explains an invalid next-draft merge after successful delivery without losing local edits", async () => {
    const store = new FakeComposerStore(snapshot(), "first message");
    const releaseDeliver = holdNextDelivery(store, "2026-07-30T15:01:00.000Z");
    render(<Composer store={store as unknown as ThreadClientStore} />);

    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(store.deliver).toHaveBeenCalledOnce());

    const oversizedNextMessage = "x".repeat(MAXIMUM_THREAD_INPUT_BYTES + 1);
    await type(oversizedNextMessage);
    await act(async () => releaseDeliver());

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(
      "Your message was sent, but edits made while it was sending exceed the draft limits.",
    );
    expect(alert).toHaveTextContent(
      "Shorten it or remove attached context, then choose Keep mine.",
    );
    expect(alert).not.toHaveTextContent("changed in another client");
    expect(
      composerText(screen.getByRole("textbox")).length,
    ).toBe(MAXIMUM_THREAD_INPUT_BYTES + 1);
  });

  it("preserves delivery uncertainty when a recovery draft cannot merge with local edits", async () => {
    const store = new FakeComposerStore(snapshot(), "first message");
    let releaseRecovery!: () => void;
    store.deliver.mockImplementation(
      () =>
        new Promise<never>((_resolve, reject) => {
          releaseRecovery = () =>
            reject(
              new DeliveryRecoveryRequiredError(false, {
                text: "",
                contextExcerpts: [],
                taskReferences: [],
                attachments: [],
                revision: 2,
              }),
            );
        }),
    );
    render(<Composer store={store as unknown as ThreadClientStore} />);

    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(store.deliver).toHaveBeenCalledOnce());
    await type("x".repeat(MAXIMUM_THREAD_INPUT_BYTES + 1));
    await act(async () => releaseRecovery());

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Delivery could not be confirmed");
    expect(alert).not.toHaveTextContent("Your message was sent");
    expect(
      composerText(screen.getByRole("textbox")).length,
    ).toBe(MAXIMUM_THREAD_INPUT_BYTES + 1);
  });

  it("serializes draft PUTs and coalesces waiting autosaves to the newest text", async () => {
    vi.useFakeTimers();
    try {
      const store = new FakeComposerStore(snapshot(), "");
      let releaseFirst!: (value: {
        text: string;
        contextExcerpts: NormalizedDraft["contextExcerpts"];
        taskReferences: NormalizedDraft["taskReferences"];
        attachments: NormalizedDraft["attachments"];
        revision: number;
        updatedAt: string;
      }) => void;
      let active = 0;
      let maximumActive = 0;
      store.saveDraft.mockImplementation(async (draft) => {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        if (store.saveDraft.mock.calls.length === 1) {
          const result = await new Promise<{
            text: string;
            contextExcerpts: NormalizedDraft["contextExcerpts"];
            taskReferences: NormalizedDraft["taskReferences"];
            attachments: NormalizedDraft["attachments"];
            revision: number;
            updatedAt: string;
          }>((resolve) => {
            releaseFirst = resolve;
          });
          active -= 1;
          return result;
        }
        active -= 1;
        return {
          ...draft,
          revision: draft.revision + 1,
          updatedAt: "2026-07-30T15:01:00.000Z",
        };
      });
      render(<Composer store={store as unknown as ThreadClientStore} />);

      await type("first");
      await act(async () => vi.advanceTimersByTimeAsync(2_000));
      expect(store.saveDraft).toHaveBeenCalledOnce();

      await type("superseded");
      await act(async () => vi.advanceTimersByTimeAsync(2_000));
      await type("newest");
      await act(async () => vi.advanceTimersByTimeAsync(2_000));
      expect(store.saveDraft).toHaveBeenCalledOnce();

      await act(async () => {
        releaseFirst({
          text: "first",
          contextExcerpts: [],
          taskReferences: [],
          attachments: [],
          revision: 2,
          updatedAt: "2026-07-30T15:01:00.000Z",
        });
        await Promise.resolve();
      });

      expect(store.saveDraft).toHaveBeenCalledTimes(2);
      expect(store.saveDraft).toHaveBeenLastCalledWith({
        text: "newest",
        contextExcerpts: [],
        taskReferences: [],
        attachments: [],
        revision: 2,
      });
      expect(maximumActive).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops queued persistence after a revision conflict until it is resolved", async () => {
    vi.useFakeTimers();
    try {
      const store = new FakeComposerStore(snapshot(), "original");
      const conflict = Object.assign(new Error("revision conflict"), {
        status: 409,
      });
      store.saveDraft.mockRejectedValue(conflict);
      render(<Composer store={store as unknown as ThreadClientStore} />);

      await type("local edit");
      await act(async () => vi.advanceTimersByTimeAsync(2_000));
      expect(store.saveDraft).toHaveBeenCalledOnce();
      expect(screen.getByRole("alert")).toHaveTextContent(
        "This draft changed in another client",
      );

      await type("local edit after conflict");
      await act(async () => vi.advanceTimersByTimeAsync(2_000));
      expect(store.saveDraft).toHaveBeenCalledOnce();
      expect(screen.getByRole("alert")).toBeInTheDocument();
      expect(composerText(screen.getByRole("textbox"))).toBe(
        "local edit after conflict",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds next-message autosave until delivery's authoritative clear revision", async () => {
    vi.useFakeTimers();
    try {
      const store = new FakeComposerStore(snapshot(), "");
      const releaseDeliver = holdNextDelivery(store, "2026-07-30T15:01:00.000Z");
      render(<Composer store={store as unknown as ThreadClientStore} />);

      await type("first message");
      pressEnter(store);
      await act(async () => Promise.resolve());
      expect(store.saveDraft).toHaveBeenCalledWith({
        text: "first message",
        contextExcerpts: [],
        taskReferences: [],
        attachments: [],
        revision: 1,
      });
      await act(async () => Promise.resolve());
      expect(store.deliver).toHaveBeenCalledOnce();

      await type("next message");
      await act(async () => vi.advanceTimersByTimeAsync(2_000));
      await act(async () => releaseDeliver());
      // The HTTP receipt advances the queue without depending on an SSE echo.
      await act(async () => Promise.resolve());
      expect(store.saveDraft).toHaveBeenLastCalledWith({
        text: "next message",
        contextExcerpts: [],
        taskReferences: [],
        attachments: [],
        revision: 3,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not flag the empty-draft echo that arrives before the deliver response resolves", async () => {
    const store = new FakeComposerStore(snapshot(), "first message");
    const releaseDeliver = holdNextDelivery(store, "2026-07-30T15:01:00.000Z");
    const view = render(
      <Composer store={store as unknown as ThreadClientStore} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(store.deliver).toHaveBeenCalledOnce());

    // The reader starts the next message, and the server's empty-draft echo
    // wins the race against the deliver HTTP response.
    await type("next message");
    act(() => store.replaceDraft({ text: "", revision: 2 }));

    // The early echo must read as our own clear — no spurious conflict —
    // and the in-flight text survives once the deliver resolves.
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await act(async () => {
      releaseDeliver();
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(composerText(screen.getByRole("textbox"))).toBe("next message");

    view.unmount();
    expect(store.saveDraft).toHaveBeenCalledWith({
      text: "next message",
      contextExcerpts: [],
      taskReferences: [],
      attachments: [],
      revision: 2,
    });
  });

  it.each([
    ["submit", "idle", "Send message"],
    ["queue", "running", "Queue"],
    ["steer", "running", "Steer"],
  ] as const)(
    "retains the expected %s clear echo across an in-flight remount",
    async (mode, runState, modeLabel) => {
      const active = snapshot(runState);
      active.capabilities.deliveryModes = [
        { id: mode, steerTarget: mode === "steer" ? "turn" : null, label: { text: modeLabel }, available: true },
      ];
      const store = new FakeComposerStore(active, "first message");
      const releaseDeliver = holdNextDelivery(store, "2026-08-14T12:00:00.000Z");
      const first = render(
        <Composer store={store as unknown as ThreadClientStore} />,
      );

      const buttonName = mode === "submit" ? modeLabel : `Send as ${modeLabel}`;
      fireEvent.click(screen.getByRole("button", { name: buttonName }));
      await waitFor(() => expect(store.deliver).toHaveBeenCalledOnce());
      first.unmount();
      render(<Composer store={store as unknown as ThreadClientStore} />);

      act(() => store.replaceDraft({ text: "", revision: 2 }));

      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(composerText(screen.getByRole("textbox"))).toBe("");
      await act(async () => releaseDeliver());
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    },
  );

  it("lets a rapid second send's own draft-save echo beat retained transfer protection", async () => {
    const store = new FakeComposerStore(snapshot(), "first message");
    render(<Composer store={store as unknown as ThreadClientStore} />);

    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(store.deliver).toHaveBeenCalledOnce());
    await act(async () => Promise.resolve());
    // Model exact first-operation materialization. The coordinator handoff
    // intentionally remains until its next mounted synchronization.
    act(() => store.replace({ pendingComposerTransfers: [] }));

    let releaseSecondSave!: () => void;
    store.saveDraft.mockImplementationOnce(
      (draft) =>
        new Promise((resolve) => {
          releaseSecondSave = () =>
            resolve({
              ...draft,
              revision: draft.revision + 1,
              updatedAt: "2026-08-14T12:01:00.000Z",
            });
        }),
    );
    await type("second message");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(store.saveDraft).toHaveBeenCalledOnce());

    // This is the broadcast of this same client's second draft PUT, arriving
    // before its HTTP response while the second optimistic transfer is staged.
    act(() => store.replaceDraft({ text: "second message", revision: 3 }));

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(composerText(screen.getByRole("textbox"))).toBe("");
    await act(async () => releaseSecondSave());
    await waitFor(() => expect(store.deliver).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("still flags a nonmatching remote draft during a retained optimistic send", async () => {
    const store = new FakeComposerStore(snapshot(), "first message");
    const releaseDeliver = holdNextDelivery(store, "2026-08-14T12:02:00.000Z");
    const first = render(
      <Composer store={store as unknown as ThreadClientStore} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(store.deliver).toHaveBeenCalledOnce());
    first.unmount();
    render(<Composer store={store as unknown as ThreadClientStore} />);

    act(() =>
      store.replaceDraft({ text: "other client's draft", revision: 2 }),
    );

    expect(screen.getByRole("alert")).toHaveTextContent(
      "This draft changed in another client",
    );
    expect(composerText(screen.getByRole("textbox"))).toBe("");
    await act(async () => releaseDeliver());
  });

  it("still clears the composer when nothing was typed during the delivery", async () => {
    const store = new FakeComposerStore(snapshot(), "first message");
    const releaseDeliver = holdNextDelivery(store, "2026-07-30T15:01:00.000Z");
    render(<Composer store={store as unknown as ThreadClientStore} />);

    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(store.deliver).toHaveBeenCalledOnce());
    await act(async () => {
      releaseDeliver();
    });

    expect(composerText(screen.getByRole("textbox"))).toBe("");

    // The post-delivery echo reads as our own clear — no banner, and the
    // composer stays clean for the next remote edit.
    act(() => store.replaceDraft({ text: "", revision: 2 }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(composerText(screen.getByRole("textbox"))).toBe("");
  });

  it("preserves text typed while a stash is in flight", async () => {
    const store = new FakeComposerStore(snapshot(), "stash this");
    let releaseStash!: (value: NormalizedDraft) => void;
    store.stash.mockImplementation(
      () =>
        new Promise<NormalizedDraft>((resolve) => {
          releaseStash = resolve;
        }),
    );
    const view = render(
      <Composer store={store as unknown as ThreadClientStore} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Stash prompt" }));
    await waitFor(() => expect(store.stash).toHaveBeenCalledOnce());

    await type("new idea");
    await act(async () => {
      releaseStash({
        text: "",
        contextExcerpts: [],
        taskReferences: [],
        attachments: [],
        revision: 2,
      });
    });

    // The stash cleared the server draft, but the newer in-flight typing is
    // kept — and still dirty, so the unmount flush persists it against the
    // post-stash revision.
    expect(composerText(screen.getByRole("textbox"))).toBe("new idea");
    view.unmount();
    expect(store.saveDraft).toHaveBeenCalledWith({
      text: "new idea",
      contextExcerpts: [],
      taskReferences: [],
      attachments: [],
      revision: 2,
    });
  });

  it("renders composer_action provider features in the composer only", () => {
    const goalRef = { featureId: "codex.goal", schemaVersion: 1 } as const;
    const base = snapshot();
    const withFeatures = {
      ...base,
      capabilities: {
        ...base.capabilities,
        providerFeatures: [
          {
            ref: goalRef,
            revision: 3,
            mutationRevision: 3,
            label: { text: "Goal" },
            availability: "available",
            operations: [
              {
                actionId: "clear",
                label: { text: "Clear" },
                effects: {
                  application: "write",
                  modelUsage: "none",
                  external: "durable_side_effect",
                },
                confirmation: "none",
                execution: "durable",
              },
            ],
            presentationSlots: ["composer_action"],
          },
          {
            ref: { featureId: "codex.execution", schemaVersion: 1 },
            revision: 1,
            mutationRevision: 1,
            label: { text: "Execution" },
            availability: "available",
            operations: [],
            presentationSlots: ["thread_details"],
          },
          {
            ref: { featureId: "codex.fast_mode", schemaVersion: 3 },
            revision: 5,
            mutationRevision: 5,
            label: { text: "Speed" },
            description: {
              text: "Faster speeds respond sooner and use more of your plan's usage",
            },
            availability: "available",
            operations: [
              {
                actionId: "set_speed",
                label: { text: "Use Fast speed" },
                effects: {
                  application: "write",
                  modelUsage: "none",
                  external: "none",
                },
                confirmation: "none",
                execution: "inline",
              },
            ],
            presentationSlots: ["composer_action"],
          },
        ],
      },
      providerFeatures: [
        {
          ref: goalRef,
          revision: 3,
          state: boundValue({ state: "set", objective: "Ship it", status: "active" }),
        },
        {
          ref: { featureId: "codex.fast_mode", schemaVersion: 3 },
          revision: 5,
          state: boundValue({ saved: { selection: "standard", desiredRevision: 5 }, offered: [{ selection: "standard" }, { selection: "fast" }], currentRun: null, lastChange: null }),
        },
      ],
    } as unknown as NormalizedThreadSnapshot;
    const store = new FakeComposerStore(withFeatures, "");
    const { container } = render(
      <Composer store={store as unknown as ThreadClientStore} />,
    );

    openComposerOptions();
    const indicator = screen.getByRole("button", {
      name: "Goal, Active: Ship it",
    });
    expect(indicator).toBeInTheDocument();
    // thread_details-slotted features do not render inside the composer.
    expect(
      screen.queryByText(/Execution is unavailable in this client version/),
    ).not.toBeInTheDocument();

    expect(within(screen.getByRole("group", { name: "Composer options" })).getByRole("button", {
      name: "Goal, Active: Ship it",
    })).toBe(indicator);
    const sendGroup = container.querySelector(".send-group");
    expect(sendGroup).not.toBeNull();
    const meter = sendGroup!.querySelector(".context-usage-meter");
    expect(meter).not.toBeNull();
    const fastMode = screen.getByRole("button", { name: "Speed, Standard saved" });
    expect(sendGroup!.contains(fastMode)).toBe(true);
    const fastModeSlot = fastMode.closest(".provider-feature-composer-slot");
    expect(fastModeSlot?.nextElementSibling).toBe(meter);

    // Composer passes its canonical narrow/coarse layout result to provider
    // features instead of forcing their desktop presentation.
    fireEvent.click(indicator);
    expect(screen.getByRole("dialog", { name: "Goal" })).toHaveAttribute(
      "data-slot",
      "dialog-content",
    );
  });

  it("updates the goal indicator when a fresh feature-state envelope arrives without a message send", () => {
    const store = new FakeComposerStore(goalSnapshot("active", 3), "");
    render(<Composer store={store as unknown as ThreadClientStore} />);
    openComposerOptions();

    const before = screen.getByRole("button", {
      name: "Goal, Active: Ship it",
    });
    expect(before.className).toBe("codex-goal-indicator set status-active");
    expect(before).toHaveAttribute("title", "Goal: Active");

    // Simulate the store receiving an atomic capability/state projection
    // (server-side goal transition) — no message send, no remount.
    act(() => {
      store.replace({ snapshot: goalSnapshot("complete", 4) });
    });

    const after = screen.getByRole("button", {
      name: "Goal, Complete: Ship it",
    });
    expect(after.className).toBe("codex-goal-indicator set status-complete");
    expect(after).toHaveAttribute("title", "Goal: Complete");
  });
});

function goalSnapshot(
  status: "active" | "paused" | "blocked" | "complete",
  revision: number,
): NormalizedThreadSnapshot {
  const goalRef = { featureId: "codex.goal", schemaVersion: 1 } as const;
  const base = snapshot();
  return {
    ...base,
    capabilities: {
      ...base.capabilities,
      providerFeatures: [
        {
          ref: goalRef,
          revision,
          label: { text: "Goal" },
          availability: "available",
          operations: [
            {
              actionId: "clear",
              label: { text: "Clear" },
              effects: {
                application: "write",
                modelUsage: "none",
                external: "durable_side_effect",
              },
              confirmation: "none",
              execution: "durable",
            },
          ],
          presentationSlots: ["composer_action"],
        },
      ],
    },
    providerFeatures: [
      {
        ref: goalRef,
        revision,
        state: {
          kind: "object",
          entries: [
            { key: { text: "state" }, value: { text: "set" } },
            { key: { text: "objective" }, value: { text: "Ship it" } },
            { key: { text: "status" }, value: { text: status } },
          ],
        },
      },
    ],
  } as unknown as NormalizedThreadSnapshot;
}

function tuiControl(
  overrides: {
    readonly active?: boolean;
    readonly inputAvailable?: boolean;
    readonly sendKey?: (data: string) => boolean;
    readonly focusTerminal?: () => void;
    readonly blurTerminal?: () => void;
    readonly isTerminalFocused?: () => boolean;
  } = {},
) {
  return {
    active: true,
    inputAvailable: true,
    sendKey: vi.fn(() => true),
    focusTerminal: vi.fn(),
    blurTerminal: vi.fn(),
    isTerminalFocused: vi.fn(() => false),
    ...overrides,
  };
}

describe("saved prompt composer integration", () => {
  it("renders the desktop prompt trigger above the composer by default", () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        matches: query === "(pointer: fine)",
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
    const store = new FakeComposerStore(snapshot(), "");
    render(
      <Composer
        store={store as unknown as ThreadClientStore}
        applicationStore={applicationStoreWithPrompts()}
      />,
    );

    const trigger = screen.getByRole("button", {
      name: "Open saved prompts",
    });
    expect(trigger).toHaveClass("composer-prompt-tab");
    expect(trigger.closest(".composer-prompt-rail")).not.toBeNull();
    expect(trigger.previousElementSibling).toBe(
      screen.getByRole("button", { name: "Composer options" }),
    );
  });

  it("renders the icon-only saved prompt trigger before stashed prompts when toolbar placement is configured", () => {
    setPromptsPlacement("toolbar");
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        matches: query === "(pointer: fine)",
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
    const store = new FakeComposerStore(snapshot(), "");
    render(
      <Composer
        store={store as unknown as ThreadClientStore}
        applicationStore={applicationStoreWithPrompts()}
      />,
    );

    openComposerOptions();
    const trigger = screen.getByRole("button", {
      name: "Open saved prompts",
    });
    const send = screen.getByRole("button", { name: "Send message" });
    expect(trigger).toHaveClass("composer-prompt-toolbar");
    expect(trigger.querySelector("span")).toBeNull();
    expect(trigger.querySelector("svg")).not.toBeNull();
    expect(trigger.closest(".send-group")).not.toBeNull();
    expect(trigger.nextElementSibling).toBe(
      screen.getByRole("button", { name: "Stash prompt" }),
    );
    expect(trigger.compareDocumentPosition(send)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(screen.getByRole("button", { name: "Composer options" })).toBeVisible();
  });

  it("keeps the mobile prompt rail above a connected pending-input stack", () => {
    const store = new FakeComposerStore(snapshot("running"), "");
    store.stageComposerTransfer(
      "pending-steer",
      "steer",
      store.state.snapshot!.draft,
    );
    render(
      <Composer
        store={store as unknown as ThreadClientStore}
        applicationStore={applicationStoreWithPrompts()}
      />,
    );

    const trigger = screen.getByRole("button", {
      name: "Open saved prompts",
    });
    const rail = trigger.closest(".composer-prompt-rail");
    const stack = rail?.closest(".composer-stack");
    const surface = stack?.querySelector(".composer-surface-stack");
    const pending = surface?.querySelector(".pending-input-strip");
    const composer = surface?.querySelector(".composer");

    expect(trigger).toHaveClass("composer-prompt-tab");
    expect(stack?.firstElementChild).toBe(rail);
    expect(surface?.firstElementChild).toBe(pending);
    expect(pending?.nextElementSibling).toBe(composer);
  });

  it("places the icon-only mobile toolbar trigger immediately after Skills in Composer options", () => {
    setPromptsPlacement("toolbar");
    const store = new FakeComposerStore(snapshot(), "");
    render(
      <Composer
        store={store as unknown as ThreadClientStore}
        applicationStore={applicationStoreWithPrompts()}
      />,
    );

    expect(screen.queryByRole("button", { name: "Open saved prompts" })).toBeNull();
    const skill = getSkillTrigger();
    const options = screen.getByRole("group", { name: "Composer options" });
    const trigger = within(options).getByRole("button", {
      name: "Open saved prompts",
    });
    expect(trigger).toHaveClass("composer-prompt-toolbar");
    expect(trigger.querySelector("span")).toBeNull();
    expect(trigger.querySelector("svg")).not.toBeNull();
    expect(trigger.previousElementSibling).toBe(skill);
    expect(screen.getAllByRole("button", { name: "Open saved prompts" })).toEqual([trigger]);
  });

  it("keeps mobile Prompts visible when focus moves there from the skill picker", async () => {
    setPromptsPlacement("toolbar");
    const store = new FakeComposerStore(snapshot(), "");
    render(
      <Composer
        store={store as unknown as ThreadClientStore}
        applicationStore={applicationStoreWithPrompts()}
      />,
    );

    await type("/skill");
    const skillPicker = await screen.findByRole("dialog", { name: "Choose a skill" });
    const trigger = screen.getByRole("button", { name: "Open saved prompts" });
    act(() => trigger.focus());

    await waitFor(() => expect(skillPicker).not.toBeInTheDocument());
    expect(trigger).toBeVisible();
    expect(trigger).toHaveFocus();
  });

  it("sends a prompt from a pristine idle composer", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    render(
      <Composer
        store={store as unknown as ThreadClientStore}
        applicationStore={applicationStoreWithPrompts()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open saved prompts" }));
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Send prompt: Review changes",
      }),
    );

    await waitFor(() => expect(store.deliver).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "Message Pi" })).toHaveFocus(),
    );
    expect(store.deliver.mock.calls[0]?.[0]).toBe("submit");
    expect(store.deliver.mock.calls[0]?.[1].text).toBe(
      "Review the current changes.",
    );
  });

  it("disables prompt-row Send while stopping but leaves Add available", async () => {
    const store = new FakeComposerStore(snapshot("stopping"), "");
    render(
      <Composer
        store={store as unknown as ThreadClientStore}
        applicationStore={applicationStoreWithPrompts()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open saved prompts" }));
    expect(
      await screen.findByRole("button", {
        name: "Add prompt to composer: Review changes",
      }),
    ).toBeEnabled();
    expect(
      screen.getByRole("button", { name: "Send prompt: Review changes" }),
    ).toBeDisabled();
  });

  it("uses the current active-thread delivery mode for a pristine composer", async () => {
    const activeSnapshot = snapshot("running", false);
    const store = new FakeComposerStore(
      {
        ...activeSnapshot,
        capabilities: {
          ...activeSnapshot.capabilities,
          deliveryModes: [
            { id: "submit", steerTarget: null, label: { text: "Send" }, available: false },
            { id: "steer", steerTarget: "turn" as const, label: { text: "Steer" }, available: true },
            { id: "queue", steerTarget: null, label: { text: "Queue" }, available: true },
          ],
        },
      },
      "",
    );
    render(
      <Composer
        store={store as unknown as ThreadClientStore}
        applicationStore={applicationStoreWithPrompts()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open saved prompts" }));
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Send prompt: Review changes",
      }),
    );

    await waitFor(() => expect(store.deliver).toHaveBeenCalled());
    expect(store.deliver.mock.calls[0]?.[0]).toBe("steer");
  });

  it("appends to an empty draft without sending", async () => {
    const store = new FakeComposerStore(snapshot(), "");
    render(
      <Composer
        store={store as unknown as ThreadClientStore}
        applicationStore={applicationStoreWithPrompts()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open saved prompts" }));
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Add prompt to composer: Review changes",
      }),
    );

    expect(composerText(screen.getByRole("textbox", { name: "Message Pi" }))).toBe(
      "Review the current changes.",
    );
    expect(store.deliver).not.toHaveBeenCalled();
  });

  it("appends at the caret without sending when the aggregate draft is dirty", async () => {
    const store = new FakeComposerStore(snapshot(), "before after");
    render(
      <Composer
        store={store as unknown as ThreadClientStore}
        applicationStore={applicationStoreWithPrompts()}
      />,
    );
    const composer = screen.getByRole("textbox", { name: "Message Pi" });
    composer.focus();
    setComposerCaret(composer, 7);

    fireEvent.click(screen.getByRole("button", { name: "Open saved prompts" }));
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Add prompt to composer: Review changes",
      }),
    );

    expect(composerText(composer)).toBe(
      "before \n\nReview the current changes.\n\nafter",
    );
    expect(store.deliver).not.toHaveBeenCalled();
  });

  it("sends the prompt combined with the current dirty aggregate", async () => {
    const store = new FakeComposerStore(snapshot(), "before after");
    store.replaceDraft({
      text: "before after",
      contextExcerpts: [contextExcerpt],
      revision: 1,
    });
    render(
      <Composer
        store={store as unknown as ThreadClientStore}
        applicationStore={applicationStoreWithPrompts()}
      />,
    );
    const composer = screen.getByRole("textbox", { name: "Message Pi" });
    composer.focus();
    setComposerCaret(composer, 7);

    fireEvent.click(screen.getByRole("button", { name: "Open saved prompts" }));
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Send prompt: Review changes",
      }),
    );

    await waitFor(() => expect(store.deliver).toHaveBeenCalled());
    expect(store.deliver.mock.calls[0]?.[1].text).toBe(
      "before \n\nReview the current changes.\n\nafter",
    );
    expect(store.deliver.mock.calls[0]?.[1].contextExcerpts).toEqual([
      contextExcerpt,
    ]);
    expect(composerText(composer)).toBe("");
  });

  it("follows the one client-local visibility toggle", () => {
    setShowPromptsTab(false);
    const store = new FakeComposerStore(snapshot(), "");
    const applicationStore = applicationStoreWithPrompts();
    const { rerender } = render(
      <Composer
        store={store as unknown as ThreadClientStore}
        applicationStore={applicationStore}
      />,
    );
    expect(
      screen.queryByRole("button", { name: "Open saved prompts" }),
    ).toBeNull();

    setShowPromptsTab(true);
    rerender(
      <Composer
        store={store as unknown as ThreadClientStore}
        applicationStore={applicationStore}
      />,
    );
    expect(
      screen.getByRole("button", { name: "Open saved prompts" }),
    ).toBeVisible();
  });

  it.each([
    { placement: "above_composer", mobile: true },
    { placement: "toolbar", mobile: true },
    { placement: "toolbar", mobile: false },
  ] as const)("hides saved prompts in the managed TUI ($placement, mobile $mobile)", ({ placement, mobile }) => {
    setPromptsPlacement(placement);
    vi.stubGlobal("matchMedia", vi.fn(() => ({
      matches: mobile,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
    const store = new FakeComposerStore(snapshot(), "");
    render(
      <CodexTuiTerminalControlContext.Provider value={tuiControl()}>
        <Composer
          store={store as unknown as ThreadClientStore}
          applicationStore={applicationStoreWithPrompts()}
        />
      </CodexTuiTerminalControlContext.Provider>,
    );

    openComposerOptions();
    expect(
      screen.queryByRole("button", { name: "Open saved prompts" }),
    ).toBeNull();
  });
});

describe("terminal key bar", () => {
  it("keeps the normal durable composer visible and preserves its draft across Chat and TUI", () => {
    const store = new FakeComposerStore(snapshot(), "draft for both views");
    const { rerender } = render(
      <CodexTuiTerminalControlContext.Provider value={tuiControl()}>
        <Composer store={store as unknown as ThreadClientStore} />
      </CodexTuiTerminalControlContext.Provider>,
    );

    expect(screen.getByTestId("composer")).toBeVisible();
    expect(composerText(screen.getByRole("textbox", { name: "Send to TUI" }))).toBe(
      "draft for both views",
    );
    expect(
      screen.getByRole("button", { name: "Send draft to TUI" }),
    ).toBeVisible();
    expect(screen.getByTestId("terminal-key-bar")).toBeVisible();

    rerender(
      <CodexTuiTerminalControlContext.Provider
        value={tuiControl({ active: false, inputAvailable: false })}
      >
        <Composer store={store as unknown as ThreadClientStore} />
      </CodexTuiTerminalControlContext.Provider>,
    );

    expect(screen.getByTestId("composer")).toBeVisible();
    expect(composerText(screen.getByRole("textbox", { name: "Message Pi" }))).toBe(
      "draft for both views",
    );
    expect(screen.queryByTestId("terminal-key-bar")).toBeNull();
  });

  it("keeps the draft editable but disables terminal submission until input is accepted", () => {
    const store = new FakeComposerStore(snapshot(), "keep editing");
    render(
      <CodexTuiTerminalControlContext.Provider
        value={tuiControl({ inputAvailable: false })}
      >
        <Composer store={store as unknown as ThreadClientStore} />
      </CodexTuiTerminalControlContext.Provider>,
    );

    expect(screen.getByRole("textbox", { name: "Send to TUI" })).toHaveAttribute("contenteditable", "true");
    expect(
      screen.getByRole("button", { name: "Send draft to TUI" }),
    ).toBeDisabled();
    expect(screen.getByRole("button", { name: "Esc" })).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Focus terminal keyboard" }),
    ).toBeDisabled();
  });

  it("does not render the key bar on a desktop viewport", () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
    const store = new FakeComposerStore(snapshot(), "");
    render(
      <CodexTuiTerminalControlContext.Provider value={tuiControl()}>
        <Composer store={store as unknown as ThreadClientStore} />
      </CodexTuiTerminalControlContext.Provider>,
    );

    expect(screen.queryByTestId("terminal-key-bar")).toBeNull();
    expect(screen.getByRole("textbox", { name: "Send to TUI" })).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Send draft to TUI" }),
    ).toBeVisible();
    expect(screen.getByTestId("composer")).toBeVisible();
  });

  it("sends quick keys to the terminal from the pinned bar", () => {
    const sendKey = vi.fn(() => true);
    const store = new FakeComposerStore(snapshot(), "");
    render(
      <CodexTuiTerminalControlContext.Provider value={tuiControl({ sendKey })}>
        <Composer store={store as unknown as ThreadClientStore} />
      </CodexTuiTerminalControlContext.Provider>,
    );

    const bar = screen.getByTestId("terminal-key-bar");
    expect(bar).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Esc" }));
    expect(sendKey).toHaveBeenCalledWith("\u001b");
    fireEvent.click(screen.getByRole("button", { name: "Tab" }));
    expect(sendKey).toHaveBeenCalledWith("\t");
    fireEvent.click(
      screen.getByRole("button", { name: "Send Ctrl+C to terminal" }),
    );
    expect(sendKey).toHaveBeenCalledWith("\u0003");
    fireEvent.click(
      screen.getByRole("button", { name: "Send up arrow to terminal" }),
    );
    expect(sendKey).toHaveBeenCalledWith("\u001b[A");
    fireEvent.click(
      screen.getByRole("button", { name: "Send down arrow to terminal" }),
    );
    expect(sendKey).toHaveBeenCalledWith("\u001b[B");
    fireEvent.click(
      screen.getByRole("button", { name: "Send left arrow to terminal" }),
    );
    expect(sendKey).toHaveBeenCalledWith("\u001b[D");
    fireEvent.click(
      screen.getByRole("button", { name: "Send right arrow to terminal" }),
    );
    expect(sendKey).toHaveBeenCalledWith("\u001b[C");
    expect(
      screen.getByRole("button", { name: "Stage draft in terminal" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Focus terminal keyboard" }),
    ).toHaveClass("terminal-key-focus");
    expect(bar.lastElementChild).toHaveAttribute(
      "aria-label",
      "Stage draft in terminal",
    );
    expect(
      screen
        .getByTestId("terminal-key-bar")
        .querySelector('[aria-label="Send enter to terminal"]'),
    ).toBeNull();
  });

  it("toggles type-into-TUI from the terminal icon", () => {
    let terminalFocused = false;
    const focusTerminal = vi.fn(() => {
      terminalFocused = true;
    });
    const blurTerminal = vi.fn(() => {
      terminalFocused = false;
    });
    const isTerminalFocused = vi.fn(() => terminalFocused);
    const store = new FakeComposerStore(snapshot(), "");
    render(
      <CodexTuiTerminalControlContext.Provider
        value={tuiControl({
          focusTerminal,
          blurTerminal,
          isTerminalFocused,
        })}
      >
        <Composer store={store as unknown as ThreadClientStore} />
      </CodexTuiTerminalControlContext.Provider>,
    );

    const toggle = screen.getByRole("button", {
      name: "Focus terminal keyboard",
    });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(toggle);
    expect(focusTerminal).toHaveBeenCalledTimes(1);
    expect(toggle).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(toggle);
    expect(blurTerminal).toHaveBeenCalledTimes(1);
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("textbox", { name: "Send to TUI" })).toHaveFocus();
  });

  it("resynchronizes the terminal toggle when another key takes focus", () => {
    let terminalFocused = false;
    const focusTerminal = vi.fn(() => {
      terminalFocused = true;
    });
    const blurTerminal = vi.fn(() => {
      terminalFocused = false;
    });
    const isTerminalFocused = vi.fn(() => terminalFocused);
    const store = new FakeComposerStore(snapshot(), "");
    render(
      <CodexTuiTerminalControlContext.Provider
        value={tuiControl({
          focusTerminal,
          blurTerminal,
          isTerminalFocused,
        })}
      >
        <Composer store={store as unknown as ThreadClientStore} />
      </CodexTuiTerminalControlContext.Provider>,
    );

    const toggle = screen.getByRole("button", {
      name: "Focus terminal keyboard",
    });
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "true");

    terminalFocused = false;
    fireEvent.focus(screen.getByRole("button", { name: "Esc" }));
    expect(toggle).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(toggle);
    expect(focusTerminal).toHaveBeenCalledTimes(2);
    expect(blurTerminal).not.toHaveBeenCalled();
  });

  it("stages the durable draft without sending the final submit Enter", async () => {
    const sendKey = vi.fn(() => true);
    const store = new FakeComposerStore(snapshot(), "inspect this prompt");
    render(
      <CodexTuiTerminalControlContext.Provider value={tuiControl({ sendKey })}>
        <Composer store={store as unknown as ThreadClientStore} />
      </CodexTuiTerminalControlContext.Provider>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Stage draft in terminal" }),
    );

    expect(sendKey).toHaveBeenCalledTimes(1);
    expect(sendKey).toHaveBeenCalledWith(
      "\u001b[200~inspect this prompt\u001b[201~",
    );
    expect(composerText(screen.getByRole("textbox", { name: "Send to TUI" }))).toBe(
      "",
    );
    await waitFor(() =>
      expect(store.saveDraft).toHaveBeenLastCalledWith(
        expect.objectContaining({ text: "", revision: 1 }),
      ),
    );
    expect(store.deliver).not.toHaveBeenCalled();
  });

  it("submits an explicit terminal paste followed by one Enter", async () => {
    const sendKey = vi.fn(() => true);
    const store = new FakeComposerStore(snapshot(), "explain the failure mode");
    render(
      <CodexTuiTerminalControlContext.Provider value={tuiControl({ sendKey })}>
        <Composer store={store as unknown as ThreadClientStore} />
      </CodexTuiTerminalControlContext.Provider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Send draft to TUI" }));

    expect(sendKey).toHaveBeenCalledWith(
      "\u001b[200~explain the failure mode\u001b[201~\r",
    );
    expect(composerText(screen.getByRole("textbox", { name: "Send to TUI" }))).toBe(
      "",
    );
    await waitFor(() =>
      expect(store.saveDraft).toHaveBeenLastCalledWith(
        expect.objectContaining({ text: "", revision: 1 }),
      ),
    );
    expect(store.deliver).not.toHaveBeenCalled();
    expect(store.stageComposerTransfer).not.toHaveBeenCalled();

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Send draft to TUI" }),
      ).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Send draft to TUI" }));
    expect(sendKey).toHaveBeenLastCalledWith("\r");
    expect(sendKey).toHaveBeenCalledTimes(2);
  });

  it("neutralizes embedded bracketed-paste boundaries before submission", () => {
    const sendKey = vi.fn(() => true);
    const store = new FakeComposerStore(
      snapshot(),
      "before\u001b[201~after\u001b[200~done",
    );
    render(
      <CodexTuiTerminalControlContext.Provider value={tuiControl({ sendKey })}>
        <Composer store={store as unknown as ThreadClientStore} />
      </CodexTuiTerminalControlContext.Provider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Send draft to TUI" }));

    expect(sendKey).toHaveBeenCalledWith(
      "\u001b[200~before[201~after[200~done\u001b[201~\r",
    );
  });

  it("keeps oversized drafts and directs them to Chat", () => {
    const sendKey = vi.fn(() => true);
    const store = new FakeComposerStore(snapshot(), "x".repeat(64 * 1_024));
    render(
      <CodexTuiTerminalControlContext.Provider value={tuiControl({ sendKey })}>
        <Composer store={store as unknown as ThreadClientStore} />
      </CodexTuiTerminalControlContext.Provider>,
    );

    expect(
      screen.getByText(
        "The TUI accepts at most 64 KiB per composer submission. Shorten the draft or switch to Chat.",
      ),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Send draft to TUI" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Stage draft in terminal" }),
    ).toBeDisabled();
    expect(sendKey).not.toHaveBeenCalled();
    expect(composerText(screen.getByRole("textbox", { name: "Send to TUI" }))).toBe(
      "x".repeat(64 * 1_024),
    );
  });

  it("preserves the durable draft when the terminal rejects submission", () => {
    const sendKey = vi.fn(() => false);
    const store = new FakeComposerStore(snapshot(), "keep this command");
    render(
      <CodexTuiTerminalControlContext.Provider value={tuiControl({ sendKey })}>
        <Composer store={store as unknown as ThreadClientStore} />
      </CodexTuiTerminalControlContext.Provider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Send draft to TUI" }));

    expect(sendKey).toHaveBeenCalledWith(
      "\u001b[200~keep this command\u001b[201~\r",
    );
    expect(composerText(screen.getByRole("textbox", { name: "Send to TUI" }))).toBe(
      "keep this command",
    );
    expect(store.saveDraft).not.toHaveBeenCalled();
    expect(
      screen.getByText(
        "The TUI did not accept the input. Your draft was kept.",
      ),
    ).toBeVisible();
  });

  it("restores the captured draft when the terminal accepts it but clearing fails", async () => {
    const sendKey = vi.fn(() => true);
    const store = new FakeComposerStore(snapshot(), "review this twice");
    store.saveDraft.mockRejectedValueOnce(new Error("clear failed"));
    render(
      <CodexTuiTerminalControlContext.Provider value={tuiControl({ sendKey })}>
        <Composer store={store as unknown as ThreadClientStore} />
      </CodexTuiTerminalControlContext.Provider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Send draft to TUI" }));

    expect(sendKey).toHaveBeenCalledWith(
      "\u001b[200~review this twice\u001b[201~\r",
    );
    await waitFor(() =>
      expect(composerText(screen.getByRole("textbox", { name: "Send to TUI" }))).toBe(
        "review this twice",
      ),
    );
    expect(
      screen.getByText(
        "Input reached the TUI, but Sedes could not clear the draft. Review it before sending again.",
      ),
    ).toBeVisible();
    expect(store.deliver).not.toHaveBeenCalled();
  });

  it("blocks TUI submission while structured Chat-only draft data is present", () => {
    const sendKey = vi.fn(() => true);
    const store = new FakeComposerStore(snapshot(), "use the selected context");
    store.replaceDraft({
      text: "use the selected context",
      contextExcerpts: [contextExcerpt],
      revision: 2,
    });
    render(
      <CodexTuiTerminalControlContext.Provider value={tuiControl({ sendKey })}>
        <Composer store={store as unknown as ThreadClientStore} />
      </CodexTuiTerminalControlContext.Provider>,
    );

    expect(
      screen.getByText("Switch to Chat to send context excerpts."),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Send draft to TUI" }),
    ).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Send draft to TUI" }));
    expect(sendKey).not.toHaveBeenCalled();
  });
});

describe("foreground voice composer ownership", () => {
  async function native() {
    const fake = fakeVoicePlugin();
    const voice = new NativeVoiceStore(fake.asPlugin, VOICE_CONNECTION, vi.fn());
    await voice.initialize();
    voiceForTests.current = voice;
    return { fake, voice };
  }
  function offer(fake: ReturnType<typeof fakeVoicePlugin>, patch = {}) {
    act(() => fake.emit("composerHandoff", { ...VOICE_CONNECTION, connectionGeneration: 1,
      handoffId: crypto.randomUUID(), recordingId: "recording", threadId: "thread-1", text: "Explain this", mode: "queue", ...patch }));
  }
  async function accepted(fake: ReturnType<typeof fakeVoicePlugin>) {
    await waitFor(() => expect(fake.plugin.completeComposerHandoff).toHaveBeenLastCalledWith(
      expect.objectContaining({ outcome: "accepted" })));
  }

  it.each(["queue", "steer"] as const)("uses Submit for native %s auto-send during a retry delay", async mode => {
    const pending = retryPendingSnapshot();
    pending.thread.deliveryPreference = { mode, revision: 1 };
    const { fake } = await native();
    const store = new FakeComposerStore(pending, "snippet");
    render(<Composer store={store as unknown as ThreadClientStore} />);
    offer(fake, { mode });
    await accepted(fake);
    await waitFor(() => expect(store.deliver).toHaveBeenCalledWith("submit",
      expect.objectContaining({ text: "Explain this\n\nsnippet" }), expect.any(String), { kind: "voice_recording" }));
    expect(store.state.snapshot?.thread.deliveryPreference?.mode).toBe(mode);
    expect(screen.queryByText("Speech added to the draft. Resolve the current Send restriction, then press Send.")).toBeNull();
  });

  it("captures unsaved code with all draft fields, preserves references and does not open the keyboard", async () => {
    localStorage.setItem("sedes-diagnostics-voice", "true");
    const { fake } = await native();
    const store = new FakeComposerStore(snapshot(), "old saved text");
    const task = { taskId: "84f9a3b0-9c14-456d-b08d-58d325d869d0", titleSnapshot: "Review task" };
    const attachment = { id: "d0739b85-4f1b-4c40-b364-51e5093f128b", fileName: "notes.bin",
      kind: "file" as const, mediaType: "application/octet-stream" as const, byteSize: 128 };
    store.replaceDraft({ text: formatInlineThreadReferenceText(["old saved text", selectedThreadReference]),
      selectedSkillId: "skill-review", contextExcerpts: [contextExcerpt], attachments: [attachment], taskReferences: [task], revision: 2 });
    render(<><button>Voice Send</button><Composer store={store as unknown as ThreadClientStore}
      applicationStore={applicationStore([{ id: task.taskId, title: "Review task" }])} /></>);
    const input = screen.getByRole("textbox", { name: "Message Pi" });
    const snippet = "```ts\n  const café = '你好';\n```\n";
    input.focus();
    const selection = document.getSelection()!;
    selection.setBaseAndExtent(input.firstChild!, 0, input.firstChild!, "old saved text".length);
    fireEvent(document, new Event("selectionchange"));
    fireEvent.paste(input, { clipboardData: { files: [], getData: () => snippet } });
    screen.getByRole("button", { name: "Voice Send" }).focus();
    const recordingId = crypto.randomUUID();
    offer(fake, { recordingId });
    await accepted(fake);
    await waitFor(() => expect(store.deliver).toHaveBeenCalledOnce());
    const draft = store.deliver.mock.calls[0]![1];
    expect(readThreadReferenceBody(draft.text).parts).toEqual([`Explain this\n\n${snippet}`, selectedThreadReference]);
    expect(draft).toMatchObject({ selectedSkillId: "skill-review", contextExcerpts: [contextExcerpt], attachments: [attachment], taskReferences: [task] });
    expect(readDiagnostics()).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: "draft_captured", details: expect.objectContaining({ recordingId, source: "live", taskCount: 1, attachmentCount: 1, excerptCount: 1 }) }),
      expect.objectContaining({ event: "draft_save_finished", details: expect.objectContaining({ taskCount: 1, attachmentCount: 1 }) }),
      expect.objectContaining({ event: "delivery_started", details: expect.objectContaining({ recordingId, taskCount: 1 }) }),
    ]));
    expect(JSON.stringify(readDiagnostics())).not.toContain("Review task");
    expect(JSON.stringify(readDiagnostics())).not.toContain(snippet);
    expect(composerText(input)).toBe("");
    expect(screen.getByRole("button", { name: "Voice Send" })).toHaveFocus();
    expect(fake.plugin.sendRecording).not.toHaveBeenCalled();
  });

  it("uses ordinary submission even when the composer is empty", async () => {
    const { fake, voice } = await native();
    const store = new FakeComposerStore(snapshot(), "");
    render(<Composer store={store as unknown as ThreadClientStore} />);
    expect(voice.hasSubmissionComposer("thread-1")).toBe(true);
    offer(fake);
    await accepted(fake);
    await waitFor(() => expect(store.deliver).toHaveBeenCalledWith("submit", expect.objectContaining({ text: "Explain this" }), expect.any(String), { kind: "voice_recording" }));
  });

  it("keeps the current thread registered across panel switches and saves its full live draft before voice delivery", async () => {
    localStorage.setItem("sedes-diagnostics-voice", "true");
    const { fake, voice } = await native();
    const register = vi.spyOn(voice, "registerSubmissionComposer");
    const published = vi.spyOn(voice, "publishComposerDraftFlush");
    const store = new FakeComposerStore(snapshot(), "saved text");
    const task = { taskId: "84f9a3b0-9c14-456d-b08d-58d325d869d0", titleSnapshot: "Review task" };
    const attachment = { id: "d0739b85-4f1b-4c40-b364-51e5093f128b", fileName: "notes.bin",
      kind: "file" as const, mediaType: "application/octet-stream" as const, byteSize: 128 };
    store.replaceDraft({ text: "saved text", selectedSkillId: "skill-review", contextExcerpts: [contextExcerpt],
      attachments: [attachment], taskReferences: [task], revision: 2 });
    const app = applicationStore([{ id: task.taskId, title: "Review task" }]);
    function panel(visible: boolean) {
      return <><button>Voice Send</button><VoiceComposerTargetContext.Provider value={true}>
        <ChatViewVisibilityContext.Provider value={visible}>
          <Composer active={visible} store={store as unknown as ThreadClientStore} applicationStore={app} />
        </ChatViewVisibilityContext.Provider>
      </VoiceComposerTargetContext.Provider></>;
    }
    const view = render(panel(true));
    const input = screen.getByRole("textbox", { name: "Message Pi" });
    await type("latest local text");
    register.mockClear();
    view.rerender(panel(false));
    view.rerender(panel(true));
    view.rerender(panel(false));
    expect(screen.getByRole("textbox", { name: "Message Pi" })).toBe(input);
    expect(voice.hasSubmissionComposer("thread-1")).toBe(true);
    expect(register).not.toHaveBeenCalled();
    expect(published).not.toHaveBeenCalled();

    let release!: () => void;
    const saving = new Promise<void>(resolve => { release = resolve; });
    const saveDraft = store.saveDraft.getMockImplementation()!;
    store.saveDraft.mockImplementationOnce(async (...args) => { await saving; return saveDraft(...args); });
    screen.getByRole("button", { name: "Voice Send" }).focus();
    offer(fake);
    await accepted(fake);
    const combined = { text: "Explain this\n\nlatest local text", selectedSkillId: "skill-review",
      contextExcerpts: [contextExcerpt], attachments: [attachment], taskReferences: [task] };
    await waitFor(() => expect(store.saveDraft).toHaveBeenCalledWith(expect.objectContaining(combined)));
    expect(store.deliver).not.toHaveBeenCalled();
    await act(async () => { release(); });
    await waitFor(() => expect(store.deliver).toHaveBeenCalledExactlyOnceWith("submit", expect.objectContaining(combined), expect.any(String), { kind: "voice_recording" }));
    expect(screen.getByRole("button", { name: "Voice Send" })).toHaveFocus();
    expect(readDiagnostics()).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: "composer_state", details: expect.objectContaining({
        active: false, chatVisible: false, targetActive: true, composerAvailable: true,
      }) }),
    ]));

    published.mockClear();
    view.unmount();
    expect(voice.hasSubmissionComposer("thread-1")).toBe(false);
    expect(published).toHaveBeenCalledOnce();
  });

  it("keeps visible composer intent while loading and reconnecting, marking it ready only after its draft and authority are available", async () => {
    const { voice } = await native();
    const saved = snapshot();
    saved.thread.deliveryPreference = { mode: "queue", revision: 1 };
    const store = new FakeComposerStore(saved, "saved draft");
    const loadedSnapshot = store.state.snapshot;
    store.replace({ snapshot: undefined, connection: "reconnecting", authoritative: false });
    const notify = vi.fn(() => voice.submissionComposerMode("thread-1"));
    voice.subscribeSubmissionComposers(notify);
    const register = vi.spyOn(voice, "registerSubmissionComposer");
    const published = vi.spyOn(voice, "publishComposerDraftFlush");
    const view = render(<Composer store={store as unknown as ThreadClientStore} />);
    expect(voice.hasSubmissionComposer("thread-1")).toBe(true);
    expect(register).toHaveBeenCalledOnce();
    expect(register.mock.calls.at(-1)![2]).toBe(false);
    const owner = register.mock.calls[0]![3];
    expect(owner).toBeTypeOf("object");
    expect(notify).toHaveBeenCalledOnce();
    expect(notify).toHaveReturnedWith("steer");
    act(() => store.replace({ connection: "connected" }));
    expect(notify).toHaveBeenCalledOnce();
    act(() => store.replace({ authoritative: true }));
    expect(notify).toHaveBeenCalledOnce();
    act(() => store.replace({ snapshot: loadedSnapshot }));
    await waitFor(() => expect(register.mock.calls.at(-1)![2]).toBe(true));
    expect(register).toHaveBeenCalledTimes(2);
    expect(register.mock.calls[1]![3]).toBe(owner);
    expect(published.mock.calls[0]![2]).toBe(owner);
    // Loading the thread changes its mode before the draft becomes ready. Registering the ready composer publishes its mode together with readiness.
    expect(notify.mock.results.map(result => result.value)).toEqual(["steer", "queue", undefined, "queue"]);
    register.mockClear();
    published.mockClear();
    notify.mockClear();

    let save!: () => void;
    const saving = new Promise<void>(resolve => { save = resolve; });
    const saveDraft = store.saveDraft.getMockImplementation()!;
    store.saveDraft.mockImplementationOnce(async (...args) => { await saving; return saveDraft(...args); });
    await type("latest local draft");
    expect(notify).not.toHaveBeenCalled();
    act(() => store.replace({ connection: "reconnecting", authoritative: false }));
    expect(voice.hasSubmissionComposer("thread-1")).toBe(true);
    expect(register.mock.calls.at(-1)![2]).toBe(false);
    expect(register.mock.calls.at(-1)![3]).toBe(owner);
    expect(published).toHaveBeenCalledOnce();
    expect(store.saveDraft).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: "latest local draft" }));
    act(() => store.replace({ connection: "connected" }));
    expect(voice.hasSubmissionComposer("thread-1")).toBe(true);
    expect(register.mock.calls.at(-1)![2]).toBe(false);
    expect(notify).toHaveBeenCalledTimes(2);
    act(() => store.replace({ authoritative: true }));
    expect(voice.hasSubmissionComposer("thread-1")).toBe(true);
    expect(register.mock.calls.at(-1)![2]).toBe(true);
    expect(register.mock.calls.at(-1)![3]).toBe(owner);
    expect(register).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenCalledTimes(4);
    view.unmount();
    expect(voice.hasSubmissionComposer("thread-1")).toBe(false);
    expect(published).toHaveBeenCalledTimes(3);
    expect(published.mock.calls[1]![1]).toBe(published.mock.calls[0]![1]);
    expect(published.mock.calls[2]![1]).toBe(published.mock.calls[0]![1]);
    for (const call of published.mock.calls) expect(call[2]).toBe(owner);
    await act(async () => { save(); await published.mock.calls[0]![1]; });
    expect(store.saveDraft).toHaveBeenCalledOnce();
  });

  it.each(["submit", "queue", "steer"] as const)("keeps playback held through draft saving and the %s admission receipt", async mode => {
    const { fake } = await native();
    const base = snapshot(mode === "submit" ? "idle" : "running");
    if (mode !== "submit") base.capabilities.deliveryModes = [
      { id: "queue", steerTarget: null, label: { text: "Queue" }, available: true },
      { id: "steer", steerTarget: "turn", label: { text: "Steer" }, available: true },
    ];
    const store = new FakeComposerStore(base, "snippet");
    let save!: () => void, deliver!: () => void;
    const saving = new Promise<void>(resolve => { save = resolve; });
    const delivering = new Promise<void>(resolve => { deliver = resolve; });
    const saveDraft = store.saveDraft.getMockImplementation()!;
    const deliverDraft = store.deliver.getMockImplementation()!;
    store.saveDraft.mockImplementationOnce(async (...args) => { await saving; return saveDraft(...args); });
    store.deliver.mockImplementationOnce(async (...args) => { await delivering; return deliverDraft(...args); });
    render(<Composer store={store as unknown as ThreadClientStore} />);
    offer(fake, { mode: mode === "steer" ? "steer" : "queue" });
    await accepted(fake);
    expect(fake.plugin.completeComposerHandoff).toHaveBeenCalledWith(expect.objectContaining({ submissionPending: true }));
    expect(store.saveDraft).toHaveBeenCalledOnce();
    expect(store.deliver).not.toHaveBeenCalled();
    expect(fake.plugin.settleComposerSubmission).not.toHaveBeenCalled();
    await act(async () => save());
    await waitFor(() => expect(store.deliver).toHaveBeenCalledWith(mode, expect.objectContaining({ text: "Explain this\n\nsnippet" }), expect.any(String), { kind: "voice_recording" }));
    expect(fake.plugin.settleComposerSubmission).not.toHaveBeenCalled();
    await act(async () => deliver());
    await waitFor(() => expect(fake.plugin.settleComposerSubmission).toHaveBeenCalledExactlyOnceWith({
      expectedConnectionGeneration: 1, handoffId: expect.any(String), admittedMode: mode,
    }));
  });

  it("settles the captured send after its composer unmounts during saving", async () => {
    const { fake, voice } = await native();
    const store = new FakeComposerStore(snapshot(), "snippet");
    const releaseThread = vi.fn();
    const retainThreadForSend = vi.fn(() => releaseThread);
    const completeDelivery = holdNextDelivery(store);
    let save!: () => void;
    const saving = new Promise<void>(resolve => { save = resolve; });
    const saveDraft = store.saveDraft.getMockImplementation()!;
    store.saveDraft.mockImplementationOnce(async (...args) => { await saving; return saveDraft(...args); });
    const view = render(<Composer store={store as unknown as ThreadClientStore} retainThreadForSend={retainThreadForSend} />);
    offer(fake);
    await accepted(fake);
    expect(retainThreadForSend).toHaveBeenCalledOnce();
    expect(fake.plugin.settleComposerSubmission).not.toHaveBeenCalled();
    view.unmount();
    expect(voice.hasSubmissionComposer("thread-1")).toBe(false);
    expect(releaseThread).not.toHaveBeenCalled();
    await act(async () => save());
    expect(store.deliver).toHaveBeenCalledWith("submit", expect.objectContaining({ text: "Explain this\n\nsnippet" }), expect.any(String), { kind: "voice_recording" });
    expect(releaseThread).not.toHaveBeenCalled();
    await act(async () => completeDelivery());
    await waitFor(() => expect(fake.plugin.settleComposerSubmission).toHaveBeenCalledExactlyOnceWith({
      expectedConnectionGeneration: 1, handoffId: expect.any(String), admittedMode: "submit",
    }));
    expect(releaseThread).toHaveBeenCalledOnce();
    expect(fake.plugin.completeComposerHandoff).toHaveBeenCalledOnce();
  });

  it("leaves speech with native when the composer unmounts before its claim reply", async () => {
    const { fake, voice } = await native();
    const store = new FakeComposerStore(snapshot(), "keep draft");
    let release!: (state: ReturnType<typeof voiceComposerHandoffSnapshot>) => void;
    fake.plugin.claimComposerHandoff.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const view = render(<Composer store={store as unknown as ThreadClientStore} />);
    offer(fake);
    expect(fake.plugin.claimComposerHandoff).toHaveBeenCalledOnce();
    view.unmount();
    expect(voice.hasSubmissionComposer("thread-1")).toBe(false);
    await act(async () => release(voiceComposerHandoffSnapshot({ recordingId: "recording", threadId: "thread-1" })));
    await waitFor(() => expect(fake.plugin.completeComposerHandoff).toHaveBeenCalledWith(expect.objectContaining({ outcome: "declined" })));
    expect(store.stageComposerTransfer).not.toHaveBeenCalled();
    expect(store.deliver).not.toHaveBeenCalled();
  });

  it("publishes the final draft before unregistering and waits for its save before detached adoption", async () => {
    const { fake, voice } = await native();
    const store = new FakeComposerStore(snapshot(), "saved text");
    const attachment = { id: "d0739b85-4f1b-4c40-b364-51e5093f128b", fileName: "notes.bin",
      kind: "file" as const, mediaType: "application/octet-stream" as const, byteSize: 128 };
    store.replaceDraft({ text: "saved text", attachments: [attachment], contextExcerpts: [contextExcerpt], revision: 2 });
    let save!: () => void;
    const saving = new Promise<void>(resolve => { save = resolve; });
    const saveDraft = store.saveDraft.getMockImplementation()!;
    store.saveDraft.mockImplementationOnce(async (...args) => { await saving; return saveDraft(...args); });
    let claim!: (state: ReturnType<typeof voiceComposerHandoffSnapshot>) => void;
    fake.plugin.claimComposerHandoff.mockImplementationOnce(() => new Promise(resolve => { claim = resolve; }));
    const detached = vi.fn(async () => undefined);
    voice.registerDetachedSubmissionHandler(detached);
    const publish = voice.publishComposerDraftFlush.bind(voice);
    const published = vi.spyOn(voice, "publishComposerDraftFlush").mockImplementation((threadId, flush, owner) => {
      expect(voice.hasSubmissionComposer(threadId)).toBe(true);
      publish(threadId, flush, owner);
    });
    const view = render(<Composer store={store as unknown as ThreadClientStore} />);
    await type("last unsaved changes");
    offer(fake);
    view.unmount();
    expect(voice.hasSubmissionComposer("thread-1")).toBe(false);
    expect(published).toHaveBeenCalledOnce();
    expect(store.saveDraft).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      text: "last unsaved changes", attachments: [attachment], contextExcerpts: [contextExcerpt], revision: 2,
    }));
    await act(async () => claim(voiceComposerHandoffSnapshot({ recordingId: "recording", threadId: "thread-1" })));
    expect(detached).not.toHaveBeenCalled();
    await act(async () => save());
    await accepted(fake);
    expect(detached).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ threadId: "thread-1", text: "Explain this" }), expect.any(Object));
    expect(store.saveDraft).toHaveBeenCalledOnce();
    expect(store.deliver).not.toHaveBeenCalled();
  });

  it("queues the departure flush after an older autosave without reusing its stale text", async () => {
    const { voice } = await native();
    const store = new FakeComposerStore(snapshot(), "saved text");
    let save!: () => void;
    const saving = new Promise<void>(resolve => { save = resolve; });
    const saveDraft = store.saveDraft.getMockImplementation()!;
    store.saveDraft.mockImplementationOnce(async (...args) => { await saving; return saveDraft(...args); });
    const published = vi.spyOn(voice, "publishComposerDraftFlush");
    const view = render(<Composer store={store as unknown as ThreadClientStore} />);
    await type("older unsaved text");
    const olderSave = store.registerDraftFlush.mock.calls.at(-1)![0]();
    await type("newest unsaved text");
    view.unmount();
    const finalFlush = published.mock.calls[0]![1];
    expect(store.saveDraft).toHaveBeenCalledOnce();
    await act(async () => { save(); await olderSave; await finalFlush; });
    expect(store.saveDraft).toHaveBeenCalledTimes(2);
    expect(store.saveDraft).toHaveBeenLastCalledWith(expect.objectContaining({ text: "newest unsaved text", revision: 2 }));
  });

  it.each(["uploading", "failed-upload", "conflict", "steer"] as const)("rejects detached draft adoption after departing with %s", async fence => {
    const { voice } = await native();
    const store = new FakeComposerStore(snapshot(), "keep draft");
    if (fence === "uploading") store.uploadComposerAttachment.mockImplementationOnce(() => new Promise(() => {}));
    if (fence === "failed-upload") store.uploadComposerAttachment.mockRejectedValueOnce(new Error("Upload failed"));
    const published = vi.spyOn(voice, "publishComposerDraftFlush");
    const view = render(<Composer store={store as unknown as ThreadClientStore} />);
    if (fence === "uploading" || fence === "failed-upload") {
      fireEvent.change(view.container.querySelector('input[type="file"]')!, {
        target: { files: [new File(["payload"], "notes.bin", { type: "application/octet-stream" })] },
      });
      await waitFor(() => expect(store.uploadComposerAttachment).toHaveBeenCalledOnce());
      if (fence === "failed-upload") await screen.findByText("Upload failed");
    } else if (fence === "conflict") {
      await type("unsaved local text");
      act(() => store.replaceDraft({ text: "remote text", revision: 2 }));
      await screen.findByRole("button", { name: "Use latest" });
    } else {
      act(() => {
        store.stageComposerTransfer("pending-steer", "steer", store.state.snapshot!.draft!);
        store.updateTransfer("pending-steer", { steerPhase: "unconfirmed" });
      });
    }
    view.unmount();
    expect(published).toHaveBeenCalledOnce();
    await expect(published.mock.calls[0]![1]).rejects.toThrow(fence === "conflict"
      ? "Resolve the draft conflict first."
      : fence === "steer" ? "Wait for the current composer action to finish."
        : "Wait for attachment uploads to finish");
    expect(store.deliver).not.toHaveBeenCalled();
  });

  it("accepts a combined Unicode draft at the shared 256 KiB UTF-8 boundary", async () => {
    const { fake } = await native();
    const body = "x".repeat(MAXIMUM_THREAD_INPUT_BYTES - 4);
    const store = new FakeComposerStore(snapshot(), body);
    render(<Composer store={store as unknown as ThreadClientStore} />);
    offer(fake, { text: "é" });
    await accepted(fake);
    await waitFor(() => expect(store.deliver).toHaveBeenCalledOnce());
    expect(store.deliver.mock.calls[0]![1].text).toBe(`é\n\n${body}`);
    expect(new TextEncoder().encode(store.deliver.mock.calls[0]![1].text).byteLength).toBe(MAXIMUM_THREAD_INPUT_BYTES);
  });

  it("retains native speech before adoption when materialized Tasks push the complete input over its byte limit", async () => {
    const { fake, voice } = await native();
    const task: AssociatedTask = { id: "84f9a3b0-9c14-456d-b08d-58d325d869d0", scope: { kind: "global" }, associatedProjectId: null,
      title: "Detailed review", details: "é\n".repeat(10_000), pinned: true, backlog: false, files: ["/work/你好.ts"],
      completedAt: null, revision: 2, createdAt: "2026-08-01T10:00:00.000Z", updatedAt: "2026-08-02T10:00:00.000Z" };
    const original = "x".repeat(MAXIMUM_THREAD_INPUT_BYTES - composerTaskInputUtf8Bytes([task]) - 2);
    const store = new FakeComposerStore(snapshot(), original);
    store.replaceDraft({ text: original, taskReferences: [{ taskId: task.id, titleSnapshot: task.title }], revision: 2 });
    const saved = recordingRecovery({ recordingId: "recording", threadId: "thread-1", stage: "ready",
      hasUnrecognizedAudio: false, canSend: true, canCopyRecognizedText: true });
    fake.plugin.completeComposerHandoff.mockResolvedValueOnce(voiceSnapshot({ stateRevision: 2, recordingRecovery: saved }));
    render(<Composer store={store as unknown as ThreadClientStore} applicationStore={applicationStore([task])} />);
    expect(new TextEncoder().encode(original).byteLength + composerTaskInputUtf8Bytes([task])).toBeLessThan(MAXIMUM_THREAD_INPUT_BYTES);
    offer(fake, { text: "é" });
    await waitFor(() => expect(fake.plugin.completeComposerHandoff).toHaveBeenCalledWith(expect.objectContaining({ outcome: "declined" })));
    expect(composerText(screen.getByRole("textbox"))).toBe(original);
    expect(store.saveDraft).not.toHaveBeenCalled();
    expect(store.stageComposerTransfer).not.toHaveBeenCalled();
    expect(store.deliver).not.toHaveBeenCalled();
    expect(voice.getSnapshot().native?.recordingRecovery).toEqual(saved);
  });

  it.each([
    ["queue", true, "queue"], ["steer", true, "steer"], ["steer", false, "queue"],
  ] as const)("uses native %s choice with Steer support %s as %s", async (mode, steerSupported, expected) => {
    const { fake } = await native();
    const base = snapshot("running");
    base.capabilities.deliveryModes = [{ id: "queue", steerTarget: null, label: { text: "Queue" }, available: true },
      ...(steerSupported ? [{ id: "steer" as const, steerTarget: "turn" as const, label: { text: "Steer" }, available: true }] : [])];
    const store = new FakeComposerStore(base, "snippet");
    render(<Composer store={store as unknown as ThreadClientStore} />);
    offer(fake, { mode });
    await accepted(fake);
    await waitFor(() => expect(store.deliver).toHaveBeenCalledWith(expected, expect.objectContaining({ text: "Explain this\n\nsnippet" }), expect.any(String), { kind: "voice_recording" }));
  });

  it("queues a frozen Steer while approval blocks Steer and Queue remains available", async () => {
    const { fake } = await native();
    const base = snapshot("running");
    base.runState = "waiting_for_approval";
    base.capabilities.runState = "waiting_for_approval";
    base.capabilities.deliveryModes = [
      { id: "steer", steerTarget: "turn", label: { text: "Steer" }, available: false },
      { id: "queue", steerTarget: null, label: { text: "Queue" }, available: true },
    ];
    const store = new FakeComposerStore(base, "snippet");
    render(<Composer store={store as unknown as ThreadClientStore} />);
    offer(fake, { mode: "steer" });
    await accepted(fake);
    await waitFor(() => expect(store.deliver).toHaveBeenCalledWith("queue", expect.objectContaining({ text: "Explain this\n\nsnippet" }), expect.any(String), { kind: "voice_recording" }));
    expect(composerText(screen.getByRole("textbox"))).toBe("");
    expect(screen.queryByText("Speech added to the draft. Resolve the current Send restriction, then press Send.")).toBeNull();
  });

  it("keeps combined speech in composer rollback while preserving typing after Send", async () => {
    const { fake } = await native();
    const store = new FakeComposerStore(snapshot(), "snippet");
    let reject!: (error: Error) => void;
    store.deliver.mockImplementationOnce(() => new Promise((_resolve, failure) => { reject = failure; }));
    const releaseThread = vi.fn();
    render(<Composer store={store as unknown as ThreadClientStore} retainThreadForSend={() => releaseThread} />);
    offer(fake);
    await accepted(fake);
    await waitFor(() => expect(store.deliver).toHaveBeenCalledOnce());
    expect(fake.plugin.settleComposerSubmission).not.toHaveBeenCalled();
    await type("new draft");
    await act(async () => reject(new Error("Delivery rejected")));
    await waitFor(() => expect(composerText(screen.getByRole("textbox", { name: "Message Pi" }))).toBe("Explain this\n\nsnippet\n\nnew draft"));
    expect(fake.plugin.completeComposerHandoff).toHaveBeenCalledOnce();
    await waitFor(() => expect(fake.plugin.settleComposerSubmission).toHaveBeenCalledExactlyOnceWith({
      expectedConnectionGeneration: 1, handoffId: expect.any(String), admittedMode: null,
    }));
    expect(fake.plugin.sendRecoveredRecording).not.toHaveBeenCalled();
    expect(store.deliver).toHaveBeenCalledOnce();
    expect(releaseThread).toHaveBeenCalledOnce();
  });

  it("retains speech in the composer when saving fails before delivery", async () => {
    const { fake } = await native();
    const store = new FakeComposerStore(snapshot(), "snippet");
    store.saveDraft.mockRejectedValueOnce(new Error("Disconnected"));
    const releaseThread = vi.fn();
    render(<Composer store={store as unknown as ThreadClientStore} retainThreadForSend={() => releaseThread} />);
    offer(fake);
    await accepted(fake);
    await waitFor(() => expect(composerText(screen.getByRole("textbox", { name: "Message Pi" }))).toBe("Explain this\n\nsnippet"));
    expect(store.deliver).not.toHaveBeenCalled();
    await waitFor(() => expect(fake.plugin.settleComposerSubmission).toHaveBeenCalledExactlyOnceWith({
      expectedConnectionGeneration: 1, handoffId: expect.any(String), admittedMode: null,
    }));
    expect(fake.plugin.completeComposerHandoff).toHaveBeenCalledWith(expect.objectContaining({ outcome: "accepted", submissionPending: true }));
    expect(releaseThread).toHaveBeenCalledOnce();
  });

  it("adopts speech with pending attachments and waits for an explicit Send with the uploaded context", async () => {
    const { fake } = await native();
    const store = new FakeComposerStore(snapshot(), "snippet");
    let upload!: (attachment: Awaited<ReturnType<typeof store.uploadComposerAttachment>>) => void;
    store.uploadComposerAttachment.mockImplementationOnce(() => new Promise(resolve => { upload = resolve; }));
    const { container } = render(<Composer store={store as unknown as ThreadClientStore} />);
    fireEvent.change(container.querySelector('input[type="file"]')!, {
      target: { files: [new File(["payload"], "notes.bin", { type: "application/octet-stream" })] },
    });
    await waitFor(() => expect(store.uploadComposerAttachment).toHaveBeenCalledOnce());
    offer(fake);
    await accepted(fake);
    expect(composerText(screen.getByRole("textbox", { name: "Message Pi" }))).toBe("Explain this\n\nsnippet");
    expect(screen.getByText("Speech added to the draft. Wait for attachment uploads to finish, then press Send.")).toBeVisible();
    expect(store.deliver).not.toHaveBeenCalled();
    expect(fake.plugin.completeComposerHandoff).toHaveBeenCalledWith(expect.objectContaining({ submissionPending: false }));
    expect(fake.plugin.settleComposerSubmission).not.toHaveBeenCalled();
    const attachment = { id: store.uploadComposerAttachment.mock.calls[0]![0], fileName: "notes.bin",
      kind: "file" as const, mediaType: "application/octet-stream" as const, byteSize: 7 };
    await act(async () => upload(attachment));
    expect(store.deliver).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(store.deliver).toHaveBeenCalledWith("submit", expect.objectContaining({ text: "Explain this\n\nsnippet", attachments: [attachment] }), expect.any(String)));
  });

  it("adopts the whole draft when Submit is temporarily unavailable", async () => {
    const { fake } = await native();
    const store = new FakeComposerStore(snapshot("idle", false), "snippet");
    render(<Composer store={store as unknown as ThreadClientStore} />);
    offer(fake);
    await accepted(fake);
    expect(composerText(screen.getByRole("textbox", { name: "Message Pi" }))).toBe("Explain this\n\nsnippet");
    expect(screen.getByText("Speech added to the draft. Resolve the current Send restriction, then press Send.")).toBeVisible();
    expect(store.deliver).not.toHaveBeenCalled();
    expect(fake.plugin.completeComposerHandoff).toHaveBeenCalledWith(expect.objectContaining({ submissionPending: false }));
    expect(fake.plugin.settleComposerSubmission).not.toHaveBeenCalled();
  });

  it.each(["missing task", "unavailable submit"] as const)("retains native speech and the original hidden draft when Send is blocked by %s", async fence => {
    const { fake, voice } = await native();
    const store = new FakeComposerStore(snapshot("idle", fence !== "unavailable submit"), "keep draft");
    if (fence === "missing task") store.replaceDraft({ text: "keep draft", revision: 2,
      taskReferences: [{ taskId: "84f9a3b0-9c14-456d-b08d-58d325d869d0", titleSnapshot: "Deleted task" }] });
    const original = store.state.snapshot!.draft;
    const saved = recordingRecovery({ recordingId: "recording", threadId: "thread-1", stage: "ready",
      hasUnrecognizedAudio: false, canSend: true, canCopyRecognizedText: true });
    fake.plugin.completeComposerHandoff.mockResolvedValueOnce(voiceSnapshot({ stateRevision: 2, recordingRecovery: saved }));
    render(<VoiceComposerTargetContext.Provider value={true}>
      <ChatViewVisibilityContext.Provider value={false}>
        <Composer active={false} store={store as unknown as ThreadClientStore} applicationStore={applicationStore([])} />
      </ChatViewVisibilityContext.Provider>
    </VoiceComposerTargetContext.Provider>);
    expect(voice.hasSubmissionComposer("thread-1")).toBe(true);
    offer(fake);
    await waitFor(() => expect(fake.plugin.completeComposerHandoff).toHaveBeenCalledWith(expect.objectContaining({
      outcome: "declined", submissionPending: false,
      message: "Open this thread's Chat to resolve the current Send restriction, then retry the saved dictation.",
    })));
    expect(composerText(screen.getByRole("textbox"))).toBe("keep draft");
    expect(store.state.snapshot!.draft).toEqual(original);
    expect(store.saveDraft).not.toHaveBeenCalled();
    expect(store.stageComposerTransfer).not.toHaveBeenCalled();
    expect(store.deliver).not.toHaveBeenCalled();
    expect(fake.plugin.settleComposerSubmission).not.toHaveBeenCalled();
    expect(voice.getSnapshot().native?.recordingRecovery).toEqual(saved);
  });

  it.each(["inactive", "history", "tui"])("does not register the %s composer for foreground submission", async view => {
    localStorage.setItem("sedes-diagnostics-voice", "true");
    const { fake, voice } = await native();
    const store = new FakeComposerStore(snapshot(), "keep draft");
    render(<VoiceComposerTargetContext.Provider value={view !== "inactive"}>
      <CodexTuiTerminalControlContext.Provider value={tuiControl({ active: view === "tui" })}>
        <Composer active={view !== "inactive"} optimisticTranscriptPresentationVisible={view !== "history"}
          store={store as unknown as ThreadClientStore} />
      </CodexTuiTerminalControlContext.Provider>
    </VoiceComposerTargetContext.Provider>);
    expect(voice.hasSubmissionComposer("thread-1")).toBe(false);
    expect(readDiagnostics()).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: "composer_state", details: expect.objectContaining({
        active: view !== "inactive", chatVisible: true, composerAvailable: false,
      }) }),
    ]));
    offer(fake);
    await waitFor(() => expect(fake.plugin.completeComposerHandoff).toHaveBeenCalledWith(expect.objectContaining({ outcome: "declined" })));
    expect(composerText(screen.getByRole("textbox"))).toBe("keep draft");
    expect(store.deliver).not.toHaveBeenCalled();
  });

  it.each(["oversize", "conflict", "disabled", "mutation"])("rejects %s before taking speech ownership", async fence => {
    const { fake, voice } = await native();
    const store = new FakeComposerStore(snapshot(), fence === "oversize" ? "é".repeat(MAXIMUM_THREAD_INPUT_BYTES / 2) : "keep draft");
    render(<Composer disabled={fence === "disabled"} store={store as unknown as ThreadClientStore} />);
    expect(voice.hasSubmissionComposer("thread-1")).toBe(true);
    if (fence === "conflict") {
      await type("unsaved local text");
      act(() => store.replaceDraft({ text: "remote text", revision: 2 }));
      await screen.findByRole("button", { name: "Use latest" });
    }
    if (fence === "mutation") {
      await type("unsaved draft");
      store.saveDraft.mockImplementationOnce(() => new Promise(() => {}));
      pressEnter(store);
    }
    const before = composerText(screen.getByRole("textbox"));
    offer(fake);
    await waitFor(() => expect(fake.plugin.completeComposerHandoff).toHaveBeenCalledWith(expect.objectContaining({ outcome: "declined" })));
    expect(composerText(screen.getByRole("textbox"))).toBe(before);
    expect(store.deliver).not.toHaveBeenCalled();
  });
});
