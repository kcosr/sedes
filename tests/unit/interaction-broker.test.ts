import { describe, expect, it, vi } from "vitest";
import type {
  ConversationActorEvent,
  ConversationActorListener,
} from "../../src/server/conversations/conversation-actor.js";
import {
  InteractionBroker as ProductionInteractionBroker,
  blockingRequestWakeIdentity,
  type InteractionConversation,
  type InteractionBrokerPublisher,
} from "../../src/server/conversations/interaction-broker.js";
import {
  BackendError,
  type InteractionResponseInput,
} from "../../src/server/backends/contracts.js";
import { driverInteractionSchema } from "../../src/shared/protocol/backend.js";

const scope = { tenantId: "tenant-1", principalId: "principal-1" };

/** Keeps each unit fixture's publisher explicit while the assertions focus on
 * broker correlation and settlement rather than runtime bridge composition. */
class InteractionBroker extends ProductionInteractionBroker {
  readonly #publisher: InteractionBrokerPublisher;

  constructor(input: {
    readonly publisher: InteractionBrokerPublisher;
    readonly onOpened?: NonNullable<
      ConstructorParameters<typeof ProductionInteractionBroker>[0]
    >["onOpened"];
    readonly onResolved?: NonNullable<
      ConstructorParameters<typeof ProductionInteractionBroker>[0]
    >["onResolved"];
  }) {
    super(input);
    this.#publisher = input.publisher;
  }

  override bind(
    bindingScope: typeof scope,
    applicationThreadId: string,
    conversation: InteractionConversation,
    publisher: InteractionBrokerPublisher = this.#publisher,
  ) {
    return super.bind(
      bindingScope,
      applicationThreadId,
      conversation,
      publisher,
    );
  }
}

class FakeConversation implements InteractionConversation {
  listener?: ConversationActorListener;
  readonly responses: InteractionResponseInput[] = [];
  readonly interactionFailureInterrupts: string[] = [];

  subscribe(listener: ConversationActorListener): () => void {
    this.listener = listener;
    listener({
      type: "projection_replaced",
      state: {
        timeline: {
          generation: "generation-1",
          orderedTurnIds: [],
          turnsById: {},
          itemsById: {},
          runState: "idle",
        },
        backendCapabilities: {
          revision: "cap-1",
          actions: [],
          deliveryModes: [],
          steerTarget: null,
          composerAttachments: { fileStaging: false, nativeImage: false },
          nonblockingQuestions: false,
          providerOutputArtifacts: { nativeImage: false },
          supportsHistory: false,
          branching: {
            availability: "unavailable",
            reason: { text: "Branching is unavailable in this fixture." },
          },
          interactionKinds: [],
          usageAccounting: "supported" as const, turnThroughput: "unsupported" as const, liveSpeechStarts: { final: false, provisional: false }, usageSections: [],
          effectiveSettings: {},
        },
        usage: {},
      },
    });
    return () => {
      if (this.listener === listener) this.listener = undefined;
    };
  }

  async respond(input: InteractionResponseInput): Promise<void> {
    this.responses.push(input);
  }

  async interruptForInteractionFailure(
    applicationOperationId: string,
  ): Promise<void> {
    this.interactionFailureInterrupts.push(applicationOperationId);
  }

  emit(event: ConversationActorEvent): void {
    this.listener?.(event);
  }
}

function opened(
  backendInteractionId = "backend-interaction-1",
  cancellable = true,
  title = "Choose",
  secret = false,
): ConversationActorEvent {
  return {
    type: "backend_event",
    generation: "generation-1",
    event: {
      type: "interaction_opened",
      interaction: {
        backendInteractionId,
        kind: "choice",
        sourceLabel: { text: "Extension" },
        title: { text: title },
        openedAt: "2026-07-30T15:00:00.000Z",
        secret,
        destructive: false,
        cancellable,
        multiple: false,
        options: [
          {
            backendOptionId: "backend-option-a",
            label: { text: "Alpha" },
          },
          {
            backendOptionId: "backend-option-b",
            label: { text: "Beta" },
          },
        ],
      },
    },
  };
}

function projectionReplaced(generation: string): ConversationActorEvent {
  return {
    type: "projection_replaced",
    state: {
      timeline: {
        generation,
        orderedTurnIds: [],
        turnsById: {},
        itemsById: {},
        runState: "idle",
      },
      backendCapabilities: {
        revision: "cap-1",
        actions: [],
        deliveryModes: [],
        steerTarget: null,
        composerAttachments: { fileStaging: false, nativeImage: false },
        nonblockingQuestions: false,
        providerOutputArtifacts: { nativeImage: false },
        supportsHistory: false,
        branching: {
          availability: "unavailable",
          reason: { text: "Branching is unavailable in this fixture." },
        },
        interactionKinds: [],
        usageAccounting: "supported" as const, turnThroughput: "unsupported" as const, liveSpeechStarts: { final: false, provisional: false }, usageSections: [],
        effectiveSettings: {},
      },
      usage: {},
    },
  };
}

function questionnaireOpened(
  backendInteractionId = "backend-questionnaire",
): ConversationActorEvent {
  return {
    type: "backend_event",
    generation: "generation-1",
    event: {
      type: "interaction_opened",
      interaction: {
        backendInteractionId,
        kind: "questionnaire",
        sourceLabel: { text: "Agent" },
        title: { text: "Questions" },
        openedAt: "2026-07-30T15:00:00.000Z",
        secret: true,
        destructive: false,
        cancellable: false,
        questions: [
          {
            backendQuestionId: "backend-environment",
            header: { text: "Environment" },
            prompt: { text: "Which environment?" },
            secret: false,
            input: {
              kind: "single_choice",
              options: [
                {
                  backendOptionId: "backend-staging",
                  label: { text: "Staging" },
                  description: { text: "Shared services" },
                },
              ],
              other: {
                backendOptionId: "backend-other",
                label: { text: "None of the above" },
              },
              allowNote: true,
            },
          },
          {
            backendQuestionId: "backend-token",
            header: { text: "Token" },
            prompt: { text: "Enter a token" },
            secret: true,
            input: { kind: "text", multiline: false },
          },
        ],
      },
    },
  };
}

function backendResolved(generation = "generation-1"): ConversationActorEvent {
  return {
    type: "backend_event",
    generation,
    event: {
      type: "interaction_resolved",
      backendInteractionId: "backend-interaction-1",
    },
  };
}

function deferred(): {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
} {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("InteractionBroker", () => {
  it("keeps wake receipts independent of presentation and private to the server", async () => {
    const publisher = { opened: vi.fn(), resolved: vi.fn() };
    const broker = new InteractionBroker({ publisher });
    const conversation = new FakeConversation();
    broker.bind(scope, "thread-1", conversation);
    const event = opened();
    if (event.type !== "backend_event" || event.event.type !== "interaction_opened") throw new Error("fixture");
    const initial = event.event.interaction;
    const receipt = blockingRequestWakeIdentity(initial);
    expect(receipt).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(blockingRequestWakeIdentity({ ...initial, title: { text: "Updated label" } })).toBe(receipt);
    expect(blockingRequestWakeIdentity({ ...initial, backendInteractionId: "another-request" })).not.toBe(receipt);
    event.event.interaction = { ...initial, requestIdentity: "private-stable-id" };
    const replay = { ...event.event.interaction, backendInteractionId: "replacement-routing-id" };
    expect(blockingRequestWakeIdentity(replay)).toBe(blockingRequestWakeIdentity(event.event.interaction));
    conversation.emit(event);
    expect(broker.listPending(scope, "thread-1")[0]).not.toHaveProperty("requestIdentity");
    await broker.close();
  });

  it("preserves readonly invocation details only within their thread and principal", async () => {
    const publisher = { opened: vi.fn(), resolved: vi.fn() };
    const broker = new InteractionBroker({ publisher });
    const conversation = new FakeConversation();
    const binding = broker.bind(scope, "thread-1", conversation);
    const event = opened();
    if (
      event.type !== "backend_event" ||
      event.event.type !== "interaction_opened"
    )
      throw new Error("fixture");
    event.event.interaction = {
      ...event.event.interaction,
      invocation: {
        arguments: {
          kind: "object",
          entries: [{ key: { text: "query" }, value: { text: "Llama" } }],
        },
      },
    };
    conversation.emit(event);
    const [interaction] = broker.listPending(scope, "thread-1");
    expect(interaction?.invocation).toEqual(event.event.interaction.invocation);
    expect(
      broker.listPending({ ...scope, principalId: "other" }, "thread-1"),
    ).toEqual([]);
    expect(broker.listPending(scope, "thread-2")).toEqual([]);
    binding.publishPending();
    expect(publisher.opened.mock.calls.at(-1)?.[3].invocation).toEqual(
      interaction?.invocation,
    );
    await broker.close();
  });

  it("observes only first acceptance across replay, resolution and scope boundaries", async () => {
    const onOpened = vi.fn();
    const publisher = { opened: vi.fn(), resolved: vi.fn() };
    const broker = new InteractionBroker({ publisher, onOpened });
    const conversation = new FakeConversation();
    const binding = broker.bind(scope, "thread-1", conversation);
    conversation.emit(opened());
    const [interaction] = broker.listPending(scope, "thread-1");
    expect(onOpened).toHaveBeenCalledExactlyOnceWith(scope, interaction, expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u));
    conversation.emit(opened());
    conversation.emit(projectionReplaced("generation-2"));
    binding.publishPending();
    conversation.emit({
      type: "backend_event",
      generation: "generation-2",
      event: {
        type: "interaction_resolved",
        backendInteractionId: "backend-interaction-1",
      },
    });
    expect(onOpened).toHaveBeenCalledTimes(1);
    const otherScope = { ...scope, principalId: "other" };
    const otherConversation = new FakeConversation();
    broker.bind(otherScope, "thread-1", otherConversation);
    otherConversation.emit(opened());
    expect(onOpened).toHaveBeenCalledTimes(2);
    expect(onOpened.mock.calls[1]![0]).toEqual(otherScope);
    expect(onOpened.mock.calls[1]![1].id).not.toBe(interaction!.id);
    await broker.close();
    expect(onOpened).toHaveBeenCalledTimes(2);
  });

  it("observes each provider and browser resolution once with other requests still pending", async () => {
    const publisher = { opened: vi.fn(), resolved: vi.fn() };
    const remaining: string[][] = [];
    const onResolved = vi.fn((eventScope: typeof scope, threadId: string) => {
      remaining.push(broker.listPending(eventScope, threadId).map(request => request.id));
      throw new Error("observer failed");
    });
    const broker: InteractionBroker = new InteractionBroker({ publisher, onResolved });
    const conversation = new FakeConversation();
    const binding = broker.bind(scope, "thread-1", conversation);
    conversation.emit(opened());
    conversation.emit(opened("second"));
    conversation.emit(opened("third"));
    const [, second, third] = broker.listPending(scope, "thread-1");
    conversation.emit(backendResolved());
    conversation.emit(backendResolved());
    await broker.respond(scope, "thread-1", "operation", second!.id, { kind: "cancel" });
    conversation.emit({
      type: "backend_event", generation: "generation-1",
      event: { type: "interaction_resolved", backendInteractionId: "second" },
    });
    binding.detach();
    expect(remaining).toEqual([[second!.id, third!.id], [third!.id]]);
    expect(onResolved.mock.calls).toEqual([[scope, "thread-1"], [scope, "thread-1"]]);
    expect(publisher.resolved).toHaveBeenCalledTimes(2);
    await broker.close();
  });

  it("isolates observer failure and mutations from provider publication and settlement", async () => {
    const onOpened = vi.fn((_scope, interaction) => {
      interaction.title.text = "mutated";
      throw new Error("observer failed");
    });
    const publisher = { opened: vi.fn(), resolved: vi.fn() };
    const broker = new InteractionBroker({ publisher, onOpened });
    const conversation = new FakeConversation();
    broker.bind(scope, "thread-1", conversation);
    expect(() => conversation.emit(opened())).not.toThrow();
    expect(publisher.opened.mock.calls[0]![3].title.text).toBe("Choose");
    expect(broker.listPending(scope, "thread-1")[0]!.title.text).toBe("Choose");
    await broker.close();
    expect(conversation.responses).toHaveLength(1);
  });

  it("tracks an over-capacity provider rejection without inserting it", async () => {
    const conversation = new FakeConversation();
    const capacityResponse = deferred();
    const ordinaryRespond = conversation.respond.bind(conversation);
    conversation.respond = vi.fn(async (input: InteractionResponseInput) => {
      if (input.interactionId === "provider-over-capacity") {
        await capacityResponse.promise;
        return;
      }
      await ordinaryRespond(input);
    });
    const onOpened = vi.fn();
    const broker = new InteractionBroker({
      publisher: { opened: vi.fn(), resolved: vi.fn() },
      onOpened,
    });
    expect(broker.hasActiveBindingForThread(scope, "thread-1")).toBe(false);
    broker.bind(scope, "thread-1", conversation);
    expect(broker.hasActiveBindingForThread(scope, "thread-1")).toBe(true);
    expect(broker.hasActiveBindingForThread({ ...scope, principalId: "other" }, "thread-1")).toBe(false);
    for (let index = 0; index < 32; index += 1) {
      conversation.emit(opened(`provider-${index}`));
    }
    expect(onOpened).toHaveBeenCalledTimes(32);
    conversation.emit(opened("provider-over-capacity"));
    expect(onOpened).toHaveBeenCalledTimes(32);
    await vi.waitFor(() => {
      expect(conversation.respond).toHaveBeenCalledWith(
        expect.objectContaining({
          interactionId: "provider-over-capacity",
          kind: "cancel",
        }),
      );
    });
    expect(broker.listPending(scope, "thread-1")).toHaveLength(32);

    let closed = false;
    const close = broker.close().then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
    expect(broker.hasActiveBindingForThread(scope, "thread-1")).toBe(false);
    capacityResponse.resolve();
    await close;
    expect(closed).toBe(true);
    expect(broker.hasActiveBindingForThread(scope, "thread-1")).toBe(false);
  });

  it("reports failed exact capacity cancellation without interrupting or abandoning unrelated waiters", async () => {
    const conversation = new FakeConversation();
    conversation.respond = vi.fn(async () => { throw new Error("provider response unavailable"); });
    const publisher = { opened: vi.fn(), resolved: vi.fn(), failed: vi.fn() };
    const broker = new InteractionBroker({ publisher });
    broker.bind(scope, "thread-1", conversation);
    for (let index = 0; index < 32; index += 1) conversation.emit(opened(`provider-${index}`));
    conversation.emit(opened("provider-over-capacity"));
    await vi.waitFor(() => expect(publisher.failed).toHaveBeenCalledOnce());
    expect(conversation.interactionFailureInterrupts).toHaveLength(0);
    expect(broker.listPending(scope, "thread-1")).toHaveLength(32);
    expect(publisher.resolved).not.toHaveBeenCalled();
    await broker.close();
  });

  it("does not let a late failed cancellation affect a replacement projection", async () => {
    const conversation = new FakeConversation();
    let reject!: (error: Error) => void;
    const failed = new Promise<void>((_, fail) => { reject = fail; });
    conversation.respond = vi.fn(() => failed);
    const publisher = { opened: vi.fn(), resolved: vi.fn(), failed: vi.fn() };
    const broker = new InteractionBroker({ publisher });
    broker.bind(scope, "thread-1", conversation);
    for (let index = 0; index < 32; index += 1) conversation.emit(opened(`provider-${index}`));
    conversation.emit(opened("old-over-capacity"));
    await vi.waitFor(() => expect(conversation.respond).toHaveBeenCalledOnce());
    const newer = opened("new-over-capacity");
    if (newer.type !== "backend_event") throw new Error("fixture event mismatch");
    conversation.emit({ ...newer, generation: "generation-2" });
    reject(new Error("old response lost"));
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    expect(conversation.interactionFailureInterrupts).toHaveLength(0);
    expect(publisher.failed.mock.calls.every(call => call[2] === "generation-2")).toBe(true);
    expect(broker.listPending(scope, "thread-1")).toHaveLength(32);
    conversation.respond = vi.fn(async () => undefined);
    await broker.close();
  });

  it("maps decision action identities without exposing backend authority", async () => {
    const conversation = new FakeConversation();
    const broker = new InteractionBroker({
      publisher: { opened: vi.fn(), resolved: vi.fn() },
    });
    broker.bind(scope, "thread-1", conversation);
    conversation.emit({
      type: "backend_event",
      generation: "generation-1",
      event: {
        type: "interaction_opened",
        interaction: {
          backendInteractionId: "backend-decision",
          kind: "decision",
          delegation: {
            kind: "command", backendTurnId: "turn", command: "pwd", blockedPath: "/scratch/private",
            allowActionId: "backend-allow", denyActionId: "backend-deny",
          },
          sourceLabel: { text: "Terminal" },
          title: { text: "Command approval" },
          openedAt: "2026-07-30T15:00:00.000Z",
          secret: false,
          destructive: true,
          cancellable: false,
          actions: [
            {
              backendActionId: "backend-allow",
              label: { text: "Allow once" },
              role: "primary",
            },
            {
              backendActionId: "backend-deny",
              label: { text: "Deny" },
              role: "reject",
            },
          ],
        },
      },
    });
    const [interaction] = broker.listPending(scope, "thread-1");
    if (!interaction || interaction.kind !== "decision") {
      throw new Error("decision expected");
    }
    expect(interaction.actions[0]!.id).not.toBe("backend-allow");
    expect(interaction).not.toHaveProperty("delegation");
    expect(broker.listForDelegation(scope, "thread-1")[0]?.delegation)
      .toMatchObject({ kind: "command", blockedPath: "/scratch/private" });
    expect(() =>
      broker.prepareResponse(scope, "thread-1", "operation", interaction.id, {
        kind: "decision",
        selectedActionId: "backend-allow",
      }),
    ).toThrow("invalid");
    await broker.respond(scope, "thread-1", "operation", interaction.id, {
      kind: "decision",
      selectedActionId: interaction.actions[0]!.id,
    });
    expect(conversation.responses).toEqual([
      {
        applicationOperationId: "operation",
        interactionId: "backend-decision",
        kind: "decision",
        selectedActionId: "backend-allow",
      },
    ]);
  });

  it("maps complete questionnaire identities, Other, and secret persistence", () => {
    const conversation = new FakeConversation();
    const broker = new InteractionBroker({
      publisher: { opened: vi.fn(), resolved: vi.fn() },
    });
    broker.bind(scope, "thread-1", conversation);
    const event = questionnaireOpened();
    if (event.type !== "backend_event" || event.event.type !== "interaction_opened") throw new Error("fixture");
    // Even an over-permissive adapter cannot delegate a batch with a secret member.
    event.event.interaction = {
      ...event.event.interaction, secret: false, delegation: { kind: "questionnaire", backendTurnId: "turn" },
    };
    conversation.emit(event);
    expect(broker.listForDelegation(scope, "thread-1")[0]?.delegation?.kind).toBe("human_only");
    const [interaction] = broker.listPending(scope, "thread-1");
    if (!interaction || interaction.kind !== "questionnaire") {
      throw new Error("questionnaire expected");
    }
    expect(() => broker.mapDelegatedResponse(scope, "thread-1", interaction.id,
      { kind: "questionnaire", answers: [] }, vi.fn())).toThrow("does not offer");
    const [choice, secret] = interaction.questions;
    if (
      !choice ||
      choice.input.kind !== "single_choice" ||
      !choice.input.other ||
      !secret
    ) {
      throw new Error("question fixture invalid");
    }
    expect(choice.id).not.toBe("backend-environment");
    expect(choice.input.other.id).not.toBe("backend-other");
    const unansweredSecret = broker.prepareResponse(
      scope,
      "thread-1",
      "operation",
      interaction.id,
      {
        kind: "questionnaire",
        answers: [
          {
            questionId: choice.id,
            answer: {
              kind: "single_choice",
              selectedOptionId: choice.input.other.id,
              note: "Use development",
            },
          },
          { questionId: secret.id, answer: { kind: "unanswered" } },
        ],
      },
    );
    expect(unansweredSecret.persistence).toBe("durable");
    if (unansweredSecret.owner !== "provider") {
      throw new Error("provider response expected");
    }
    expect(unansweredSecret.backendResponse).toEqual({
      applicationOperationId: "operation",
      interactionId: "backend-questionnaire",
      kind: "questionnaire",
      answers: [
        {
          questionId: "backend-environment",
          answer: {
            kind: "single_choice",
            selectedOptionId: "backend-other",
            note: "Use development",
          },
        },
        {
          questionId: "backend-token",
          answer: { kind: "unanswered" },
        },
      ],
    });
    const answeredSecret = broker.prepareResponse(
      scope,
      "thread-1",
      "secret-operation",
      interaction.id,
      {
        kind: "questionnaire",
        answers: [
          { questionId: choice.id, answer: { kind: "unanswered" } },
          {
            questionId: secret.id,
            answer: { kind: "text", value: "secret value" },
          },
        ],
      },
    );
    expect(answeredSecret.persistence).toBe("ephemeral");
  });

  it("rejects incomplete and wrong-question questionnaire answers", () => {
    const conversation = new FakeConversation();
    const broker = new InteractionBroker({
      publisher: { opened: vi.fn(), resolved: vi.fn() },
    });
    broker.bind(scope, "thread-1", conversation);
    conversation.emit(questionnaireOpened());
    const interaction = broker.listPending(scope, "thread-1")[0];
    if (!interaction || interaction.kind !== "questionnaire") {
      throw new Error("questionnaire expected");
    }
    const [choice, secret] = interaction.questions;
    if (!choice || choice.input.kind !== "single_choice" || !secret) {
      throw new Error("question fixture invalid");
    }
    const choiceOptionId = choice.input.options[0]!.id;
    expect(() =>
      broker.prepareResponse(scope, "thread-1", "operation", interaction.id, {
        kind: "questionnaire",
        answers: [{ questionId: choice.id, answer: { kind: "unanswered" } }],
      }),
    ).toThrow("every question");
    expect(() =>
      broker.prepareResponse(scope, "thread-1", "operation", interaction.id, {
        kind: "questionnaire",
        answers: [
          { questionId: choice.id, answer: { kind: "unanswered" } },
          {
            questionId: secret.id,
            answer: {
              kind: "single_choice",
              selectedOptionId: choiceOptionId,
            },
          },
        ],
      }),
    ).toThrow("does not match");
  });

  it("maps opaque backend and option identities and settles once", async () => {
    const conversation = new FakeConversation();
    const publisher = { opened: vi.fn(), resolved: vi.fn() };
    const broker = new InteractionBroker({ publisher });
    const binding = broker.bind(scope, "thread-1", conversation);
    conversation.emit(opened());

    const [interaction] = broker.listPending(scope, "thread-1");
    expect(interaction).toMatchObject({
      kind: "choice",
      options: [{ label: { text: "Alpha" } }, { label: { text: "Beta" } }],
    });
    if (!interaction || interaction.kind !== "choice") {
      throw new Error("choice interaction expected");
    }
    await broker.respond(
      scope,
      "thread-1",
      "response-operation",
      interaction.id,
      {
        kind: "choice",
        selectedOptionIds: [interaction.options[1]!.id],
      },
    );

    expect(conversation.responses).toEqual([
      {
        applicationOperationId: "response-operation",
        interactionId: "backend-interaction-1",
        kind: "choice",
        selectedOptionIds: ["backend-option-b"],
      },
    ]);
    expect(broker.listPending(scope, "thread-1")).toEqual([]);
    expect(publisher.resolved).toHaveBeenCalledWith(
      scope,
      "thread-1",
      "generation-1",
      interaction.id,
    );
    await expect(
      broker.respond(scope, "thread-1", "response-operation", interaction.id, {
        kind: "cancel",
      }),
    ).rejects.toThrow("not found");
    await binding.release();
    await broker.close();
  });

  it("dispatches a recovered prepared response by durable backend correlation", async () => {
    const conversation = new FakeConversation();
    const broker = new InteractionBroker({
      publisher: { opened: vi.fn(), resolved: vi.fn() },
    });
    broker.bind(scope, "thread-1", conversation);
    conversation.emit(opened());
    const first = broker.listPending(scope, "thread-1")[0];
    if (!first || first.kind !== "choice") {
      throw new Error("choice interaction expected");
    }
    const prepared = broker.prepareResponse(
      scope,
      "thread-1",
      "response-operation",
      first.id,
      {
        kind: "choice",
        selectedOptionIds: [first.options[0]!.id],
      },
    );
    if (prepared.owner !== "provider") {
      throw new Error("provider response expected");
    }

    conversation.emit(backendResolved());
    conversation.emit(opened());
    const reattached = broker.listPending(scope, "thread-1")[0];
    expect(reattached?.id).not.toBe(first.id);

    await broker.respondPrepared(scope, "thread-1", prepared);
    expect(conversation.responses).toContainEqual(prepared.backendResponse);
    expect(broker.listPending(scope, "thread-1")).toEqual([]);
    await broker.close();
  });

  it("classifies secret responses as ephemeral and retires an unknown outcome", async () => {
    const conversation = new FakeConversation();
    const publisher = { opened: vi.fn(), resolved: vi.fn() };
    const broker = new InteractionBroker({ publisher });
    broker.bind(scope, "thread-1", conversation);
    conversation.emit(opened("backend-interaction-1", true, "Secret", true));
    const [interaction] = broker.listPending(scope, "thread-1");
    if (!interaction || interaction.kind !== "choice") {
      throw new Error("choice interaction expected");
    }
    conversation.respond = vi.fn().mockRejectedValue(
      new BackendError({
        category: "submission_unknown",
        retryable: false,
        crossedSubmissionBoundary: true,
        safeMessage: "The secret response outcome is unknown.",
      }),
    );
    const prepared = broker.prepareResponse(
      scope,
      "thread-1",
      "response-operation",
      interaction.id,
      {
        kind: "choice",
        selectedOptionIds: [interaction.options[0]!.id],
      },
    );

    expect(prepared.persistence).toBe("ephemeral");
    await expect(
      broker.respondPrepared(scope, "thread-1", prepared),
    ).rejects.toThrow("outcome is unknown");
    expect(broker.listPending(scope, "thread-1")).toEqual([]);
    expect(publisher.resolved).toHaveBeenCalledOnce();
  });

  it("keeps requests pending when a response fails", async () => {
    const conversation = new FakeConversation();
    conversation.respond = vi.fn().mockRejectedValue(
      new BackendError({
        category: "overloaded",
        retryable: true,
        crossedSubmissionBoundary: false,
        safeMessage: "backend busy",
      }),
    );
    const broker = new InteractionBroker({
      publisher: { opened: vi.fn(), resolved: vi.fn() },
    });
    broker.bind(scope, "thread-1", conversation);
    conversation.emit(opened());
    const [interaction] = broker.listPending(scope, "thread-1");

    await expect(
      broker.respond(scope, "thread-1", "response-operation", interaction!.id, {
        kind: "cancel",
      }),
    ).rejects.toThrow("backend busy");
    expect(broker.listPending(scope, "thread-1")).toHaveLength(1);
  });

  it("quarantines an unclassified response failure conservatively", async () => {
    const conversation = new FakeConversation();
    conversation.respond = vi
      .fn()
      .mockRejectedValue(new Error("unclassified transport failure"));
    const publisher = { opened: vi.fn(), resolved: vi.fn() };
    const broker = new InteractionBroker({ publisher });
    broker.bind(scope, "thread-1", conversation);
    conversation.emit(opened());
    const [interaction] = broker.listPending(scope, "thread-1");

    await expect(
      broker.respond(scope, "thread-1", "response-operation", interaction!.id, {
        kind: "cancel",
      }),
    ).rejects.toThrow("unclassified transport failure");
    expect(broker.listPending(scope, "thread-1")).toHaveLength(1);
    expect(publisher.resolved).not.toHaveBeenCalled();
  });

  it("keeps a backend request pending across elapsed time", async () => {
    vi.useFakeTimers();
    const conversation = new FakeConversation();
    const publisher = { opened: vi.fn(), resolved: vi.fn() };
    try {
      const broker = new InteractionBroker({ publisher });
      broker.bind(scope, "thread-1", conversation);
      conversation.emit(opened());

      await vi.advanceTimersByTimeAsync(7 * 24 * 60 * 60 * 1_000);

      expect(broker.listPending(scope, "thread-1")).toHaveLength(1);
      expect(conversation.responses).toEqual([]);
      expect(publisher.resolved).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("isolates owner scope and cancels pending requests on release", async () => {
    const conversation = new FakeConversation();
    const broker = new InteractionBroker({
      publisher: { opened: vi.fn(), resolved: vi.fn() },
    });
    const binding = broker.bind(scope, "thread-1", conversation);
    conversation.emit(opened());
    expect(
      broker.listPending({ ...scope, principalId: "principal-2" }, "thread-1"),
    ).toEqual([]);

    await binding.release();
    expect(conversation.responses).toHaveLength(1);
    expect(conversation.responses[0]).toMatchObject({
      applicationOperationId: expect.stringMatching(/^cleanup:/),
      interactionId: "backend-interaction-1",
      kind: "cancel",
    });
  });

  it("replays pending interactions for the active owner binding", async () => {
    const conversation = new FakeConversation();
    const publisher = { opened: vi.fn(), resolved: vi.fn() };
    publisher.opened.mockImplementationOnce(() => {
      throw new Error("thread_projection_snapshot_required");
    });
    const broker = new InteractionBroker({ publisher });
    const binding = broker.bind(scope, "thread-1", conversation);
    conversation.emit(opened());
    const initialPublication = publisher.opened.mock.calls[0];

    binding.publishPending();

    expect(publisher.opened).toHaveBeenCalledTimes(2);
    expect(publisher.opened.mock.calls[1]).toEqual(initialPublication);
    await binding.release();
    publisher.opened.mockClear();
    binding.publishPending();
    expect(publisher.opened).not.toHaveBeenCalled();
  });

  it("uses the current projection generation after replacement", async () => {
    const conversation = new FakeConversation();
    const publisher = { opened: vi.fn(), resolved: vi.fn() };
    const broker = new InteractionBroker({ publisher });
    broker.bind(scope, "thread-1", conversation);
    conversation.emit(opened());
    const [interaction] = broker.listPending(scope, "thread-1");

    conversation.emit(projectionReplaced("generation-2"));
    await broker.respond(
      scope,
      "thread-1",
      "response-operation",
      interaction!.id,
      {
        kind: "cancel",
      },
    );

    expect(publisher.resolved).toHaveBeenLastCalledWith(
      scope,
      "thread-1",
      "generation-2",
      interaction!.id,
    );
  });

  it("publishes one resolution when the backend resolves during response", async () => {
    const conversation = new FakeConversation();
    const publisher = { opened: vi.fn(), resolved: vi.fn() };
    const broker = new InteractionBroker({ publisher });
    broker.bind(scope, "thread-1", conversation);
    conversation.emit(opened());
    const [interaction] = broker.listPending(scope, "thread-1");
    conversation.respond = vi.fn(async () => {
      conversation.emit(backendResolved());
    });

    await broker.respond(
      scope,
      "thread-1",
      "response-operation",
      interaction!.id,
      {
        kind: "cancel",
      },
    );

    expect(publisher.resolved).toHaveBeenCalledOnce();
    expect(broker.listPending(scope, "thread-1")).toEqual([]);
  });

  it("drains a response still running after backend resolution before close", async () => {
    const conversation = new FakeConversation();
    const wait = deferred();
    conversation.respond = vi.fn(() => wait.promise);
    const broker = new InteractionBroker({
      publisher: { opened: vi.fn(), resolved: vi.fn() },
    });
    broker.bind(scope, "thread-1", conversation);
    conversation.emit(opened());
    const [interaction] = broker.listPending(scope, "thread-1");
    const response = broker.respond(
      scope,
      "thread-1",
      "response-operation",
      interaction!.id,
      {
        kind: "cancel",
      },
    );
    await vi.waitFor(() => expect(conversation.respond).toHaveBeenCalledOnce());
    conversation.emit(backendResolved());

    const close = broker.close();
    let closed = false;
    void close.then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
    wait.resolve();
    await Promise.all([response, close]);
  });

  it("quarantines a response whose backend outcome is uncertain", async () => {
    const conversation = new FakeConversation();
    const publisher = { opened: vi.fn(), resolved: vi.fn() };
    const broker = new InteractionBroker({ publisher });
    broker.bind(scope, "thread-1", conversation);
    conversation.emit(opened());
    const [interaction] = broker.listPending(scope, "thread-1");
    conversation.respond = vi
      .fn()
      .mockRejectedValueOnce(
        new BackendError({
          category: "submission_unknown",
          retryable: false,
          crossedSubmissionBoundary: true,
          safeMessage: "The response outcome is unknown.",
        }),
      )
      .mockResolvedValueOnce(undefined);

    await expect(
      broker.respond(scope, "thread-1", "response-operation", interaction!.id, {
        kind: "cancel",
      }),
    ).rejects.toThrow("outcome is unknown");
    expect(broker.listPending(scope, "thread-1")).toHaveLength(1);
    expect(publisher.resolved).not.toHaveBeenCalled();
    await broker.respond(
      scope,
      "thread-1",
      "response-operation",
      interaction!.id,
      {
        kind: "cancel",
      },
    );
    expect(broker.listPending(scope, "thread-1")).toEqual([]);
    expect(publisher.resolved).toHaveBeenCalledOnce();
  });

  it("rejects user cancellation when the request is not cancellable", async () => {
    const conversation = new FakeConversation();
    const broker = new InteractionBroker({
      publisher: { opened: vi.fn(), resolved: vi.fn() },
    });
    broker.bind(scope, "thread-1", conversation);
    conversation.emit(opened("backend-interaction-1", false));
    const [interaction] = broker.listPending(scope, "thread-1");

    await expect(
      broker.respond(scope, "thread-1", "response-operation", interaction!.id, {
        kind: "cancel",
      }),
    ).rejects.toThrow("cannot be cancelled");
    expect(conversation.responses).toEqual([]);
  });

  it("detaches locally even when backend cleanup cancellation fails", async () => {
    const conversation = new FakeConversation();
    conversation.respond = vi.fn().mockRejectedValue(new Error("offline"));
    const broker = new InteractionBroker({
      publisher: { opened: vi.fn(), resolved: vi.fn() },
    });
    const binding = broker.bind(scope, "thread-1", conversation);
    conversation.emit(opened());

    await binding.release();

    expect(broker.listPending(scope, "thread-1")).toEqual([]);
    expect(conversation.listener).toBeUndefined();
  });

  it("shares release and close cleanup promises and waits for settlement", async () => {
    const conversation = new FakeConversation();
    const wait = deferred();
    conversation.respond = vi.fn(() => wait.promise);
    const broker = new InteractionBroker({
      publisher: { opened: vi.fn(), resolved: vi.fn() },
    });
    const binding = broker.bind(scope, "thread-1", conversation);
    conversation.emit(opened());

    const firstRelease = binding.release();
    const secondRelease = binding.release();
    expect(secondRelease).toBe(firstRelease);
    expect(conversation.listener).toBeUndefined();
    let released = false;
    void firstRelease.then(() => {
      released = true;
    });
    await Promise.resolve();
    expect(released).toBe(false);
    wait.resolve();
    await firstRelease;

    const firstClose = broker.close();
    expect(broker.close()).toBe(firstClose);
    await firstClose;
  });

  it("detaches active and pending interactions without waiting or sending cleanup", async () => {
    const conversation = new FakeConversation();
    const blocked = deferred();
    conversation.respond = vi.fn(() => blocked.promise);
    const broker = new InteractionBroker({
      publisher: { opened: vi.fn(), resolved: vi.fn() },
    });
    const binding = broker.bind(scope, "thread-1", conversation);
    conversation.emit(opened());
    const [interaction] = broker.listPending(scope, "thread-1");
    const response = broker.respond(
      scope,
      "thread-1",
      "active-response",
      interaction!.id,
      { kind: "cancel" },
    );
    await Promise.resolve();

    broker.detachForShutdown();
    binding.detach();
    expect(conversation.listener).toBeUndefined();
    expect(broker.listPending(scope, "thread-1")).toEqual([]);
    await expect(broker.close()).resolves.toBeUndefined();

    blocked.resolve();
    await response;
    expect(conversation.respond).toHaveBeenCalledOnce();
  });

  it("force-resets exact pending interactions, denies them at the provider, and suppresses stale backend replay", async () => {
    const conversation = new FakeConversation();
    const publisher = { opened: vi.fn(), resolved: vi.fn() };
    const broker = new InteractionBroker({ publisher });
    broker.bind(scope, "thread-1", conversation);
    conversation.emit(opened());
    const interaction = broker.listPending(scope, "thread-1")[0]!;

    const denied = broker.abandonPending(scope, "thread-1", [interaction.id]);

    expect(broker.listPending(scope, "thread-1")).toEqual([]);
    await denied;
    // The provider is told no, so a replaced runtime is not left waiting.
    expect(conversation.responses).toEqual([{
      applicationOperationId: `force-reset:${interaction.id}`,
      interactionId: "backend-interaction-1",
      kind: "cancel",
    }]);
    expect(publisher.resolved).toHaveBeenCalledWith(
      scope,
      "thread-1",
      "generation-1",
      interaction.id,
    );

    conversation.emit(opened());
    expect(broker.listPending(scope, "thread-1")).toEqual([]);
    expect(publisher.opened).toHaveBeenCalledTimes(1);

    conversation.emit(backendResolved());
    conversation.emit(opened());
    expect(broker.listPending(scope, "thread-1")).toHaveLength(1);
    expect(publisher.opened).toHaveBeenCalledTimes(2);
  });

  it("abandons every force-reset interaction even when the provider refuses or cannot cancel one", async () => {
    const conversation = new FakeConversation();
    const publisher = { opened: vi.fn(), resolved: vi.fn() };
    const broker = new InteractionBroker({ publisher });
    broker.bind(scope, "thread-1", conversation);
    // A non-cancellable prompt still receives the force-reset cancellation:
    // the backend decides whether it can honor it.
    conversation.emit(opened("backend-rejects", false));
    conversation.emit(opened("backend-throws"));
    conversation.emit(opened("backend-accepts"));
    const ids = broker.listPending(scope, "thread-1").map(({ id }) => id);
    expect(ids).toHaveLength(3);
    conversation.respond = vi.fn((input: InteractionResponseInput) => {
      conversation.responses.push(input);
      if (input.interactionId === "backend-rejects") {
        return Promise.reject(new Error("cancellation_unsupported"));
      }
      if (input.interactionId === "backend-throws") {
        throw new Error("synchronous_refusal");
      }
      return Promise.resolve();
    });

    await expect(
      broker.abandonPending(scope, "thread-1", ids),
    ).resolves.toBeUndefined();

    expect(broker.listPending(scope, "thread-1")).toEqual([]);
    expect(conversation.responses.map(({ interactionId, kind }) => ({ interactionId, kind }))).toEqual([
      { interactionId: "backend-rejects", kind: "cancel" },
      { interactionId: "backend-throws", kind: "cancel" },
      { interactionId: "backend-accepts", kind: "cancel" },
    ]);
    expect(publisher.resolved).toHaveBeenCalledTimes(3);
    // A replay of a request the provider did not cancel stays abandoned.
    conversation.emit(opened("backend-rejects", false));
    expect(broker.listPending(scope, "thread-1")).toEqual([]);
  });

  it.each(["release", "detach"] as const)("reopens an abandoned live permission after failed cancellation and binding %s", async end => {
    const conversation = new FakeConversation();
    conversation.respond = vi.fn(async (input: InteractionResponseInput) => {
      conversation.responses.push(input);
      throw new Error("cancel_delivery_unavailable");
    });
    const publisher = { opened: vi.fn(), resolved: vi.fn() };
    const broker = new InteractionBroker({ publisher });
    const binding = broker.bind(scope, "thread-1", conversation);
    const event = opened("retained-permission");
    conversation.emit(event);
    const original = broker.listPending(scope, "thread-1")[0]!;

    await broker.abandonPending(scope, "thread-1", [original.id]);
    expect(conversation.responses).toEqual([{
      applicationOperationId: `force-reset:${original.id}`,
      interactionId: "retained-permission",
      kind: "cancel",
    }]);
    // A failed cancellation remains abandoned within its original binding.
    conversation.emit(event);
    expect(broker.listPending(scope, "thread-1")).toEqual([]);
    expect(publisher.opened).toHaveBeenCalledOnce();

    await binding[end]();
    const replacement = new FakeConversation();
    const replacementBinding = broker.bind(scope, "thread-1", replacement);
    // The retained provider can replay the very same unanswered request. A
    // new binding must show that gate without interpreting reset as an answer.
    replacement.emit(event);
    const restored = broker.listPending(scope, "thread-1");
    expect(restored).toHaveLength(1);
    expect(restored[0]!.id).not.toBe(original.id);
    expect(restored[0]).toMatchObject({ title: { text: "Choose" }, kind: "choice" });
    expect(publisher.opened).toHaveBeenCalledTimes(2);
    expect(replacement.responses).toEqual([]);
    expect(conversation.respond).toHaveBeenCalledOnce();

    replacementBinding.detach();
    await broker.close();
  });

  it("leaves pending interactions intact when force-reset evidence changed", () => {
    const conversation = new FakeConversation();
    const publisher = { opened: vi.fn(), resolved: vi.fn() };
    const broker = new InteractionBroker({ publisher });
    broker.bind(scope, "thread-1", conversation);
    conversation.emit(opened());

    expect(() =>
      broker.abandonPending(scope, "thread-1", ["missing-interaction"]),
    ).toThrow("evidence_changed");
    const [interaction] = broker.listPending(scope, "thread-1");
    expect(() =>
      broker.abandonPending(scope, "thread-1", [
        interaction!.id,
        interaction!.id,
      ]),
    ).toThrow("evidence_changed");
    expect(broker.listPending(scope, "thread-1")).toHaveLength(1);
    expect(publisher.resolved).not.toHaveBeenCalled();
    expect(conversation.responses).toEqual([]);
  });

  it("blocks replacement binding until release cleanup completes", async () => {
    const conversation = new FakeConversation();
    const wait = deferred();
    conversation.respond = vi.fn(() => wait.promise);
    const broker = new InteractionBroker({
      publisher: { opened: vi.fn(), resolved: vi.fn() },
    });
    const binding = broker.bind(scope, "thread-1", conversation);
    conversation.emit(opened());

    const release = binding.release();
    expect(() =>
      broker.bind(scope, "thread-1", new FakeConversation()),
    ).toThrow("already_bound");
    wait.resolve();
    await release;
    expect(() =>
      broker.bind(scope, "thread-1", new FakeConversation()),
    ).not.toThrow();
  });

  it("finishes release and close cleanup when unsubscribe throws", async () => {
    const conversation = new FakeConversation();
    const originalSubscribe = conversation.subscribe.bind(conversation);
    conversation.subscribe = (listener) => {
      const unsubscribe = originalSubscribe(listener);
      return () => {
        unsubscribe();
        throw new Error("unsubscribe failed");
      };
    };
    const broker = new InteractionBroker({
      publisher: { opened: vi.fn(), resolved: vi.fn() },
    });
    const binding = broker.bind(scope, "thread-1", conversation);
    conversation.emit(opened());

    await expect(binding.release()).rejects.toThrow("unsubscribe failed");
    expect(broker.listPending(scope, "thread-1")).toEqual([]);
    expect(() =>
      broker.bind(scope, "thread-1", new FakeConversation()),
    ).not.toThrow();

    const closeConversation = new FakeConversation();
    closeConversation.subscribe = (listener) => {
      FakeConversation.prototype.subscribe.call(closeConversation, listener);
      return () => {
        throw new Error("close unsubscribe failed");
      };
    };
    const closeBroker = new InteractionBroker({
      publisher: { opened: vi.fn(), resolved: vi.fn() },
    });
    closeBroker.bind(scope, "thread-2", closeConversation);
    closeConversation.emit(opened());
    await expect(closeBroker.close()).rejects.toThrow(
      "subscriptions could not be released",
    );
    expect(closeBroker.listPending(scope, "thread-2")).toEqual([]);
  });

  it("copies nested driver values before retaining them", () => {
    const conversation = new FakeConversation();
    const broker = new InteractionBroker({
      publisher: { opened: vi.fn(), resolved: vi.fn() },
    });
    broker.bind(scope, "thread-1", conversation);
    const event = opened();
    conversation.emit(event);
    if (
      event.type !== "backend_event" ||
      event.event.type !== "interaction_opened" ||
      event.event.interaction.kind !== "choice"
    ) {
      throw new Error("choice event expected");
    }
    event.event.interaction.title.text = "source mutation";
    event.event.interaction.options[0]!.label.text = "source mutation";

    const [pending] = broker.listPending(scope, "thread-1");
    expect(pending!.title.text).toBe("Choose");
    if (pending?.kind !== "choice") throw new Error("choice expected");
    expect(pending.options[0]!.label.text).toBe("Alpha");
  });

  it("does not poison an owner when subscription establishment throws", async () => {
    const failedConversation = new FakeConversation();
    failedConversation.subscribe = (listener) => {
      failedConversation.listener = listener;
      listener(opened());
      throw new Error("subscribe failed");
    };
    const broker = new InteractionBroker({
      publisher: { opened: vi.fn(), resolved: vi.fn() },
    });

    expect(() => broker.bind(scope, "thread-1", failedConversation)).toThrow(
      "subscribe failed",
    );
    await vi.waitFor(() =>
      expect(broker.listPending(scope, "thread-1")).toEqual([]),
    );
    expect(() =>
      broker.bind(scope, "thread-1", new FakeConversation()),
    ).not.toThrow();
  });

  it("clones interaction values at publication and query boundaries", () => {
    const conversation = new FakeConversation();
    const publisher = { opened: vi.fn(), resolved: vi.fn() };
    const broker = new InteractionBroker({ publisher });
    broker.bind(scope, "thread-1", conversation);
    conversation.emit(opened());

    const published = publisher.opened.mock.calls[0]![3];
    published.title.text = "mutated publication";
    const listed = broker.listPending(scope, "thread-1");
    listed[0]!.title.text = "mutated listing";

    expect(broker.listPending(scope, "thread-1")[0]!.title.text).toBe("Choose");
  });

  it("cancels a conflicting duplicate backend request instead of replacing it", async () => {
    const conversation = new FakeConversation();
    const publisher = { opened: vi.fn(), resolved: vi.fn() };
    const broker = new InteractionBroker({ publisher });
    broker.bind(scope, "thread-1", conversation);
    conversation.emit(opened("backend-interaction-1", true, "First"));
    conversation.emit(opened("backend-interaction-1", true, "Conflicting"));
    await vi.waitFor(() => expect(conversation.responses).toHaveLength(1));

    expect(broker.listPending(scope, "thread-1")).toEqual([]);
    expect(publisher.resolved).toHaveBeenCalledOnce();
  });

  it("rejects duplicate backend option identities", () => {
    const event = opened();
    if (
      event.type !== "backend_event" ||
      event.event.type !== "interaction_opened" ||
      event.event.interaction.kind !== "choice"
    ) {
      throw new Error("choice event expected");
    }
    const interaction = structuredClone(event.event.interaction);
    interaction.options[1]!.backendOptionId =
      interaction.options[0]!.backendOptionId;

    expect(driverInteractionSchema.safeParse(interaction).success).toBe(false);
  });

  it("rejects an interaction whose aggregate browser payload is oversized", () => {
    const event = opened();
    if (
      event.type !== "backend_event" ||
      event.event.type !== "interaction_opened" ||
      event.event.interaction.kind !== "choice"
    ) {
      throw new Error("choice event expected");
    }
    const interaction = structuredClone(event.event.interaction);
    interaction.options = Array.from({ length: 64 }, (_, index) => ({
      backendOptionId: `backend-option-${index}`,
      label: { text: "😀".repeat(4_096) },
      description: { text: "😀".repeat(4_096) },
    }));

    expect(driverInteractionSchema.safeParse(interaction).success).toBe(false);
  });

  it("validates the final presentation after replacing backend identities", () => {
    const event = opened("i");
    if (
      event.type !== "backend_event" ||
      event.event.type !== "interaction_opened" ||
      event.event.interaction.kind !== "choice"
    ) {
      throw new Error("choice event expected");
    }
    event.event.interaction.options = Array.from(
      { length: 64 },
      (_, index) => ({
        backendOptionId: `o${index}`,
        label: { text: "x".repeat(4_048) },
        description: { text: "y".repeat(4_048) },
      }),
    );
    expect(
      driverInteractionSchema.safeParse(event.event.interaction).success,
    ).toBe(true);
    const conversation = new FakeConversation();
    const broker = new InteractionBroker({
      publisher: { opened: vi.fn(), resolved: vi.fn() },
    });
    broker.bind(scope, "thread-1", conversation);

    expect(() => conversation.emit(event)).toThrow(
      "Interaction payload exceeds",
    );
    expect(broker.listPending(scope, "thread-1")).toEqual([]);
  });
});

describe("normalized form broker", () => {
  it("keeps form identities opaque and stable on replay, rejects wrong scope and cross-field choices, and validates before dispatch", async () => {
    const conversation = new FakeConversation();
    const publisher = { opened: vi.fn(), resolved: vi.fn() };
    const broker = new InteractionBroker({ publisher });
    const binding = broker.bind(scope, "thread-1", conversation);
    conversation.emit({
      type: "backend_event",
      generation: "generation-1",
      event: {
        type: "interaction_opened",
        interaction: driverInteractionSchema.parse({
          backendInteractionId: "native-form",
          sourceLabel: { text: "MCP" },
          title: { text: "Settings" },
          openedAt: "2026-07-30T15:00:00.000Z",
          secret: false,
          destructive: false,
          cancellable: true,
          kind: "form",
          fields: [
            {
              id: "native-number",
              label: { text: "Count" },
              required: true,
              input: { kind: "number", integer: true, minimum: 0 },
            },
            {
              id: "native-first",
              label: { text: "First" },
              required: true,
              input: {
                kind: "single_choice",
                options: [{ id: "native-a", label: { text: "A" } }],
                default: "native-a",
              },
            },
            {
              id: "native-second",
              label: { text: "Second" },
              required: false,
              input: {
                kind: "multiple_choice",
                options: [{ id: "native-b", label: { text: "B" } }],
                default: ["native-b"],
              },
            },
            {
              id: "native-bool",
              label: { text: "Enabled" },
              required: true,
              input: { kind: "boolean" },
            },
          ],
        }),
      },
    });
    const interaction = broker.listPending(scope, "thread-1")[0]!;
    if (interaction.kind !== "form") throw new Error("form expected");
    const [count, first, second, bool] = interaction.fields;
    if (
      first!.input.kind !== "single_choice" ||
      second!.input.kind !== "multiple_choice"
    )
      throw new Error("choices expected");
    const choiceId = first!.input.options[0]!.id;
    const otherId = second!.input.options[0]!.id;
    expect(JSON.stringify(interaction)).not.toContain("native-");
    expect(first!.input.default).toBe(choiceId);
    expect(second!.input.default).toEqual([otherId]);
    binding.publishPending();
    expect(publisher.opened.mock.calls.at(-1)![3]).toEqual(interaction);
    const answers = [
      { fieldId: count!.id, value: 0 },
      { fieldId: first!.id, value: choiceId },
      { fieldId: bool!.id, value: false },
    ];
    expect(() =>
      broker.prepareResponse(
        { ...scope, principalId: "other" },
        "thread-1",
        "wrong-scope",
        interaction.id,
        { kind: "form", answers },
      ),
    ).toThrow();
    expect(() =>
      broker.prepareResponse(
        scope,
        "other-thread",
        "wrong-thread",
        interaction.id,
        { kind: "form", answers },
      ),
    ).toThrow();
    expect(() =>
      broker.prepareResponse(scope, "thread-1", "wrong-field", interaction.id, {
        kind: "form",
        answers: [
          ...answers.filter((answer) => answer.fieldId !== first!.id),
          { fieldId: first!.id, value: otherId },
        ],
      }),
    ).toThrow();
    expect(() =>
      broker.prepareResponse(
        scope,
        "thread-1",
        "invalid-number",
        interaction.id,
        {
          kind: "form",
          answers: [
            ...answers.filter((answer) => answer.fieldId !== count!.id),
            { fieldId: count!.id, value: 1.5 },
          ],
        },
      ),
    ).toThrow();
    expect(conversation.responses).toHaveLength(0);
    await broker.respond(scope, "thread-1", "valid", interaction.id, {
      kind: "form",
      answers,
    });
    expect(conversation.responses).toEqual([
      {
        applicationOperationId: "valid",
        interactionId: "native-form",
        kind: "form",
        answers: [
          { fieldId: "native-number", value: 0 },
          { fieldId: "native-first", value: "native-a" },
          { fieldId: "native-bool", value: false },
        ],
      },
    ]);
    await broker.close();
  });
});
