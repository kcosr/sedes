// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  NormalizedDraft,
  NormalizedThreadSnapshot,
  QueuedInputSummary,
} from "../../../shared/index.js";
import type {
  PendingComposerTransfer,
  PendingServerSubmission,
  ThreadClientState,
  ThreadClientStore,
} from "../../stores/ThreadClientStore.js";
import { PendingInputStrip } from "./PendingInputStrip.js";
import { largeDirectInputText } from "../../../../tests/support/large-direct-input.js";
import { formatThreadReferenceText, THREAD_REFERENCE_HEADER } from "../../../shared/thread-references.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
});

function mockClipboard() {
  vi.stubGlobal("ClipboardItem", class {
    constructor(private readonly data: Record<string, Promise<Blob>>) {}
    getType(type: string) { return this.data[type]!; }
  });
  const write = vi.fn(async (items: ClipboardItem[]) => {
    await items[0]!.getType("text/plain");
  });
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { write } });
  return write;
}

async function clipboardText(items: ClipboardItem[]): Promise<string> {
  const blob = await items[0]!.getType("text/plain");
  expect(blob.type).toBe("text/plain");
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
}

function queued(
  id: string,
  sequence: number,
  state: QueuedInputSummary["state"],
  overrides: Partial<QueuedInputSummary> = {},
): QueuedInputSummary {
  return {
    id,
    deliveryOperationId: `operation-${id}`,
    resolvedDeliveryMode: "queue",
    sequence,
    state,
    origin: "user",
    isHead: sequence === 1,
    preview: { text: `Prompt ${id}` },
    attachmentCount: 0,
    taskCount: 0,
    createdAt: "2026-08-08T01:00:00.000Z",
    ...overrides,
  };
}

function snapshot(
  queue: NormalizedThreadSnapshot["queue"],
  options: {
    readonly steerAvailable?: boolean;
    readonly failureId?: string;
    readonly snoozed?: boolean;
  } = {},
): NormalizedThreadSnapshot {
  return {
    queue,
    thread: { id: "thread-1", inventoryState: options.snoozed ? "snoozed" : "active" },
    attention: { automationContexts: [],
      ...(options.failureId
        ? {
            queueFailure: {
              queuedInputId: options.failureId,
              failedAt: "2026-08-08T01:05:00.000Z",
              diagnostic: { text: "Provider rejected the queued input." },
            },
          }
        : {}),
    },
    capabilities: {
      operations: [{ id: "recover_uncertain", available: true, label: { text: "Reconcile operation" } }],
      deliveryModes: [
        {
          id: "steer",
          steerTarget: "turn" as const,
          label: { text: "Steer" },
          available: options.steerAvailable ?? true,
          ...((options.steerAvailable ?? true)
            ? {}
            : { unavailableReason: { text: "No active running turn." } }),
        },
      ],
    },
  } as unknown as NormalizedThreadSnapshot;
}

function transfer(
  operationId: string,
  mode: PendingComposerTransfer["mode"],
  overrides: Partial<PendingComposerTransfer> = {},
): PendingComposerTransfer {
  const captured: NormalizedDraft = {
    text: `Local ${mode} prompt`,
    contextExcerpts: [],
    attachments: [],
    taskReferences: [],
    revision: 1,
  };
  return {
    operationId,
    mode,
    captured,
    capturedPresentation: {},
    startedAt: 1,
    presentationSequence: 1,
    baselineThreadRevision: 1,
    baselineOrderedTurnIds: [],
    baselineTailTurnItemIds: [],
    acceptanceEvidence: "none",
    presentation:
      mode === "submit"
        ? "transcript"
        : mode === "steer"
          ? "pending_steer"
          : "pending_queue",
    requestState: "requesting",
    authorityState: "client_only",
    ...(mode === "steer" ? { steerPhase: "sending" as const } : {}),
    rollbackRequired: false,
    rollbackApplied: false,
    lateMaterializationRequiresComposerReconciliation: false,
    retainTombstoneAfterRollback: false,
    ...overrides,
  };
}

class FakeStripStore {
  state: ThreadClientState;
  readonly readQueuedDelivery = vi.fn<ThreadClientStore["readQueuedDelivery"]>();
  readonly readQueuedInputText = vi.fn(async (_id: string) => largeDirectInputText);
  readonly cancelQueuedInput = vi.fn(async (id: string) => {
    this.replaceQueue(
      this.state.snapshot!.queue.filter((item) => item.id !== id),
    );
  });
  readonly steerQueuedInput = vi.fn(async (id: string) => {
    this.replaceQueue(
      this.state.snapshot!.queue.filter((item) => item.id !== id),
    );
  });
  readonly recoverUncertain = vi.fn(async (): Promise<void> => undefined);
  readonly retryAgentResult = vi.fn(async (_id: string): Promise<void> => undefined);
  readonly dismissQueueFailure = vi.fn(
    async (_id: string): Promise<void> => undefined,
  );
  readonly #listeners = new Set<() => void>();

  constructor(value: NormalizedThreadSnapshot) {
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
      stashes: [],
      snapshot: value,
    };
  }

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  getSnapshot = () => this.state;

  replaceQueue(queue: NormalizedThreadSnapshot["queue"]): void {
    this.state = {
      ...this.state,
      snapshot: { ...this.state.snapshot!, queue },
    };
    for (const listener of this.#listeners) listener();
  }

  setPendingSteer(phase: "sending" | "steering" | "unconfirmed"): void {
    this.state = {
      ...this.state,
      pendingComposerTransfers: [
        transfer("steer-operation", "steer", {
          captured: {
            text: "Please adjust the current approach",
            contextExcerpts: [],
            attachments: [],
            taskReferences: [],
            revision: 1,
          },
          steerPhase: phase,
        }),
      ],
    };
  }

  setTransfers(transfers: readonly PendingComposerTransfer[]): void {
    this.state = { ...this.state, pendingComposerTransfers: transfers };
    for (const listener of this.#listeners) listener();
  }

  setServerSubmissions(submissions: readonly PendingServerSubmission[]): void {
    this.state = { ...this.state, pendingServerSubmissions: submissions };
    for (const listener of this.#listeners) listener();
  }

  replaceSnapshot(patch: Partial<NormalizedThreadSnapshot>): void {
    this.state = {
      ...this.state,
      snapshot: { ...this.state.snapshot!, ...patch },
    };
    for (const listener of this.#listeners) listener();
  }
}

function serverSubmission(item: QueuedInputSummary): PendingServerSubmission {
  return {
    kind: "server",
    operationId: item.deliveryOperationId,
    queuedInputId: item.id,
    createdAt: item.createdAt,
    preview: item.preview,
    content: [{ kind: "text", text: { text: item.preview.text } }],
    attachmentCount: item.attachmentCount,
    taskCount: item.taskCount,
    phase: "sending",
    presentationSequence: item.sequence,
    baselineOrderedTurnIds: [],
    baselineTailTurnItemIds: [],
  };
}

function renderStrip(
  store: FakeStripStore,
  disabled = false,
  restore: {
    readonly available?: boolean;
    readonly unavailableReason?: string;
    readonly onRestore?: (id: string) => Promise<void>;
  } = {},
  optimisticTranscriptPresentationVisible = true,
) {
  const input = document.createElement("textarea");
  document.body.append(input);
  const composerInput = { current: input };
  const onRestore = vi.fn(
    restore.onRestore ??
      (async (id: string) => {
        store.replaceQueue(
          store.state.snapshot!.queue.filter((item) => item.id !== id),
        );
      }),
  );
  const view = render(
    <PendingInputStrip
      store={store as unknown as ThreadClientStore}
      disabled={disabled}
      composerInput={composerInput}
      restoreAvailable={restore.available ?? true}
      restoreUnavailableReason={
        restore.unavailableReason ?? "The composer is not empty."
      }
      onRestore={onRestore}
      optimisticTranscriptPresentationVisible={
        optimisticTranscriptPresentationVisible
      }
    />,
  );
  return { ...view, input, onRestore };
}

describe("PendingInputStrip", () => {
  it("shows member previews once and gives one batch the recovery controls when a claimed Steer fails", () => {
    const batch = queued("parent", 1, "failed", {
      resolvedDeliveryMode: "steer", failureReason: "not_sent", preview: { text: "2 messages" },
      batchMembers: ["a", "b"].map(id => ({
        queuedInputId: id, deliveryOperationId: `operation-${id}`, preview: { text: `Original ${id}` },
      })),
    });
    const store = new FakeStripStore(snapshot([batch]));
    store.setTransfers([transfer("operation-a", "steer"), transfer("operation-b", "steer")]);
    const { container } = renderStrip(store);
    expect(container.querySelectorAll(".pending-input-row")).toHaveLength(1);
    expect(screen.getByText("Original a")).toBeInTheDocument();
    expect(screen.getByText("Original b")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Restore queued input/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Dismiss not-sent input/ })).toBeInTheDocument();
  });

  it("hides earlier queue records when a single history item has already materialized their operations", () => {
    const initial = snapshot([queued("a", 1, "pending"), queued("b", 2, "pending"), queued("untouched", 3, "pending")]);
    initial.itemsById = {
      parent: {
        kind: "user_message", status: "completed", id: "parent", turnId: "turn-1", revision: 1,
        deliveryOperationId: "delivery", content: [],
        batchMembers: ["a", "b"].map(id => ({ queuedInputId: id, deliveryOperationId: `operation-${id}`, text: "Prompt untouched" })),
      },
    };
    const { container } = renderStrip(new FakeStripStore(initial));
    expect(container.querySelectorAll(".pending-input-row")).toHaveLength(1);
    expect(screen.getByText("Prompt untouched")).toBeInTheDocument();
  });

  it.each(["queue", "steer"] as const)("shows selected-reference bodies and title-only fallbacks in local %s previews", (mode) => {
    const references = [{ threadId: "616946aa-4574-41f7-bd70-d3a9edd56dbd", title: "Related thread" }];
    const value = formatThreadReferenceText("The visible request", references);
    const local = transfer("reference-preview", mode);
    local.captured.text = value;
    const store = new FakeStripStore(snapshot([]));
    store.setTransfers([local]);
    const view = renderStrip(store);
    expect(view.container).toHaveTextContent("The visible request");
    expect(view.container).not.toHaveTextContent(THREAD_REFERENCE_HEADER);
    expect(local.captured.text).toBe(value);
    act(() => store.setTransfers([{ ...local, captured: { ...local.captured, text: formatThreadReferenceText("", references) } }]));
    expect(view.container).toHaveTextContent("Referenced thread: Related thread");
    expect(view.container).not.toHaveTextContent('"threadReferences"');
  });
  it("keeps queue recovery visible with later messages and clears it only after reconciliation", async () => {
    const store = new FakeStripStore(snapshot([queued("head", 1, "uncertain"), queued("later", 2, "pending")]));
    const { input } = renderStrip(store);
    input.value = "Unsent draft";
    expect(screen.getByTestId("queue-paused").textContent).toContain("cannot dispatch until this is resolved");
    expect(screen.getByText("Prompt later")).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Reconcile delivery" })));
    expect(store.recoverUncertain).toHaveBeenCalledOnce();
    expect(screen.getByTestId("queue-paused")).toBeTruthy();
    expect(input.value).toBe("Unsent draft");
    act(() => store.replaceQueue([queued("later", 2, "pending")]));
    expect(screen.queryByTestId("queue-paused")).toBeNull();
    expect(screen.getByText("Prompt later")).toBeTruthy();
    expect(input.value).toBe("Unsent draft");
  });

  it("prevents duplicate reconciliation while preserving the paused queue", async () => {
    const store = new FakeStripStore(snapshot([queued("head", 1, "uncertain")]));
    let resolve!: () => void;
    store.recoverUncertain.mockImplementationOnce(() => new Promise<void>((done) => { resolve = done; }));
    renderStrip(store);
    const button = screen.getByRole("button", { name: "Reconcile delivery" });
    fireEvent.click(button);
    fireEvent.click(button);
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(store.recoverUncertain).toHaveBeenCalledOnce();
    await act(async () => resolve());
    expect((button as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByTestId("queue-paused")).toBeTruthy();
  });

  it("keeps the paused explanation visible while disconnected", () => {
    const store = new FakeStripStore(snapshot([queued("head", 1, "uncertain")]));
    store.state = { ...store.state, connection: "disconnected", authoritative: false };
    renderStrip(store);
    expect(screen.getByTestId("queue-paused")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Reconcile delivery" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("keeps manual recovery available when an uncertain Submit already appears in history", () => {
    const value = snapshot([queued("head", 1, "uncertain", { deliveryMode: "submit" })]);
    const store = new FakeStripStore({ ...value, itemsById: {
      message: { kind: "user_message", deliveryOperationId: "operation-head" },
    } } as unknown as NormalizedThreadSnapshot);
    renderStrip(store);
    expect(screen.getByRole("button", { name: "Reconcile delivery" })).toBeEnabled();
    expect(screen.queryByText("Prompt head")).toBeNull();
  });

  it("keeps a promoted Steer pending while automatic checks run and lets unrelated Retry resume afterwards", () => {
    const checking = queued("head", 1, "uncertain", {
      deliveryMode: "steer", diagnostic: { text: "Stop the execution to resolve delivery." },
    });
    const report = queued("report", 2, "failed", {
      origin: "agent_result", failureReason: "not_sent", nonBlockingFailure: true,
    });
    const store = new FakeStripStore(snapshot([checking, report]));
    renderStrip(store);
    const steer = within(screen.getByRole("list", { name: "Steers" }));
    expect(steer.getByText("Prompt head")).toBeVisible();
    expect(steer.getByText("Pending steer")).toBeVisible();
    expect(steer.queryByRole("button")).toBeNull();
    expect(screen.queryByTestId("queue-paused")).toBeNull();
    expect(screen.queryByText(checking.diagnostic!.text)).toBeNull();
    const retry = screen.getByRole("button", { name: /Retry agent result/ });
    expect(retry).toBeDisabled();
    expect(retry.title).toContain("Wait while Sedes checks");
    act(() => store.replaceQueue([{ ...report, isHead: true }]));
    expect(retry).toBeEnabled();
  });

  it.each(["user", "agent_result"] as const)("allows dismissal of a terminal unconfirmed %s Steer while work continues", async origin => {
    const final = queued("unknown", 1, "failed", {
      origin, resolvedDeliveryMode: "steer", nonBlockingFailure: true,
      diagnostic: { text: "Check the provider before sending more input." },
      ...(origin === "agent_result" ? { inputOrigin: {
        kind: "agent_result" as const, callbackId: "report", sourceThreadId: "worker", sourceThreadLabel: { text: "Reviewer" },
      } } : {}),
    });
    const next = queued("next", 2, "pending");
    const store = new FakeStripStore(snapshot([final, next]));
    renderStrip(store);
    const steer = within(screen.getByRole("list", { name: "Steers" }));
    expect(steer.getByText("Delivery not confirmed")).toBeVisible();
    expect(steer.queryByText(final.diagnostic!.text)).toBeNull();
    expect(screen.queryByTestId("queue-paused")).toBeNull();
    expect(screen.getByRole("button", { name: "Steer queued input: Prompt next" })).toBeEnabled();
    expect(steer.queryByRole("button", { name: /Retry|Restore/ })).toBeNull();
    if (origin === "user") expect(steer.getByRole("button", { name: /Copy full text/ })).toBeEnabled();
    await act(async () => fireEvent.click(steer.getByRole("button", { name: /Dismiss unconfirmed Steer/ })));
    expect(store.dismissQueueFailure).toHaveBeenCalledExactlyOnceWith("unknown");
  });

  it("allows editing an unused Steer returned to Queue without offering another promotion", () => {
    const store = new FakeStripStore(snapshot([queued("review", 1, "pending", { queueOnly: true })]));
    renderStrip(store);
    expect(screen.getByRole("button", { name: /Restore.*Prompt review/ })).toBeEnabled();
    expect(screen.queryByRole("button", { name: /Steer queued input/ })).toBeNull();
  });

  it("preserves recovery guidance and queued inputs after a reconciliation error", async () => {
    const store = new FakeStripStore(snapshot([queued("head", 1, "uncertain"), queued("later", 2, "pending")]));
    store.recoverUncertain.mockRejectedValueOnce(new Error("Backend unavailable"));
    renderStrip(store);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Reconcile delivery" })));
    expect(screen.getByRole("alert").textContent).toBe("Backend unavailable");
    expect(store.state.snapshot!.queue).toHaveLength(2);
    expect(screen.getByTestId("queue-paused")).toBeTruthy();
  });

  it("labels callback results and does not offer composer or steer actions", () => {
    const callback = queued("callback", 1, "pending", {
      origin: "agent_result",
      inputOrigin: {
        kind: "agent_result",
        callbackId: "callback-1",
        sourceThreadId: "worker-thread",
        sourceThreadLabel: { text: "Research agent" },
      },
      preview: { text: "The investigation is complete." },
    });
    const store = new FakeStripStore(snapshot([callback]));
    renderStrip(store);

    const row = screen.getByRole("listitem");
    expect(row).toHaveAttribute("data-input-origin", "agent_result");
    expect(row).toHaveTextContent("Agent result · Research agent");
    expect(within(row).queryAllByRole("button")).toHaveLength(0);
  });

  it("labels automatic continuation messages without composer or steer controls", () => {
    renderStrip(new FakeStripStore(snapshot([queued("retry", 1, "pending", {
      origin: "automatic_retry", inputOrigin: { kind: "automatic_retry" },
      resolvedDeliveryMode: "submit", preview: { text: "Please continue from where you left off." },
    })])));
    const row = screen.getByRole("listitem");
    expect(row).toHaveAttribute("data-input-origin", "automatic_retry");
    expect(within(row).getByText("Automatic retry")).toHaveAttribute("title", "Automatic retry");
    expect(within(row).queryAllByRole("button")).toHaveLength(0);
  });

  it("labels a durable question reply while retaining ordinary user queue controls", () => {
    const reply = queued("question-reply", 1, "pending", {
      origin: "user",
      inputOrigin: {
        kind: "question_response", requestId: "request-1", sourceItemId: "source-1",
        answers: [{ questionIndex: 0, question: "Which region?", answer: "eu-west-1" }],
      },
      preview: { text: "Question: Which region? Answer: eu-west-1" },
    });
    renderStrip(new FakeStripStore(snapshot([reply])));
    const row = screen.getByRole("listitem");
    expect(row).toHaveAttribute("data-input-origin", "user");
    expect(within(row).getByText("Question answered")).toHaveAttribute("title", "Question answered");
    expect(within(row).getByRole("button", { name: /Delete queued input/ })).toBeEnabled();
  });

  it("shows immediate question Sending and uses typed previews for admission receipts", () => {
    const store = new FakeStripStore(snapshot([]));
    const answers = [{questionIndex:0, question:"Which region?", answer:"west"}];
    store.state = {...store.state, pendingQuestionReplies:[{id:"reply-1",requestId:"request-1",answers}]};
    const view = renderStrip(store);
    expect(screen.getByRole("listitem")).toHaveAttribute("data-pending-question-reply-id", "reply-1");
    expect(screen.getByRole("status")).toHaveTextContent("Sending");
    expect(screen.getByText("Which region?: west")).toBeInTheDocument();
    const receipt = queued("reply", 1, "dispatching", {deliveryMode:"steer", resolvedDeliveryMode:"steer", requestedDeliveryMode:"steer", inputOrigin:{kind:"question_response",requestId:"request-1",sourceItemId:"source-1",answers}, preview:{text:"User responded to a question:"}});
    act(() => {
      store.state = {...store.state, pendingQuestionReplies:[{id:"reply-1",requestId:"request-1",answers,queuedInput:receipt}]};
      store.replaceQueue([]);
    });
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getByText("Steering")).toBeInTheDocument();
    expect(screen.queryByText("User responded to a question:")).not.toBeInTheDocument();
    view.unmount();
  });

  it("disables receipt-only queue actions until the canonical projection arrives", () => {
    const store = new FakeStripStore(snapshot([]));
    const receipt = queued("reply", 1, "pending");
    store.state = {...store.state, pendingQuestionReplies:[{
      id:"reply", requestId:"request", answers:[{questionIndex:0, question:"Where?",answer:"West"}], queuedInput:receipt,
    }]};
    renderStrip(store);
    const actions = within(screen.getByRole("listitem")).getAllByRole("button");
    expect(actions).toHaveLength(3);
    actions.forEach((action) => expect(action).toBeDisabled());
    act(() => {
      store.state = {...store.state, pendingQuestionReplies:[]};
      store.replaceQueue([receipt]);
    });
    within(screen.getByRole("listitem")).getAllByRole("button").forEach((action) => expect(action).toBeEnabled());
  });

  it("shows the normalized attachment count for a queued prompt", () => {
    const store = new FakeStripStore(
      snapshot([queued("files", 1, "pending", { attachmentCount: 2 })]),
    );
    renderStrip(store);
    expect(screen.getByText("2 files")).toBeInTheDocument();
  });

  it("renders an immediate local Queue row after existing authoritative rows", () => {
    const store = new FakeStripStore(
      snapshot([queued("existing", 1, "pending")]),
    );
    store.setTransfers([transfer("local-queue", "queue")]);

    renderStrip(store);

    const rows = screen.getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveAttribute("data-queued-input-id", "existing");
    expect(rows[1]).toHaveAttribute(
      "data-pending-queue-operation-id",
      "local-queue",
    );
    expect(rows[1]).toHaveTextContent("Local queue prompt");
    expect(within(rows[1]!).queryAllByRole("button")).toHaveLength(0);
  });

  it("replaces only an exactly correlated local Queue row with server authority", () => {
    const store = new FakeStripStore(
      snapshot([
        queued("unrelated", 1, "pending", {
          deliveryOperationId: "another-operation",
        }),
      ]),
    );
    store.setTransfers([transfer("local-queue", "queue")]);
    renderStrip(store);

    expect(
      document.querySelector('[data-pending-queue-operation-id="local-queue"]'),
    ).toBeInTheDocument();
    expect(
      document.querySelector(
        '[data-delivery-operation-id="another-operation"]',
      ),
    ).toBeInTheDocument();

    act(() =>
      store.replaceQueue([
        queued("authoritative", 2, "pending", {
          deliveryOperationId: "local-queue",
        }),
      ]),
    );

    expect(
      document.querySelector('[data-pending-queue-operation-id="local-queue"]'),
    ).not.toBeInTheDocument();
    expect(
      document.querySelector('[data-delivery-operation-id="local-queue"]'),
    ).toHaveAttribute("data-queued-input-id", "authoritative");
  });

  it.each([
    ["pending", undefined],
    ["dispatching", "submit"],
  ] as const)(
    "suppresses an exact healthy bound-submit %s row while its bubble owns presentation",
    (queueState, deliveryMode) => {
      const store = new FakeStripStore(
        snapshot([
          queued("bound-submit", 1, queueState, {
            deliveryOperationId: "submit-operation",
            ...(deliveryMode ? { deliveryMode } : {}),
          }),
        ]),
      );
      store.setTransfers([transfer("submit-operation", "submit")]);

      renderStrip(store);

      expect(
        screen.queryByTestId("pending-input-strip"),
      ).not.toBeInTheDocument();
      expect(
        document.querySelector(
          '[data-delivery-operation-id="submit-operation"]',
        ),
      ).not.toBeInTheDocument();
    },
  );

  it("keeps a healthy submit queue row visible when historical focus hides the optimistic bubble", () => {
    const store = new FakeStripStore(
      snapshot([
        queued("bound-submit", 1, "dispatching", {
          deliveryOperationId: "submit-operation",
          deliveryMode: "submit",
        }),
      ]),
    );
    store.setTransfers([transfer("submit-operation", "submit")]);

    renderStrip(store, false, {}, false);

    expect(
      document.querySelector('[data-delivery-operation-id="submit-operation"]'),
    ).toHaveTextContent("Sending");
  });

  it.each(["pending", "dispatching"] as const)(
    "replaces an externally admitted %s Submit row with its transcript presentation",
    (state) => {
      const item = queued("voice-input", 1, state, {
        resolvedDeliveryMode: "submit",
        ...(state === "dispatching" ? { deliveryMode: "submit" as const } : {}),
      });
      const store = new FakeStripStore(snapshot([item]));
      store.setServerSubmissions([serverSubmission(item)]);
      renderStrip(store);
      expect(screen.queryByTestId("pending-input-strip")).not.toBeInTheDocument();
    },
  );

  it("keeps externally admitted Submit input visible when the transcript is showing a historical turn", () => {
    const item = queued("voice-input", 1, "dispatching", {
      resolvedDeliveryMode: "submit", deliveryMode: "submit",
    });
    const store = new FakeStripStore(snapshot([item]));
    store.setServerSubmissions([serverSubmission(item)]);
    renderStrip(store, false, {}, false);
    expect(document.querySelector('[data-queued-input-id="voice-input"]')).toHaveTextContent("Sending");
  });

  it.each([undefined, true] as const)("leaves an ordinary Submit with unloaded content in the transcript (load error: %s)", (contentLoadError) => {
    const item = queued("voice-input", 1, "pending", { resolvedDeliveryMode: "submit" });
    const store = new FakeStripStore(snapshot([item]));
    store.setServerSubmissions([{ ...serverSubmission(item), content: undefined, contentLoadError }]);
    renderStrip(store);
    expect(screen.queryByTestId("pending-input-strip")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Delete queued input:/ })).not.toBeInTheDocument();
  });

  it("keeps a Submit's controls reachable when a historical view cannot show its loading placeholder", () => {
    const item = queued("voice-input", 1, "pending", { resolvedDeliveryMode: "submit" });
    const store = new FakeStripStore(snapshot([item]));
    store.setServerSubmissions([{ ...serverSubmission(item), content: undefined }]);
    renderStrip(store, false, {}, false);
    expect(document.querySelector('[data-queued-input-id="voice-input"]')).toHaveTextContent("Prompt voice-input");
    expect(screen.getByRole("button", { name: /^Delete queued input:/ })).toBeEnabled();
  });

  it.each([
    { state: "retry_wait", label: "Retry scheduled" },
    { state: "uncertain", deliveryMode: "submit", label: "Delivery unconfirmed" },
    { state: "failed", label: "Failed" },
  ] as const)("reveals an external Submit's $state status instead of retaining a stale sending bubble", ({ state, label, ...patch }) => {
    const item = queued("voice-input", 1, state, { resolvedDeliveryMode: "submit", ...patch });
    const store = new FakeStripStore(snapshot([item]));
    store.setServerSubmissions([serverSubmission(item)]);
    renderStrip(store);
    expect(document.querySelector('[data-queued-input-id="voice-input"]')).toHaveTextContent(label);
  });

  it.each(["queue", "steer"] as const)("preserves explicit %s rows despite a stale Submit presentation", (mode) => {
    const item = queued("voice-input", 1, "dispatching", {
      resolvedDeliveryMode: mode, deliveryMode: mode === "steer" ? "steer" : "submit",
    });
    const store = new FakeStripStore(snapshot([item]));
    store.setServerSubmissions([serverSubmission(item)]);
    renderStrip(store);
    expect(document.querySelector('[data-queued-input-id="voice-input"]')).toHaveTextContent(mode === "steer" ? "Steering" : "Sending");
  });

  it.each([
    ["retry_wait", undefined, "Retry scheduled"],
    ["uncertain", "submit", "Delivery unconfirmed"],
    ["failed", undefined, "Failed"],
  ] as const)(
    "exposes an exact bound-submit %s row as the sole truthful surface",
    (queueState, deliveryMode, label) => {
      const store = new FakeStripStore(
        snapshot([
          queued("bound-submit", 1, queueState, {
            deliveryOperationId: "submit-operation",
            ...(deliveryMode ? { deliveryMode } : {}),
          }),
        ]),
      );
      store.setTransfers([
        transfer("submit-operation", "submit", {
          authorityState: "queue_owned",
        }),
      ]);

      renderStrip(store);

      const row = document.querySelector(
        '[data-delivery-operation-id="submit-operation"]',
      );
      expect(row).toBeInTheDocument();
      expect(row).toHaveTextContent(label);
    },
  );

  it("keeps a demoted submit row visible when retry returns to dispatching", () => {
    const store = new FakeStripStore(
      snapshot([
        queued("bound-submit", 1, "dispatching", {
          deliveryOperationId: "submit-operation",
          deliveryMode: "submit",
        }),
      ]),
    );
    store.setTransfers([
      transfer("submit-operation", "submit", {
        authorityState: "queue_owned",
      }),
    ]);

    renderStrip(store);

    expect(
      document.querySelector('[data-delivery-operation-id="submit-operation"]'),
    ).toHaveTextContent("Sending");
  });

  it("does not duplicate an exact authoritative queue projection for a direct Steer", () => {
    const store = new FakeStripStore(
      snapshot([
        queued("steer-dispatch", 1, "dispatching", {
          deliveryOperationId: "steer-operation",
          deliveryMode: "steer",
        }),
      ]),
    );
    store.setPendingSteer("steering");

    renderStrip(store);

    expect(
      document.querySelector(
        '[data-pending-steer-operation-id="steer-operation"]',
      ),
    ).not.toBeInTheDocument();
    expect(
      document.querySelector('[data-delivery-operation-id="steer-operation"]'),
    ).toHaveTextContent("Steering");
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
  });

  it("keeps a Queue-to-Steer card visible after its queue row is accepted", () => {
    const store = new FakeStripStore(snapshot([]));
    store.state = {
      ...store.state,
      pendingQueuedSteers: [
        {
          operationId: "queued-steer-operation",
          sourceOperationId: "queued-input-operation",
          queuedInputId: "queued-1",
          preview: "Move this into the turn",
          attachmentCount: 0,
          taskCount: 0,
          startedAt: 1,
          presentationSequence: 2,
          phase: "steering",
          requestState: "receipt_received",
        },
      ],
    };

    renderStrip(store);

    const card = document.querySelector(
      '[data-pending-steer-operation-id="queued-steer-operation"]',
    );
    expect(card).toHaveTextContent("Move this into the turn");
    expect(card).toHaveTextContent("Steering");
    expect(
      within(card as HTMLElement).queryByRole("button"),
    ).not.toBeInTheDocument();
  });

  it("replaces the original Queue row with a Steer notification immediately", () => {
    const store = new FakeStripStore(
      snapshot([
        queued("queued-1", 1, "pending", {
          deliveryOperationId: "original-queue-operation",
          attachmentCount: 2,
          taskCount: 1,
        }),
      ]),
    );
    store.state = {
      ...store.state,
      pendingQueuedSteers: [
        {
          operationId: "queued-steer-operation",
          queuedInputId: "queued-1",
          preview: "Prompt queued-1",
          sourceOperationId: "queued-input-operation",
          attachmentCount: 2,
          taskCount: 1,
          startedAt: 1,
          presentationSequence: 2,
          phase: "sending",
          requestState: "requesting",
        },
      ],
    };

    renderStrip(store);

    expect(
      document.querySelector('[data-queued-input-id="queued-1"]'),
    ).not.toBeInTheDocument();
    const card = document.querySelector(
      '[data-pending-steer-operation-id="queued-steer-operation"]',
    );
    expect(card).toHaveTextContent("Prompt queued-1");
    expect(card).toHaveTextContent("2 files");
    expect(card).toHaveTextContent("1 task");
    expect(card).toHaveTextContent("Sending steer");
    expect(
      within(card as HTMLElement).queryByRole("button"),
    ).not.toBeInTheDocument();
  });

  it("suppresses a stale exact queue row once the provider user item materializes", () => {
    const value = snapshot([
      queued("accepted", 1, "dispatching", {
        deliveryOperationId: "materialized-operation",
        deliveryMode: "submit",
      }),
    ]);
    const store = new FakeStripStore({
      ...value,
      itemsById: {
        "user-item": {
          id: "user-item",
          kind: "user_message",
          deliveryOperationId: "materialized-operation",
        },
      },
    } as unknown as NormalizedThreadSnapshot);

    renderStrip(store);

    expect(screen.queryByTestId("pending-input-strip")).not.toBeInTheDocument();
    expect(
      document.querySelector(
        '[data-delivery-operation-id="materialized-operation"]',
      ),
    ).not.toBeInTheDocument();
  });

  it("does not recreate local presentation after cancelling a queue-owned submit", async () => {
    const store = new FakeStripStore(
      snapshot([
        queued("bound-submit", 1, "retry_wait", {
          deliveryOperationId: "submit-operation",
        }),
      ]),
    );
    store.setTransfers([
      transfer("submit-operation", "submit", {
        authorityState: "queue_owned",
      }),
    ]);
    renderStrip(store);

    await act(async () =>
      fireEvent.click(
        screen.getByRole("button", {
          name: "Delete queued input: Prompt bound-submit",
        }),
      ),
    );

    expect(screen.queryByTestId("pending-input-strip")).not.toBeInTheDocument();
    expect(
      document.querySelector(
        '[data-pending-queue-operation-id="submit-operation"]',
      ),
    ).not.toBeInTheDocument();
  });

  it("does not recreate local presentation after restoring a queue-owned submit", async () => {
    const store = new FakeStripStore(
      snapshot([
        queued("bound-submit", 1, "retry_wait", {
          deliveryOperationId: "submit-operation",
        }),
      ]),
    );
    store.setTransfers([
      transfer("submit-operation", "submit", {
        authorityState: "queue_owned",
      }),
    ]);
    renderStrip(store);

    await act(async () =>
      fireEvent.click(
        screen.getByRole("button", {
          name: "Restore queued input to composer: Prompt bound-submit",
        }),
      ),
    );

    expect(screen.queryByTestId("pending-input-strip")).not.toBeInTheDocument();
    expect(
      document.querySelector(
        '[data-pending-queue-operation-id="submit-operation"]',
      ),
    ).not.toBeInTheDocument();
  });

  it.each([
    ["sending", "Sending steer", "true"],
    ["steering", "Steering", "false"],
    ["unconfirmed", "Steer unconfirmed", "false"],
  ] as const)(
    "renders a direct %s steer before queued rows with truthful state",
    (phase, label, busy) => {
      const store = new FakeStripStore(
        snapshot([queued("head", 1, "pending")]),
      );
      store.setPendingSteer(phase);

      renderStrip(store);

      const rows = screen.getAllByRole("listitem");
      expect(rows[0]).toHaveAttribute(
        "data-pending-steer-operation-id",
        "steer-operation",
      );
      expect(rows[0]).toHaveTextContent("You");
      expect(rows[0]).toHaveTextContent("Please adjust the current approach");
      expect(rows[0]).toHaveTextContent(label);
      expect(rows[0]).toHaveAttribute("aria-busy", busy);
      expect(within(rows[0]!).getByRole("status")).toHaveTextContent(label);
      expect(rows[1]).toHaveAttribute("data-queued-input-id", "head");

      expect(within(rows[0]!).queryByRole("button")).not.toBeInTheDocument();
    },
  );

  it("labels queued Realtime speech without displaying its request ID", () => {
    const requestId = "616946aa-4574-41f7-bd70-d3a9edd56dbd";
    const store = new FakeStripStore(snapshot([queued("voice", 1, "pending", {
      deliveryOperationId: requestId,
      inputOrigin: { kind: "realtime_voice", requestId },
      preview: { text: "How did the test finish?" },
    })]));
    renderStrip(store);
    const row = screen.getByRole("listitem");
    expect(row).toHaveTextContent("Realtime voice");
    expect(row).toHaveTextContent("How did the test finish?");
    expect(row).not.toHaveTextContent(requestId);
  });

  it("renders the closed action set and truthful delivery statuses in order", async () => {
    const store = new FakeStripStore(
      snapshot(
        [
          queued("head", 1, "pending"),
          queued("later", 2, "retry_wait", {
            nextAttemptAt: "2026-08-08T01:10:00.000Z",
          }),
          queued("automation", 3, "pending", { origin: "automation" }),
          queued("agent", 4, "pending", {
            origin: "agent_control",
            initiatingAgentThreadId: "controller-thread",
            inputOrigin: {
              kind: "agent_message",
              sourceThreadId: "controller-thread",
              sourceThreadLabel: { text: "Main implementation" },
            },
          }),
          queued("client", 5, "pending", {
            origin: "principal_client_control",
            initiatingToolClientId: "10000000-0000-4000-8000-000000000099",
          }),
          queued("steering", 6, "dispatching", { deliveryMode: "steer" }),
          queued("sending", 7, "dispatching", { deliveryMode: "submit" }),
          queued("unconfirmed", 8, "uncertain", { deliveryMode: "submit" }),
          queued("steer-unconfirmed", 9, "uncertain", {
            deliveryMode: "steer",
          }),
          queued("failed", 10, "failed", {
            diagnostic: { text: "Provider rejected the queued input." },
          }),
        ],
        { failureId: "failed" },
      ),
    );

    renderStrip(store);

    expect(
      screen.getByRole("region", { name: "Pending inputs" }),
    ).toBeVisible();
    expect(
      screen.getAllByRole("listitem").map((row) => row.textContent),
    ).toEqual([
      expect.stringContaining("Prompt steering"),
      expect.stringContaining("Prompt steer-unconfirmed"),
      expect.stringContaining("Prompt head"),
      expect.stringContaining("Prompt later"),
      expect.stringContaining("Prompt automation"),
      expect.stringContaining("Prompt agent"),
      expect.stringContaining("Prompt client"),
      expect.stringContaining("Prompt sending"),
      expect.stringContaining("Prompt unconfirmed"),
      expect.stringContaining("Prompt failed"),
    ]);
    expect(screen.queryByText("Queued")).not.toBeInTheDocument();
    expect(
      screen.getByText("Agent message · Main implementation"),
    ).toBeVisible();
    expect(screen.getByText("Tool client")).toBeVisible();
    expect(screen.getByText("Retry scheduled")).toBeVisible();
    expect(screen.getByText("Steering")).toBeVisible();
    expect(screen.getByText("Sending")).toBeVisible();
    expect(screen.getByText("Delivery unconfirmed")).toBeVisible();
    expect(screen.getByText("Pending steer")).toBeVisible();
    expect(screen.getByText("Failed")).toBeVisible();
    expect(
      screen.getByRole("button", {
        name: "Steer queued input: Prompt head",
      }),
    ).toBeDisabled();
    expect(
      screen.queryByRole("button", {
        name: "Steer queued input: Prompt later",
      }),
    ).not.toBeInTheDocument();
    // Delete cancels unsent queued work only; the failed row offers Restore
    // and Dismiss instead.
    expect(
      screen
        .getAllByRole("button", { name: /Delete queued input/ })
        .map((button) => button.closest("li")?.dataset.queuedInputId),
    ).toEqual(["head", "later"]);
    expect(
      screen.getAllByRole("button", {
        name: /Restore queued input to composer:/,
      }),
    ).toHaveLength(3);
    const dismissFailure = screen.getByRole("button", {
      name: "Dismiss queued input failure: Prompt failed",
    });
    expect(dismissFailure).toBeEnabled();
    await act(async () => fireEvent.click(dismissFailure));
    expect(store.dismissQueueFailure).toHaveBeenCalledWith("failed");
  });

  it("keeps an unavailable head Steer action disabled with the normalized reason", () => {
    const store = new FakeStripStore(
      snapshot([queued("head", 1, "pending")], { steerAvailable: false }),
    );
    renderStrip(store);

    const steer = screen.getByRole("button", {
      name: "Steer queued input: Prompt head",
    });
    expect(steer).toBeDisabled();
    expect(steer).toHaveAttribute("title", "No active running turn.");
  });

  it("restores a mutable row through the composer callback without redirecting row focus", async () => {
    const store = new FakeStripStore(snapshot([queued("head", 1, "pending")]));
    let resolve!: () => void;
    const restore = new Promise<void>((done) => {
      resolve = done;
    });
    const { input, onRestore } = renderStrip(store, false, {
      onRestore: async (id) => {
        await restore;
        store.replaceQueue(
          store.state.snapshot!.queue.filter((item) => item.id !== id),
        );
      },
    });
    const button = screen.getByRole("button", {
      name: "Restore queued input to composer: Prompt head",
    });

    fireEvent.click(button);
    expect(button).toBeDisabled();
    expect(button.closest("li")).toHaveAttribute("aria-busy", "true");
    expect(onRestore).toHaveBeenCalledWith("head");
    await act(async () => resolve());

    expect(input).not.toHaveFocus();
    expect(
      screen.getByText("Restored queued input 1 to the composer: Prompt head"),
    ).toHaveClass("sr-only");
  });

  it("keeps Restore visible but disabled with the composer reason", () => {
    const store = new FakeStripStore(snapshot([queued("head", 1, "pending")]));
    renderStrip(store, false, {
      available: false,
      unavailableReason: "Clear the composer before restoring a queued input.",
    });

    const restore = screen.getByRole("button", {
      name: "Restore queued input to composer: Prompt head",
    });
    expect(restore).toBeDisabled();
    expect(restore).toHaveAttribute(
      "title",
      "Clear the composer before restoring a queued input.",
    );
  });

  it.each(["pending", "retry_wait", "failed"] as const)("allows %s restoration when the composer is empty", state => {
    const store = new FakeStripStore(snapshot([queued("large", 1, state)]));
    const { onRestore } = renderStrip(store, false, { available: true });
    const restore = screen.getByRole("button", { name: "Restore queued input to composer: Prompt large" });
    expect(restore).toBeEnabled();
    expect(restore).toHaveAttribute("title", "Restore to composer");
    fireEvent.click(restore);
    expect(onRestore).toHaveBeenCalled();
  });

  it.each([undefined, "not_sent"] as const)("copies every byte of a failed 256 KiB input (%s) without restoring or dismissing it", async failureReason => {
    const write = mockClipboard();
    const item = queued("large", 1, "failed", {
      failureReason, preview: { text: "A bounded preview", truncation: { truncated: true, reason: "byte_limit", retainedBytes: 17, originalBytes: 262_144 } },
    });
    const store = new FakeStripStore(snapshot([item]));
    let read!: (text: string) => void;
    store.readQueuedInputText.mockImplementationOnce(() => new Promise(resolve => { read = resolve; }));
    const { onRestore, input } = renderStrip(store, false, { available: false, unavailableReason: "Clear the composer before restoring a queued input." });
    input.value = "Keep this composer text";
    const copy = screen.getByRole("button", { name: "Copy full text: A bounded preview" });
    copy.focus();
    fireEvent.click(copy);
    fireEvent.click(copy);
    expect(copy).toBeDisabled();
    expect(store.readQueuedInputText).toHaveBeenCalledExactlyOnceWith("large");
    // Clipboard permission must be requested synchronously, before the GET resolves.
    expect(write).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Copied full text of queued input 1.")).toBeNull();
    await act(async () => read(largeDirectInputText));
    const copiedText = await clipboardText(write.mock.calls[0]![0]);
    expect(copiedText).toBe(largeDirectInputText);
    expect(new TextEncoder().encode(copiedText)).toHaveLength(262_144);
    expect(screen.getByRole("button", { name: "Copied full text: A bounded preview" })).toBeEnabled();
    expect(screen.getByText("Copied full text of queued input 1.")).toHaveClass("sr-only");
    expect(screen.getByRole("button", { name: "Restore queued input to composer: A bounded preview" })).toBeDisabled();
    expect(store.state.snapshot!.queue).toEqual([item]);
    expect(input.value).toBe("Keep this composer text");
    expect(input).not.toHaveFocus();
    expect(onRestore).not.toHaveBeenCalled();
    expect(store.dismissQueueFailure).not.toHaveBeenCalled();
    expect(store.cancelQueuedInput).not.toHaveBeenCalled();
    write.mockRejectedValueOnce(new Error("Clipboard access denied."));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copied full text: A bounded preview" })));
    expect(screen.getByRole("button", { name: "Copy full text: A bounded preview" })).toBeEnabled();
    expect(screen.getByRole("alert")).toHaveTextContent("Clipboard access denied.");
  });

  it.each(["pending", "retry_wait"] as const)("copies the full %s batch when a member preview is truncated", async state => {
    const write = mockClipboard();
    const item = queued("parent", 1, state, {
      preview: { text: "2 messages" },
      batchMembers: [
        { queuedInputId: "a", deliveryOperationId: "first", preview: { text: "First" } },
        { queuedInputId: "b", deliveryOperationId: "next", preview: {
          text: "Next", truncation: { truncated: true, reason: "byte_limit", retainedBytes: 4, originalBytes: 12 },
        } },
      ],
    });
    const store = new FakeStripStore(snapshot([item]));
    store.readQueuedInputText.mockResolvedValueOnce("First\n\nNext message");
    renderStrip(store, false, { available: false });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy full text: 2 messages" })));
    expect(store.readQueuedInputText).toHaveBeenCalledExactlyOnceWith(item.id);
    expect(await clipboardText(write.mock.lastCall![0])).toBe("First\n\nNext message");
    expect(store.state.snapshot!.queue).toEqual([item]);
  });

  it.each(["pending", "retry_wait"] as const)("copies full %s input with a truncated preview while restoring is blocked by another draft", async state => {
    const write = mockClipboard();
    const item = queued("large", 1, state, {
      preview: { text: "A bounded preview", truncation: {
        truncated: true, reason: "byte_limit", retainedBytes: 17, originalBytes: 262_144,
      } },
    });
    const store = new FakeStripStore(snapshot([item]));
    const { onRestore, input } = renderStrip(store, false, {
      available: false, unavailableReason: "Clear the composer before restoring a queued input.",
    });
    input.value = "Keep this composer text";
    expect(screen.getByRole("button", { name: "Restore queued input to composer: A bounded preview" })).toBeDisabled();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy full text: A bounded preview" })));
    expect(await clipboardText(write.mock.lastCall![0])).toBe(largeDirectInputText);
    expect(store.readQueuedInputText).toHaveBeenCalledExactlyOnceWith("large");
    expect(screen.getByRole("button", { name: "Copied full text: A bounded preview" })).toBeEnabled();
    expect(store.state.snapshot!.queue).toEqual([item]);
    expect(input.value).toBe("Keep this composer text");
    expect(onRestore).not.toHaveBeenCalled();
    expect(store.dismissQueueFailure).not.toHaveBeenCalled();
    expect(store.cancelQueuedInput).not.toHaveBeenCalled();
  });

  it.each(["read", "clipboard"] as const)("keeps failed text available after a %s error and permits Copy retry", async failure => {
    const write = mockClipboard();
    const item = queued("large", 1, "failed", { failureReason: "not_sent" });
    const store = new FakeStripStore(snapshot([item]));
    if (failure === "read") store.readQueuedInputText.mockRejectedValueOnce(new Error("Input could not be read."));
    else write.mockRejectedValueOnce(new Error("Clipboard access denied."));
    renderStrip(store);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy full text: Prompt large" })));
    expect(screen.getByRole("alert")).toHaveTextContent(failure === "read" ? "Input could not be read." : "Clipboard access denied.");
    expect(store.state.snapshot!.queue).toEqual([item]);
    expect(store.dismissQueueFailure).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy full text: Prompt large" })));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(await clipboardText(write.mock.lastCall![0])).toBe(largeDirectInputText);
    expect(screen.getByRole("button", { name: "Copied full text: Prompt large" })).toBeEnabled();
  });

  it("handles a late read rejection after clipboard permission is denied and permits retry", async () => {
    const write = mockClipboard();
    write.mockRejectedValueOnce(new Error("Clipboard access denied."));
    const item = queued("large", 1, "failed");
    const store = new FakeStripStore(snapshot([item]));
    let rejectRead!: (error: Error) => void;
    store.readQueuedInputText.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRead = reject; }));
    renderStrip(store);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy full text: Prompt large" })));
    expect(screen.getByRole("alert")).toHaveTextContent("Clipboard access denied.");
    await act(async () => rejectRead(new Error("Network unavailable.")));
    expect(screen.getByRole("alert")).toHaveTextContent("Clipboard access denied.");
    expect(store.state.snapshot!.queue).toEqual([item]);
    expect(store.dismissQueueFailure).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy full text: Prompt large" })));
    expect(await clipboardText(write.mock.lastCall![0])).toBe(largeDirectInputText);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps pending and failure feedback row-scoped", async () => {
    let rejectHead!: (error: Error) => void;
    const store = new FakeStripStore(
      snapshot([queued("head", 1, "pending"), queued("later", 2, "pending")]),
    );
    store.cancelQueuedInput.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectHead = reject;
        }),
    );
    renderStrip(store);

    const headDelete = screen.getByRole("button", {
      name: "Delete queued input: Prompt head",
    });
    fireEvent.click(headDelete);
    expect(headDelete).toBeDisabled();
    expect(headDelete.closest("li")).toHaveAttribute("aria-busy", "true");
    expect(
      screen.getByRole("button", { name: "Delete queued input: Prompt later" }),
    ).toBeEnabled();
    fireEvent.click(
      screen.getByRole("button", { name: "Delete queued input: Prompt later" }),
    );
    expect(store.cancelQueuedInput).toHaveBeenCalledTimes(2);

    await act(async () => rejectHead(new Error("Revision changed.")));
    expect(screen.getByRole("alert")).toHaveTextContent("Revision changed.");
    expect(
      screen.getByRole("button", { name: "Delete queued input: Prompt head" }),
    ).toBeEnabled();
  });

  it("moves fine-pointer focus to the next row after authoritative removal", async () => {
    const store = new FakeStripStore(
      snapshot([queued("head", 1, "pending"), queued("later", 2, "pending")]),
    );
    renderStrip(store);
    const deleteHead = screen.getByRole("button", {
      name: "Delete queued input: Prompt head",
    });
    deleteHead.focus();

    await act(async () => fireEvent.click(deleteHead));

    expect(
      screen.getByRole("button", { name: "Delete queued input: Prompt later" }),
    ).toHaveFocus();
  });

  it("keeps Steers together through optimistic admission, fallback and keyboard removal", async () => {
    const first = queued("first", 1, "pending");
    const steer = queued("correction", 2, "pending", { resolvedDeliveryMode: "steer" });
    const next = queued("next", 3, "pending");
    const later = queued("later", 4, "pending", { resolvedDeliveryMode: "steer" });
    const queue = [first, steer, next];
    const store = new FakeStripStore(snapshot(queue));
    store.setTransfers([transfer(later.deliveryOperationId, "steer")]);
    renderStrip(store);
    const group = (name: string) => within(screen.getByRole("list", { name })).getAllByRole("listitem")
      .map(row => row.dataset.queuedInputId ?? row.dataset.pendingSteerOperationId);
    expect(group("Steers")).toEqual(["correction", later.deliveryOperationId]);
    expect(group("Queued work")).toEqual(["first", "next"]);
    expect(store.state.snapshot!.queue.map(item => item.id)).toEqual(["first", "correction", "next"]);
    const promote = () => screen.getByRole("button", { name: "Steer queued input: Prompt first" });
    expect(promote()).toBeDisabled();
    act(() => store.replaceQueue([...queue, later]));
    expect(group("Steers")).toEqual(["correction", "later"]);
    act(() => store.replaceQueue([first, { ...steer, resolvedDeliveryMode: "queue" }, next, later]));
    expect(group("Queued work")).toEqual(["first", "correction", "next"]);
    act(() => store.setTransfers([]));
    const remove = screen.getByRole("button", { name: "Delete queued input: Prompt later" });
    remove.focus();
    await act(async () => fireEvent.click(remove));
    expect(screen.getByRole("button", { name: "Delete queued input: Prompt first" })).toHaveFocus();
    expect(promote()).toBeEnabled();
    act(() => store.setTransfers([transfer("optimistic", "steer")]));
    expect(promote()).toBeDisabled();
  });

  it.each(["composer", "server"] as const)("keeps an overtaken %s Submit actionable while waiting", source => {
    const send = queued("send", 1, "pending", { resolvedDeliveryMode: "submit" });
    const steer = queued("steer", 2, "dispatching", { resolvedDeliveryMode: "steer", deliveryMode: "steer" });
    const store = new FakeStripStore(snapshot([send, steer]));
    if (source === "composer") store.setTransfers([transfer(send.deliveryOperationId, "submit")]);
    else store.setServerSubmissions([serverSubmission(send)]);
    renderStrip(store);
    expect(screen.getByRole("button", { name: "Delete queued input: Prompt send" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Restore queued input to composer: Prompt send" })).toBeEnabled();
    // The conversation accepted the Steer and started a turn. Send must wait for idle.
    act(() => {
      store.state = { ...store.state, snapshot: { ...store.state.snapshot!, runState: "running" } };
      store.replaceQueue([send]);
    });
    expect(screen.getByRole("button", { name: "Steer queued input: Prompt send" })).toBeEnabled();
    act(() => store.replaceQueue([{ ...send, state: "dispatching", deliveryMode: "submit" }]));
    expect(screen.queryByTestId("pending-input-strip")).not.toBeInTheDocument();
  });

  it("lets a pending Send appear in the transcript ahead of a withdrawn result and a later blocked Steer", () => {
    const send = queued("send", 1, "pending", { resolvedDeliveryMode: "submit" });
    const result = queued("result", 2, "failed", {
      resolvedDeliveryMode: "steer", origin: "agent_result", failureReason: "not_sent",
    });
    const later = queued("later", 3, "pending", { resolvedDeliveryMode: "steer" });
    const store = new FakeStripStore({ ...snapshot([send, result, later]), runState: "idle" });
    store.setServerSubmissions([serverSubmission(send)]);
    renderStrip(store);
    expect(screen.queryByText("Prompt send")).toBeNull();
    expect(screen.queryByTestId("queue-paused")).toBeNull();
    act(() => store.replaceQueue([send, { ...result, failureReason: undefined }, later]));
    expect(screen.getByText("Prompt send")).toBeVisible();
    expect(screen.getByTestId("queue-paused")).toHaveTextContent("Prompt result");
  });

  it("keeps a failed report visible while the next queued message can steer and Retry adds a fresh attempt", async () => {
    const report = queued("report", 1, "failed", {
      origin: "agent_result", resolvedDeliveryMode: "steer", failureReason: "not_sent", nonBlockingFailure: true,
      inputOrigin: { kind: "agent_result", callbackId: "id", sourceThreadId: "agent", sourceThreadLabel: { text: "Worker" } },
      diagnostic: { text: "Could not deliver this result." },
    });
    const next = queued("next", 2, "pending");
    const store = new FakeStripStore(snapshot([report, next]));
    let finish!: () => void;
    store.retryAgentResult.mockImplementationOnce(() => new Promise<void>(resolve => {
      finish = () => {
        store.replaceQueue([{ ...next, isHead: true }, queued("retry", 3, "pending", {
          origin: report.origin, inputOrigin: report.inputOrigin, preview: report.preview,
        })]);
        resolve();
      };
    }));
    renderStrip(store);
    expect(screen.queryByTestId("queue-paused")).toBeNull();
    expect(screen.getByText("Delivery failed")).toBeVisible();
    expect(screen.getByText("Could not deliver this result.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Steer queued input: Prompt next" })).toBeEnabled();
    const retry = screen.getByRole("button", { name: "Retry agent result: Prompt report" });
    expect(retry.title).toContain("end of the queue");
    retry.focus();
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(store.retryAgentResult).toHaveBeenCalledExactlyOnceWith("report");
    expect(retry).toBeDisabled();
    expect(screen.getByRole("button", { name: /Dismiss.*report/ })).toBeDisabled();
    await act(async () => finish());
    const rows = screen.getAllByRole("listitem");
    expect(rows.map(row => row.dataset.queuedInputId)).toEqual(["next", "retry"]);
    expect(rows[1]).toHaveTextContent("Agent result · Worker");
    expect(within(rows[1]!).queryAllByRole("button")).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Delete queued input: Prompt next" })).toHaveFocus();
    expect(screen.getByText(/Added agent result to the end of the queue/)).toHaveClass("sr-only");
  });

  it("keeps Dismiss available while a snoozed thread must be woken for Retry", () => {
    const report = queued("report", 1, "failed", { origin: "agent_result", failureReason: "not_sent" });
    const store = new FakeStripStore(snapshot([report], { snoozed: true }));
    renderStrip(store);
    const retry = screen.getByRole("button", { name: /Retry agent result/ });
    expect(retry).toBeDisabled();
    expect(retry.title).toContain("Wake this thread");
    expect(screen.getByRole("button", { name: /Dismiss.*report/ })).toBeEnabled();
  });

  it("waits for an unconfirmed delivery to clear before retrying a visible failed report", () => {
    const report = queued("report", 1, "failed", {
      origin: "agent_result", failureReason: "not_sent", nonBlockingFailure: true,
    });
    const pending = queued("pending", 2, "uncertain", { deliveryMode: "submit" });
    const store = new FakeStripStore(snapshot([report, pending]));
    renderStrip(store);
    const retry = screen.getByRole("button", { name: /Retry agent result/ });
    expect(retry).toBeDisabled();
    expect(retry.title).toContain("Resolve the unconfirmed delivery");
    fireEvent.click(retry);
    expect(store.retryAgentResult).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /Dismiss.*report/ })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Reconcile delivery" })).toBeEnabled();
    act(() => store.replaceQueue([report]));
    expect(retry).toBeEnabled();
    expect(retry.title).toContain("end of the queue");
  });

  it("keeps Retry disabled while a thread operation needs recovery outside the queue", () => {
    const report = queued("report", 1, "failed", { origin: "agent_result", failureReason: "not_sent" });
    const store = new FakeStripStore(snapshot([report]));
    renderStrip(store);
    const retry = screen.getByRole("button", { name: /Retry agent result/ });
    expect(retry).toBeEnabled();
    act(() => store.replaceSnapshot({ recovery: {
      kind: "operation_uncertain", operationCategory: "settings", recoverable: true,
      diagnostic: { text: "Settings change unconfirmed." }, submissionMayHaveBeenAccepted: false,
    } }));
    expect(retry).toBeDisabled();
    expect(retry.title).toContain("Resolve the pending thread operation");
    expect(screen.getByTestId("queue-paused")).toHaveTextContent(retry.title);
    expect(screen.getByRole("button", { name: /Dismiss.*report/ })).toBeEnabled();
    act(() => store.replaceSnapshot({ recovery: undefined }));
    expect(retry).toBeEnabled();
    expect(screen.getByTestId("queue-paused")).toHaveTextContent("Retry this result");
  });

  it("keeps a withdrawn Queue report blocking behind a visible failed report and surfaces a retry conflict", async () => {
    const failed = queued("failed", 1, "failed", {
      origin: "agent_result", failureReason: "not_sent", nonBlockingFailure: true,
    });
    const withdrawn = queued("withdrawn", 2, "failed", { origin: "agent_result", failureReason: "not_sent" });
    const store = new FakeStripStore(snapshot([failed, withdrawn, queued("waiting", 3, "pending")]));
    store.retryAgentResult.mockRejectedValueOnce(new Error("The queue changed."));
    renderStrip(store);
    expect(screen.getByTestId("queue-paused")).toHaveTextContent("Prompt withdrawn");
    const retry = screen.getByRole("button", { name: "Retry agent result: Prompt withdrawn" });
    await act(async () => fireEvent.click(retry));
    expect(screen.getByRole("alert")).toHaveTextContent("The queue changed.");
    expect(retry).toBeEnabled();
    expect(screen.getByRole("button", { name: /Dismiss.*withdrawn/ })).toBeEnabled();
    expect(screen.queryByRole("button", { name: /Steer queued input/ })).toBeNull();
  });

  it("keeps a Submit behind a retrying Steer until the Steer clears, skipping a failed report", () => {
    const report = queued("report", 1, "failed", {
      origin: "agent_result", resolvedDeliveryMode: "steer", failureReason: "not_sent", nonBlockingFailure: true,
    });
    const send = queued("send", 2, "pending", { resolvedDeliveryMode: "submit" });
    const retry = queued("retry", 3, "retry_wait", { resolvedDeliveryMode: "steer" });
    const store = new FakeStripStore({ ...snapshot([report, send, retry]), runState: "idle" });
    store.setServerSubmissions([serverSubmission(send)]);
    renderStrip(store);
    expect(screen.getByText("Pending steer")).toBeVisible();
    expect(screen.getByText("Prompt send")).toBeVisible();
    act(() => store.replaceQueue([report, send]));
    expect(screen.queryByText("Prompt send")).toBeNull();
    expect(screen.getByText("Prompt report")).toBeVisible();
  });

  it("distinguishes a withdrawn callback from a human correction or unknown result when showing a pause", () => {
    const first = queued("first", 1, "pending");
    const result = queued("report", 2, "failed", {
      resolvedDeliveryMode: "steer", origin: "agent_result", failureReason: "not_sent",
      inputOrigin: { kind: "agent_result", callbackId: "id", sourceThreadId: "agent", sourceThreadLabel: { text: "Worker" } },
    });
    const later = queued("later", 3, "pending", { resolvedDeliveryMode: "steer" });
    const store = new FakeStripStore(snapshot([first, result, later]));
    renderStrip(store);
    expect(screen.queryByTestId("queue-paused")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Dismiss not-sent input: Prompt report" })).toBeEnabled();
    act(() => store.replaceQueue([{ ...result, isHead: true }, later]));
    expect(screen.getByTestId("queue-paused")).toHaveTextContent("Retry this result at the end of the queue or dismiss it");
    expect(screen.getByRole("button", { name: "Retry agent result: Prompt report" })).toBeEnabled();
    act(() => store.replaceQueue([first, { ...result, failureReason: undefined }, later]));
    expect(screen.getByTestId("queue-paused")).toHaveTextContent("Prompt report");
    expect(screen.queryByRole("button", { name: /Retry agent result/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Restore.*report/ })).not.toBeInTheDocument();
    const correction = queued("correction", 4, "failed", { resolvedDeliveryMode: "steer", failureReason: "not_sent" });
    act(() => store.replaceQueue([first, result, later, correction]));
    expect(screen.getByTestId("queue-paused")).toHaveTextContent("Restore this input");
    fireEvent.click(screen.getByRole("button", { name: /Review.*correction/ }));
    expect(screen.getByText("Prompt correction").closest("li")).toHaveFocus();
    act(() => store.replaceQueue([first, result, later]));
    expect(screen.queryByTestId("queue-paused")).not.toBeInTheDocument();
  });

  function mixedCorrection() {
    const origin = { kind: "agent_result" as const, callbackId: "callback", sourceThreadId: "worker",
      sourceThreadLabel: { text: "Neon" } };
    const item = queued("mixed", 2, "failed", {
      resolvedDeliveryMode: "steer", failureReason: "not_sent", preview: { text: "2 messages" },
      batchMembers: [
        { queuedInputId: "a", deliveryOperationId: "first", preview: { text: "My correction" } },
        { queuedInputId: "b", deliveryOperationId: "second", origin, preview: { text: "Report" } },
      ],
    });
    return { item, origin };
  }

  it("protects an unsent mixed correction and retries the whole delivery without moving reports into the composer", async () => {
    const { item, origin } = mixedCorrection();
    const store = new FakeStripStore(snapshot([queued("earlier", 1, "pending"), item]));
    store.readQueuedDelivery.mockResolvedValue([
      { operationId: "first", text: "Full correction" },
      { operationId: "second", text: "Full report", origin },
    ]);
    renderStrip(store);
    expect(screen.getByTestId("queue-paused")).toHaveTextContent("Retry all messages together");
    const row = screen.getByText("My correction").closest("li")!;
    expect(within(row).queryByRole("button", { name: /Restore|Delete/ })).toBeNull();
    fireEvent.click(within(row).getByRole("button", { name: "Inspect messages" }));
    expect((await within(row).findByText("Full correction")).parentElement).toHaveTextContent("You");
    expect(within(row).getByText("Full report").parentElement).toHaveTextContent("Agent result · Neon");
    expect(within(row).getByRole("button", { name: /Dismiss/ })).toBeEnabled();
    const retry = within(row).getByRole("button", { name: /Retry all messages/ });
    expect(retry.title).toContain("all messages together");
    await act(async () => fireEvent.click(retry));
    expect(store.retryAgentResult).toHaveBeenCalledExactlyOnceWith("mixed");
  });

  it.each(["pending", "retry_wait"] as const)("deletes a %s mixed group without restoring reports as user text", async state => {
    const { item } = mixedCorrection();
    const store = new FakeStripStore(snapshot([{ ...item, state, failureReason: undefined }]));
    renderStrip(store);
    const row = screen.getByText("My correction").closest("li")!;
    expect(within(row).getByText("Pending steer")).toBeVisible();
    expect(within(row).queryByRole("button", { name: /Restore|Retry|Steer queued/ })).toBeNull();
    await act(async () => fireEvent.click(within(row).getByRole("button", { name: /Delete all queued messages/ })));
    expect(store.cancelQueuedInput).toHaveBeenCalledExactlyOnceWith("mixed");
    expect(row).not.toBeInTheDocument();
  });

  it("shows the full correction and report even if delivery cannot be confirmed", async () => {
    const { item, origin } = mixedCorrection();
    const store = new FakeStripStore(snapshot([{ ...item, nonBlockingFailure: true, failureReason: undefined }]));
    store.readQueuedDelivery.mockResolvedValueOnce([
      { operationId: "first", text: "Full correction" },
      { operationId: "second", text: "Full report", origin },
    ]);
    renderStrip(store);
    const row = screen.getByText("My correction").closest("li")!;
    expect(screen.queryByTestId("queue-paused")).toBeNull();
    expect(within(row).getByText("Delivery not confirmed")).toBeVisible();
    expect(within(row).queryByRole("button", { name: /Restore|Retry|Delete/ })).toBeNull();
    expect(within(row).getByRole("button", { name: /Dismiss/ })).toBeEnabled();
    expect(within(row).getByRole("button", { name: /Copy full text/ })).toBeEnabled();
    fireEvent.click(within(row).getByRole("button", { name: "Inspect messages" }));
    expect(await within(row).findByText("Full correction")).toBeVisible();
    expect(within(row).getByText("Full report")).toBeVisible();
  });

  it("inspects withdrawn reports individually and explicitly retries their shared delivery", async () => {
    const results = ["Neon", "Opus"].map((agent, index) => ({
      operationId: `op-${index}`,
      text: `Full report by ${agent}`,
      origin: { kind: "agent_result" as const, callbackId: `callback-${index}`, sourceThreadId: `agent-${index}`,
        sourceThreadLabel: { text: agent } },
    }));
    const item = queued("batch", 1, "failed", {
      resolvedDeliveryMode: "steer", origin: "agent_result", failureReason: "not_sent",
      batchMembers: results.map(({ operationId, origin }) => ({
        queuedInputId: `entry-${operationId}`, deliveryOperationId: operationId, origin, preview: { text: "Report" },
      })),
    });
    const store = new FakeStripStore(snapshot([item]));
    store.readQueuedDelivery.mockResolvedValueOnce(results);
    renderStrip(store);
    fireEvent.click(screen.getByRole("button", { name: "Inspect results" }));
    expect(await screen.findByText(results[0]!.text)).toBeVisible();
    expect(screen.getByText(results[1]!.text)).toBeVisible();
    expect(store.readQueuedDelivery).toHaveBeenCalledExactlyOnceWith(item);
    expect(store.retryAgentResult).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /Retry all messages/ })));
    expect(store.retryAgentResult).toHaveBeenCalledExactlyOnceWith("batch");
    expect(store.dismissQueueFailure).not.toHaveBeenCalled();
    act(() => store.replaceQueue([{ ...item, state: "uncertain", failureReason: undefined }]));
    expect(screen.getByTestId("queue-paused")).toHaveTextContent("reconciliation");
    expect(screen.queryByRole("button", { name: /Retry all messages/ })).toBeNull();
  });

  it("shows several Steering cards in delivery order and clears each by its exact evidence", () => {
    const steerRow = (
      id: string,
      sequence: number,
      overrides: Partial<QueuedInputSummary> = {},
    ) =>
      queued(id, sequence, "dispatching", {
        resolvedDeliveryMode: "steer",
        requestedDeliveryMode: "steer",
        deliveryMode: "steer",
        ...overrides,
      });
    const store = new FakeStripStore(
      snapshot([
        steerRow("steer-a", 1),
        steerRow("steer-b", 2),
        steerRow("steer-c", 3),
      ]),
    );
    // A fourth Steer has been sent but its queue row has not arrived yet.
    store.setTransfers([
      transfer("steer-d", "steer", {
        captured: {
          text: "Fourth steer",
          contextExcerpts: [],
          attachments: [],
          taskReferences: [],
          revision: 1,
        },
        presentationSequence: 4,
      }),
    ]);
    renderStrip(store);

    const order = () =>
      screen
        .getAllByRole("listitem")
        .map(
          (row) =>
            row.dataset.queuedInputId ?? row.dataset.pendingSteerOperationId,
        );
    expect(order()).toEqual(["steer-a", "steer-b", "steer-c", "steer-d"]);
    expect(screen.getAllByText("Steering")).toHaveLength(3);
    expect(screen.getByText("Sending steer")).toBeInTheDocument();

    // The middle Steer's exact user item arrives first.
    act(() =>
      store.replaceSnapshot({
        itemsById: {
          "user-b": {
            id: "user-b",
            kind: "user_message",
            deliveryOperationId: "operation-steer-b",
          },
        },
      } as unknown as Partial<NormalizedThreadSnapshot>),
    );
    expect(order()).toEqual(["steer-a", "steer-c", "steer-d"]);
    expect(screen.getAllByText("Steering")).toHaveLength(2);

    // The fourth Steer's exact row arrives behind the others and replaces
    // its card without moving it.
    act(() =>
      store.replaceQueue([
        steerRow("steer-a", 1),
        steerRow("steer-c", 3),
        steerRow("steer-d-row", 4, {
          deliveryOperationId: "steer-d",
          state: "pending",
          deliveryMode: undefined,
        }),
      ]),
    );
    expect(order()).toEqual(["steer-a", "steer-c", "steer-d-row"]);
    expect(
      document.querySelector('[data-pending-steer-operation-id="steer-d"]'),
    ).toBeNull();
    expect(
      document.querySelector('[data-queued-input-id="steer-d-row"]'),
    ).toHaveTextContent("Pending steer");
    // An unsent Steer row can still be cancelled; a sent one cannot.
    expect(
      screen.getByRole("button", {
        name: "Delete queued input: Prompt steer-d-row",
      }),
    ).toBeEnabled();
    expect(
      screen.queryByRole("button", {
        name: "Delete queued input: Prompt steer-a",
      }),
    ).toBeNull();
  });

  it("offers Restore and Dismiss on each not-sent Steer and keeps its label neutral", async () => {
    const notSent = (id: string, sequence: number) =>
      queued(id, sequence, "failed", {
        resolvedDeliveryMode: "steer",
        requestedDeliveryMode: "steer",
        failureReason: "not_sent",
        diagnostic: { text: "Stop withdrew this Steer, so it was not sent." },
      });
    const store = new FakeStripStore(
      snapshot(
        [
          notSent("first", 1),
          notSent("second", 2),
          queued("waiting", 3, "pending", { isHead: false }),
        ],
        { failureId: "first" },
      ),
    );
    store.dismissQueueFailure.mockImplementation(async (id: string) => {
      store.replaceQueue(
        store.state.snapshot!.queue.filter((item) => item.id !== id),
      );
    });
    const { onRestore } = renderStrip(store);

    for (const id of ["first", "second"]) {
      const row = document.querySelector(
        `[data-queued-input-id="${id}"]`,
      ) as HTMLElement;
      const label = within(row).getByText("Not sent");
      expect(label).toHaveAttribute("data-state", "failed");
      expect(label).toHaveAttribute("data-failure-reason", "not_sent");
      expect(within(row).queryByText("Steer failed")).toBeNull();
      expect(row).toHaveTextContent("so it was not sent");
      expect(
        within(row)
          .getAllByRole("button")
          .map((button) => button.getAttribute("aria-label")),
      ).toEqual([
        `Restore queued input to composer: Prompt ${id}`,
        `Copy full text: Prompt ${id}`,
        `Dismiss not-sent input: Prompt ${id}`,
      ]);
    }
    const waiting = document.querySelector(
      '[data-queued-input-id="waiting"]',
    ) as HTMLElement;
    expect(
      within(waiting).getByRole("button", {
        name: "Delete queued input: Prompt waiting",
      }),
    ).toBeEnabled();

    // Each not-sent row is dismissed on its own, not only the attention row.
    await act(async () =>
      fireEvent.click(
        screen.getByRole("button", {
          name: "Dismiss not-sent input: Prompt second",
        }),
      ),
    );
    expect(store.dismissQueueFailure).toHaveBeenLastCalledWith("second");
    expect(document.querySelector('[data-queued-input-id="second"]')).toBeNull();
    expect(
      screen.getByRole("button", {
        name: "Dismiss not-sent input: Prompt first",
      }),
    ).toBeEnabled();
    expect(
      screen.getByText("Dismissed not-sent input 2: Prompt second"),
    ).toHaveClass("sr-only");

    await act(async () =>
      fireEvent.click(
        screen.getByRole("button", {
          name: "Restore queued input to composer: Prompt first",
        }),
      ),
    );
    expect(onRestore).toHaveBeenCalledWith("first");
    expect(store.dismissQueueFailure).toHaveBeenCalledTimes(1);
    expect(store.cancelQueuedInput).not.toHaveBeenCalled();
  });

  it("keeps the failure label on a failed row without a not-sent reason", () => {
    const store = new FakeStripStore(
      snapshot([
        queued("steer-failed", 1, "failed", {
          resolvedDeliveryMode: "steer",
          diagnostic: { text: "The provider rejected this Steer." },
        }),
        queued("queue-failed", 2, "failed"),
      ]),
    );
    renderStrip(store);

    const steerFailed = document.querySelector(
      '[data-queued-input-id="steer-failed"]',
    ) as HTMLElement;
    const steerLabel = within(steerFailed).getByText("Steer failed");
    expect(steerLabel).toHaveAttribute("data-state", "failed");
    expect(steerLabel).not.toHaveAttribute("data-failure-reason");
    const queueFailed = document.querySelector(
      '[data-queued-input-id="queue-failed"]',
    ) as HTMLElement;
    expect(within(queueFailed).getByText("Failed")).toBeInTheDocument();
    for (const [row, id] of [
      [steerFailed, "steer-failed"],
      [queueFailed, "queue-failed"],
    ] as const) {
      expect(
        within(row)
          .getAllByRole("button")
          .map((button) => button.getAttribute("aria-label")),
      ).toEqual([
        `Restore queued input to composer: Prompt ${id}`,
        `Copy full text: Prompt ${id}`,
        `Dismiss queued input failure: Prompt ${id}`,
      ]);
    }
  });

  it("does not force composer focus after the last row is removed on a coarse pointer", async () => {
    vi.mocked(window.matchMedia).mockReturnValue({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as MediaQueryList);
    const store = new FakeStripStore(snapshot([queued("head", 1, "pending")]));
    const { input } = renderStrip(store);
    const deleteHead = screen.getByRole("button", {
      name: "Delete queued input: Prompt head",
    });
    deleteHead.focus();

    await act(async () => fireEvent.click(deleteHead));

    expect(input).not.toHaveFocus();
    expect(screen.queryByTestId("pending-input-strip")).not.toBeInTheDocument();
    expect(screen.getByText("Deleted queued input 1: Prompt head")).toHaveClass(
      "sr-only",
    );
  });
});

it("keeps page provenance in queued rows and offers failed responses Copy and Dismiss without Restore or Steer", async () => {
  const write = mockClipboard();
  const inputOrigin = { kind: "page_response" as const, pageId: "30000000-0000-4000-8000-000000000001", revision: 3, title: "Configuration" };
  const store = new FakeStripStore(snapshot([
    queued("page-pending", 1, "pending", { inputOrigin }),
    queued("page-failed", 2, "failed", { inputOrigin }),
  ]));
  store.readQueuedInputText.mockResolvedValue("  exact **page** response\n");
  renderStrip(store);
  const pending = document.querySelector('[data-queued-input-id="page-pending"]')!;
  const failed = document.querySelector('[data-queued-input-id="page-failed"]')!;
  expect(pending).toHaveTextContent("Page response · Configuration · Revision 3");
  expect(within(pending as HTMLElement).getAllByRole("button").map(button => button.getAttribute("title"))).toEqual(["Delete queued input"]);
  expect(within(failed as HTMLElement).getAllByRole("button").map(button => button.getAttribute("aria-label"))).toEqual([
    "Copy full text: Prompt page-failed", "Dismiss queued input failure: Prompt page-failed",
  ]);
  await act(async () => fireEvent.click(within(failed as HTMLElement).getByRole("button", { name: "Copy full text: Prompt page-failed" })));
  expect(await clipboardText(write.mock.lastCall![0])).toBe("  exact **page** response\n");
  expect(store.readQueuedInputText).toHaveBeenCalledWith("page-failed");
});
