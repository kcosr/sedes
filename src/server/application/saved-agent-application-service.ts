import { assertToolPolicyWithinCaller } from "../agent-tools/application/assert-tool-policy-within-caller.js";
import { CanonicalAgentToolRequestError } from "../agent-tools/invocation/canonical-agent-tool-request-error.js";
import type { PrincipalAgentToolClientRepository } from "../db/repositories/principal-agent-tool-client-repository.js";
import type { ToolPolicyService } from "../tool-policies/tool-policy-service.js";
import type { ResolvedToolPolicy, ToolPolicySelection, ToolPolicyResolutionIssue } from "../../shared/protocol/tool-policies.js";
import type { AgentToolPresentation } from "../../shared/protocol/conversation.js";
import type { AutomationThreadCopyIdentity } from "../db/repositories/conversation-binding-repository.js";
import { AutomationDeferredError } from "../domain/automation-deferred.js";
import type { EnvironmentVariablesService } from "../environment-variables/environment-variables-service.js";
import type {
  CreateThreadFromSettingsRequest,
  CreateThreadRequest,
  CreateThreadResult,
} from "../../shared/protocol/api.js";
import {
  agentToolBootstrapDescriptorSchema,
  resolveSavedAgentResultSchema,
  savedAgentOptionsResultSchema,
  type AgentToolBootstrapDescriptor,
  type CreateSavedAgentRequest,
  type NormalizedAgentConfigurationOverrides,
  type ResolveSavedAgentRequest,
  type ResolveSavedAgentResult,
  type ResolvedAgentToolBootstrapPolicy,
  type SavedAgent,
  type SavedAgentOptionsRequest,
  type SavedAgentOptionsResult,
  type SavedAgentResolutionCandidate,
  type SavedAgentTargetDescriptor,
  type UpdateSavedAgentRequest,
} from "../../shared/protocol/saved-agents.js";
import type { AgentBackendRegistry } from "../backends/registry.js";
import type { SavedAgentBackendAdapterRegistry } from "../backends/saved-agent-adapter-registry.js";
import type {
  CanonicalSavedAgentBackendOverrides,
  PreparedSavedAgentBackendContext,
  ResolvedSavedAgentBackendConfiguration,
  SavedAgentBackendAdapter,
  SavedAgentBackendContextInput,
} from "../backends/saved-agent-adapter.js";
import type { ExecutionTargetReader } from "./execution-target-reader.js";
import type { DatabaseConversationTargetStore } from "../conversations/database-conversation-adapters.js";
import type { ConversationLifecycleService } from "../conversations/conversation-lifecycle-service.js";
import { boundDisplayText } from "../conversations/payload-policy.js";
import type { ThreadAgentToolCatalogReader } from "../conversations/database-thread-application-readers.js";
import type {
  BackendConfigurationRepository,
  BackendInstanceRecord,
  ConnectionProfileRecord,
} from "../db/repositories/backend-configuration-repository.js";
import type {
  ThreadAgentToolEligibilityPolicy,
  ThreadAgentToolPolicyRecord,
  ThreadAgentToolPolicyRepository,
} from "../db/repositories/thread-agent-tool-policy-repository.js";
import { ThreadGroupRepository } from "../db/repositories/thread-group-repository.js";
import type { InventoryRepository } from "../db/repositories/inventory-repository.js";
import type { SavedAgentRepository } from "../db/repositories/saved-agent-repository.js";
import type { SavedAgentService } from "../domain/saved-agent-service.js";
import { DomainError } from "../domain/errors.js";
import type { RequestScope } from "../identity/identity-provider.js";
import {
  requireAdmittedResource,
  type TrustedEnvironmentAuthorityGrant,
} from "../agent-tools/environment/environment-authority.js";
import type { ToolInitiator } from "../agent-tools/contracts/tool-initiator.js";
import type { ExecutionWorkspaceSelection } from "../../shared/protocol/conversation.js";
import type { ConversationCreationTransaction } from "../backends/saved-agent-adapter.js";
import type { ResolvedLifecycleTarget } from "../conversations/conversation-lifecycle-service.js";

type ToolResolutionInput = {
  readonly agentSelection?: ToolPolicySelection;
  readonly threadSelection?: ToolPolicySelection;
  readonly presentation?: AgentToolPresentation;
  readonly snapshot?: ResolvedAgentToolBootstrapPolicy;
};

type Candidate = {
  readonly target: SavedAgentTargetDescriptor;
  readonly adapter: SavedAgentBackendAdapter;
  readonly connectionProfileId: string;
  readonly backendInstanceId: string;
  readonly executionEnvironmentId: string;
};

type ResolvedCandidate = Candidate & {
  readonly preview: SavedAgentResolutionCandidate;
  readonly backendConfiguration: ResolvedSavedAgentBackendConfiguration;
  readonly toolPolicy: ResolvedAgentToolBootstrapPolicy;
  readonly toolResolution: ToolResolutionInput;
  readonly resolvedToolPolicy: ResolvedToolPolicy;
  readonly profileRevision: number;
  readonly profileFingerprint: string;
  readonly backendRevision: number;
  readonly backendFingerprint: string;
  readonly workspaceRevision: number;
  readonly workspaceAuthorityRevision: number;
};

type PreparedCandidate = Candidate & {
  readonly profile: ConnectionProfileRecord;
  readonly backend: BackendInstanceRecord;
  readonly context: SavedAgentBackendContextInput;
  readonly canonical: CanonicalSavedAgentBackendOverrides;
  readonly prepared: PreparedSavedAgentBackendContext;
  readonly preview: SavedAgentResolutionCandidate;
  readonly workspaceRevision: number;
  readonly workspaceAuthorityRevision: number;
  readonly toolResolution: ToolResolutionInput;
  readonly resolvedToolPolicy: ResolvedToolPolicy | null;
};

export type SavedAgentCreationCallerContext =
  | { readonly kind: "http_ui" }
  | {
      readonly kind: "agent_tool";
      readonly initiator: ToolInitiator;
      readonly mutationId: string;
      readonly environmentAuthority: TrustedEnvironmentAuthorityGrant;
    };

/**
 * Server-derived template fields plus the exact durable fences that were used
 * while resolving them. The labels are presentation snapshots only; ids remain
 * the authority for every later validation and thread creation.
 */
export interface PreparedThreadTemplateSelection {
  readonly workspaceId: string;
  readonly targetId: string;
  readonly executionWorkspace: ExecutionWorkspaceSelection;
  readonly agentId: string;
  readonly capturedAgentName: string;
  readonly capturedWorkspaceName: string;
  readonly capturedTargetName: string;
  readonly assertDurableFences: () => void;
}

export interface ThreadExecutionWorkspaceAllocator {
  assertAvailable(input: {
    readonly backendInstanceId: string;
    readonly executionEnvironmentId: string;
    readonly networkProfile: "isolated" | "execution_host";
  }): void;
  selection(
    scope: RequestScope,
    applicationThreadId: string,
  ): ExecutionWorkspaceSelection;
  reserve(
    scope: RequestScope,
    input: {
      readonly applicationThreadId: string;
      readonly executionEnvironmentId: string;
      readonly sourceWorkspaceId: string;
    readonly sourceCanonicalPath: string;
    readonly workspaceAccess: "writable_clone" | "read_only";
    readonly networkProfile: "isolated" | "execution_host";
    },
  ): unknown;
}

export const directThreadExecutionWorkspaceAllocator: ThreadExecutionWorkspaceAllocator =
  Object.freeze({
    assertAvailable: () => {
      throw new DomainError(
        "runtime_unavailable",
        "Isolated workspace execution is unavailable.",
        true,
      );
    },
    selection: () => ({ kind: "direct" as const }),
    reserve: () => {
      throw new DomainError(
        "runtime_unavailable",
        "Isolated workspace execution is unavailable.",
        true,
      );
    },
  });

function compareCodePoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function toolPolicySnapshot(
  policy: NonNullable<AgentToolBootstrapDescriptor["resolvedPolicy"]>,
): ResolvedAgentToolBootstrapPolicy {
  return {
    enabled: policy.enabled,
    enabledToolIds: [...policy.enabledToolIds],
    presentation: policy.presentation,
    resourceScope: policy.resourceScope,
  };
}

function sameToolPolicy(
  left: ThreadAgentToolPolicyRecord,
  right: ThreadAgentToolPolicyRecord,
): boolean {
  return (
    left.revision === right.revision &&
    left.enabled === right.enabled &&
    left.presentation.surface === right.presentation.surface &&
    left.presentation.mode === right.presentation.mode &&
    left.resourceScope.allowOtherEnvironments === right.resourceScope.allowOtherEnvironments &&
    left.resourceScope.allowOtherProjects === right.resourceScope.allowOtherProjects &&
    left.enabledToolIds.length === right.enabledToolIds.length &&
    left.enabledToolIds.every(
      (toolId, index) => toolId === right.enabledToolIds[index],
    )
  );
}

export class SavedAgentApplicationService {
  constructor(
    readonly input: {
      readonly environmentVariables?: EnvironmentVariablesService;
      readonly policySets: ToolPolicyService;
      readonly principalToolClients: Pick<PrincipalAgentToolClientRepository, "get">;
      readonly agents: SavedAgentService;
      readonly repository: SavedAgentRepository;
      readonly adapters: SavedAgentBackendAdapterRegistry;
      readonly configuration: BackendConfigurationRepository;
      readonly inventory: InventoryRepository;
      readonly targets: DatabaseConversationTargetStore;
      readonly targetHealth: ExecutionTargetReader;
      readonly registry: AgentBackendRegistry;
      readonly lifecycle: ConversationLifecycleService;
      readonly toolPolicies: ThreadAgentToolPolicyRepository;
      readonly toolEligibility: ThreadAgentToolEligibilityPolicy;
      readonly toolCatalog: ThreadAgentToolCatalogReader;
      readonly executionWorkspaces: ThreadExecutionWorkspaceAllocator;
      readonly publications: {
        handoffThreadChange(scope: RequestScope, threadId: string): void;
      };
      readonly now?: () => number;
    },
  ) {
    if (
      input.repository.database !== input.toolPolicies.database ||
      input.repository.database !== input.policySets.repository.database ||
      input.repository.database !== input.configuration.database ||
      input.repository.database !== input.inventory.database
    ) {
      throw new Error("saved_agent_application_database_mismatch");
    }
  }

  list(
    scope: RequestScope,
    input: Parameters<SavedAgentService["list"]>[1] & {
      readonly targetId?: string;
    } = {},
  ) {
    const { targetId, ...filters } = input;
    if (!targetId) return this.input.agents.list(scope, filters);
    const profile = this.input.configuration.getProfile(scope, targetId);
    const adapter = this.input.adapters.requireByBackendInstanceId(
      profile.backendInstanceId,
    );
    return this.input.agents.list(scope, {
      ...filters,
      backendTypeId: adapter.typeId,
    });
  }

  get(scope: RequestScope, agentId: string): SavedAgent {
    return this.input.agents.get(scope, agentId);
  }

  async createAgent(
    scope: RequestScope,
    request: CreateSavedAgentRequest,
    signal?: AbortSignal,
  ): Promise<SavedAgent> {
    return this.#createAgent(scope, request, signal);
  }

  async createAgentForAgentTool(
    scope: RequestScope,
    request: CreateSavedAgentRequest,
    signal: AbortSignal | undefined,
    environmentAuthority: TrustedEnvironmentAuthorityGrant,
  ): Promise<SavedAgent> {
    this.#requireAgentDestination(
      scope,
      request.authoringContext.workspaceId,
      environmentAuthority,
    );
    return this.#createAgent(scope, request, signal, environmentAuthority);
  }

  async #createAgent(
    scope: RequestScope,
    request: CreateSavedAgentRequest,
    signal?: AbortSignal,
    authority?: TrustedEnvironmentAuthorityGrant,
  ): Promise<SavedAgent> {
    const resolved = await this.#resolveTarget(
      scope,
      request.authoringContext.workspaceId,
      request.authoringContext.targetId,
      request.backendOverrides,
      { agentSelection: request.toolPolicySelection, presentation: request.toolPresentation },
      signal,
    );
    if (authority) this.#assertToolPolicyWithinCaller(scope, authority, resolved.toolPolicy);
    this.#assertCandidateFences(scope, request.authoringContext.workspaceId, resolved);
    return this.input.agents.create(scope, {
      name: request.name,
      ...(request.description === undefined
        ? {}
        : { description: request.description }),
      backendTypeId: resolved.adapter.typeId,
      environmentVariables: request.environmentVariables,
      backendOverrides: resolved.preview.configuration.canonicalOverrides,
      toolPolicySelection: request.toolPolicySelection,
      toolPresentation: request.toolPresentation,
    });
  }

  async updateAgent(
    scope: RequestScope,
    agentId: string,
    request: UpdateSavedAgentRequest,
    signal?: AbortSignal,
  ): Promise<SavedAgent> {
    return this.#updateAgent(scope, agentId, request, signal);
  }

  async updateAgentForAgentTool(
    scope: RequestScope,
    agentId: string,
    request: UpdateSavedAgentRequest,
    signal: AbortSignal | undefined,
    environmentAuthority: TrustedEnvironmentAuthorityGrant,
  ): Promise<SavedAgent> {
    if (request.authoringContext) {
      this.#requireAgentDestination(
        scope,
        request.authoringContext.workspaceId,
        environmentAuthority,
      );
    }
    return this.#updateAgent(scope, agentId, request, signal, environmentAuthority);
  }

  async #updateAgent(
    scope: RequestScope,
    agentId: string,
    request: UpdateSavedAgentRequest,
    signal?: AbortSignal,
    authority?: TrustedEnvironmentAuthorityGrant,
  ): Promise<SavedAgent> {
    const current = this.input.agents.get(scope, agentId);
    if (request.toolPolicySelection) this.input.policySets.assertSelection(scope, request.toolPolicySelection);
    if (authority && request.toolPolicySelection && !request.authoringContext) {
      const selection = request.toolPolicySelection;
      if (selection.kind === "inherit") throw new DomainError("invalid_transition", "An agent must select an explicit permitted tool policy or a target before restoring inheritance.");
      const policy = selection.kind === "disabled" ? {enabled:false,enabledToolIds:[],resourceScope:{allowOtherEnvironments:false,allowOtherProjects:false}} : {enabled:true,...this.input.policySets.get(scope,selection.policySetId)};
      this.#assertToolPolicyWithinCaller(scope, authority, policy);
    }
    if (request.authoringContext) {
      const resolved = await this.#resolveTarget(
        scope,
        request.authoringContext.workspaceId,
        request.authoringContext.targetId,
        request.backendOverrides ?? current.backendOverrides,
        { agentSelection: request.toolPolicySelection ?? current.toolPolicySelection,
          presentation: request.toolPresentation === null ? undefined : request.toolPresentation ?? current.toolPresentation },
        signal,
      );
      if (authority) this.#assertToolPolicyWithinCaller(scope, authority, resolved.toolPolicy);
      this.#assertCandidateFences(scope, request.authoringContext.workspaceId, resolved);
      if (resolved.adapter.typeId !== current.backendTypeId) {
        throw new DomainError(
          "conflict",
          "The authoring target uses a different Saved Agent backend type.",
        );
      }
    }
    return this.input.agents.update(scope, agentId, {
      expectedRevision: request.expectedRevision,
      environmentVariables: request.environmentVariables,
      ...(request.name === undefined ? {} : { name: request.name }),
      ...(request.description === undefined
        ? {}
        : { description: request.description }),
      ...(request.backendOverrides === undefined
        ? {}
        : { backendOverrides: request.backendOverrides }),
      toolPolicySelection: request.toolPolicySelection,
      toolPresentation: request.toolPresentation,
    });
  }

  deleteAgent(scope: RequestScope, agentId: string, expectedRevision: number) {
    return this.input.agents.delete(scope, agentId, expectedRevision);
  }

  async options(
    scope: RequestScope,
    request: SavedAgentOptionsRequest,
    signal?: AbortSignal,
  ): Promise<SavedAgentOptionsResult> {
    return this.#options(scope, request, signal);
  }

  async optionsForAgentTool(
    scope: RequestScope,
    request: SavedAgentOptionsRequest,
    signal: AbortSignal | undefined,
    environmentAuthority: TrustedEnvironmentAuthorityGrant,
  ): Promise<SavedAgentOptionsResult> {
    this.#requireAgentDestination(
      scope,
      request.workspaceId,
      environmentAuthority,
    );
    return this.#options(scope, request, signal);
  }

  async #options(
    scope: RequestScope,
    request: SavedAgentOptionsRequest,
    signal?: AbortSignal,
  ): Promise<SavedAgentOptionsResult> {
    if (!request.targetId) {
      const candidates = await this.#candidates(
        scope,
        request.workspaceId,
        undefined,
        signal,
      );
      return savedAgentOptionsResultSchema.parse({
        kind: "targets",
        targets: candidates.map(({ target }) => target),
      });
    }
    const preview = await this.#previewTarget(
      scope,
      request.workspaceId,
      request.targetId,
      request.overrides ?? [],
      { agentSelection: request.toolPolicySelection, presentation: request.toolPresentation },
      signal,
    );
    return savedAgentOptionsResultSchema.parse({
      kind: "configuration",
      ...preview,
    });
  }

  async resolveAgent(
    scope: RequestScope,
    agentId: string,
    request: ResolveSavedAgentRequest,
    signal?: AbortSignal,
  ): Promise<ResolveSavedAgentResult> {
    const agent = this.input.agents.get(scope, agentId);
    const candidates = await this.#candidates(
      scope,
      request.workspaceId,
      agent.backendTypeId,
      signal,
      false,
    );
    const selected = request.targetId
      ? candidates.filter(
          ({ connectionProfileId }) => connectionProfileId === request.targetId,
        )
      : candidates;
    if (request.targetId && selected.length === 0) {
      throw new DomainError(
        "not_found",
        "The selected Saved Agent target was not found in this workspace.",
      );
    }
    const results = await Promise.all(
      selected.map(async (candidate) => {
        try {
          return {
            status: "resolved" as const,
            value: await this.#previewResolvedCandidate(
              scope,
              request.workspaceId,
              candidate,
              agent.backendOverrides,
              { agentSelection: agent.toolPolicySelection, threadSelection: request.toolPolicySelection,
                presentation: request.toolPresentation ?? agent.toolPresentation },
              signal,
            ),
          };
        } catch (error) {
          signal?.throwIfAborted();
          return {
            status: "failed" as const,
            target: candidate.target,
            reason: this.#failureReason(error),
          };
        }
      }),
    );
    return resolveSavedAgentResultSchema.parse({
      candidates: results.flatMap((result) =>
        result.status === "resolved" ? [result.value.preview] : [],
      ),
      failures: results.flatMap((result) =>
        result.status === "failed"
          ? [{ target: result.target, reason: boundDisplayText(result.reason) }]
          : [],
      ),
    });
  }

  async prepareThreadTemplateSelection(
    scope: RequestScope,
    input: {
      readonly workspaceId: string;
      readonly targetId: string;
      readonly executionWorkspace: ExecutionWorkspaceSelection;
      readonly agentId: string;
      readonly toolPolicySelection?: ToolPolicySelection;
      readonly toolPresentation?: AgentToolPresentation;
    },
    signal?: AbortSignal,
  ): Promise<PreparedThreadTemplateSelection> {
    const agent = this.input.agents.get(scope, input.agentId);
    const resolved = await this.#resolveTarget(
      scope,
      input.workspaceId,
      input.targetId,
      agent.backendOverrides,
      { agentSelection: agent.toolPolicySelection, threadSelection: input.toolPolicySelection,
        presentation: input.toolPresentation ?? agent.toolPresentation },
      signal,
    );
    if (resolved.adapter.typeId !== agent.backendTypeId) {
      throw new DomainError(
        "conflict",
        "The template target uses a different Saved Agent backend type.",
      );
    }
    signal?.throwIfAborted();
    this.#executionWorkspaceInitialization(
      scope,
      input.workspaceId,
      input.targetId,
      input.executionWorkspace,
    );
    const workspace = this.input.inventory.getWorkspace(
      scope,
      input.workspaceId,
    );
    const agentRevision = agent.revision;
    return {
      workspaceId: input.workspaceId,
      targetId: resolved.connectionProfileId,
      executionWorkspace: input.executionWorkspace,
      agentId: agent.id,
      capturedAgentName: agent.name,
      capturedWorkspaceName: workspace.displayName,
      capturedTargetName: resolved.target.label.text,
      assertDurableFences: () => {
        this.#assertCandidateFences(scope, input.workspaceId, resolved);
        this.input.repository.assertRevision(scope, agent.id, agentRevision);
        this.#executionWorkspaceInitialization(
          scope,
          input.workspaceId,
          input.targetId,
          input.executionWorkspace,
        );
      },
    };
  }

  async createThread(
    scope: RequestScope,
    request: CreateThreadRequest & { readonly groupWithCaller?: boolean },
    caller: SavedAgentCreationCallerContext,
    signal?: AbortSignal,
  ): Promise<CreateThreadResult> {
    if (caller.kind === "agent_tool" && caller.initiator.kind === "principal_client") {
      if (request.groupWithCaller) {
        throw new CanonicalAgentToolRequestError(
          "invalid_input",
          "Setting groupWithCaller to true requires a calling thread. Omit it when using a Tool client.",
        );
      }
      const authority = caller.environmentAuthority;
      if (authority.callerKind !== "principal_client" ||
        authority.defaults.kind !== "principal_client" ||
        authority.policyIdentity.ownerKind !== "principal_client" ||
        authority.policyIdentity.ownerId !== caller.initiator.clientId) {
        throw new DomainError("conflict", "The trusted tool client context does not match its credential.");
      }
    }
    if (caller.kind === "agent_tool" && caller.initiator.kind === "thread_agent") {
      const source = this.input.inventory.getThread(
        scope,
        caller.initiator.sourceThreadId,
      ).thread;
      const sourceWorkspace = this.input.inventory.getWorkspace(
        scope,
        caller.initiator.sourceWorkspaceId,
      );
      if (
        source.workspaceId !== caller.initiator.sourceWorkspaceId ||
        caller.environmentAuthority.callerKind !== "thread_agent" ||
        caller.environmentAuthority.defaults.kind !== "thread_agent" ||
        caller.environmentAuthority.defaults.threadId !== caller.initiator.sourceThreadId ||
        caller.environmentAuthority.defaults.workspaceId !== caller.initiator.sourceWorkspaceId ||
        sourceWorkspace.projectId !== caller.environmentAuthority.defaults.projectId ||
        sourceWorkspace.environmentId !== caller.environmentAuthority.defaults.environmentId
      ) {
        throw new DomainError(
          "conflict",
          "The trusted agent caller context does not match its source thread.",
        );
      }
      this.#requireAgentDestination(
        scope,
        request.workspaceId,
        caller.environmentAuthority,
      );
    }
    if (request.configuration.kind === "custom" && request.configuration.backendOverrides === undefined) {
      this.#assertSimpleTargetDestination(scope, request, caller);
      if (this.input.targetHealth.requireAgentSelectable) {
        await this.input.targetHealth.requireAgentSelectable(scope, request.configuration.targetId, signal);
      } else {
        await this.input.targetHealth.requireSelectable(scope, request.configuration.targetId);
      }
      signal?.throwIfAborted();
      this.#assertSimpleTargetDestination(scope, request, caller);
      const profile = this.input.configuration.getProfile(scope, request.configuration.targetId);
      const backend = this.input.configuration.getBackend(scope, profile.backendInstanceId);
      const environment = this.input.inventory.getEnvironment(scope, profile.executionEnvironmentId);
      const selection = {target: {backendId: backend.id, executionEnvironmentId: profile.executionEnvironmentId}, threadSelection: request.toolPolicySelection};
      const resolved = this.input.policySets.resolvePolicy(scope, selection);
      const policy = toolPolicySnapshot(this.#toolDescriptor(backend.kind, environment.kind, resolved, null, request.toolPresentation).resolvedPolicy!);
      const assertPolicy = () => {
        this.#assertSimpleTargetDestination(scope, request, caller);
        const current = this.input.policySets.resolvePolicy(scope, selection);
        if (JSON.stringify(current) !== JSON.stringify(resolved)) {
          throw new DomainError("conflict", "The selected tool policy changed while the thread was created.");
        }
        const currentProfile = this.input.configuration.getProfile(scope, profile.id);
        const currentBackend = this.input.configuration.getBackend(scope, backend.id);
        if (currentProfile.enabled !== 1 || currentBackend.enabled !== 1 ||
          currentProfile.configurationRevision !== profile.configurationRevision ||
          currentProfile.configurationFingerprint !== profile.configurationFingerprint ||
          currentBackend.configurationRevision !== backend.configurationRevision ||
          currentBackend.configurationFingerprint !== backend.configurationFingerprint) {
          throw new DomainError("conflict", "The selected target changed while the thread was created.");
        }
        if (caller.kind === "agent_tool") this.#assertToolPolicyWithinCaller(scope, caller.environmentAuthority, policy);
      };
      assertPolicy();
      const workspaceInitialization = this.#executionWorkspaceInitialization(scope, request.workspaceId, profile.id, request.executionWorkspace);
      const created = await this.input.lifecycle.createServerDraft(scope, {
        workspaceId: request.workspaceId,
        connectionProfileId: profile.id,
        title: request.title,
        environmentVariables: this.input.environmentVariables?.prepare(scope, profile.id, {overrides: request.environmentVariables, expectedRevision: request.environmentVariablesRevision}),
        ...(caller.kind === "agent_tool" ? {toolCreationOrigin: {initiator: caller.initiator, mutationId: caller.mutationId}} : {}),
        ...workspaceInitialization,
        initializeApplicationThread: ({transaction, applicationThreadId, target, now}) => {
          transaction.assertActive();
          assertPolicy();
          if (target.connection.backendInstanceId !== backend.id || target.connection.executionEnvironmentId !== profile.executionEnvironmentId) {
            throw new DomainError("conflict", "The resolved target changed while the thread was created.");
          }
          workspaceInitialization.initializeApplicationThread?.({transaction, applicationThreadId, target, now});
          this.input.toolPolicies.initialize(scope, applicationThreadId, {...policy, policySet: resolved.policySet ?? null, now});
          this.#initializeCallerGroup(scope, caller, request.groupWithCaller, transaction, applicationThreadId, now);
        },
      }, signal);
      this.input.publications.handoffThreadChange(scope, created.applicationThreadId);
      return {threadId: created.applicationThreadId, workspaceId: request.workspaceId, targetId: profile.id};
    }
    let agentRevision:
      { readonly id: string; readonly revision: number; readonly name: string }
      | undefined;
    let resolved: ResolvedCandidate;
    if (request.configuration.kind === "saved_agent") {
      const agent = this.input.agents.get(scope, request.configuration.agentId);
      agentRevision = {
        id: agent.id,
        revision: agent.revision,
        name: agent.name,
      };
      const candidates = await this.#candidates(
        scope,
        request.workspaceId,
        agent.backendTypeId,
        signal,
        false,
      );
      const selected = request.configuration.targetId
        ? candidates.filter(
            ({ connectionProfileId }) =>
              connectionProfileId === request.configuration.targetId,
          )
        : candidates;
      if (request.configuration.targetId && selected.length === 0) {
        throw new DomainError(
          "not_found",
          "The selected Saved Agent target was not found in this workspace.",
        );
      }
      if (request.configuration.targetId) {
        resolved = await this.#materialize(
          scope,
          request.workspaceId,
          selected[0]!,
          agent.backendOverrides,
          { agentSelection: agent.toolPolicySelection, threadSelection: request.toolPolicySelection,
            presentation: request.toolPresentation ?? agent.toolPresentation },
          signal,
        );
      } else {
        const compatible = (
          await Promise.all(
            selected.map(async (candidate) => {
              try {
                return await this.#materialize(
                  scope,
                  request.workspaceId,
                  candidate,
                  agent.backendOverrides,
                  { agentSelection: agent.toolPolicySelection, threadSelection: request.toolPolicySelection,
                presentation: request.toolPresentation ?? agent.toolPresentation },
                  signal,
                );
              } catch {
                signal?.throwIfAborted();
                return undefined;
              }
            }),
          )
        ).filter(
          (candidate): candidate is ResolvedCandidate =>
            candidate !== undefined,
        );
        if (compatible.length === 0) {
          throw new DomainError(
            "runtime_unavailable",
            "No compatible Saved Agent target is available in this workspace.",
            true,
          );
        }
        if (compatible.length > 1) {
          const choices = compatible
            .slice(0, 2)
            .map(
              ({ target, connectionProfileId }) =>
                `${Array.from(target.label.text).slice(0, 24).join("")} (${connectionProfileId})`,
            );
          throw new DomainError(
            "conflict",
            `Multiple compatible targets are available: ${choices.join(", ")}${
              compatible.length > choices.length ? ", …" : ""
            }. Use Saved Agent resolution and select one target explicitly.`,
          );
        }
        resolved = compatible[0]!;
      }
    } else {
      resolved = await this.#resolveTarget(
        scope,
        request.workspaceId,
        request.configuration.targetId,
        request.configuration.backendOverrides ?? [],
        { threadSelection: request.toolPolicySelection, presentation: request.toolPresentation },
        signal,
      );
    }
    signal?.throwIfAborted();
    if (caller.kind === "agent_tool") {
      this.#requireAgentDestination(
        scope,
        request.workspaceId,
        caller.environmentAuthority,
      );
      this.#assertToolPolicyWithinCaller(scope, caller.environmentAuthority, resolved.toolPolicy);
    }
    const created = await this.input.lifecycle.createServerDraft(
      scope,
      {
        workspaceId: request.workspaceId,
        connectionProfileId: resolved.connectionProfileId,
        title: request.title,
        environmentVariables: this.input.environmentVariables?.prepare(scope, resolved.connectionProfileId, { overrides: request.environmentVariables, expectedRevision: request.environmentVariablesRevision, ...(agentRevision ? { agentId: agentRevision.id } : {}) }),
        ...(agentRevision
          ? {
              savedAgentOrigin: {
                agentId: agentRevision.id,
                agentRevision: agentRevision.revision,
                agentName: agentRevision.name,
              },
            }
          : {}),
        ...(caller.kind === "agent_tool"
          ? {
              toolCreationOrigin: {
                initiator: caller.initiator,
                mutationId: caller.mutationId,
              },
            }
          : {}),
        ...this.#executionWorkspaceInitialization(
          scope,
          request.workspaceId,
          resolved.connectionProfileId,
          request.executionWorkspace,
        ),
        bootstrap: {
          backendAdapter: resolved.adapter,
          backendConfiguration: resolved.backendConfiguration,
          assertDurableFences: (transaction) => {
            transaction.assertActive();
            if (caller.kind === "agent_tool") {
              this.#requireAgentDestination(
                scope,
                request.workspaceId,
                caller.environmentAuthority,
              );
              this.#assertToolPolicyWithinCaller(scope, caller.environmentAuthority, resolved.toolPolicy);
            }
            this.#assertCandidateFences(scope, request.workspaceId, resolved);
            if (agentRevision) {
              this.input.repository.assertRevision(
                scope,
                agentRevision.id,
                agentRevision.revision,
              );
            }
          },
          initializeAgentTools: ({ transaction, applicationThreadId, now }) => {
            transaction.assertActive();
            this.input.toolPolicies.initialize(
              scope,
              applicationThreadId,
              { ...resolved.toolPolicy, policySet: resolved.resolvedToolPolicy.policySet ?? null, now },
            );
            this.#initializeCallerGroup(scope, caller, request.groupWithCaller, transaction, applicationThreadId, now);
          },
        },
      },
      signal,
    );
    this.input.publications.handoffThreadChange(
      scope,
      created.applicationThreadId,
    );
    return {
      threadId: created.applicationThreadId,
      workspaceId: request.workspaceId,
      targetId: resolved.connectionProfileId,
    };
  }

  /** Called after the caller policy revision and destination are fenced, inside draft creation. */
  #initializeCallerGroup(
    scope: RequestScope,
    caller: SavedAgentCreationCallerContext,
    groupWithCaller: boolean | undefined,
    transaction: ConversationCreationTransaction,
    threadId: string,
    now: number,
  ): void {
    if (groupWithCaller === false || caller.kind !== "agent_tool" || caller.initiator.kind !== "thread_agent") return;
    const { sourceThreadId } = caller.initiator;
    const policy = this.input.toolPolicies.get(scope, sourceThreadId);
    const groups = new ThreadGroupRepository(transaction.database);
    const assignment = policy.enabled && policy.enabledToolIds.includes("thread.set_group")
      ? groups.getAssignment(scope, sourceThreadId)
      : undefined;
    if (!assignment || (!assignment.groupId && !policy.enabledToolIds.includes("thread_group.create"))) {
      if (groupWithCaller) {
        const missing = assignment ? "thread_group.create" : "thread.set_group";
        throw new CanonicalAgentToolRequestError(
          "permission_denied",
          `Grouping requires ${missing}. Set groupWithCaller to false to create a separate draft.`,
        );
      }
      return;
    }

    // The caller can move to another project during asynchronous target resolution.
    const source = this.input.inventory.getThread(scope, sourceThreadId).thread;
    const defaults = caller.environmentAuthority.defaults;
    if (defaults.kind !== "thread_agent" || source.workspaceId !== defaults.workspaceId ||
        source.environmentId !== defaults.environmentId || source.projectId !== defaults.projectId) {
      throw new DomainError("conflict", "The calling thread changed while the draft was created.");
    }
    const mutationId = caller.mutationId;
    if (assignment.groupId) {
      groups.assign(scope, threadId, { groupId: assignment.groupId, expectedRevision: 0, mutationId, now });
    } else {
      groups.createAndAssign(scope, sourceThreadId, {
        name: groups.availableName(scope, source.title),
        members: [
          { threadId: sourceThreadId, expectedRevision: assignment.revision },
          { threadId, expectedRevision: 0 },
        ],
        mutationId,
        now,
      });
    }
  }

  async createThreadFromSettings(
    scope: RequestScope,
    sourceApplicationThreadId: string,
    request: CreateThreadFromSettingsRequest,
    signal?: AbortSignal,
  ): Promise<CreateThreadResult> {
    return this.#copyThreadSettings(scope, sourceApplicationThreadId, request, signal);
  }

  async createAutomationForkFromDraft(
    scope: RequestScope,
    sourceApplicationThreadId: string,
    request: CreateThreadFromSettingsRequest,
    automation: AutomationThreadCopyIdentity & {
      readonly assertAdmission: () => void;
      readonly bindResult: (threadId: string, now: number) => void;
    },
  ): Promise<CreateThreadResult> {
    return this.#copyThreadSettings(scope, sourceApplicationThreadId, request, undefined, automation);
  }

  async #copyThreadSettings(
    scope: RequestScope,
    sourceApplicationThreadId: string,
    request: CreateThreadFromSettingsRequest,
    signal?: AbortSignal,
    automation?: AutomationThreadCopyIdentity & {
      readonly assertAdmission: () => void;
      readonly bindResult: (threadId: string, now: number) => void;
    },
  ): Promise<CreateThreadResult> {
    const receiptInput = {
      sourceApplicationThreadId,
      title: request.title,
      mutationId: request.mutationId,
      ...(automation ? { automation } : {}),
    };
    const replay = this.input.lifecycle.findThreadConfigurationCopy(
      scope,
      receiptInput,
    );
    if (replay) {
      this.input.publications.handoffThreadChange(
        scope,
        replay.applicationThreadId,
      );
      return {
        threadId: replay.applicationThreadId,
        workspaceId: replay.workspaceId,
        targetId: replay.targetId,
      };
    }

    const source = this.input.inventory.getThread(
      scope,
      sourceApplicationThreadId,
    );
    if (source.thread.availability !== "available") {
      throw new DomainError(
        "invalid_transition",
        "Only an available thread can supply settings for a new thread.",
      );
    }
    const candidates = await this.#candidates(
      scope,
      source.thread.workspaceId,
      undefined,
      signal,
      false,
    );
    const candidate = candidates.find(
      ({ connectionProfileId, backendInstanceId, executionEnvironmentId }) =>
        connectionProfileId === source.thread.connectionProfileId &&
        backendInstanceId === source.thread.backendInstanceId &&
        executionEnvironmentId === source.thread.environmentId,
    );
    if (!candidate) {
      throw new DomainError(
        "runtime_unavailable",
        "The source thread target is no longer available.",
        true,
      );
    }
    const profile = this.input.configuration.getProfile(
      scope,
      source.thread.connectionProfileId,
    );
    const connection = {
      ...profile,
      enabled: profile.enabled === 1,
    };
    const capturedBackend = candidate.adapter.captureThreadConfiguration({
      scope,
      applicationThreadId: sourceApplicationThreadId,
      connection,
    });
    if (
      capturedBackend.backendTypeId !== candidate.adapter.typeId ||
      capturedBackend.schemaVersion !== candidate.adapter.overrideSchemaVersion
    ) {
      throw new Error("thread_configuration_capture_result_invalid");
    }
    const capturedTools = this.input.toolPolicies.getDurable(
      scope,
      sourceApplicationThreadId,
    );
    const environment = this.input.inventory.getEnvironment(
      scope,
      source.thread.environmentId,
    );
    const presentationOptions = this.input.toolEligibility.presentationOptions(
      candidate.adapter.backendKind,
      environment.kind,
    );
    const toolSnapshot: ResolvedAgentToolBootstrapPolicy = {
      enabled: capturedTools.enabled,
      enabledToolIds: [...capturedTools.enabledToolIds],
      presentation: capturedTools.presentation,
      resourceScope: capturedTools.resourceScope,
    };
    const resolved = await this.#materialize(
      scope,
      source.thread.workspaceId,
      candidate,
      capturedBackend.overrides,
      { snapshot: toolSnapshot, presentation: capturedTools.presentation },
      signal,
    );
    signal?.throwIfAborted();
    const executionWorkspace = this.input.executionWorkspaces.selection(
      scope,
      sourceApplicationThreadId,
    );
    const workspaceInitialization = this.#executionWorkspaceInitialization(
      scope, source.thread.workspaceId, source.thread.connectionProfileId, executionWorkspace,
    );
    const created = await this.input.lifecycle.createServerDraft(
      scope,
      {
        workspaceId: source.thread.workspaceId,
        connectionProfileId: source.thread.connectionProfileId,
        title: request.title,
        environmentVariables: this.input.environmentVariables ? { snapshot: this.input.environmentVariables.get(scope, sourceApplicationThreadId), assertCurrent() {} } : undefined,
        configurationCopy: {
          sourceApplicationThreadId,
          mutationId: request.mutationId,
          ...(automation ? { automation } : {}),
        },
        initializeApplicationThread: (input) => {
          workspaceInitialization.initializeApplicationThread?.(input);
          if (!automation) {
            const { view } = this.input.inventory.getReplyViewPreference(scope, sourceApplicationThreadId);
            if (view !== "default") {
              this.input.inventory.setReplyViewPreference(scope, input.applicationThreadId, { view, expectedRevision: 0 });
            }
          }
          automation?.bindResult(input.applicationThreadId, input.now);
        },
        bootstrap: {
          backendAdapter: resolved.adapter,
          backendConfiguration: resolved.backendConfiguration,
          assertDurableFences: (transaction) => {
            transaction.assertActive();
            this.#assertCandidateFences(
              scope,
              source.thread.workspaceId,
              resolved,
            );
            const currentSource = this.input.inventory.getThread(
              scope,
              sourceApplicationThreadId,
            ).thread;
            if (automation) {
              automation.assertAdmission();
              if (currentSource.backingState !== "unbound") {
                throw new AutomationDeferredError("source_materializing", "The source draft changed before its copy was reserved.");
              }
            }
            if (
              currentSource.availability !== "available" ||
              currentSource.workspaceId !== source.thread.workspaceId ||
              currentSource.environmentId !== source.thread.environmentId ||
              currentSource.backendInstanceId !==
                source.thread.backendInstanceId ||
              currentSource.connectionProfileId !==
                source.thread.connectionProfileId
            ) {
              throw new DomainError(
                "conflict",
                "The source thread target changed while the new thread was created.",
              );
            }
            resolved.adapter.assertThreadConfigurationCapture({
              transaction,
              scope,
              applicationThreadId: sourceApplicationThreadId,
              connection,
              capture: capturedBackend,
            });
            const currentTools = this.input.toolPolicies.getDurable(
              scope,
              sourceApplicationThreadId,
            );
            if (
              !sameToolPolicy(currentTools, capturedTools) ||
              JSON.stringify(currentTools.policySet) !== JSON.stringify(capturedTools.policySet)
            ) {
              throw new DomainError(
                "conflict",
                "The source Sedes tool policy changed while the new thread was created.",
              );
            }
          },
          initializeAgentTools: ({ transaction, applicationThreadId, now }) => {
            transaction.assertActive();
            this.input.toolPolicies.initialize(scope, applicationThreadId, {
              ...resolved.toolPolicy,
              policySet: capturedTools.policySet,
              now,
            });
          },
        },
      },
      signal,
    );
    const completed = this.input.lifecycle.findThreadConfigurationCopy(
      scope,
      receiptInput,
    );
    if (
      !completed ||
      completed.applicationThreadId !== created.applicationThreadId
    ) {
      throw new Error("thread_configuration_copy_receipt_missing");
    }
    this.input.publications.handoffThreadChange(
      scope,
      completed.applicationThreadId,
    );
    return {
      threadId: completed.applicationThreadId,
      workspaceId: completed.workspaceId,
      targetId: completed.targetId,
    };
  }

  async #resolveTarget(
    scope: RequestScope,
    workspaceId: string,
    targetId: string,
    overrides: NormalizedAgentConfigurationOverrides,
    toolResolution: ToolResolutionInput,
    signal?: AbortSignal,
  ): Promise<ResolvedCandidate> {
    const candidates = await this.#candidates(
      scope,
      workspaceId,
      undefined,
      signal,
      false,
    );
    const candidate = candidates.find(
      ({ connectionProfileId }) => connectionProfileId === targetId,
    );
    if (!candidate) {
      throw new DomainError(
        "not_found",
        "The selected Saved Agent target was not found in this workspace.",
      );
    }
    return this.#materialize(
      scope,
      workspaceId,
      candidate,
      overrides,
      toolResolution,
      signal,
    );
  }

  async #previewTarget(
    scope: RequestScope,
    workspaceId: string,
    targetId: string,
    overrides: NormalizedAgentConfigurationOverrides,
    toolResolution: ToolResolutionInput,
    signal?: AbortSignal,
  ): Promise<SavedAgentResolutionCandidate> {
    const candidates = await this.#candidates(
      scope,
      workspaceId,
      undefined,
      signal,
      false,
    );
    const candidate = candidates.find(
      ({ connectionProfileId }) => connectionProfileId === targetId,
    );
    if (!candidate) {
      throw new DomainError(
        "not_found",
        "The selected Saved Agent target was not found in this workspace.",
      );
    }
    return (
      await this.#prepareCandidate(
        scope,
        workspaceId,
        candidate,
        overrides,
        toolResolution,
        signal,
        true,
      )
    ).preview;
  }

  async #candidates(
    scope: RequestScope,
    workspaceId: string,
    backendTypeId: SavedAgent["backendTypeId"] | undefined,
    signal?: AbortSignal,
    requireHealthy = true,
  ): Promise<Candidate[]> {
    signal?.throwIfAborted();
    const workspace = this.input.inventory.getWorkspace(scope, workspaceId);
    const candidates = this.input.configuration
      .listProfiles(scope)
      .flatMap((profile) => {
        const backend = this.input.configuration.getBackend(
          scope,
          profile.backendInstanceId,
        );
        const adapter = this.input.adapters.findByBackendInstanceId(backend.id);
        if (
          profile.enabled !== 1 ||
          backend.enabled !== 1 ||
          profile.executionEnvironmentId !== workspace.environmentId ||
          !adapter ||
          (backendTypeId !== undefined && adapter.typeId !== backendTypeId)
        ) {
          return [];
        }
        return [
          {
            target: {
              id: profile.id,
              label: boundDisplayText(profile.label),
              backend: adapter.presentation,
            },
            adapter,
            connectionProfileId: profile.id,
            backendInstanceId: backend.id,
            executionEnvironmentId: profile.executionEnvironmentId,
          } satisfies Candidate,
        ];
      });
    if (!requireHealthy) {
      return candidates.sort(
        (left, right) =>
          compareCodePoints(left.target.label.text, right.target.label.text) ||
          compareCodePoints(
            left.connectionProfileId,
            right.connectionProfileId,
          ),
      );
    }
    const healthy = await Promise.all(
      candidates.map(async (candidate) => {
        try {
          if (this.input.targetHealth.requireAgentSelectable) {
            await this.input.targetHealth.requireAgentSelectable(
              scope,
              candidate.connectionProfileId,
              signal,
            );
          } else {
            await this.input.targetHealth.requireSelectable(
              scope,
              candidate.connectionProfileId,
            );
          }
          signal?.throwIfAborted();
          return candidate;
        } catch {
          signal?.throwIfAborted();
          return undefined;
        }
      }),
    );
    return healthy
      .filter((candidate): candidate is Candidate => candidate !== undefined)
      .sort(
        (left, right) =>
          compareCodePoints(left.target.label.text, right.target.label.text) ||
          compareCodePoints(
            left.connectionProfileId,
            right.connectionProfileId,
          ),
      );
  }

  async #materialize(
    scope: RequestScope,
    workspaceId: string,
    candidate: Candidate,
    overrides: NormalizedAgentConfigurationOverrides,
    toolResolution: ToolResolutionInput,
    signal?: AbortSignal,
  ): Promise<ResolvedCandidate> {
    const preparedCandidate = await this.#prepareCandidate(
      scope,
      workspaceId,
      candidate,
      overrides,
      toolResolution,
      signal,
    );
    const backendConfiguration = this.#resolveBackendConfiguration(preparedCandidate);
    if (!preparedCandidate.resolvedToolPolicy || !preparedCandidate.preview.sedesTools.resolvedPolicy) {
      throw new Error("saved_agent_tool_policy_not_resolved");
    }
    return {
      ...candidate,
      preview: preparedCandidate.preview,
      backendConfiguration,
      toolPolicy: toolPolicySnapshot(preparedCandidate.preview.sedesTools.resolvedPolicy),
      toolResolution: preparedCandidate.toolResolution,
      resolvedToolPolicy: preparedCandidate.resolvedToolPolicy,
      profileRevision: preparedCandidate.profile.configurationRevision,
      profileFingerprint: preparedCandidate.profile.configurationFingerprint,
      backendRevision: preparedCandidate.backend.configurationRevision,
      backendFingerprint: preparedCandidate.backend.configurationFingerprint,
      workspaceRevision: preparedCandidate.workspaceRevision,
      workspaceAuthorityRevision: preparedCandidate.workspaceAuthorityRevision,
    };
  }

  #resolveBackendConfiguration(preparedCandidate: PreparedCandidate): ResolvedSavedAgentBackendConfiguration {
    const candidate = preparedCandidate;
    const backendConfiguration = candidate.adapter.resolve({
      ...preparedCandidate.context,
      prepared: preparedCandidate.prepared,
      overrides: preparedCandidate.canonical,
    });
    if (
      backendConfiguration.backendTypeId !== candidate.adapter.typeId ||
      backendConfiguration.schemaVersion !==
        candidate.adapter.overrideSchemaVersion
    ) {
      throw new Error("saved_agent_backend_resolution_result_invalid");
    }
    return backendConfiguration;
  }

  async #previewResolvedCandidate(
    scope: RequestScope,
    workspaceId: string,
    candidate: Candidate,
    overrides: NormalizedAgentConfigurationOverrides,
    toolResolution: ToolResolutionInput,
    signal?: AbortSignal,
  ): Promise<{ readonly preview: SavedAgentResolutionCandidate }> {
    const prepared = await this.#prepareCandidate(scope, workspaceId, candidate, overrides, toolResolution, signal, true);
    this.#resolveBackendConfiguration(prepared);
    return { preview: prepared.preview };
  }

  async #prepareCandidate(
    scope: RequestScope,
    workspaceId: string,
    candidate: Candidate,
    overrides: NormalizedAgentConfigurationOverrides,
    toolResolution: ToolResolutionInput,
    signal?: AbortSignal,
    allowUnavailableTools = false,
  ): Promise<PreparedCandidate> {
    signal?.throwIfAborted();
    if (this.input.targetHealth.requireAgentSelectable) {
      await this.input.targetHealth.requireAgentSelectable(
        scope,
        candidate.connectionProfileId,
        signal,
      );
    } else {
      await this.input.targetHealth.requireSelectable(
        scope,
        candidate.connectionProfileId,
      );
    }
    signal?.throwIfAborted();
    const profile = this.input.configuration.getProfile(
      scope,
      candidate.connectionProfileId,
    );
    const backend = this.input.configuration.getBackend(
      scope,
      candidate.backendInstanceId,
    );
    const resolvedTarget = await this.input.targets.lifecycle(scope, {
      connectionProfileId: candidate.connectionProfileId,
      workspaceId,
      signal,
    });
    signal?.throwIfAborted();
    let catalog;
    try {
      catalog = await this.input.registry
        .driver(resolvedTarget.connection)
        .catalog({ scope, workspace: resolvedTarget.workspace });
    } catch (cause) {
      signal?.throwIfAborted();
      throw new DomainError(
        "runtime_unavailable",
        "The Saved Agent target catalog is not currently available.",
        true,
        { cause },
      );
    }
    signal?.throwIfAborted();
    const canonical = candidate.adapter.validateOverrides({ overrides });
    if (
      canonical.backendTypeId !== candidate.adapter.typeId ||
      canonical.schemaVersion !== candidate.adapter.overrideSchemaVersion
    ) {
      throw new Error("saved_agent_backend_validation_result_invalid");
    }
    const context = {
      scope,
      workspace: resolvedTarget.workspace,
      connection: resolvedTarget.connection,
      catalog,
    };
    const prepared = candidate.adapter.prepareResolutionContext(context);
    if (
      prepared.backendTypeId !== candidate.adapter.typeId ||
      prepared.schemaVersion !== candidate.adapter.overrideSchemaVersion
    ) {
      throw new Error("saved_agent_backend_prepared_context_invalid");
    }
    const configuration = candidate.adapter.describeEditor({
      ...context,
      prepared,
      overrides: canonical,
    });
    if (configuration.backendTypeId !== candidate.adapter.typeId) {
      throw new Error("saved_agent_backend_editor_result_invalid");
    }
    const selection = {
      target: { backendId: candidate.backendInstanceId, executionEnvironmentId: candidate.executionEnvironmentId },
      agentSelection: toolResolution.agentSelection,
      threadSelection: toolResolution.threadSelection,
    };
    const resolution = toolResolution.snapshot
      ? { kind: "resolved" as const, policy: { enabled: toolResolution.snapshot.enabled, enabledToolIds: toolResolution.snapshot.enabledToolIds,
          resourceScope: toolResolution.snapshot.resourceScope, source: "thread" as const } }
      : allowUnavailableTools
        ? this.input.policySets.inspectPolicy(scope, selection)
        : { kind: "resolved" as const, policy: this.input.policySets.resolvePolicy(scope, selection) };
    const inherited = this.input.policySets.inspectPolicy(scope, { target: selection.target });
    const resolvedToolPolicy = resolution.kind === "resolved" ? resolution.policy : null;
    const sedesToolsDescriptor = this.#toolDescriptor(
      backend.kind,
      this.input.inventory.getEnvironment(context.scope, context.workspace.summary.environmentId).kind,
      resolvedToolPolicy,
      inherited.kind === "resolved" ? inherited.policy : null,
      toolResolution.presentation,
      {
        ...(resolution.kind !== "resolved" ? { resolvedIssue: resolution } : {}),
        ...(inherited.kind !== "resolved" ? { defaultIssue: inherited } : {}),
      },
    );
    return {
      ...candidate,
      profile,
      backend,
      context,
      canonical,
      prepared,
      preview: {
        target: candidate.target,
        configuration,
        sedesTools: sedesToolsDescriptor,
      },
      toolResolution,
      resolvedToolPolicy,
      workspaceRevision: resolvedTarget.workspace.summary.revision,
      workspaceAuthorityRevision: resolvedTarget.workspace.authorityRevision,
    };
  }

  #toolDescriptor(
    backendKind: Parameters<
      ThreadAgentToolEligibilityPolicy["presentationOptions"]
    >[0],
    environmentKind: Parameters<
      ThreadAgentToolEligibilityPolicy["presentationOptions"]
    >[1],
    requested: ResolvedToolPolicy | null,
    inherited: ResolvedToolPolicy | null,
    presentation?: AgentToolPresentation,
    issues: { readonly defaultIssue?: ToolPolicyResolutionIssue; readonly resolvedIssue?: ToolPolicyResolutionIssue } = {},
  ): AgentToolBootstrapDescriptor {
    const presentationOptions = this.input.toolEligibility.presentationOptions(
      backendKind,
      environmentKind,
    );
    const defaultPresentationOption = presentationOptions[0];
    const defaultPresentationMode = defaultPresentationOption?.modes[0];
    if (!defaultPresentationOption || !defaultPresentationMode) {
      throw new Error("saved_agent_tool_presentation_options_invalid");
    }
    const defaultPresentation = { surface: defaultPresentationOption.surface, mode: defaultPresentationMode };
    const defaultPolicy = inherited ? {
      ...inherited,
      enabledToolIds: [...inherited.enabledToolIds],
      presentation: defaultPresentation,
    } : null;
    for (const id of requested?.enabledToolIds ?? []) {
      if (!this.input.toolEligibility.eligibleToolIds.has(id)) {
        throw new DomainError("invalid_transition", `Sedes tool "${id}" is not available for Saved Agents.`);
      }
    }
    const resolvedPolicy = requested ? {
      ...requested,
      enabledToolIds: [...requested.enabledToolIds].sort(compareCodePoints),
      presentation: presentation ?? defaultPresentation,
    } : null;
    if (resolvedPolicy && !presentationOptions.some(({surface, modes}) => surface === resolvedPolicy.presentation.surface && modes.includes(resolvedPolicy.presentation.mode))) {
      throw new DomainError("invalid_transition", "This Sedes tool presentation mode is unavailable for the selected target.");
    }
    const enabled = new Set(resolvedPolicy?.enabledToolIds ?? []);
    const groups = this.input.toolCatalog.list().groups.map((group) => ({
      id: group.id,
      label: boundDisplayText(group.label),
      description: boundDisplayText(group.description),
      order: group.order,
      tools: group.tools.map((tool) => ({
        id: tool.id,
        label: boundDisplayText(tool.label),
        ...(tool.description
          ? { description: boundDisplayText(tool.description) }
          : {}),
        order: tool.order,
        effects: tool.effects,
        enabled: enabled.has(tool.id),
        available: tool.available,
        ...(tool.unavailableReason
          ? { unavailableReason: boundDisplayText(tool.unavailableReason) }
          : {}),
      })),
    }));
    return agentToolBootstrapDescriptorSchema.parse({
      defaultPolicy,
      resolvedPolicy,
      ...issues,
      defaultPresentation,
      groups,
      presentationOptions,
    });
  }

  #assertCandidateFences(
    scope: RequestScope,
    workspaceId: string,
    resolved: ResolvedCandidate,
  ): void {
    this.input.inventory.assertWorkspaceActive(scope, workspaceId);
    if (!resolved.toolResolution.snapshot) {
      const current = this.input.policySets.resolvePolicy(scope, {
        target: { backendId: resolved.backendInstanceId, executionEnvironmentId: resolved.executionEnvironmentId },
        agentSelection: resolved.toolResolution.agentSelection,
        threadSelection: resolved.toolResolution.threadSelection,
      });
      if (JSON.stringify(current) !== JSON.stringify(resolved.resolvedToolPolicy)) {
        throw new DomainError("conflict", "The selected tool policy changed while the thread was created.");
      }
    }
    const profile = this.input.configuration.getProfile(
      scope,
      resolved.connectionProfileId,
    );
    const backend = this.input.configuration.getBackend(
      scope,
      resolved.backendInstanceId,
    );
    const workspace = this.input.inventory.getWorkspace(scope, workspaceId);
    if (
      profile.enabled !== 1 ||
      profile.backendInstanceId !== resolved.backendInstanceId ||
      profile.executionEnvironmentId !== resolved.executionEnvironmentId ||
      profile.configurationRevision !== resolved.profileRevision ||
      profile.configurationFingerprint !== resolved.profileFingerprint ||
      backend.enabled !== 1 ||
      backend.configurationRevision !== resolved.backendRevision ||
      backend.configurationFingerprint !== resolved.backendFingerprint ||
      workspace.environmentId !== resolved.executionEnvironmentId ||
      !this.input.inventory.workspaceAuthorityIsCurrent(scope, workspace) ||
      workspace.revision !== resolved.workspaceRevision ||
      workspace.environmentConfigurationRevision !==
        resolved.workspaceAuthorityRevision
    ) {
      throw new DomainError(
        "conflict",
        "The Saved Agent target changed while the thread was created.",
      );
    }
  }

  #requireAgentDestination(
    scope: RequestScope,
    workspaceId: string,
    environmentAuthority: TrustedEnvironmentAuthorityGrant,
  ): void {
    this.input.inventory.assertWorkspaceActive(scope, workspaceId);
    const workspace = this.input.inventory.getWorkspace(scope, workspaceId);
    requireAdmittedResource(environmentAuthority, {
      kind: "workspace",
      id: workspace.id,
      environmentId: workspace.environmentId,
      projectId: workspace.projectId,
    });
  }

  #assertSimpleTargetDestination(
    scope: RequestScope,
    request: CreateThreadRequest,
    caller: SavedAgentCreationCallerContext,
  ): void {
    if (request.configuration.kind !== "custom") return;
    this.input.inventory.assertWorkspaceActive(scope, request.workspaceId);
    const workspace = this.input.inventory.getWorkspace(scope, request.workspaceId);
    const profile = this.input.configuration.getProfile(scope, request.configuration.targetId);
    if (profile.executionEnvironmentId !== workspace.environmentId) {
      throw new DomainError("not_found", "The selected target was not found in this workspace.");
    }
    if (caller.kind === "agent_tool") this.#requireAgentDestination(scope, request.workspaceId, caller.environmentAuthority);
  }

  #assertToolPolicyWithinCaller(
    scope: RequestScope,
    authority: TrustedEnvironmentAuthorityGrant,
    requested: Pick<ResolvedAgentToolBootstrapPolicy, "enabled" | "enabledToolIds" | "resourceScope">,
  ): void {
    assertToolPolicyWithinCaller({
      scope,
      authority,
      requested,
      toolPolicies: this.input.toolPolicies,
      principalToolClients: this.input.principalToolClients,
    });
  }

  #executionWorkspaceInitialization(
    scope: RequestScope,
    workspaceId: string,
    targetId: string,
    selection: ExecutionWorkspaceSelection,
  ):
    | Readonly<{
        initializeApplicationThread: (input: {
          readonly transaction: ConversationCreationTransaction;
          readonly applicationThreadId: string;
          readonly target: ResolvedLifecycleTarget;
          readonly now: number;
        }) => void;
      }>
    | Readonly<Record<string, never>> {
    if (selection.kind === "direct") return {};
    const workspace = this.input.inventory.getWorkspace(scope, workspaceId);
    const environment = this.input.inventory.getEnvironment(
      scope,
      workspace.environmentId,
    );
    const profile = this.input.configuration.getProfile(scope, targetId);
    const backend = this.input.configuration.getBackend(
      scope,
      profile.backendInstanceId,
    );
    if (
      environment.kind !== "local" ||
      profile.executionEnvironmentId !== workspace.environmentId ||
      profile.kind !== "pi_sdk" ||
      backend.kind !== "pi"
    ) {
      throw new DomainError(
        "invalid_transition",
        "The selected target does not support isolated workspace execution.",
      );
    }
    this.input.executionWorkspaces.assertAvailable({
      backendInstanceId: backend.id,
      executionEnvironmentId: environment.id,
      networkProfile: selection.networkProfile,
    });
    return {
      initializeApplicationThread: ({
        transaction,
        applicationThreadId,
        target,
      }) => {
        transaction.assertActive();
        if (
          target.connection.id !== targetId ||
          target.connection.executionEnvironmentId !== environment.id ||
          target.workspace.summary.id !== workspace.id ||
          target.workspace.canonicalPath !== workspace.canonicalPath
        ) {
          throw new DomainError(
            "conflict",
            "The isolated workspace target changed while the thread was created.",
          );
        }
        this.input.executionWorkspaces.reserve(scope, {
          applicationThreadId,
          executionEnvironmentId: environment.id,
          sourceWorkspaceId: workspace.id,
          sourceCanonicalPath: workspace.canonicalPath,
          workspaceAccess: selection.workspaceAccess,
          networkProfile: selection.networkProfile,
        });
      },
    };
  }

  #failureReason(error: unknown): string {
    if (error instanceof DomainError) return error.message;
    return "The target could not resolve this Saved Agent configuration.";
  }
}
