import { createHmac, timingSafeEqual } from "node:crypto";
import type { QuestionRequest } from "../../shared/protocol/questions.js";
import type { TrustedToolInvocationContext } from "../agent-tools/contracts/agent-tool-contracts.js";
import { requireAdmittedThread } from "../agent-tools/application/require-admitted-thread.js";
import { CanonicalAgentToolRequestError } from "../agent-tools/invocation/canonical-agent-tool-request-error.js";
import {
  MAX_DELEGATED_REQUESTS,
  MAX_DELEGATED_REQUEST_OUTPUT_BYTES,
  type DelegatedRequestTools,
  type ThreadRequestsInput,
  type DelegatedRequest,
  type ThreadAnswerInput,
  type ThreadApprovalInput,
  type ThreadResponseResult,
} from "../agent-tools/tools/delegated-request-tools.js";
import type { ConversationActorManager } from "../conversations/conversation-actor-manager.js";
import type { DelegationCandidate, InteractionBroker } from "../conversations/interaction-broker.js";
import { agentRequestWakeLimitReached, type AgentRequestNotice } from "../conversations/agent-request-notices.js";
import type { ThreadMutationGateway } from "../conversations/thread-mutation-gateway.js";
import { applicationTurnIdForBackendTurn } from "../conversations/conversation-projector.js";
import { safeDelegationText } from "../backends/delegated-interaction.js";
import type { InventoryRepository } from "../db/repositories/inventory-repository.js";
import type { DelegationRepository, WorkerGrant } from "../db/repositories/delegation-repository.js";
import type { ThreadRuntimeCoordinator } from "../events/thread-runtime-coordinator.js";
import type { RequestScope } from "../identity/identity-provider.js";
import type { QuestionRequestService } from "./question-request-service.js";
import { DomainError } from "./errors.js";

type Kind = "approval" | "questionnaire" | "inbox";

function denied(): never {
  throw new CanonicalAgentToolRequestError("permission_denied", "This thread cannot handle that worker request.");
}

function stale(): never {
  throw new DomainError(
    "conflict",
    "This request changed or was answered. Check thread.requests for current work.",
  );
}

function filtered(): never {
  throw new CanonicalAgentToolRequestError(
    "invalid_input",
    "The answer or reason was filtered for sensitive or incomplete text. Leave sensitive requests to the user.",
  );
}

function enabled(grant: WorkerGrant, kind: Kind) {
  const ids = grant.policy.enabledToolIds;
  return (
    grant.policy.enabled &&
    ids.includes("thread.requests") &&
    (kind === "approval"
      ? grant.mode === "decide" && ids.includes("thread.approval.decide")
      : (grant.mode === "questions" || grant.mode === "decide") && ids.includes("thread.question.answer"))
  );
}

function safeInbox(request: QuestionRequest) {
  return request.questions.every(
    (q) => safeDelegationText(q.title) && (q.options ?? []).every(safeDelegationText),
  );
}

/** Opaque application IDs identify what was inspected. Authority always comes
 * from the calling thread and the live grant, including on an exact retry. */
export class DelegatedRequestService implements DelegatedRequestTools {
  constructor(
    private readonly input: {
      settings: DelegationRepository;
      inventory: Pick<InventoryRepository, "getThread" | "database">;
      interactions: Pick<InteractionBroker, "listForDelegation" | "hasActiveBindingForThread">;
      actors: Pick<ConversationActorManager, "observeInputRuntime">;
      runtimes: Pick<ThreadRuntimeCoordinator, "acquire">;
      questions: Pick<QuestionRequestService, "list" | "respondForAgent">;
      mutations: Pick<ThreadMutationGateway, "respondForAgent">;
      installationKey: Uint8Array;
    },
  ) {}

  private grant(context: TrustedToolInvocationContext, workerId: string, kind?: Kind) {
    context.abortSignal.throwIfAborted();
    const { subject, policyIdentity: identity, defaults } = context;
    if (
      subject.kind !== "thread_agent" ||
      subject.sourceThreadId === workerId ||
      identity.ownerKind !== "thread" ||
      subject.sourceThreadId !== identity.ownerId ||
      defaults.kind !== "thread_agent" ||
      defaults.threadId !== subject.sourceThreadId
    )
      return denied();
    const scope = { tenantId: context.tenantId, principalId: context.principalId };
    requireAdmittedThread(this.input.inventory, scope, workerId, context.environmentAuthority);
    const grant = this.input.settings.workerGrant(scope, workerId);
    if (
      !grant ||
      grant.callerId !== subject.sourceThreadId ||
      grant.policy.revision !== identity.revision ||
      defaults.projectId !== grant.caller.projectId ||
      defaults.environmentId !== grant.caller.environmentId ||
      grant.worker.availability !== "available" ||
      grant.caller.availability !== "available" ||
      !grant.policy.enabled ||
      !grant.policy.enabledToolIds.includes("thread.requests") ||
      grant.mode === "notify" ||
      (kind && !enabled(grant, kind))
    )
      return denied();
    return { scope, grant };
  }

  private digest(scope: RequestScope, grant: WorkerGrant, ...fields: unknown[]) {
    return createHmac("sha256", this.input.installationKey)
      .update(
        JSON.stringify([
          "delegated-request-v1",
          scope.tenantId,
          scope.principalId,
          grant.callerId,
          grant.worker.id,
          grant.revision,
          ...fields,
        ]),
      )
      .digest();
  }

  private noticeId(scope: RequestScope, grant: WorkerGrant, callbackId: string, requestIdentity: string) {
    const hex = this.digest(scope, grant, "notice", callbackId, requestIdentity).toString("hex");
    return [
      hex.slice(0, 8),
      hex.slice(8, 12),
      "8" + hex.slice(13, 16),
      "a" + hex.slice(17, 20),
      hex.slice(20, 32),
    ].join("-");
  }

  private handle(scope: RequestScope, grant: WorkerGrant, kind: Kind, id: string, version: string) {
    const ref = Buffer.from(JSON.stringify([id, version])).toString("base64url");
    return (
      ref + "." + this.digest(scope, grant, "response", grant.policy.revision, kind, ref).toString("base64url")
    );
  }

  private readHandle(scope: RequestScope, grant: WorkerGrant, kind: Kind, handle: string) {
    const [ref, tag, ...extra] = handle.split(".");
    if (!ref || !tag || extra.length) return stale();
    const expected = this.digest(scope, grant, "response", grant.policy.revision, kind, ref).toString("base64url");
    if (expected.length !== Buffer.byteLength(tag) || !timingSafeEqual(Buffer.from(tag), Buffer.from(expected)))
      return stale();
    const [id, version] = JSON.parse(Buffer.from(ref, "base64url").toString()) as [string, string];
    return { id, version };
  }

  /** Only the confirmed root send owns the wake. A mixed turn loses response
   * authority even if its root is still awaiting a completion callback. */
  private owner(scope: RequestScope, grant: WorkerGrant, turnId: string, kind: "blocking" | "inbox") {
    const state = this.input.actors.observeInputRuntime(scope, grant.worker.id, turnId);
    const root = state?.firstInput?.operationId;
    if (
      !state?.authoritative ||
      state.sourceTurnId !== turnId ||
      !root ||
      state.runState === "disconnected" ||
      state.runState === "stopping"
    )
      return;
    const ids = state.inputOperationIds ?? [];
    const rows = this.input.settings.consumedCallbacks(scope, grant.worker.id, grant.callerId, ids, kind);
    const matches = (id: string) =>
      rows.filter(
        (row) =>
          (row.operationId === id || row.correlation === id) && (row.turnId === null || row.turnId === turnId),
      );
    const roots = matches(root);
    if (roots.length !== 1) return;
    const exclusive = !state.unverifiedInput && ids.every((id) => matches(id).length === 1);
    return { callbackId: roots[0]!.callbackId, exclusive };
  }

  private inspect(scope: RequestScope, grant: WorkerGrant, candidate: DelegationCandidate) {
    const { interaction, delegation, requestIdentity } = candidate;
    if (!delegation) return;
    const turnId = applicationTurnIdForBackendTurn({
      backendInstanceId: grant.worker.backendInstanceId,
      sourceApplicationThreadId: grant.worker.id,
      backendTurnId: delegation.backendTurnId,
    });
    const owner = this.owner(scope, grant, turnId, "blocking");
    if (!owner) return;
    const kind = delegation.kind === "command" ? "approval" : delegation.kind;
    const noticeId = this.noticeId(scope, grant, owner.callbackId, requestIdentity);
    const actionable = owner.exclusive && kind !== "human_only" && enabled(grant, kind);
    const notice: AgentRequestNotice = {
      callbackId: owner.callbackId,
      workerThreadId: grant.worker.id,
      callerThreadId: grant.callerId,
      noticeId,
      requestIdentity,
      kind,
      actionable,
    };
    return { notice, interaction, delegation };
  }

  listAgentRequests(scope: RequestScope, workerId: string): AgentRequestNotice[] | undefined {
    const grant = this.input.settings.workerGrant(scope, workerId);
    if (!grant) return [];
    const state = this.input.actors.observeInputRuntime(scope, workerId);
    if (!state?.authoritative || !this.input.interactions.hasActiveBindingForThread(scope, workerId)) return;
    const pending = this.input.interactions.listForDelegation(scope, workerId);
    const notices = pending.flatMap((candidate) => this.inspect(scope, grant, candidate)?.notice ?? []);
    // A live interaction can precede the send receipt or adapter evidence.
    if (!notices.length && (pending.length || state.blockingInteractionIds.length)) return;
    return notices;
  }

  coversNotification(scope: RequestScope, workerId: string, interactionId: string, recipientId: string) {
    const grant = this.input.settings.workerGrant(scope, workerId);
    if (!grant || grant.callerId !== recipientId) return false;
    const candidate = this.input.interactions
      .listForDelegation(scope, workerId)
      .find((c) => c.interaction.id === interactionId);
    const notice = candidate && this.inspect(scope, grant, candidate)?.notice;
    return (
      !!notice &&
      !agentRequestWakeLimitReached(
        this.input.inventory.database,
        scope,
        notice.callbackId,
        notice.requestIdentity,
      )
    );
  }

  /** Capture the proven turn at admission. Final message delivery and
   * callback materialization may arrive in either order. */
  associateQuestion(scope: RequestScope, request: QuestionRequest, turnId: string) {
    const grant = this.input.settings.workerGrant(scope, request.threadId);
    if (!grant || !enabled(grant, "inbox") || !safeInbox(request)) return;
    const owner = this.owner(scope, grant, turnId, "inbox");
    if (owner?.exclusive)
      this.input.settings.associateQuestion(
        scope,
        request.threadId,
        request.id,
        turnId,
        owner.callbackId,
        grant.revision,
      );
  }

  private inbox(scope: RequestScope, grant: WorkerGrant) {
    if (!enabled(grant, "inbox")) return [];
    const links = this.input.settings.questionGrants(scope, grant.worker.id, grant.callerId, grant.revision);
    if (!links.length) return [];
    return this.input.questions.list(scope, grant.worker.id).requests.filter((request) => {
      const link = links.find((item) => item.id === request.id);
      if (!link || !safeInbox(request)) return false;
      if (link.completed) return true;
      const owner = this.owner(scope, grant, link.turnId, "inbox");
      return owner?.exclusive && owner.callbackId === link.callbackId;
    });
  }

  async acquireRequestWorker(scope: RequestScope, workerId: string) {
    if (
      this.input.interactions.hasActiveBindingForThread(scope, workerId) ||
      !this.input.actors.observeInputRuntime(scope, workerId)?.blockingInteractionIds.length ||
      !this.input.settings.workerGrant(scope, workerId)
    )
      return;
    const lease = await this.input.runtimes.acquire(scope, workerId);
    return () => lease.release();
  }

  async requests(input: ThreadRequestsInput, context: TrustedToolInvocationContext) {
    const initial = this.grant(context, input.threadId);
    const release = await this.acquireRequestWorker(initial.scope, input.threadId);
    try {
      const { grant, scope } = this.grant(context, input.threadId);
      const requests: DelegatedRequest[] = [];
      let hasMore = false;
      const append = (item: DelegatedRequest) => {
        if (
          requests.length >= MAX_DELEGATED_REQUESTS ||
          Buffer.byteLength(JSON.stringify({ requests: [...requests, item], hasMore: false })) >
            MAX_DELEGATED_REQUEST_OUTPUT_BYTES
        ) {
          hasMore = true;
        } else requests.push(item);
      };
      for (const candidate of this.input.interactions.listForDelegation(scope, input.threadId)) {
        const current = this.inspect(scope, grant, candidate);
        if (!current || (input.noticeId && input.noticeId !== current.notice.noticeId)) continue;
        const { notice, interaction, delegation } = current;
        if (!notice.actionable || notice.kind === "human_only") {
          append({ kind: "human_only", blocking: true });
          continue;
        }
        const handle = this.handle(scope, grant, notice.kind, interaction.id, notice.noticeId);
        if (delegation.kind === "command") {
          append({
            kind: "approval",
            blocking: true,
            handle,
            command: delegation.command,
            ...(delegation.blockedPath ? { blockedPath: delegation.blockedPath } : {}),
            ...(delegation.cwd ? { cwd: delegation.cwd } : {}),
          });
        } else if (interaction.kind === "questionnaire") {
          const option = (o: { id: string; label: { text: string }; description?: { text: string } }) => ({
            id: o.id,
            label: o.label.text,
            ...(o.description ? { description: o.description.text } : {}),
          });
          append({
            kind: "questionnaire",
            blocking: true,
            handle,
            questions: interaction.questions.map((q) => ({
              id: q.id,
              header: q.header.text,
              prompt: q.prompt.text,
              input:
                q.input.kind === "text"
                  ? { kind: "text" as const }
                  : {
                      kind: "single_choice" as const,
                      options: q.input.options.map(option),
                      allowNote: q.input.allowNote,
                      ...(q.input.other ? { other: option(q.input.other) } : {}),
                    },
            })),
          });
        }
      }
      if (!input.noticeId)
        for (const request of this.inbox(scope, grant)) {
          append({
            kind: "inbox",
            blocking: false,
            handle: this.handle(scope, grant, "inbox", request.id, String(request.revision)),
            revision: request.revision,
            questions: request.questions,
          });
        }
      return { requests, hasMore };
    } finally {
      release?.();
    }
  }

  async decide(input: ThreadApprovalInput, context: TrustedToolInvocationContext) {
    return this.respond(input, context);
  }

  async answer(input: ThreadAnswerInput, context: TrustedToolInvocationContext) {
    return this.respond(input, context);
  }

  private async respond(
    input: ThreadApprovalInput | ThreadAnswerInput,
    context: TrustedToolInvocationContext,
  ): Promise<ThreadResponseResult> {
    const kind = "decision" in input ? "approval" : input.response.kind;
    const { scope, grant } = this.grant(context, input.threadId, kind);
    const { id, version } = this.readHandle(scope, grant, kind, input.handle);
    const recheck = () => {
      const fresh = this.grant(context, input.threadId, kind).grant;
      if (grant.revision !== fresh.revision) return stale();
      return fresh;
    };
    const response = "response" in input ? input.response : undefined;
    if (response?.kind === "inbox") {
      const { answers, revision } = response;
      if (String(revision) !== version) return stale();
      if (!answers.every((a) => safeDelegationText(a.answer))) return filtered();
      const result = await this.input.questions.respondForAgent(
        scope,
        input.threadId,
        id,
        { revision, answers },
        grant.callerId,
        () => {
          if (!this.inbox(scope, recheck()).some((q) => q.id === id && q.revision === revision)) return stale();
        },
        input.mutationId,
      );
      return {
        status: "admitted",
        deliveryOperationId: result.deliveryOperationId,
        deliveryState: result.deliveryState,
      };
    }
    if (
      response &&
      !response.answers.every((a) =>
        safeDelegationText(a.answer.kind === "text" ? a.answer.value : (a.answer.note ?? "")),
      )
    )
      return filtered();
    if ("reason" in input && !safeDelegationText(input.reason)) return filtered();
    const result = await this.input.mutations.respondForAgent(
      scope,
      input.threadId,
      {
        operationId: input.mutationId,
        interactionId: id,
        responderThreadId: grant.callerId,
        grantRevision: grant.revision,
        ...("decision" in input
          ? { reason: input.reason, response: { kind: "decision" as const, decision: input.decision } }
          : { response: { kind: "questionnaire" as const, answers: response!.answers } }),
      },
      (candidate) => {
        const current = this.inspect(scope, recheck(), candidate);
        if (
          !current?.notice.actionable ||
          current.notice.kind !== kind ||
          current.notice.noticeId !== version ||
          current.interaction.id !== id
        )
          return stale();
      },
    );
    return { status: result.status };
  }
}
