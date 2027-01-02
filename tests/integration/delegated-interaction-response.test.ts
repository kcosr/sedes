import { randomUUID } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import type { ConversationActorListener } from "../../src/server/conversations/conversation-actor.js";
import { BackendError, type InteractionResponseInput } from "../../src/server/backends/contracts.js";
import { driverInteractionSchema, type DriverInteraction } from "../../src/shared/protocol/backend.js";
import { createInMemoryThreadRuntimeHarness } from "../support/in-memory-thread-runtime-harness.js";
import { DelegationRepository } from "../../src/server/db/repositories/delegation-repository.js";
import { ThreadCompletionCallbackRepository } from "../../src/server/db/repositories/thread-completion-callback-repository.js";
import { QuestionRequestRepository } from "../../src/server/db/repositories/question-request-repository.js";
import { DelegatedRequestService } from "../../src/server/domain/delegated-request-service.js";
import { applicationTurnIdForBackendTurn } from "../../src/server/conversations/conversation-projector.js";
import type { TrustedToolInvocationContext } from "../../src/server/agent-tools/contracts/agent-tool-contracts.js";
import { requestTools } from "../../src/shared/protocol/delegation.js";

const command: DriverInteraction = driverInteractionSchema.parse({
  backendInteractionId: "native-request",
  kind: "decision",
  sourceLabel: { text: "Terminal" },
  title: { text: "Command approval" },
  openedAt: "2026-07-30T15:00:00.000Z",
  secret: false, destructive: true, cancellable: false,
  actions: [
    { backendActionId: "session", label: { text: "Allow for session" }, role: "alternative" },
    { backendActionId: "native-allow", label: { text: "Allow once" }, role: "primary" },
    { backendActionId: "native-deny", label: { text: "Deny" }, role: "reject" },
  ],
  delegation: {
    kind: "command", backendTurnId: "native-turn", command: "pwd", blockedPath: "/tmp/review",
    allowActionId: "native-allow", denyActionId: "native-deny",
  },
});

async function subject(interaction = command) {
  const h = await createInMemoryThreadRuntimeHarness({ retentionMilliseconds: 60_000 });
  onTestFinished(() => h.close());
  const { scope, mutations, interactions } = h;
  const draft = async (title: string) => (await h.lifecycle.createServerDraft(scope, {
    workspaceId: h.workspaceRecord.id, connectionProfileId: h.connection.id, title, initialText: "",
  })).applicationThreadId;
  const worker = await draft("Worker");
  const coordinator = await draft("Coordinator");
  let emit!: ConversationActorListener;
  const submit = vi.fn(async (_input: InteractionResponseInput) => {});
  interactions.bind(scope, worker, {
    subscribe(listener) { emit = listener; return () => {}; },
    async respond(input, assertReady) { assertReady?.(); await submit(input); },
  }, { opened() {}, resolved() {} });
  const open = (request: DriverInteraction) => emit({
    type: "backend_event", generation: "generation",
    event: { type: "interaction_opened", interaction: request },
  });
  open(interaction);
  const current = () => interactions.listForDelegation(scope, worker)[0]!;
  const input = {
    operationId: randomUUID(), interactionId: current().interaction.id,
    responderThreadId: coordinator, grantRevision: 5, reason: "Confirm working directory",
    response: { kind: "decision", decision: "allow_once" } as const,
  };
  const operations = mutations.input.operations;
  return { ...h, operations, worker, coordinator, submit, current, open, input };
}

it("serializes one-shot decisions with the browser and binds replays to the original responder, grant and choice", async () => {
  const { worker, coordinator, submit, scope, mutations, current, input, operations, interactions, open } = await subject();
  const { interaction, delegation } = current();
  if (interaction.kind !== "decision" || delegation?.kind !== "command") throw new Error("missing decision");
  expect(delegation.allowActionId).toBe(interaction.actions[1]!.id);
  expect(delegation.denyActionId).toBe(interaction.actions[2]!.id);
  expect(JSON.stringify(interactions.listPending(scope, worker))).not.toContain("native-");
  expect(interactions.listForDelegation({ ...scope, principalId: randomUUID() }, worker)).toEqual([]);
  const admit = vi.fn();
  const allow = () => mutations.respondForAgent(scope, worker, input, admit);
  const deny = (operationId: string) => mutations.mutate(scope, worker, {
    kind: "respond", operationId, interactionId: input.interactionId,
    response: { kind: "decision", selectedActionId: delegation.denyActionId },
  });
  const [agent, human] = await Promise.allSettled([allow(), deny(randomUUID())]);
  expect(agent).toMatchObject({ status: "fulfilled", value: { status: "completed" } });
  expect(human.status).toBe("rejected");
  await expect(allow()).resolves.toEqual({ status: "completed" });
  expect(admit).toHaveBeenCalledTimes(2);
  await expect(deny(input.operationId)).rejects.toMatchObject({ code: "conflict" });
  for (const change of [{ grantRevision: 6 }, { responderThreadId: randomUUID() }, { reason: "Different reason" },
    { response: { kind: "decision", decision: "deny" } as const }]) {
    await expect(mutations.respondForAgent(scope, worker, { ...input, ...change }, admit)).rejects.toMatchObject({ code: "conflict" });
  }
  expect(submit).toHaveBeenCalledExactlyOnceWith({
    kind: "decision", selectedActionId: "native-allow", delegated: true,
    interactionId: "native-request", applicationOperationId: input.operationId,
  });
  expect(current()).toBeUndefined();
  const audit = operations.recentDelegatedResponses(scope, coordinator);
  expect(audit).toEqual([{
    decision: "allow_once", responderThreadId: coordinator, reason: input.reason,
    threadId: worker, createdAt: expect.any(Number),
  }]);
  expect(operations.recentDelegatedResponses(scope, worker)).toEqual(audit);
  expect(operations.recentDelegatedResponses({ ...scope, tenantId: randomUUID() }, worker)).toEqual([]);
  expect(operations.recentDelegatedResponses(scope, randomUUID())).toEqual([]);

  // A fresh request may repeat the same native command and tool identifier.
  // Neither a retry nor a new operation against the stale ID may settle it.
  open(command);
  expect(current().interaction.id).not.toBe(input.interactionId);
  await expect(allow()).resolves.toEqual({ status: "completed" });
  await expect(mutations.respondForAgent(scope, worker, { ...input, operationId: randomUUID() }, admit))
    .rejects.toMatchObject({ code: "not_found" });
  expect(submit).toHaveBeenCalledOnce();
});

it("takes late evidence once, rejects retargeting and leaves a withdrawn approval for the browser", async () => {
  const { scope, mutations, worker, current, open, input, submit, operations } = await subject({ ...command, delegation: undefined });
  const before = current();
  const attempt = (admit = vi.fn()) => mutations.respondForAgent(scope, worker, input, admit);
  await expect(attempt()).rejects.toMatchObject({ code: "invalid_transition" });
  open(command);
  expect(current()).toMatchObject({ ...before, delegation: { kind: "command" } });
  const revoke = vi.fn().mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error("revoked"); });
  await expect(attempt(revoke)).rejects.toMatchObject({ code: "invalid_transition" });
  expect(revoke).toHaveBeenCalledTimes(2);
  expect(operations.findInteractionResponse(scope, input.operationId)).toBeUndefined();
  open({ ...command, delegation: { ...command.delegation!, backendTurnId: "other-turn" } });
  expect(current().delegation?.kind).toBe("human_only");
  await expect(attempt()).rejects.toMatchObject({ code: "invalid_transition" });
  const { interaction } = current();
  if (interaction.kind !== "decision") throw new Error("missing decision");
  await mutations.mutate(scope, worker, {
    kind: "respond", interactionId: input.interactionId, operationId: randomUUID(),
    response: { kind: "decision", selectedActionId: interaction.actions[2]!.id },
  });
  expect(submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ selectedActionId: "native-deny" }));
  expect(submit.mock.calls[0]![0]).not.toHaveProperty("delegated");
});

it.each(["not_applied", "accepted"] as const)("reconciles %s on startup without resending an uncertain delegated decision", async outcome => {
  const { scope, mutations, worker, current, input, submit, operations, runtimes } = await subject();
  submit.mockRejectedValueOnce(new BackendError({
    category: "submission_unknown", retryable: true, crossedSubmissionBoundary: true,
    safeMessage: "Unconfirmed response",
  }));
  const attempt = (operationId: string) => mutations.respondForAgent(scope, worker,
    { ...input, operationId, response: { kind: "decision", decision: "deny" } }, vi.fn());
  await expect(attempt(input.operationId)).resolves.toMatchObject({ status: "recovery_required" });
  const reconcile = vi.fn().mockResolvedValueOnce({ outcome: "unknown" }).mockResolvedValue({ outcome });
  vi.spyOn(runtimes, "acquire").mockResolvedValue({
    actor: { reconcileInteractionResponse: reconcile }, release() {},
  } as never);
  await mutations.recoverUncertain(scope);
  expect(operations.getInteractionResponse(scope, input.operationId).state).toBe("uncertain");
  await expect(attempt(randomUUID())).rejects.toMatchObject({ code: "operation_outcome_uncertain" });
  await mutations.recoverUncertain(scope);
  expect(reconcile).toHaveBeenCalledTimes(2);
  expect(submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ selectedActionId: "native-deny", delegated: true }));
  if (outcome === "not_applied") {
    expect(operations.findInteractionResponse(scope, input.operationId)).toBeUndefined();
    expect(current().interaction.id).toBe(input.interactionId);
    await expect(attempt(input.operationId)).rejects.toMatchObject({ code: "conflict" });
    expect(submit).toHaveBeenCalledOnce();
    await expect(attempt(randomUUID())).resolves.toEqual({ status: "completed" });
    expect(submit).toHaveBeenCalledTimes(2);
  } else {
    expect(current()).toBeUndefined();
    await expect(attempt(input.operationId)).resolves.toEqual({ status: "completed" });
    expect(submit).toHaveBeenCalledOnce();
  }
  expect(operations.recentDelegatedResponses(scope, worker)).toMatchObject([{ decision: "deny" }]);
});

function questionnaire() {
  return driverInteractionSchema.parse({
    backendInteractionId: "native-questions",
    kind: "questionnaire", sourceLabel: { text: "Agent" }, title: { text: "Questions" },
    openedAt: "2026-07-30T15:00:00.000Z", secret: false, destructive: false, cancellable: false,
    delegation: { kind: "questionnaire", backendTurnId: "native-turn" },
    questions: [
      {
        backendQuestionId: "native-build", header: { text: "Build" }, prompt: { text: "Which build?" }, secret: false,
        input: {
          kind: "single_choice", allowNote: true,
          options: [{ backendOptionId: "native-main", label: { text: "Main" }, description: { text: "Default branch" } }],
          other: { backendOptionId: "native-other", label: { text: "Other" } },
        },
      },
      {
        backendQuestionId: "native-name", header: { text: "Name" }, prompt: { text: "Which name?" }, secret: false,
        input: { kind: "text", multiline: false },
      },
    ],
  });
}

it("requires complete non-secret answers, maps options in provider order and retains no answer text on acceptance", async () => {
  const { worker, scope, mutations, current, input, submit, operations } = await subject(questionnaire());
  const { interaction } = current();
  if (interaction.kind !== "questionnaire") throw new Error("missing questions");
  const [build, name] = interaction.questions;
  if (build?.input.kind !== "single_choice" || !build.input.other || !name) throw new Error("missing options");
  const choice = { questionId: build.id, answer: {
    kind: "single_choice" as const, selectedOptionId: build.input.other.id, note: "release-branch",
  } };
  const text = { questionId: name.id, answer: { kind: "text" as const, value: "display-name" } };
  const answer = (answers: Array<typeof choice | typeof text | { questionId: string; answer: { kind: "unanswered" } }>) =>
    mutations.respondForAgent(scope, worker, { ...input, response: { kind: "questionnaire", answers } }, vi.fn());
  await expect(answer([choice])).rejects.toMatchObject({ code: "invalid_transition" });
  await expect(answer([choice, { questionId: name.id, answer: { kind: "unanswered" } }])).rejects.toMatchObject({ code: "invalid_transition" });
  await expect(answer([choice, { ...text, answer: { ...text.answer, value: " " } }])).rejects.toMatchObject({ code: "invalid_transition" });
  await expect(answer([{ ...choice, answer: { ...choice.answer, note: " " } }, text])).rejects.toMatchObject({ code: "invalid_transition" });
  expect(submit).not.toHaveBeenCalled();
  await expect(answer([text, choice])).resolves.toEqual({ status: "completed" });
  await expect(answer([text, choice])).resolves.toEqual({ status: "completed" });
  await expect(answer([{ ...text, answer: { ...text.answer, value: "changed" } }, choice])).rejects.toMatchObject({ code: "conflict" });
  expect(submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    delegated: true, kind: "questionnaire",
    answers: [
      { questionId: "native-build", answer: { ...choice.answer, selectedOptionId: "native-other" } },
      { questionId: "native-name", answer: text.answer },
    ],
  }));
  const receipt = operations.getInteractionResponse(scope, input.operationId);
  expect(receipt).not.toHaveProperty("response");
  expect(receipt).not.toHaveProperty("backendResponse");
  expect(operations.recentDelegatedResponses(scope, worker)).toMatchObject([{ decision: "questionnaire" }]);
});

it.each(["accepted", "not_applied"] as const)("applies late %s evidence only to the uncertain attempt", async outcome => {
  const { scope, worker, mutations, current, submit, input, operations } = await subject();
  let settle!: () => void;
  const lateMutationReconciliation = new Promise<{ outcome: typeof outcome }>(resolve => {
    settle = () => resolve({ outcome });
  });
  submit.mockRejectedValueOnce(new BackendError({
    category: "unavailable", retryable: true, crossedSubmissionBoundary: true,
    safeMessage: "Unconfirmed response",
  }, { lateMutationReconciliation }));
  await expect(mutations.respondForAgent(scope, worker, input, vi.fn())).resolves.toMatchObject({ status: "recovery_required" });
  expect(operations.getInteractionResponse(scope, input.operationId).state).toBe("uncertain");
  settle();
  await vi.waitFor(() => expect(operations.findInteractionResponse(scope, input.operationId)?.state)
    .toBe(outcome === "accepted" ? "accepted" : undefined));
  expect(submit).toHaveBeenCalledOnce();
  expect(current()?.interaction.id).toBe(outcome === "accepted" ? undefined : input.interactionId);
  expect(operations.recentDelegatedResponses(scope, worker)).toHaveLength(outcome === "accepted" ? 1 : 0);
});

async function delegationFixture() {
  const h = await subject();
  const { database, scope, worker, coordinator, inventoryRepository: inventory } = h;
  const { environmentId, workspaceId, projectId, backendInstanceId } = inventory.getThread(scope, worker).thread;
  const resourceScope = { allowOtherProjects: false, allowOtherEnvironments: false };
  const policy = {
    tenantId: scope.tenantId, ownerPrincipalId: scope.principalId, applicationThreadId: coordinator,
    enabled: true, enabledToolIds: [...requestTools], revision: 3, updatedAt: Date.now(), policySet: null,
    presentation: { surface: "cli", mode: "progressive" } as const, resourceScope,
  };
  const settings = new DelegationRepository(inventory, { get: () => policy }, h.operations, vi.fn());
  const callbacks = new ThreadCompletionCallbackRepository(database);
  const questions = new QuestionRequestRepository(database, inventory);
  const op = randomUUID();
  const { callback } = callbacks.register(scope, {
    callerThreadId: coordinator, targetThreadId: worker, targetOperationId: op, registeredAt: Date.now(),
  });
  h.completion.recordAccepted(scope, worker, { operationId: op, acceptedAt: Date.now() });
  const createLink = () => database.prepare(`INSERT INTO thread_tool_creation_origins
    (tenant_id,owner_principal_id,thread_id,initiator_kind,initiating_agent_thread_id,creation_mutation_id,created_at)
    VALUES (?,?,?,'thread_agent',?,?,?)`).run(scope.tenantId, scope.principalId, worker, coordinator, randomUUID(), Date.now());
  const turnId = applicationTurnIdForBackendTurn({
    backendInstanceId, sourceApplicationThreadId: worker, backendTurnId: "native-turn",
  });
  await h.mutations.admitInput(scope, coordinator, {
    mutationId: randomUUID(), text: "Initialize", origin: { clientId: randomUUID() }, runningPolicy: { mode: "queue" },
  });
  await vi.waitFor(() => expect(h.actors.observeInputRuntime(scope, coordinator)?.settled).toBe(true));
  const state = {
    ...h.actors.observeInputRuntime(scope, coordinator)!, activeTurnId: turnId, sourceTurnId: turnId,
    runState: "running" as const, settled: false, firstInput: { operationId: op },
    inputOperationIds: [op], blockingInteractionIds: ["native-request"],
  };
  const service = new DelegatedRequestService({
    settings, inventory, interactions: h.interactions, mutations: h.mutations, runtimes: h.runtimes,
    actors: { observeInputRuntime: () => state }, installationKey: Buffer.alloc(32, 42),
    questions: { list: questions.list.bind(questions), respondForAgent: vi.fn() },
  });
  function context(threadId = coordinator): TrustedToolInvocationContext {
    const defaults = { kind: "thread_agent" as const, environmentId, workspaceId, projectId, threadId };
    const policyIdentity = { ownerKind: "thread" as const, ownerId: threadId, revision: policy.revision };
    return {
      ...scope, defaults, policyIdentity, invocationId: randomUUID(), mutationId: randomUUID(), adapter: "cli",
      subject: { kind: "thread_agent", sourceThreadId: threadId, backendKind: "pi" },
      requestId: randomUUID(), abortSignal: new AbortController().signal, reportProgress: vi.fn(),
      effectiveCapabilities: [], hasCapability: () => false,
      environmentAuthority: {
        id: randomUUID(), callerKind: "thread_agent", defaults, policyIdentity, resourceScope,
        admittedEnvironmentIds: [environmentId], targetEnvironmentIds: [],
        resolvedResourceRefs: [{ kind: "thread", id: worker, environmentId, projectId, workspaceId }],
        canonicalInputDigest: "input", authorityDigest: "grant", display: { targetEnvironmentLabels: [], resourceLabels: [] },
      },
    };
  }
  const inspect = (ctx = context()) => service.requests({ threadId: worker }, ctx);
  const notices = () => service.listAgentRequests(scope, worker);
  return { ...h, policy, settings, context, service, createLink, inspect, notices, state, callback, questions, turnId };
}

it("can wake the coordinator without granting any request tool and preserves the result callback", async () => {
  const h = await delegationFixture();
  const { settings, scope, coordinator, worker, policy, createLink, notices, inspect, callback } = h;
  createLink();
  policy.enabledToolIds = [];
  expect(notices()).toEqual([]);
  settings.update(scope, coordinator, { mode: "notify", expectedRevision: 0 });
  const [notice] = notices()!;
  expect(notice).toMatchObject({ callerThreadId: coordinator, workerThreadId: worker, actionable: false });
  expect(notice).not.toHaveProperty("command");
  await expect(inspect()).rejects.toMatchObject({ code: "permission_denied" });
  expect(() => settings.update(scope, coordinator, { mode: "decide", expectedRevision: 1 })).toThrow();
  policy.enabledToolIds = [...requestTools];
  settings.update(scope, coordinator, { mode: "decide", expectedRevision: 1 });
  expect(notices()).toMatchObject([{ actionable: true }]);
  policy.enabledToolIds = ["thread.requests", "thread.question.answer"];
  expect(notices()).toMatchObject([{ actionable: false }]);
  expect((await inspect()).requests).toEqual([{ kind: "human_only", blocking: true }]);
  expect(new ThreadCompletionCallbackRepository(h.database).get(scope, callback.id).state).toBe("registered");
});

it("requires creator, live grant, admitted resource and consumed send to the exact worker turn", async () => {
  const { scope, settings, coordinator, createLink, worker, context, inspect, notices, state, policy } = await delegationFixture();
  expect(settings.read(scope, coordinator)).toMatchObject({ mode: "off", revision: 0 });
  settings.update(scope, coordinator, { expectedRevision: 0, mode: "notify" });
  expect(notices()).toEqual([]);
  createLink();
  expect(notices()).toMatchObject([{ actionable: false }]);
  await expect(inspect()).rejects.toMatchObject({ code: "permission_denied" });
  settings.update(scope, coordinator, { expectedRevision: 1, mode: "questions" });
  expect((await inspect()).requests).toEqual([{ kind: "human_only", blocking: true }]);
  settings.update(scope, coordinator, { expectedRevision: 2, mode: "decide" });
  expect(() => settings.update(scope, coordinator, { expectedRevision: 2, mode: "off" })).toThrow();
  for (const ctx of [context(worker), context(randomUUID()), { ...context(), principalId: randomUUID() },
    { ...context(), tenantId: randomUUID() }, { ...context(), environmentAuthority: { ...context().environmentAuthority,
      resolvedResourceRefs: [] } }]) await expect(inspect(ctx)).rejects.toThrow();
  expect((await inspect()).requests).toMatchObject([{ kind: "approval", command: "pwd", blockedPath: "/tmp/review" }]);
  state.inputOperationIds.push(randomUUID());
  expect((await inspect()).requests).toEqual([{ kind: "human_only", blocking: true }]);
  state.inputOperationIds = [randomUUID()];
  expect((await inspect()).requests).toEqual([]);
  policy.enabled = false;
  await expect(inspect()).rejects.toThrow();
});

it("invalidates prior handles across revocation, even when reenabled, and attributes the winner to the coordinator", async () => {
  const { settings, scope, coordinator, createLink, worker, context, inspect, notices, service, submit } = await delegationFixture();
  createLink();
  settings.update(scope, coordinator, { expectedRevision: 0, mode: "decide" });
  const [notice] = notices()!;
  expect(notice).toMatchObject({ actionable: true });
  const { requests: [item] } = await service.requests({ threadId: worker, noticeId: notice!.noticeId }, context());
  if (item?.kind !== "approval") throw new Error("No actionable request");
  await expect(service.decide({
    threadId: worker, decision: "deny", reason: "token=example", handle: item.handle, mutationId: randomUUID(),
  }, context())).rejects.toMatchObject({ code: "invalid_input" });
  const decide = (handle: string) => service.decide({
    threadId: worker, decision: "deny", reason: "Outside the review", handle, mutationId: randomUUID(),
  }, context());
  settings.update(scope, coordinator, { expectedRevision: 1, mode: "off" });
  await expect(decide(item.handle)).rejects.toThrow();
  settings.update(scope, coordinator, { expectedRevision: 2, mode: "decide" });
  await expect(decide(item.handle)).rejects.toMatchObject({ code: "conflict" });
  const [current] = (await inspect()).requests;
  if (current?.kind !== "approval") throw new Error("No current request");
  await expect(decide(current.handle)).resolves.toEqual({ status: "completed" });
  expect(submit).toHaveBeenCalledOnce();
  expect(settings.read(scope, worker).recent).toMatchObject([{
    workerThreadId: worker, responderThreadId: coordinator, decision: "deny", reason: "Outside the review",
  }]);
});

it("uses the question notice to answer the exact questionnaire without granting an unrelated command", async () => {
  const { scope, worker, coordinator, open, settings, createLink, notices, service, context, submit, inspect } =
    await delegationFixture();
  createLink();
  settings.update(scope, coordinator, { expectedRevision: 0, mode: "questions" });
  open(questionnaire());
  const notice = notices()?.find(item => item.actionable);
  expect(notice?.kind).toBe("questionnaire");
  const { requests } = await service.requests({ threadId: worker, noticeId: notice!.noticeId }, context());
  expect(requests).toHaveLength(1);
  expect(JSON.stringify(requests)).not.toContain("native-");
  const [request] = requests;
  if (request?.kind !== "questionnaire") throw new Error("Expected a questionnaire");
  const [build, name] = request.questions;
  if (build?.input.kind !== "single_choice" || !name) throw new Error("Missing questions");
  const input = {
    threadId: worker, mutationId: randomUUID(), handle: request.handle,
    response: { kind: "questionnaire" as const, answers: [
      { questionId: build.id, answer: { kind: "single_choice" as const, selectedOptionId: build.input.options[0]!.id } },
      { questionId: name.id, answer: { kind: "text" as const, value: "Use the release build" } },
    ] },
  };
  await expect(service.answer(input, context())).resolves.toEqual({ status: "completed" });
  await expect(service.answer(input, context())).resolves.toEqual({ status: "completed" });
  expect(submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    kind: "questionnaire", delegated: true,
    answers: [
      { questionId: "native-build", answer: { kind: "single_choice", selectedOptionId: "native-main" } },
      { questionId: "native-name", answer: { kind: "text", value: "Use the release build" } },
    ],
  }));
  expect((await inspect()).requests).toEqual([{ kind: "human_only", blocking: true }]);
});

it("keeps eligible inbox questions after callback delivery and drops access when the grant changes", async () => {
  const { settings, scope, coordinator, worker, createLink, service, questions, database, turnId, callback, inspect, completion } =
    await delegationFixture();
  createLink();
  settings.update(scope, coordinator, { expectedRevision: 0, mode: "questions" });
  function ask(title: string) {
    const q = questions.admit(scope, worker, randomUUID(), { questions: [{ title, options: null }] }, Date.now())!;
    service.associateQuestion(scope, q, turnId);
  }
  ask("Which build?");
  ask("What is the password?");
  const identity = randomUUID();
  completion.observeCompletion(scope, worker, callback.targetOperationId, {
    completionIdentity: identity, observedAt: Date.now(), createAttention: false,
    finalized: { applicationTurnId: turnId, outcome: "completed", result: { text: "Review" }, classifiedResult: null },
  });
  ask("Which tokenizer?");
  expect((await inspect()).requests).toHaveLength(2);
  database.prepare(`UPDATE thread_completion_callbacks SET state='materialized', materialized_at=?,
    completion_identity=?, source_thread_label_json=? WHERE id=?`)
    .run(Date.now(), identity, JSON.stringify({ text: "Review" }), callback.id);
  ask("Which tests?");
  const { requests } = await inspect();
  expect(requests).toHaveLength(3);
  expect(requests.map(item => item.kind === "inbox" && item.questions[0]?.title).sort())
    .toEqual(["Which build?", "Which tests?", "Which tokenizer?"]);
  settings.update(scope, coordinator, { expectedRevision: 1, mode: "decide" });
  expect((await inspect()).requests).toEqual([]);
});
