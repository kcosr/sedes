import { toolPeerStamp } from "../../agent-tool-route.js";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import path from "node:path";
import type { NewSessionRequest, RequestPermissionRequest, RequestPermissionResponse, SessionNotification } from "@agentclientprotocol/sdk";
import type { ExecutionEnvironmentChannelProvider } from "../../../execution/environment-channel.js";
import { mergeResolvedEnvironment, resolveEnvironmentVariables } from "../../../environment-variables/runtime-environment.js";
import { type OwnedNdjsonStdioTransport, OwnedNdjsonStdioTransportFactory } from "../../../provider-protocol/transport/owned-ndjson-stdio-transport.js";
import { AcpDeliveryError, AcpRemoteError } from "../../../provider-protocol/bindings/acp-v1/index.js";
import { AntigravityAcpConnection } from "../acp-connection.js";
import { AntigravityQuotaProbe, antigravityQuotaContext } from "./account-usage-probe.js";
import { antigravityNativeActivity } from "./native-activity.js";
import { antigravityTerminatedExecutionHeads, antigravityNativeTerminalOutcome, antigravityNativeExecutionsSettled } from "../native-execution.js";
import { antigravityCommandSchema, antigravityAgentToolsSchema, antigravityHistoryReadSchema } from "../sidecar/wire.js";
import type { AntigravityNativeHistoryReader } from "../native-history.js";
import { AntigravityError, antigravityInputValidationFailure, type AntigravityPort, type AntigravityQuotaRequest, type AntigravityRuntimeConfiguration, type AntigravityIdentity,
  type AntigravityArchiveOperation, type AntigravityRetiredArchive, type AntigravityArchiveOwner, type AntigravityArchiveProbe, type AntigravityArchiveState, type AntigravityCommand,
  type AntigravitySetup, type AntigravitySessionLaunch, type AntigravityAttachment, type AntigravityEvent, type AntigravityOutcome,
  type AntigravityHistory, type AntigravityInspection, type AntigravityFailure } from "../port.js";

export interface AntigravityHostAuthority { assertCurrent(): void; assertAdmission(skipToolPermissions?: boolean): void; }
const localAuthority: AntigravityHostAuthority = { assertCurrent() {}, assertAdmission() {} };
type Permission = { request: RequestPermissionRequest; openedAt: string; resolve(value: RequestPermissionResponse): void };
type SetterPostcondition = { kind: "config"; id: string; valueFingerprint: string; after: number } | { kind: "mode"; valueFingerprint: string; after: number };
type PromptBoundary = { textDigest: string; afterIndex: number };
type SteerTarget = {
  primary: PromptBoundary | undefined;
  executionId: string | undefined;
  minimumHead: number;
  rejectionSequence?: number;
  checkedRevision?: string;
};
type Operation = { primary?: PromptBoundary; steerTarget?: SteerTarget; originOwner: string; archiveProof?: AntigravityArchiveOperation; sessionConfiguration: boolean; kind: AntigravityCommand["type"]; fingerprint: string; outcome: AntigravityOutcome; postcondition?: SetterPostcondition };
type CancellationResult = { settledOperationIds: readonly string[]; nativeRevision: string };
type Cancellation = { captured: Set<string>; operations: Set<string>; result?: CancellationResult };
type Creation = { fingerprint: string; result: Promise<AntigravityIdentity>; identity?: AntigravityIdentity; crossed: boolean };
type OpenHandlers = { authorizeSession(id: string): boolean; update(notification: SessionNotification): void; permission(request: RequestPermissionRequest, signal?: AbortSignal): Promise<RequestPermissionResponse> };
type SessionLaunch = AntigravitySessionLaunch & { readonly sessionId?: string };
type ArchiveHistoryCut = { stepCount: number; executionCount: number; fingerprint: string };
function historyFingerprint(native: AntigravityHistory["native"]): string {
  return digest([native.parentSessionId, native.executorReceiptsOmitted, native.steps, native.executions]);
}
type NativeEvidence = {
  readonly revision: string;
  readonly activity: ReturnType<typeof antigravityNativeActivity>;
  readonly terminalToolIds: ReadonlySet<string>;
  readonly terminalExecutionIndex: number;
  readonly headIndex: number;
  readonly userCancelledHeads: ReadonlyMap<string, number>;
  readonly lastUserCancelledIndex: number;
};
type Session = {
  identity: AntigravityIdentity; handleId: string; generation: string; setup: AntigravitySetup;
  loadPermissionChanged?: () => void;
  loadFailed?: true;
  retirementIncomplete?: true;
  peer: AntigravityAcpConnection; transport: OwnedNdjsonStdioTransport; events: AntigravityEvent[]; sequence: number; offered: number; acknowledged: number;
  archiveOperationIds?: Set<string>; archiveCreation?: string; inheritedOwners?: string[];
  retainedAfter: number; eventBytes: number; attached: boolean; closed: boolean; cleanupUnproven: boolean;
  activePrompts: Set<string>; tools: Set<string>; permissions: Map<string, Permission>;
  cancelledPrompts: Set<string>;
  nativeActive: boolean; nativeUnknown: boolean; nativeRevision?: string;
  nativeEvidence?: NativeEvidence;
  nativeForegroundActive: boolean;
  nativeReadable: boolean;
  nativeHeadIndex: number; reconcileToolsAfterIndex?: number;
  promptSettlementEpoch: number;
  configurationObservation: number; modeObservation: number;
  uncertainSetters: Map<string, Operation>;
  canceling: boolean; cancellationFailed: boolean; cancellation?: Cancellation; cancelDrain?: Promise<CancellationResult>;
  nativeCounts: { agents: number; commands: number; other: number };
  quotaContext?: string; environmentFingerprint: string; toolPeerStamp?: string; skipToolPermissions: boolean;
  operations: Map<string, Operation>; tombstones: Map<string, Operation>; wake: Set<() => void>; receiptBytes: number;
};
const EVENT_BYTES = 32 * 1024 * 1024;
const EVENT_COUNT = 16_384;
const MAX_SESSIONS = 32;

/** Native processes and outcomes belong to this host, independently of a carrier. */
export class AntigravityHost implements AntigravityPort {
  readonly runtimeId = randomUUID();
  readonly #quota: AntigravityQuotaProbe;
  runtimeVersion: string | null = null;
  readonly #sessions = new Map<string, Session>();
  readonly #creating = new Map<string, Creation>();
  readonly #creationReceipts = new Map<string, { fingerprint: string; identity: AntigravityIdentity }>();
  readonly #creationOrigins = new Map<string, string>();
  readonly #attaching = new Map<string, { skipToolPermissions: boolean; result: Promise<AntigravityAttachment> }>();
  readonly #ephemeral = new Set<AntigravityAcpConnection>();
  readonly #failedEphemeral = new Set<AntigravityAcpConnection>();
  readonly #released = new Set<string>();
  readonly #archiveRetirements = new Map<string, { identity: AntigravityIdentity; revision: string; cut: ArchiveHistoryCut; bytes: number;
    setup: AntigravitySetup; operations: AntigravityRetiredArchive["operations"]; creation?: string }>();
  #archiveRetirementBytes = 0;
  readonly #pendingWork = new Set<Promise<void>>();
  readonly #orphanedTransports = new Set<OwnedNdjsonStdioTransport>();
  readonly #launchControllers = new Set<AbortController>();
  readonly #historyReads = new Set<Promise<AntigravityHistory>>();
  #historyClosed = false;
  #historyCleanupUnproven = false;
  #closingHistory: Promise<void> | undefined;
  #establishing = 0;
  #launchCleanupUnproven = false;
  #generation = 0;
  #revision = 0;
  #closed = false;
  #frozen = false;
  constructor(readonly input: {
    readonly configuration: AntigravityRuntimeConfiguration;
    readonly channels: ExecutionEnvironmentChannelProvider;
    readonly environment: Readonly<Record<string, string | undefined>>;
    readonly history: AntigravityNativeHistoryReader;
    readonly assertNativeOwner?: () => void;
    readonly reserveNativeOwner?: () => void;
    readonly releaseNativeOwner?: () => void;
    readonly removeProbe?: (identity: AntigravityIdentity) => Promise<void>;
    readonly launch?: (input: Parameters<typeof AntigravityAcpConnection.open>[0]) => Promise<AntigravityAcpConnection>;
    readonly observationWaitMs?: number;
    readonly cancellationDrainTimeoutMs?: number;
    readonly cancellationPollIntervalMs?: number;
  }) {
    const { configuration, channels } = input;
    this.#quota = new AntigravityQuotaProbe(channels, configuration);
    if (configuration.executionEnvironmentId !== channels.executionEnvironmentId || configuration.tenantId !== channels.scope.tenantId ||
        configuration.principalId !== channels.scope.principalId) throw new AntigravityError("antigravity_runtime_scope_denied");
  }
  #admit(authority: AntigravityHostAuthority, signal?: AbortSignal, skipToolPermissions = false) {
    authority.assertAdmission(skipToolPermissions); signal?.throwIfAborted();
    if (this.#closed || this.#frozen) throw new AntigravityError("antigravity_runtime_closed");
    if (this.#launchCleanupUnproven || this.#historyCleanupUnproven || this.#orphanedTransports.size || [...this.#sessions.values()].some(session => session.cleanupUnproven))
      throw new AntigravityError("antigravity_cleanup_unproven", "not_sent");
    if (this.#historyClosed) throw new AntigravityError("antigravity_runtime_closed");
  }
  #current(authority: AntigravityHostAuthority, signal?: AbortSignal) { authority.assertCurrent(); signal?.throwIfAborted(); }
  #get(handleId: string): Session {
    const session = this.#sessions.get(handleId);
    if (!session) throw new AntigravityError("antigravity_session_unknown", "sent_outcome_unknown");
    return session;
  }
  #find(identity: AntigravityIdentity) { return [...this.#sessions.values()].find(session => session.identity.sessionId === identity.sessionId && session.identity.cwd === identity.cwd); }
  #beginWork() {
    let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); this.#pendingWork.add(promise);
    return () => { this.#pendingWork.delete(promise); resolve(); };
  }
  async #open(cwd: string, handlers: OpenHandlers, authority: AntigravityHostAuthority, launch?: SessionLaunch) {
    if (this.#closed || this.#frozen) throw new AntigravityError("antigravity_runtime_closed");
    const finish = this.#beginWork();
    try { return await this.#openPeer(cwd, handlers, authority, launch); }
    finally { finish(); }
  }
  async #executable() {
    const config = this.input.configuration;
    const resolver = this.input.channels.resolveOwnedProcessExecutable;
    if (!resolver) throw new AntigravityError("antigravity_executable_resolution_unsupported");
    return resolver.call(this.input.channels, config, { commandName: "agy", ...(config.executablePath ? { configuredPath: config.executablePath } : {}) });
  }
  async #environment(executionEnvironment?: AntigravitySessionLaunch["executionEnvironment"]) {
    const baseline: Record<string, string> = {};
    for (const name of ["HOME", "USERPROFILE", "PATH", "LANG", "LC_ALL", "TZ", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "SSL_CERT_FILE", "XDG_CONFIG_HOME", "XDG_DATA_HOME"]) {
      const value = this.input.environment[name]; if (value !== undefined) baseline[name] = value;
    }
    baseline.HOME ??= homedir(); baseline.NO_COLOR = "1"; baseline.TERM = "dumb";
    return { ...mergeResolvedEnvironment(mergeResolvedEnvironment(baseline,
      await resolveEnvironmentVariables(this.input.configuration.startupEnvironmentVariables ?? {}, this.input.environment)),
      await resolveEnvironmentVariables(executionEnvironment ?? {}, this.input.environment)), AGY_CLI_DISABLE_AUTO_UPDATE: "1" };
  }
  async #openPeer(cwd: string, handlers: OpenHandlers, authority: AntigravityHostAuthority, launch?: SessionLaunch) {
    const config = this.input.configuration;
    const skipToolPermissions = launch?.skipToolPermissions === true;
    const environment = await this.#environment(launch?.executionEnvironment);
    const executable = await this.#executable();
    const quotaContext = (await antigravityQuotaContext(executable.canonicalPath, environment, config))?.fingerprint;
    const agentTools = launch?.agentTools;
    if (agentTools?.surface === "cli") {
      const tools = antigravityAgentToolsSchema.parse(agentTools);
      if (!path.isAbsolute(tools.executableDirectory)) throw new AntigravityError("antigravity_agent_tool_directory_invalid");
      Object.assign(environment, { SEDES_AGENT_TOOL_ENDPOINT: tools.endpoint, SEDES_AGENT_TOOL_SOURCE_CAPABILITY: tools.sourceCapability,
        SEDES_AGENT_TOOL_CLI_MODE: tools.mode, PATH: [tools.executableDirectory, tools.inheritedPath].filter(Boolean).join(path.delimiter) });
    }
    const prepared = await this.input.channels.prepareOwnedProcess(config, { executablePath: executable.canonicalPath, workingDirectory: cwd });
    const controller = new AbortController();
    const factory = new OwnedNdjsonStdioTransportFactory({ scope: config, channels: this.input.channels,
      assertLaunchAdmission: () => this.#admit(authority, controller.signal, skipToolPermissions),
      process: prepared, environment, commandArguments: ["acp", "--disable-telemetry", ...(config.geminiDirectory ? ["--gemini-dir", config.geminiDirectory] : []),
        ...(skipToolPermissions ? ["--dangerously-skip-permissions"] : [])],
      retainStderr: false, assuranceDiagnosticPrefix: "antigravity", transportDiagnosticPrefix: "antigravity_stdio" });
    const generation = ++this.#generation;
    this.#launchControllers.add(controller);
    const timer = setTimeout(() => controller.abort(), config.initializationTimeoutMs);
    let transport: OwnedNdjsonStdioTransport | undefined;
    try {
      if (this.#closed || this.#frozen) throw new AntigravityError("antigravity_runtime_closed");
      if (skipToolPermissions && launch?.sessionId) {
        // session/load can resume pending native activity before sending any
        // further user input. Check the saved conversation before launch.
        const identity = { sessionId: launch.sessionId, cwd };
        await this.#assertIdleForSkippedLoad(identity, controller.signal);
      }
      this.#admit(authority, controller.signal, skipToolPermissions);
      this.input.reserveNativeOwner?.();
      transport = await factory.open(config, generation, controller.signal, { launchStarted() {}, cleanupProven() {}, cleanupFailed: () => { this.#launchCleanupUnproven = true; } });
      const peer = await (this.input.launch ?? AntigravityAcpConnection.open)({ transport, scope: config, generation,
        initializationTimeoutMs: config.initializationTimeoutMs, signal: controller.signal, ...handlers });
      this.runtimeVersion = peer.initialize.agentInfo?.version ?? null;
      this.#ephemeral.add(peer);
      if (this.#closed || this.#frozen) { await this.#closeEphemeral(peer); throw new AntigravityError("antigravity_runtime_closed"); }
      return { peer, transport, quotaContext, skipToolPermissions };
    } catch (error) {
      if (transport) try { await transport.close("antigravity_launch_failed"); }
      catch (cleanupError) { this.#orphanedTransports.add(transport); throw new AntigravityError("antigravity_cleanup_unproven", "sent_outcome_unknown", { cause: cleanupError }); }
      throw error;
    }
    finally { clearTimeout(timer); this.#launchControllers.delete(controller); }
  }
  async readAccountUsage(input: AntigravityQuotaRequest, signal: AbortSignal, authority = localAuthority) {
    const admit = () => {
      this.#admit(authority, signal);
      if (input.scope === "profile") this.input.assertNativeOwner?.();
    };
    admit();
    const eligibleSessions = () => input.handles.flatMap(handle => {
      const session = this.#sessions.get(handle.handleId);
      return session?.quotaContext && session.generation === handle.generation && session.attached && !session.closed &&
        !session.loadPermissionChanged && !session.loadFailed &&
        session.setup.initialize.authMethods?.some(method => method.id === "oauth-personal") ? [session] : [];
    });
    if (input.scope !== "profile" && !eligibleSessions().length) return null;
    if (input.scope === "profile" && input.observationId !== undefined) return null;
    const executable = await this.#executable();
    const context = await antigravityQuotaContext(executable.canonicalPath, await this.#environment(), this.input.configuration);
    if (!context) return null;
    admit();
    return this.#quota.observe(context, input, signal,
      () => eligibleSessions().filter(s => s.quotaContext === context.fingerprint).map(({ handleId, generation }) => ({ handleId, generation })),
      admit);
  }
  async catalog(input: Parameters<AntigravityPort["catalog"]>[0], signal?: AbortSignal, authority = localAuthority): Promise<AntigravitySetup> {
    this.#admit(authority, signal);
    if (this.#ephemeral.size >= 4) throw new AntigravityError("antigravity_probe_capacity");
    const directory = await mkdtemp(path.join(tmpdir(), "sedes-antigravity-catalog-"));
    let peer: AntigravityAcpConnection | undefined; let identity: AntigravityIdentity | undefined;
    try {
      ({ peer } = await this.#open(directory, { authorizeSession: () => true, update() {}, permission: async () => ({ outcome: { outcome: "cancelled" } }) }, authority));
      this.#ephemeral.add(peer); this.#admit(authority, signal);
      const response = await peer.create(directory); identity = { sessionId: response.sessionId, cwd: directory };
      const modelOptions: NonNullable<AntigravitySetup["modelOptions"]>[number][] = [];
      const modelSelector = categoryOption(response.configOptions, "model");
      const pristineThinking = categoryOption(response.configOptions, "thought_level");
      if (modelSelector?.type !== "select" || selectOptions(response.configOptions, "model").length === 0)
        throw new AntigravityError("antigravity_model_catalog_unavailable", "rejected");
      for (const model of selectOptions(response.configOptions, "model")) {
        this.#admit(authority, signal);
        const selected = await peer.setConfig(response.sessionId, modelSelector.id, model.value);
        const effective = categoryOption(selected.configOptions, "model");
        if (!effective || effective.type !== "select" || effective.currentValue !== model.value) throw new AntigravityError("antigravity_model_selection_unconfirmed", "rejected");
        const thinkingLevels = selectOptions(selected.configOptions, "thought_level").map(option => option.value);
        // Selecting another model may carry over the previous reasoning value.
        // Only the pristine session establishes a provider-advertised default.
        const defaultThinkingLevel = model.value === modelSelector.currentValue && pristineThinking?.type === "select" &&
          thinkingLevels.includes(pristineThinking.currentValue) ? pristineThinking.currentValue : undefined;
        modelOptions.push({ modelId: model.value, thinkingLevels, ...(defaultThinkingLevel ? { defaultThinkingLevel } : {}) });
      }
      return { initialize: peer.initialize, session: response, modelOptions };
    } finally {
      const errors: unknown[] = [];
      let released = peer === undefined;
      if (peer) try { await this.#closeEphemeral(peer); released = true; } catch (error) { errors.push(error); }
      // A failed process close retains its workspace and ownership for Stop.
      if (released) {
        if (identity) {
          await this.#forgetHistory(identity);
          try { await this.input.removeProbe?.(identity); } catch (error) { errors.push(error); }
        }
        try { await rm(directory, { recursive: true, force: true }); } catch (error) { errors.push(error); }
      }
      if (errors.length) throw new AggregateError(errors, "Antigravity catalog cleanup is incomplete.");
    }
  }
  async connect(signal?: AbortSignal, authority = localAuthority) {
    this.#admit(authority, signal);
    const cwd = await realpath(this.input.environment.HOME ?? homedir());
    const { peer } = await this.#open(cwd, { authorizeSession: () => false, update() {}, permission: async () => ({ outcome: { outcome: "cancelled" } }) }, authority);
    this.#ephemeral.add(peer);
    try { this.#current(authority, signal); return { runtimeId: this.runtimeId, version: peer.initialize.agentInfo!.version }; }
    finally { await this.#closeEphemeral(peer); }
  }
  async create(input: Parameters<AntigravityPort["create"]>[0], signal?: AbortSignal, authority = localAuthority): Promise<AntigravityIdentity> {
    this.#current(authority, signal);
    const skipToolPermissions = input.skipToolPermissions === true;
    const fingerprint = digest({ ...input, skipToolPermissions });
    const acknowledged = this.#creationReceipts.get(input.operationId);
    if (acknowledged) { if (acknowledged.fingerprint !== fingerprint) throw new AntigravityError("antigravity_operation_conflict"); return acknowledged.identity; }
    const retained = this.#creating.get(input.operationId);
    if (retained) { if (retained.fingerprint !== fingerprint) throw new AntigravityError("antigravity_operation_conflict"); return retained.identity ?? retained.result; }
    this.#admit(authority, signal, skipToolPermissions);
    if (this.#creating.size >= 256) throw new AntigravityError("antigravity_creation_capacity");
    if (this.#creationReceipts.size + this.#creating.size >= 4096) throw new AntigravityError("antigravity_creation_receipt_capacity");
    let resolve!: (identity: AntigravityIdentity) => void, reject!: (error: unknown) => void;
    const result = new Promise<AntigravityIdentity>((yes, no) => { resolve = yes; reject = no; });
    const receipt: Creation = { fingerprint, result, crossed: false }; this.#creating.set(input.operationId, receipt);
    void this.#establish({ cwd: input.cwd, executionEnvironment: input.executionEnvironment, agentTools: input.agentTools, skipToolPermissions }, authority,
      { requested: () => { receipt.crossed = true; }, created: identity => {
        receipt.identity = identity; this.#creationOrigins.set(JSON.stringify([identity.sessionId, identity.cwd]), input.operationId);
      } })
      .then(value => resolve({ sessionId: value.sessionId, cwd: value.cwd }), error => {
        if (!receipt.crossed || (error instanceof AcpDeliveryError && error.delivery === "not_sent")) {
          this.#creating.delete(input.operationId); reject(new AntigravityError("antigravity_create_unavailable", "not_sent", { cause: error }));
        } else reject(new AntigravityError("antigravity_create_unavailable", "sent_outcome_unknown", { cause: error }));
      });
    return result;
  }
  async acknowledgeCreation(input: Parameters<AntigravityPort["acknowledgeCreation"]>[0], signal?: AbortSignal, authority = localAuthority) {
    this.#current(authority, signal);
    const receipt = this.#creating.get(input.operationId);
    const identity = receipt?.identity ?? this.#creationReceipts.get(input.operationId)?.identity;
    if (!identity || identity.sessionId !== input.sessionId || identity.cwd !== input.cwd) throw new AntigravityError("antigravity_creation_identity_mismatch");
    if (receipt) { this.#creating.delete(input.operationId); this.#creationReceipts.set(input.operationId, { fingerprint: receipt.fingerprint, identity }); }
  }
  async #establish(input: SessionLaunch & { readonly cwd: string }, authority: AntigravityHostAuthority,
    creation?: { requested(): void; created(identity: AntigravityIdentity): void }, replacing?: Session): Promise<AntigravityAttachment> {
    const retained = this.#sessions.size - (replacing ? 1 : 0);
    if (retained + this.#establishing >= MAX_SESSIONS) throw new AntigravityError("antigravity_session_capacity");
    this.#establishing++; const finish = this.#beginWork();
    try {
      if (replacing) { await this.#closeSessionPeer(replacing, "replace"); this.#admit(authority); }
      return await this.#establishSession(input, authority, creation, replacing);
    }
    finally { this.#establishing--; finish(); }
  }
  async #establishSession(input: SessionLaunch & { readonly cwd: string }, authority: AntigravityHostAuthority,
    creation?: { requested(): void; created(identity: AntigravityIdentity): void }, replacing?: Session): Promise<AntigravityAttachment> {
    const cwd = await realpath(input.cwd);
    if (cwd !== input.cwd) throw new AntigravityError("antigravity_workspace_not_canonical");
    let session: Session | undefined;
    const early: SessionNotification[] = [];
    let earlyBytes = 0;
    const { peer, transport, quotaContext, skipToolPermissions } = await this.#open(cwd, {
      authorizeSession: id => !session?.closed && (input.sessionId ? id === input.sessionId : !session || id === session.identity.sessionId),
      update: notification => {
        if (session) this.#update(session, notification);
        else {
          earlyBytes += Buffer.byteLength(JSON.stringify(notification));
          if (early.length >= EVENT_COUNT || earlyBytes > EVENT_BYTES) throw new AntigravityError("antigravity_history_capacity");
          early.push(notification);
        }
      },
      permission: (request, signal) => session ? this.#permission(session, request, signal) : Promise.resolve({ outcome: { outcome: "cancelled" } }),
    }, authority, input);
    try {
      this.#admit(authority, undefined, skipToolPermissions);
      const tools = input.agentTools ? antigravityAgentToolsSchema.parse(input.agentTools) : undefined;
      if (tools && !path.isAbsolute(tools.executableDirectory)) throw new AntigravityError("antigravity_agent_tool_directory_invalid");
      const mcpServers = tools?.surface === "native" ? [{ name: "sedes", command: path.join(tools.executableDirectory, "sedes"), args: ["mcp", "--mode", tools.mode],
        env: [{ name: "SEDES_AGENT_TOOL_ENDPOINT", value: tools.endpoint }, { name: "SEDES_AGENT_TOOL_SOURCE_CAPABILITY", value: tools.sourceCapability },
          { name: "PATH", value: tools.inheritedPath }] }] : [];
      if (!input.sessionId) creation?.requested();
      const response = input.sessionId ? undefined : await peer.create(cwd, mcpServers);
      const sessionId = input.sessionId ?? response!.sessionId;
      if (!input.sessionId) creation?.created({ sessionId, cwd });
      this.#admit(authority, undefined, skipToolPermissions);
      if (early.some(notification => notification.sessionId !== sessionId)) throw new AntigravityError("antigravity_session_mismatch");
      session = { quotaContext, skipToolPermissions, identity: { sessionId, cwd }, handleId: randomUUID(), generation: randomUUID(),
        setup: { initialize: peer.initialize, session: response ?? {} }, peer, transport, events: [], sequence: 0, offered: 0, acknowledged: 0,
        retainedAfter: 0, eventBytes: 0, attached: true, closed: false, cleanupUnproven: false,
        activePrompts: new Set(), cancelledPrompts: new Set(), tools: new Set(), permissions: new Map(), operations: new Map(), tombstones: new Map(), wake: new Set(), receiptBytes: 0, nativeActive: false, nativeUnknown: true, nativeForegroundActive: false, nativeReadable: false, nativeHeadIndex: -1, promptSettlementEpoch: 0, configurationObservation: 0, modeObservation: 0, uncertainSetters: new Map(), canceling: false, cancellationFailed: false, nativeCounts: { agents: 0, commands: 0, other: 0 },
        toolPeerStamp: input.agentTools?.surface === "cli" ? toolPeerStamp(input.agentTools.endpoint) : undefined,
        environmentFingerprint: digest(input.executionEnvironment ?? {}) };
      // Replay updates belong to the attach baseline, never to an accepted new input.
      for (const notification of early) this.#update(session, notification);
      if (input.sessionId) {
        if (skipToolPermissions) {
          // Initialization can take time. Recheck the native session before
          // this peer is allowed to load it.
          await this.#assertIdleForSkippedLoad(session.identity);
          this.#admit(authority, undefined, true);
        }
        await this.#loadBoundSession(session, mcpServers);
      }
      await this.#refreshNative(session);
      this.#admit(authority, undefined, skipToolPermissions);
      if (session.closed || ((session.loadPermissionChanged || replacing) && !session.nativeReadable))
        throw new AntigravityError("antigravity_session_load_unavailable");
      if (replacing) {
        // Preserve the exact operation IDs and dispositions, including an
        // unproven Stop. The new peer must never redispatch those commands.
        // A replacement is an exact handoff only after closure, delivery of
        // every old event, and transfer of every known receipt and tombstone.
        if (replacing.sequence !== replacing.acknowledged || [...replacing.operations.values()].some(op => op.outcome.status === "pending"))
          throw new AntigravityError("antigravity_archive_owner_changed");
        const original = digest([replacing.identity.sessionId, replacing.identity.cwd, replacing.handleId, replacing.generation]);
        session.inheritedOwners = [...(replacing.inheritedOwners ?? []), original].slice(-64);
        session.archiveOperationIds = replacing.archiveOperationIds;
        session.archiveCreation = replacing.archiveCreation;
        session.operations = replacing.operations;
        session.tombstones = replacing.tombstones;
        session.receiptBytes = replacing.receiptBytes;
        this.#forgetHandle(replacing);
      }
      this.#sessions.set(session.handleId, session); this.#revision++;
      this.#ephemeral.delete(peer);
      const owned = session;
      void peer.binding.closed.then(closure => {
        owned.cleanupUnproven = closure.transportCleanup === "failed" || closure.continuations === "unsettled";
        for (const permission of owned.permissions.values()) permission.resolve({ outcome: { outcome: "cancelled" } }); owned.permissions.clear();
        if (!owned.closed) { owned.closed = true; this.#event(owned, { kind: "failure", failure: { code: "antigravity_process_closed", delivery: "sent_outcome_unknown" } }); }
      });
      return this.#attachment(session);
    } catch (error) { await this.#closeEphemeral(peer); throw error; }
  }
  async #loadBoundSession(session: Session, mcpServers: NewSessionRequest["mcpServers"]): Promise<void> {
    // A native load can replay an exact pending decision, then wait for its
    // answer before it returns settings. Give the UI control of that decision
    // while all ordinary work remains fenced on this handle.
    let exposePermission!: () => void;
    const permission = new Promise<void>(resolve => { exposePermission = resolve; });
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    session.loadPermissionChanged = () => {
      clearTimeout(timer);
      if (session.permissions.size) exposePermission();
      else timer = setTimeout(() => controller.abort(), this.input.configuration.initializationTimeoutMs);
    };
    session.loadPermissionChanged();
    const { sessionId, cwd } = session.identity;
    const finish = () => { clearTimeout(timer); session.loadPermissionChanged = undefined; };
    const loaded = session.peer.load(sessionId, cwd, mcpServers, controller.signal, response => {
      finish();
      session.setup = { initialize: session.peer.initialize, session: response };
      // Publish the complete settings baseline after the replay cutover.
      if (this.#sessions.has(session.handleId)) this.#event(session, { kind: "session_loaded", session: response });
    }).catch(async error => {
      finish();
      session.loadFailed = true;
      session.closed = true;
      if (this.#sessions.has(session.handleId)) {
        for (const pending of session.permissions.values()) pending.resolve({ outcome: { outcome: "cancelled" } });
        this.#event(session, { kind: "failure", failure: { code: "antigravity_session_load_unavailable", delivery: "not_sent" } });
        // Close native control but retain decision receipts for the controller
        // to acknowledge, just as on any other closed provider connection.
        await this.#closeSessionPeer(session, "replace").catch(() => undefined);
      }
      throw error;
    });
    await Promise.race([loaded, permission]);
  }
  async listSessions(input: Parameters<AntigravityPort["listSessions"]>[0], signal?: AbortSignal, authority = localAuthority) {
    this.#admit(authority, signal);
    const { peer } = await this.#open(input.cwd, { authorizeSession: () => false, update() {}, permission: async () => ({ outcome: { outcome: "cancelled" } }) }, authority);
    this.#ephemeral.add(peer);
    try { const response = await peer.list(input.cwd, input.cursor); this.#current(authority, signal);
      return { sessions: response.sessions.map(session => ({ sessionId: session.sessionId, cwd: session.cwd,
        ...(session.title ? { title: session.title } : {}), ...(session.updatedAt ? { updatedAt: session.updatedAt } : {}) })),
        ...(response.nextCursor ? { cursor: response.nextCursor } : {}) };
    } finally { await this.#closeEphemeral(peer); }
  }
  async readHistory(input: Parameters<AntigravityPort["readHistory"]>[0], signal?: AbortSignal, authority = localAuthority): Promise<AntigravityHistory | null> {
    this.#current(authority, signal);
    const { sessionId, cwd, knownRevision } = antigravityHistoryReadSchema.parse(input);
    const identity = { sessionId, cwd };
    const session = this.#find(identity), cancellationEpoch = session && !session.cancelDrain ? this.#cancellationReadEpoch(session) : undefined;
    const readSequence = session?.sequence;
    const history = await this.#readNative(identity, signal); this.#current(authority, signal);
    if (session) this.#applyNative(session, history, cancellationEpoch, readSequence);
    return knownRevision === history.native.revision ? null : history;
  }
  #readNative(identity: AntigravityIdentity, signal?: AbortSignal): Promise<AntigravityHistory> {
    if (this.#historyClosed) return Promise.reject(new AntigravityError("antigravity_runtime_closed"));
    const reading = this.input.history.read(identity, signal);
    this.#historyReads.add(reading);
    void reading.finally(() => this.#historyReads.delete(reading)).catch(() => undefined);
    return reading;
  }
  async #assertIdleForSkippedLoad(identity: AntigravityIdentity, launchSignal?: AbortSignal) {
    const controller = new AbortController();
    const deadline = launchSignal ?? AbortSignal.timeout(this.input.configuration.initializationTimeoutMs);
    const signal = AbortSignal.any([controller.signal, deadline]);
    this.#launchControllers.add(controller);
    try {
      const history = await this.#readNative(identity, signal);
      signal.throwIfAborted();
      if (history.sessionId === identity.sessionId && history.cwd === identity.cwd) {
        const activity = antigravityNativeActivity(history.native);
        if (!activity.active && !activity.unknown && antigravityNativeExecutionsSettled(history.native)) return;
      }
    } catch (cause) {
      if (signal.aborted && signal.reason instanceof AntigravityError) throw signal.reason;
      throw new AntigravityError("antigravity_skip_tool_permissions_idle_unproven", "not_sent", { cause });
    } finally {
      this.#launchControllers.delete(controller);
    }
    throw new AntigravityError("antigravity_skip_tool_permissions_idle_unproven");
  }
  #closeHistory(): Promise<void> {
    this.#historyClosed = true;
    if (this.#closingHistory) return this.#closingHistory;
    const closing = (async () => {
      try { await this.input.history.close(); }
      catch (error) { this.#historyCleanupUnproven = true; this.#revision++; throw error; }
      finally { await Promise.allSettled([...this.#historyReads]); }
      if (this.#historyCleanupUnproven) { this.#historyCleanupUnproven = false; this.#revision++; }
    })();
    this.#closingHistory = closing;
    void closing.catch(() => { if (this.#closingHistory === closing) this.#closingHistory = undefined; });
    return closing;
  }
  async #forgetHistory(identity: AntigravityIdentity): Promise<void> {
    // Evicting a passive cache is bounded hygiene, independent of native
    // process closure. A rejected or stalled eviction cannot revoke that proof.
    // Host shutdown separately requires the worker itself to close.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.resolve().then(() => this.input.history.forget(identity)),
        new Promise<void>(resolve => { timer = setTimeout(resolve, 1000); timer.unref(); }),
      ]);
    } catch { /* The reader's bounded cache and eventual worker close own eviction. */ }
    finally { if (timer) clearTimeout(timer); }
  }
  async attach(input: Parameters<AntigravityPort["attach"]>[0], signal?: AbortSignal, authority = localAuthority) {
    const skipToolPermissions = input.skipToolPermissions === true;
    // Reusing this exact peer lets the controller drain work across launch
    // configuration changes. New launches and native effects check the flag.
    this.#admit(authority, signal);
    let session = this.#find(input);
    if (session && session.skipToolPermissions !== skipToolPermissions)
      throw new AntigravityError("antigravity_permission_launch_mismatch");
    if (session?.loadFailed && session.environmentFingerprint !== digest(input.executionEnvironment ?? {}))
      throw new AntigravityError("antigravity_execution_environment_restart_required");
    // A failed load can leave a stale running row in SQLite. Keep exposing the
    // old generation until its events are delivered and issued requests settle.
    // Preserve its activity inventory until a replacement successfully reads it.
    if (!session || (session.loadFailed && session.sequence === session.acknowledged &&
        ![...session.operations.values()].some(operation => operation.outcome.status === "pending"))) {
      this.#admit(authority, signal, skipToolPermissions);
      const key = JSON.stringify([input.cwd, input.sessionId]);
      let pending = this.#attaching.get(key);
      if (pending && pending.skipToolPermissions !== skipToolPermissions)
        throw new AntigravityError("antigravity_permission_launch_mismatch");
      if (!pending) {
        pending = { skipToolPermissions, result: this.#establish(input, authority, undefined, session).finally(() => this.#attaching.delete(key)) };
        this.#attaching.set(key, pending);
      }
      const result = await pending.result;
      this.#admit(authority, signal, skipToolPermissions);
      session = this.#get(result.handleId);
    }
    // An explicitly closed peer can still own output that arrived during
    // retirement. Let the original generation drain those events on attach.
    if (session.closed && !session.loadFailed && !session.retirementIncomplete)
      throw new AntigravityError("antigravity_session_closed", "sent_outcome_unknown");
    if (session.environmentFingerprint !== digest(input.executionEnvironment ?? {})) throw new AntigravityError("antigravity_execution_environment_restart_required");
    session.attached = true; return this.#attachment(session);
  }
  hasRetainedSession(input: AntigravityIdentity): boolean { return !!this.#find(input); }
  #pendingArchiveCreation(identity: AntigravityIdentity): string | undefined {
    const id = this.#creationOrigins.get(JSON.stringify([identity.sessionId, identity.cwd]));
    return id && this.#creating.has(id) ? id : undefined;
  }
  async probeArchiveOwner(input: AntigravityIdentity, signal?: AbortSignal, authority = localAuthority): Promise<AntigravityArchiveProbe | null> {
    this.#current(authority, signal);
    const session = this.#find(input);
    const pendingCreation = this.#pendingArchiveCreation(input);
    if (!session) return pendingCreation ? { ...input, pendingCreation } : null;
    return { ...session.identity, handleId: session.handleId, generation: session.generation, attached: session.attached,
      ...(session.inheritedOwners?.length ? { inheritedOwners: session.inheritedOwners } : {}), retainedOutput: session.sequence > session.acknowledged || session.operations.size > 0 || pendingCreation !== undefined };
  }
  #archiveOwner(expected: AntigravityArchiveOwner): Session {
    const session = this.#find(expected);
    if (!session || session.handleId !== expected.handleId || session.generation !== expected.generation)
      throw new AntigravityError("antigravity_archive_owner_changed");
    return session;
  }
  async readRetiredArchive(input: AntigravityIdentity & { readonly ownerKey: string }, signal?: AbortSignal, authority = localAuthority): Promise<AntigravityRetiredArchive | null> {
    this.#current(authority, signal);
    const proof = this.#archiveRetirements.get(input.ownerKey);
    if (!proof || proof.identity.sessionId !== input.sessionId || proof.identity.cwd !== input.cwd) return null;
    const history = await this.#readNative(proof.identity, signal);
    this.#current(authority, signal);
    if (history.sessionId !== input.sessionId || history.cwd !== input.cwd) return null;
    let recovered = history;
    if (history.native.revision !== proof.revision) {
      const original = { ...history.native, steps: history.native.steps.slice(0, proof.cut.stepCount),
        executions: history.native.executions.slice(0, proof.cut.executionCount), revision: proof.revision };
      if (historyFingerprint(original) !== proof.cut.fingerprint) return null;
      recovered = { ...history, native: original };
    }
    return { ownerKey: input.ownerKey, history: recovered, setup: proof.setup, operations: proof.operations, ...(proof.creation ? { creation: proof.creation } : {}) };
  }
  #rememberArchiveCreation(session: Session) {
    const creation = this.#pendingArchiveCreation(session.identity);
    if (creation) session.archiveCreation = creation;
  }
  #archiveOperation(session: Session, operationId: string, operation: Operation): AntigravityArchiveOperation {
    return { operationId, kind: operation.kind, commandFingerprint: operation.fingerprint, sessionConfiguration: operation.sessionConfiguration,
      originOwner: operation.originOwner,
      setterConfirmed: operation.postcondition !== undefined && this.#setterProof(session, operation) !== undefined };
  }
  async releaseArchiveClaim(input: AntigravityArchiveOwner, signal?: AbortSignal, authority = localAuthority) {
    this.#current(authority, signal);
    if (this.#released.has(input.handleId)) return;
    this.#archiveOwner(input).attached = false;
  }
  async confirmArchiveCut(input: Parameters<AntigravityPort["confirmArchiveCut"]>[0], signal?: AbortSignal, authority = localAuthority) {
    this.#current(authority, signal);
    const session = this.#archiveOwner(input);
    const history = await this.#readNative(session.identity, signal);
    this.#current(authority, signal); this.#archiveOwner(input);
    if (history.sessionId !== session.identity.sessionId || history.cwd !== session.identity.cwd)
      throw new AntigravityError("antigravity_archive_state_unknown");
    this.#applyNative(session, history);
    const confirmed = session.sequence === input.throughSequence && session.acknowledged === input.throughSequence &&
      history.native.revision === input.nativeRevision && !session.operations.size && !this.#pendingArchiveCreation(session.identity) && !this.#busy(session);
    if (confirmed) session.archiveOperationIds?.clear();
    return confirmed;
  }
  async readArchiveState(input: AntigravityArchiveOwner, signal?: AbortSignal, authority = localAuthority): Promise<AntigravityArchiveState> {
    this.#current(authority, signal);
    const session = this.#archiveOwner(input);
    if (session.activePrompts.size || session.permissions.size || session.canceling || session.loadPermissionChanged ||
        [...session.operations.values()].some(operation => operation.outcome.status === "pending")) return { state: "busy" };
    this.#rememberArchiveCreation(session);
    const sequence = session.sequence;
    const epoch = session.cancelDrain ? undefined : this.#cancellationReadEpoch(session);
    const history = await this.#readNative(session.identity, signal);
    this.#current(authority, signal); this.#archiveOwner(input);
    if (history.sessionId !== input.sessionId || history.cwd !== input.cwd) return { state: "unproven" };
    this.#applyNative(session, history, epoch);
    if (session.sequence !== sequence) return { state: "changed" };
    if (session.nativeUnknown || session.retainedAfter > session.acknowledged) return { state: "unproven" };
    if (this.#busy(session)) return { state: "busy" };
    const creation = this.#pendingArchiveCreation(input);
    const operations = [...session.operations].map(([id, operation]) => this.#archiveOperation(session, id, operation));
    for (const id of session.archiveOperationIds ?? []) {
      const receipt = session.tombstones.get(id)?.archiveProof;
      if (!receipt) return { state: "unproven" };
      operations.push(receipt);
    }
    // The journal and the receipt inventory have independent ACKs. An event
    // can remain after its ordinary consumer has finished the operation.
    const delivered = new Set<string>();
    for (const event of session.events) {
      if (event.kind !== "operation" || event.sequence <= session.acknowledged || session.operations.has(event.operationId) ||
          session.archiveOperationIds?.has(event.operationId)) continue;
      if (!session.tombstones.has(event.operationId)) return { state: "unproven" };
      delivered.add(event.operationId);
    }
    return { state: "idle", acknowledged: session.acknowledged, throughSequence: sequence, history, setup: session.setup,
      ...(creation ? { pendingCreation: creation } : {}), operations, deliveredOperationIds: [...delivered] };
  }
  async attachExisting(input: Parameters<AntigravityPort["attachExisting"]>[0], signal?: AbortSignal, authority = localAuthority) {
    this.#current(authority, signal); const session = input.expected ? this.#archiveOwner(input.expected) : this.#find(input); if (!session) return null;
    if (session.identity.sessionId !== input.sessionId || session.identity.cwd !== input.cwd) throw new AntigravityError("antigravity_archive_owner_changed");
    if (input.expected) this.#rememberArchiveCreation(session);
    session.attached = true; return this.#attachment(session);
  }
  #attachment(session: Session): AntigravityAttachment {
    const createdByOperationId = this.#creationOrigins.get(JSON.stringify([session.identity.sessionId, session.identity.cwd]));
    return { ...session.identity, skipToolPermissions: session.skipToolPermissions,
      ...(session.toolPeerStamp ? { toolPeerStamp: session.toolPeerStamp } : {}), handleId: session.handleId, generation: session.generation, setup: session.setup,
      ...(session.loadPermissionChanged ? { loading: true } : {}), ...(session.closed ? { closed: true } : {}),
      ...(createdByOperationId ? { createdByOperationId } : {}),
      throughSequence: session.sequence, retainedAfterSequence: session.retainedAfter, retainedOperationIds: [...session.operations.keys()],
      activePromptIds: [...session.activePrompts], pendingPermissions: [...session.permissions].map(([requestId, permission]) => ({ requestId, openedAt: permission.openedAt, request: permission.request })) };
  }
  async request(input: Parameters<AntigravityPort["request"]>[0], signal?: AbortSignal, authority = localAuthority): Promise<AntigravityOutcome> {
    this.#current(authority, signal);
    const session = this.#get(input.handleId);
    const command = antigravityCommandSchema.parse(input.command); const fingerprint = digest(command);
    const replay = () => {
      const existing = session.operations.get(input.operationId) ?? session.tombstones.get(input.operationId);
      if (existing && existing.fingerprint !== fingerprint) throw new AntigravityError("antigravity_operation_conflict");
      return existing?.outcome;
    };
    const existing = replay();
    if (existing) return existing;
    // Retained cancel and deny controls can outlive the original policy, but a
    // fenced host shutdown must not admit a new operation during its final read.
    if (this.#frozen || this.#closed) throw new AntigravityError("antigravity_runtime_closed");
    if (command.type !== "cancel" && command.type !== "permission") this.#admit(authority, signal, session.skipToolPermissions);
    if (command.type === "permission" && command.response.outcome.outcome === "selected") {
      const optionId = command.response.outcome.optionId;
      const option = session.permissions.get(command.requestId)?.request.options.find(option => option.optionId === optionId);
      if (option?.kind === "allow_once" || option?.kind === "allow_always") this.#admit(authority, signal, session.skipToolPermissions);
    }
    if (session.closed) throw new AntigravityError("antigravity_session_closed", "not_sent");
    if (session.loadPermissionChanged && command.type !== "permission" && command.type !== "cancel")
      throw new AntigravityError("antigravity_session_loading");
    if (command.type === "prompt" || command.type === "steer") {
      await this.#refreshNative(session);
      this.#admit(authority, signal, session.skipToolPermissions);
      // Another request may have admitted this ID during the native read.
      // Only a fresh, unreserved operation can take a pre-admission refusal.
      const admitted = replay();
      if (admitted) return admitted;
      if (session.closed || this.#sessions.get(input.handleId) !== session) throw new AntigravityError("antigravity_session_closed");
    }
    const control = command.type === "cancel" || command.type === "permission";
    if (session.operations.size >= 512 + (control ? 128 : 0)) throw new AntigravityError("antigravity_operation_capacity");
    if (session.operations.size + session.tombstones.size >= 4096 + (control ? 128 : 0)) throw new AntigravityError("antigravity_operation_receipt_capacity");
    if (session.receiptBytes >= 32 * 1024 * 1024 && command.type !== "cancel" && command.type !== "permission") throw new AntigravityError("antigravity_operation_receipt_capacity");
    if ((command.type === "prompt" || command.type === "steer") && !session.nativeReadable) throw new AntigravityError("antigravity_native_state_unavailable");
    if ((command.type === "prompt" || command.type === "steer" || command.type === "set_config" || command.type === "set_mode") && session.canceling) throw new AntigravityError("antigravity_cancel_in_progress");
    if (command.type === "prompt" && (session.activePrompts.size || session.permissions.size || session.nativeForegroundActive)) throw new AntigravityError("antigravity_session_busy");
    if (command.type === "steer") {
      if (session.permissions.size) throw new AntigravityError("antigravity_steering_permission_pending");
      if (!session.activePrompts.size && !session.nativeForegroundActive) {
        if (session.nativeUnknown) throw new AntigravityError("antigravity_native_state_unavailable");
        throw new AntigravityError("antigravity_steering_foreground_ended");
      }
      if (session.activePrompts.size >= 32) throw new AntigravityError("antigravity_steering_capacity");
    }
    if ((command.type === "set_config" || command.type === "set_mode") && (session.activePrompts.size || session.nativeForegroundActive || session.permissions.size)) throw new AntigravityError("antigravity_session_busy");
    // Concurrent Steers share the active prompt's original frontier. Native
    // cancellation may already be durable before its ACP callback arrives, so
    // a joining Steer must not raise that frontier to the cancelled head. For
    // autonomous foreground work, use prior terminal evidence: a waiting tool
    // may become terminal in place without growing history.
    const nativeFrontier = command.type === "steer"
      ? session.activePrompts.size ? -1 : session.nativeEvidence?.terminalExecutionIndex ?? -1
      : session.nativeHeadIndex;
    const operation: Operation = { originOwner: digest([session.identity.sessionId, session.identity.cwd, session.handleId, session.generation]),
      sessionConfiguration: (command.type === "set_config" || command.type === "set_mode") && command.origin === "session_configuration",
      kind: command.type, fingerprint, outcome: { status: "pending" },
      ...(command.type === "set_config" ? { postcondition: { kind: "config" as const, id: command.configId, valueFingerprint: digest(command.value), after: session.configurationObservation } } : {}),
      ...(command.type === "set_mode" ? { postcondition: { kind: "mode" as const, valueFingerprint: digest(command.modeId), after: session.modeObservation } } : {}) };
    if (command.type === "prompt" && command.prompt[0]?.type === "text") {
      operation.primary = { textDigest: digest(command.prompt[0].text), afterIndex: session.nativeHeadIndex };
    } else if (command.type === "steer") {
      const primary = [...session.activePrompts].map(id => session.operations.get(id)?.primary).find(value => value !== undefined);
      operation.steerTarget = { primary, executionId: session.nativeEvidence?.activity.foregroundExecutionId,
        minimumHead: Math.max(session.nativeHeadIndex, (session.nativeEvidence?.lastUserCancelledIndex ?? -1) + 1) };
    }
    session.operations.set(input.operationId, operation); this.#revision++;
    if (command.type === "prompt" || command.type === "steer") {
      session.activePrompts.add(input.operationId);
      // Observations also carry admission state, even before the first ACP update.
      for (const wake of session.wake) wake();
    }
    const settle = (outcome: AntigravityOutcome) => {
      if (operation.outcome.status !== "pending") return;
      const proven = outcome.status === "failed" && outcome.failure.delivery === "sent_outcome_unknown" ? this.#setterProof(session, operation) : undefined;
      if (proven) outcome = proven;
      const encodedBytes = Buffer.byteLength(JSON.stringify(outcome));
      if (encodedBytes > 4 * 1024 * 1024 || session.receiptBytes + encodedBytes > 34 * 1024 * 1024)
        outcome = { status: "failed", failure: { code: "antigravity_operation_result_capacity", delivery: "sent_outcome_unknown" } };
      session.receiptBytes += Buffer.byteLength(JSON.stringify(outcome));
      operation.outcome = outcome;
      if (operation.postcondition && outcome.status === "failed" && outcome.failure.delivery === "sent_outcome_unknown") session.uncertainSetters.set(input.operationId, operation);
      session.activePrompts.delete(input.operationId);
      if (command.type === "prompt" || command.type === "steer") {
        session.promptSettlementEpoch++;
        if (outcome.status === "completed" && (outcome.result as { stopReason?: unknown } | null)?.stopReason === "cancelled")
          session.cancelledPrompts.add(input.operationId);
        session.reconcileToolsAfterIndex = Math.max(session.reconcileToolsAfterIndex ?? -1, nativeFrontier);
        void this.#refreshNative(session);
      }
      this.#event(session, { kind: "operation", operationId: input.operationId, outcome });
    };
    void (async () => {
      try {
        let result: unknown = {};
        switch (command.type) {
          case "prompt": case "steer": await session.peer.prompt(session.identity.sessionId, command.prompt, result => settle({ status: "completed", result })); return;
          case "cancel": result = await this.#cancelSession(session, input.operationId); break;
          case "set_config": {
            const response = await session.peer.setConfig(session.identity.sessionId, command.configId, command.value);
            session.setup = { ...session.setup, session: { ...session.setup.session, configOptions: response.configOptions } }; session.configurationObservation++;
            result = response; this.#reconcileSetters(session); break;
          }
          case "set_mode": {
            result = await session.peer.setMode(session.identity.sessionId, command.modeId);
            if (session.setup.session.modes) session.setup = { ...session.setup, session: { ...session.setup.session, modes: { ...session.setup.session.modes, currentModeId: command.modeId } } };
            session.modeObservation++; this.#reconcileSetters(session); break;
          }
          case "permission": {
            const permission = session.permissions.get(command.requestId);
            if (!permission) throw new AntigravityError("antigravity_permission_unknown", "rejected");
            const outcome = command.response.outcome;
            const selected = outcome.outcome === "selected" ? permission.request.options.find(option => option.optionId === outcome.optionId) : undefined;
            if (outcome.outcome === "selected" && !selected) throw new AntigravityError("antigravity_permission_option_invalid", "rejected");
            permission.resolve(command.response);
            if (outcome.outcome === "cancelled" || selected?.kind === "reject_once" || selected?.kind === "reject_always") {
              for (const id of session.activePrompts) {
                const target = session.operations.get(id)?.steerTarget;
                if (!target || target.rejectionSequence !== undefined) continue;
                target.rejectionSequence = session.sequence;
                // A terminal step can be updated in place. Its cancellation receipt
                // must still be new relative to admission and this permission decision.
                target.minimumHead = Math.max(target.minimumHead, (session.nativeEvidence?.lastUserCancelledIndex ?? -1) + 1);
              }
            }
            break;
          }
        }
        settle({ status: "completed", result });
      } catch (error) { settle({ status: "failed", failure: failure(error, command.type) }); }
    })();
    return operation.outcome;
  }
  async outcome(input: Parameters<AntigravityPort["outcome"]>[0], signal?: AbortSignal, authority = localAuthority) {
    this.#current(authority, signal); const session = this.#get(input.handleId);
    const value = session.operations.get(input.operationId) ?? session.tombstones.get(input.operationId);
    if (!value) throw new AntigravityError("antigravity_operation_unknown", "sent_outcome_unknown"); return value.outcome;
  }
  async acknowledgeOperation(input: Parameters<AntigravityPort["acknowledgeOperation"]>[0], signal?: AbortSignal, authority = localAuthority) {
    this.#current(authority, signal);
    const session = this.#get(input.handleId);
    if (input.archiveGeneration !== undefined && input.archiveGeneration !== session.generation) throw new AntigravityError("antigravity_archive_owner_changed");
    const operation = session.operations.get(input.operationId);
    if (!operation) { if (session.tombstones.has(input.operationId)) return; throw new AntigravityError("antigravity_operation_unknown"); }
    if (operation.outcome.status === "pending") throw new AntigravityError("antigravity_operation_pending");
    if (input.archiveGeneration !== undefined) {
      operation.archiveProof = this.#archiveOperation(session, input.operationId, operation);
      (session.archiveOperationIds ??= new Set()).add(input.operationId);
    }
    session.operations.delete(input.operationId); session.tombstones.set(input.operationId, operation);
    this.#revision++;
  }
  #update(session: Session, notification: SessionNotification) {
    const update = notification.update;
    if (!session.loadPermissionChanged && update.sessionUpdate === "config_option_update") {
      session.setup = { ...session.setup, session: { ...session.setup.session, configOptions: update.configOptions } }; session.configurationObservation++;
      this.#reconcileSetters(session);
    }
    if (!session.loadPermissionChanged && update.sessionUpdate === "current_mode_update") {
      if (session.setup.session.modes) session.setup = { ...session.setup, session: { ...session.setup.session, modes: { ...session.setup.session.modes, currentModeId: update.currentModeId } } };
      session.modeObservation++; this.#reconcileSetters(session);
    }
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      if (update.status === "pending" || update.status === "in_progress" || (update.sessionUpdate === "tool_call" && update.status == null)) {
        session.tools.add(update.toolCallId);
        // Autonomous continuations can produce tools after the initiating ACP
        // prompt has finished. Only a later execution terminal can retire an
        // unmatched tool; the previous turn's cached completion cannot do so.
        if (!session.activePrompts.size && session.reconcileToolsAfterIndex === undefined)
          session.reconcileToolsAfterIndex = session.nativeEvidence?.terminalExecutionIndex ?? -1;
      }
      else if (update.status === "completed" || update.status === "failed") session.tools.delete(update.toolCallId);
    }
    this.#event(session, { kind: "update", notification });
  }
  #setterProof(session: Session, operation: Operation): AntigravityOutcome | undefined {
    const postcondition = operation.postcondition;
    if (postcondition?.kind === "config" && session.configurationObservation > postcondition.after) {
      const values = session.setup.session.configOptions?.filter(option => option.id === postcondition.id) ?? [];
      if (values.length === 1 && values[0]!.type === "select" && digest(values[0]!.currentValue) === postcondition.valueFingerprint)
        return { status: "completed", result: { configOptions: session.setup.session.configOptions } };
    }
    if (postcondition?.kind === "mode" && session.modeObservation > postcondition.after && session.setup.session.modes &&
        digest(session.setup.session.modes.currentModeId) === postcondition.valueFingerprint) return { status: "completed", result: {} };
    return undefined;
  }
  #reconcileSetters(session: Session) {
    if (session.closed) return;
    for (const [operationId, operation] of session.uncertainSetters) {
      if (operation.outcome.status !== "failed" || operation.outcome.failure.delivery !== "sent_outcome_unknown") continue;
      const outcome = this.#setterProof(session, operation); if (!outcome) continue;
      const bytes = Buffer.byteLength(JSON.stringify(outcome)), delta = bytes - Buffer.byteLength(JSON.stringify(operation.outcome));
      if (bytes > 4 * 1024 * 1024 || session.receiptBytes + delta > 34 * 1024 * 1024) continue;
      session.receiptBytes += delta; operation.outcome = outcome; session.uncertainSetters.delete(operationId); this.#event(session, { kind: "operation", operationId, outcome });
    }
  }
  #permission(session: Session, request: RequestPermissionRequest, signal?: AbortSignal): Promise<RequestPermissionResponse> {
    if (session.permissions.size >= 64) return Promise.resolve({ outcome: { outcome: "cancelled" } });
    const requestId = randomUUID(), openedAt = new Date().toISOString();
    return new Promise(resolve => {
      const finish = (value: RequestPermissionResponse) => {
        if (session.permissions.get(requestId)?.resolve !== finish) return;
        session.permissions.delete(requestId); signal?.removeEventListener("abort", abort);
        this.#event(session, { kind: "permission_resolved", requestId }); session.loadPermissionChanged?.(); resolve(value);
      };
      const abort = () => finish({ outcome: { outcome: "cancelled" } });
      session.permissions.set(requestId, { request, openedAt, resolve: finish }); this.#event(session, { kind: "permission", requestId, openedAt, request });
      session.loadPermissionChanged?.();
      signal?.addEventListener("abort", abort, { once: true }); if (signal?.aborted) abort();
    });
  }
  #event(session: Session, payload: AntigravityEvent extends infer Event ? Event extends AntigravityEvent ? Omit<Event, "sequence"> : never : never) {
    const event = { ...payload, sequence: ++session.sequence } as AntigravityEvent;
    const bytes = Buffer.byteLength(JSON.stringify(event));
    if (bytes > EVENT_BYTES) {
      // The native store remains authoritative; a gap requires a fresh baseline.
      session.events = []; session.eventBytes = 0; session.retainedAfter = event.sequence;
    } else {
      session.events.push(event); session.eventBytes += bytes;
      while (session.events.length > EVENT_COUNT || session.eventBytes > EVENT_BYTES) {
        const removed = session.events.shift()!; session.eventBytes -= Buffer.byteLength(JSON.stringify(removed)); session.retainedAfter = removed.sequence;
      }
    }
    this.#revision++; for (const wake of session.wake) wake(); session.wake.clear();
  }
  async observe(input: Parameters<AntigravityPort["observe"]>[0], signal?: AbortSignal, authority = localAuthority) {
    this.#current(authority, signal); const session = this.#get(input.handleId);
    if (input.afterSequence > session.sequence || input.afterSequence < session.acknowledged) throw new AntigravityError("antigravity_observation_position_invalid");
    if (session.sequence === input.afterSequence && !session.closed) await new Promise<void>((resolve, reject) => {
      const finish = () => { clearTimeout(timer); session.wake.delete(finish); signal?.removeEventListener("abort", abort); resolve(); };
      const abort = () => { finish(); reject(signal?.reason); };
      const timer = setTimeout(finish, this.input.observationWaitMs ?? 1000); session.wake.add(finish); signal?.addEventListener("abort", abort, { once: true });
    });
    this.#current(authority, signal);
    const events = session.events.filter(event => event.sequence > input.afterSequence).slice(0, 256);
    const throughSequence = events.at(-1)?.sequence ?? Math.max(input.afterSequence, session.retainedAfter);
    session.offered = Math.max(session.offered, throughSequence);
    return { events, throughSequence, retainedAfterSequence: session.retainedAfter, closed: session.closed, activePromptIds: [...session.activePrompts] };
  }
  async acknowledge(input: Parameters<AntigravityPort["acknowledge"]>[0], signal?: AbortSignal, authority = localAuthority) {
    this.#current(authority, signal); const session = this.#get(input.handleId);
    if (input.throughSequence > session.offered || input.throughSequence < session.acknowledged) throw new AntigravityError("antigravity_acknowledgement_invalid");
    session.acknowledged = input.throughSequence;
    while (session.events[0] && session.events[0].sequence <= input.throughSequence) { const event = session.events.shift()!; session.eventBytes -= Buffer.byteLength(JSON.stringify(event)); }
    session.retainedAfter = Math.max(session.retainedAfter, input.throughSequence); this.#revision++;
  }
  async release(input: Parameters<AntigravityPort["release"]>[0], signal?: AbortSignal, authority = localAuthority) {
    this.#current(authority, signal); if (this.#released.has(input.handleId)) return;
    const session = this.#get(input.handleId); session.attached = false;
    if (![...this.#sessions.values()].some(other => other.attached && !other.closed && other.quotaContext)) this.#quota.cancelAttached();
    const history = await this.#refreshNative(session);
    if (!this.#busy(session) && !session.operations.size && session.sequence === session.acknowledged) await this.#retire(session, true, undefined, history);
  }
  async retireSession(input: Parameters<AntigravityPort["retireSession"]>[0], signal?: AbortSignal, authority = localAuthority) {
    this.#current(authority, signal); const session = input.expected ? this.#archiveOwner(input.expected) : this.#find(input); if (!session) return "absent" as const;
    if (session.identity.sessionId !== input.sessionId || session.identity.cwd !== input.cwd) throw new AntigravityError("antigravity_archive_owner_changed");
    const history = await this.#refreshNative(session, false, signal);
    this.#current(authority, signal);
    if (input.expected) {
      this.#archiveOwner(input.expected);
      if (session.nativeUnknown || !session.nativeRevision) throw new AntigravityError("antigravity_archive_state_unknown");
      if (this.#pendingArchiveCreation(session.identity) ||
          input.settledNativeRevision !== undefined && input.settledNativeRevision !== session.nativeRevision) return "undelivered" as const;
    }
    if (this.#busy(session)) return "busy" as const;
    if (session.sequence > session.acknowledged || session.operations.size) return "undelivered" as const;
    const cut = input.expected && session.nativeRevision ? { owner: input.expected, revision: session.nativeRevision, signal, authority } : undefined;
    return await this.#retire(session, true, cut, history) ? "retired" as const : "undelivered" as const;
  }
  #busy(session: Session) { return Boolean(session.loadPermissionChanged || session.canceling || session.activePrompts.size || session.tools.size || session.permissions.size || session.nativeActive || session.nativeUnknown || [...session.operations.values()].some(value => value.outcome.status === "pending")); }
  #cancelSession(session: Session, operationId: string): Promise<CancellationResult> {
    const attempt = session.cancellation ??= { captured: new Set(), operations: new Set() };
    attempt.operations.add(operationId); for (const id of session.activePrompts) attempt.captured.add(id);
    if (session.cancelDrain) return session.cancelDrain;
    session.canceling = true; session.cancellationFailed = false;
    const draining = (async () => {
      const deadline = performance.now() + (this.input.cancellationDrainTimeoutMs ?? 10_000);
      let firstObservation = true;
      do {
        for (const permission of session.permissions.values()) permission.resolve({ outcome: { outcome: "cancelled" } }); session.permissions.clear();
        // agy can start an already-admitted queued prompt after its first
        // cancellation. Keep admission fenced while cancelling the captured set.
        await session.peer.cancel(session.identity.sessionId);
        // Poll cadence bounds recursive SQLite work; elapsed quiet time never
        // supplies completion proof. No observer may unfence while this loop
        // still owns a cancel notification which could affect later input.
        const interval = this.input.cancellationPollIntervalMs ?? 500;
        await new Promise(resolve => setTimeout(resolve, firstObservation ? Math.min(100, interval) : interval)); firstObservation = false;
        await this.#refreshNative(session, true);
        if (attempt.result) return attempt.result;
      } while (performance.now() < deadline && !session.closed);
      throw new AntigravityError("antigravity_cancel_unproven", "sent_outcome_unknown");
    })().catch(error => { session.cancellationFailed = true; throw error; }).finally(() => { session.cancelDrain = undefined; });
    session.cancelDrain = draining; return draining;
  }
  #cancellationReadEpoch(session: Session): number | undefined {
    // A pending load can still replay another tool or permission. Only a
    // native read started after its replay cutover can prove Stop drained it.
    return !session.loadPermissionChanged && !session.activePrompts.size ? session.promptSettlementEpoch : undefined;
  }
  #completeCancellation(session: Session, epoch: number | undefined) {
    const attempt = session.cancellation;
    if ((!attempt && !session.cancelledPrompts.size) || session.closed || epoch === undefined || epoch !== session.promptSettlementEpoch ||
        session.activePrompts.size || session.tools.size || session.permissions.size ||
        !session.nativeReadable || session.nativeActive || session.nativeUnknown || !session.nativeRevision) return;
    const result = { settledOperationIds: [...(attempt?.captured ?? [])], nativeRevision: session.nativeRevision };
    const updates: { operationId: string; operation: Operation; outcome: AntigravityOutcome }[] = [];
    // Permission rejection can cancel every concurrent prompt without any
    // explicit Stop. Exact cancelled callbacks plus a read begun after all of
    // them settled provide the same drain proof, including absent queued rows.
    // Retain the receipts until the application acknowledges its own outcome.
    for (const operationId of session.cancelledPrompts) {
      const operation = session.operations.get(operationId) ?? session.tombstones.get(operationId);
      if (operation?.outcome.status === "completed" && (operation.outcome.result as { stopReason?: unknown } | null)?.stopReason === "cancelled")
        updates.push({ operationId, operation, outcome: { ...operation.outcome, cancelledAtNativeRevision: result.nativeRevision } });
    }
    for (const operationId of attempt?.operations ?? []) {
      const operation = session.operations.get(operationId) ?? session.tombstones.get(operationId);
      if (operation && (operation.outcome.status === "pending" || operation.outcome.status === "failed" && operation.outcome.failure.delivery === "sent_outcome_unknown"))
        updates.push({ operationId, operation, outcome: { status: "completed", result } });
    }
    const delta = updates.reduce((sum, value) => sum + Buffer.byteLength(JSON.stringify(value.outcome)) -
      (value.operation.outcome.status === "pending" ? 0 : Buffer.byteLength(JSON.stringify(value.operation.outcome))), 0);
    if (session.receiptBytes + delta > 34 * 1024 * 1024) return;
    session.receiptBytes += delta;
    for (const update of updates) { update.operation.outcome = update.outcome; this.#event(session, { kind: "operation", operationId: update.operationId, outcome: update.outcome }); }
    session.cancelledPrompts.clear();
    if (attempt) {
      attempt.result = result; session.cancellation = undefined; session.canceling = false; session.cancellationFailed = false; this.#revision++;
    }
  }
  #checkStrandedSteers(session: Session, history: AntigravityHistory, evidence: NativeEvidence, readSequence?: number) {
    if (readSequence === undefined || session.canceling || session.closed || session.permissions.size ||
        evidence.activity.active || evidence.activity.unknown || !evidence.userCancelledHeads.size) return;
    for (const operationId of session.activePrompts) {
      const operation = session.operations.get(operationId), target = operation?.steerTarget;
      if (!operation || operation.outcome.status !== "pending" || operation.outcome.strandedAfterPermissionRejection ||
          !target || target.rejectionSequence === undefined || readSequence < target.rejectionSequence ||
          target.checkedRevision === evidence.revision || evidence.lastUserCancelledIndex < target.minimumHead) continue;
      target.checkedRevision = evidence.revision;
      // The primary's signed text may reach SQLite after the Steer was admitted.
      // Bind to its exact row when present. Another execution's receipt cannot
      // make a healthy outstanding prompt look stranded.
      const primary = target.primary;
      const executionId = primary ? history.native.steps.find(step => step.index > primary.afterIndex &&
        step.user && digest(step.user.text) === primary.textDigest)?.executionId : target.executionId;
      const cancelledAt = executionId && evidence.userCancelledHeads.get(executionId);
      if (typeof cancelledAt !== "number" || cancelledAt < target.minimumHead) continue;
      operation.outcome = { status: "pending", strandedAfterPermissionRejection: true };
      this.#event(session, { kind: "operation", operationId, outcome: operation.outcome });
    }
  }
  #applyNative(session: Session, history: AntigravityHistory, cancellationEpoch?: number, readSequence?: number) {
    let evidence = session.nativeEvidence;
    if (!evidence || evidence.revision !== history.native.revision) {
      const terminalToolIds = new Set<string>();
      let terminalExecutionIndex = -1;
      for (const step of history.native.steps) {
        if (step.tool && [3, 4, 5, 6, 7, 12].includes(step.status)) terminalToolIds.add(step.tool.id);
        if (step.response && antigravityNativeTerminalOutcome(step) !== undefined)
          terminalExecutionIndex = Math.max(terminalExecutionIndex, step.index);
      }
      const userCancelledHeads = new Map<string, number>();
      let lastUserCancelledIndex = -1;
      for (const [id, head] of antigravityTerminatedExecutionHeads(history.native)) {
        terminalExecutionIndex = Math.max(terminalExecutionIndex, head.index);
        if (head.terminationReason === 2 /* USER_CANCELED */) {
          userCancelledHeads.set(id, head.index);
          lastUserCancelledIndex = Math.max(lastUserCancelledIndex, head.index);
        }
      }
      evidence = { revision: history.native.revision, activity: antigravityNativeActivity(history.native), terminalToolIds,
        terminalExecutionIndex, userCancelledHeads, lastUserCancelledIndex, headIndex: history.native.steps.at(-1)?.index ?? -1 };
      session.nativeEvidence = evidence;
    }
    const state = evidence.activity;
    if (session.nativeRevision !== history.native.revision || session.nativeUnknown !== state.unknown || session.nativeActive !== state.active) this.#revision++;
    session.nativeRevision = history.native.revision; session.nativeActive = state.active; session.nativeUnknown = state.unknown;
    session.nativeForegroundActive = state.foregroundActive; session.nativeReadable = true;
    session.nativeCounts = { agents: state.agents, commands: state.commands, other: state.other };
    session.nativeHeadIndex = evidence.headIndex;
    for (const toolId of session.tools) if (evidence.terminalToolIds.has(toolId)) session.tools.delete(toolId);
    if (!session.activePrompts.size && !state.active && !state.unknown && session.reconcileToolsAfterIndex !== undefined &&
        evidence.terminalExecutionIndex > session.reconcileToolsAfterIndex) {
      session.tools.clear(); session.reconcileToolsAfterIndex = undefined;
    }
    this.#checkStrandedSteers(session, history, evidence, readSequence);
    this.#completeCancellation(session, cancellationEpoch);
  }
  async #refreshNative(session: Session, completeDrain = false, signal?: AbortSignal) {
    const epoch = !session.cancelDrain || completeDrain ? this.#cancellationReadEpoch(session) : undefined;
    const readSequence = session.sequence;
    try {
      const history = await this.#readNative(session.identity, signal);
      signal?.throwIfAborted();
      if (history.sessionId !== session.identity.sessionId || history.cwd !== session.identity.cwd)
        throw new AntigravityError("antigravity_native_state_unavailable");
      this.#applyNative(session, history, epoch, readSequence); return history;
    }
    catch { if (!session.nativeUnknown) this.#revision++; session.nativeUnknown = true; session.nativeReadable = false; }
  }
  async #closeSessionPeer(session: Session, purpose: "replace" | "retire") {
    try {
      await session.peer.close();
      // The ACP closure report is immutable. The owned transport can retry
      // failed process-group cleanup, and reuses successful closure proof.
      await session.transport.close("antigravity_close");
    } catch (error) {
      session.cleanupUnproven = true;
      throw new AntigravityError("antigravity_cleanup_unproven", "sent_outcome_unknown", { cause: error });
    }
    session.closed = true;
    session.cleanupUnproven = purpose === "replace" && (await session.peer.binding.closed).continuations === "unsettled";
    if (session.cleanupUnproven) throw new AntigravityError("antigravity_cleanup_unproven", "sent_outcome_unknown");
  }
  /** Includes ordinary releases whose replies may have been lost before Stop. */
  retiredHandleIds(): ReadonlySet<string> { return new Set(this.#released); }
  #forgetHandle(session: Session) {
    if (!this.#sessions.delete(session.handleId)) return;
    this.#released.add(session.handleId); while (this.#released.size > 4096) this.#released.delete(this.#released.values().next().value!); this.#revision++;
  }
  #rememberCleanRetirement(session: Session, history: AntigravityHistory) {
    // Keep a digest of the original native cut. Appended turns do not prevent
    // replay, while edits inside the cut require separate application proof.
    const ids = session.archiveOperationIds ?? [];
    const operations: { operation: AntigravityArchiveOperation; outcome: AntigravityOutcome }[] = [];
    for (const id of ids) {
      const receipt = session.tombstones.get(id);
      if (!receipt?.archiveProof || receipt.outcome.status === "pending") return;
      const value = receipt.outcome;
      const outcome: AntigravityOutcome = value.status === "failed" ? value : { status: "completed",
        result: (value.result as { stopReason?: unknown } | null)?.stopReason === "cancelled" ? { stopReason: "cancelled" } : {},
        ...(value.cancelledAtNativeRevision ? { cancelledAtNativeRevision: value.cancelledAtNativeRevision } : {}) };
      operations.push({ operation: receipt.archiveProof, outcome });
    }
    const ownKey = digest([session.identity.sessionId, session.identity.cwd, session.handleId, session.generation]);
    const bytes = Buffer.byteLength(JSON.stringify([session.setup, operations, session.identity])) + 256;
    if (bytes > 16 * 1024 * 1024) return;
    const cut = { stepCount: history.native.steps.length, executionCount: history.native.executions.length, fingerprint: historyFingerprint(history.native) };
    for (const key of [...(session.inheritedOwners ?? []), ownKey]) {
      if (this.#archiveRetirements.has(key)) continue;
      while (this.#archiveRetirements.size >= 64 || this.#archiveRetirementBytes + bytes > 16 * 1024 * 1024) {
        const [oldest, record] = this.#archiveRetirements.entries().next().value!;
        this.#archiveRetirementBytes -= record.bytes; this.#archiveRetirements.delete(oldest);
      }
      this.#archiveRetirementBytes += bytes;
      this.#archiveRetirements.set(key, { identity: session.identity, revision: history.native.revision, cut, bytes, setup: session.setup,
        operations, ...(session.archiveCreation ? { creation: session.archiveCreation } : {}) });
    }
  }
  async #retire(session: Session, clean = false, cut?: {
    owner: AntigravityArchiveOwner; revision: string; signal?: AbortSignal; authority: AntigravityHostAuthority;
  }, history?: AntigravityHistory) {
    const frontier = session.sequence;
    await this.#closeSessionPeer(session, "retire");
    if (cut) {
      this.#current(cut.authority, cut.signal); this.#archiveOwner(cut.owner);
      const final = await this.#readNative(session.identity, cut.signal);
      this.#current(cut.authority, cut.signal); this.#archiveOwner(cut.owner);
      if (final.sessionId !== session.identity.sessionId || final.cwd !== session.identity.cwd)
        throw new AntigravityError("antigravity_archive_state_unknown");
      this.#applyNative(session, final); history = final;
      if (final.native.revision !== cut.revision || this.#pendingArchiveCreation(session.identity)) return false;
    }
    // A final native update while the peer was closing belongs to the
    // retained generation. The expected transport-close notice alone has no
    // remaining application effect once owned process cleanup is proven.
    if (clean && (session.retainedAfter > frontier || session.operations.size || this.#busy(session) ||
        session.events.some(event => event.sequence > frontier && (event.kind !== "failure" || event.failure.code !== "antigravity_process_closed")))) {
      session.retirementIncomplete = true;
      return false;
    }
    if (clean && history) this.#rememberCleanRetirement(session, history);
    this.#forgetHandle(session);
    await this.#forgetHistory(session.identity);
    return true;
  }
  async #closeEphemeral(peer: AntigravityAcpConnection) {
    try { await peer.close(); this.#ephemeral.delete(peer); this.#failedEphemeral.delete(peer); }
    catch (error) { this.#ephemeral.add(peer); this.#failedEphemeral.add(peer); throw error; }
  }
  detach() { this.#quota.cancel(); for (const session of this.#sessions.values()) session.attached = false; }
  snapshot(): AntigravityInspection {
    const blockers = new Set<AntigravityInspection["blockers"][number]>();
    if (this.#historyCleanupUnproven || this.#quota.cleanupUnproven) blockers.add("cleanup_unproven");
    for (const session of this.#sessions.values()) {
      if (session.loadPermissionChanged || session.canceling || session.activePrompts.size || session.tools.size || session.nativeActive) blockers.add("active_work");
      if (session.nativeUnknown || session.cancellationFailed) blockers.add("unknown_state");
      if (session.permissions.size) blockers.add("pending_interaction");
      if (session.operations.size || session.sequence > session.acknowledged) blockers.add("unsettled_outcome");
      if (session.cleanupUnproven) blockers.add("cleanup_unproven");
    }
    if (this.#pendingWork.size || this.#ephemeral.size) blockers.add("active_work");
    if (this.#creating.size) blockers.add("unsettled_outcome");
    if (this.#failedEphemeral.size || this.#orphanedTransports.size || this.#launchCleanupUnproven) blockers.add("cleanup_unproven");
    const ownership = [...this.#sessions.values()].map(session => ({ identity: session.identity, handleId: session.handleId,
      generation: session.generation, closed: session.closed, cleanupUnproven: session.cleanupUnproven,
      activePrompts: [...session.activePrompts].sort(), nativeActive: session.nativeActive, nativeUnknown: session.nativeUnknown,
      canceling: session.canceling, cancellationFailed: session.cancellationFailed,
      permissions: [...session.permissions.keys()].sort(), pendingOutput: session.sequence > session.acknowledged,
      operations: [...session.operations].map(([id, operation]) => [id, operation.outcome.status]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))) }));
    return { runtimeId: this.runtimeId, state: blockers.has("cleanup_unproven") || blockers.has("unknown_state") ? "unknown" : blockers.size ? "active" : "idle",
      revision: digest({ runtimeId: this.runtimeId, blockers: [...blockers].sort(), ownership,
        pendingWork: this.#pendingWork.size > 0, creating: [...this.#creating.keys()].sort() }), blockers: [...blockers],
      retainedSessions: [...this.#sessions.values()].map(session => ({ ...session.identity, handleId: session.handleId, generation: session.generation, closed: session.closed })) };
  }
  async #refreshSessions(signal?: AbortSignal) {
    const deadline = AbortSignal.timeout(10_000);
    const inventory = signal ? AbortSignal.any([signal, deadline]) : deadline;
    await Promise.all([...this.#sessions.values()].map(session => this.#refreshNative(session, false, inventory)));
  }
  async inspect(signal?: AbortSignal, authority = localAuthority) {
    this.#current(authority, signal); await this.#refreshSessions(signal);
    this.#current(authority, signal); return this.snapshot();
  }
  async stop(input: Parameters<AntigravityPort["stop"]>[0], signal?: AbortSignal, authority = localAuthority,
    recordAbandonment?: (evidence: unknown) => Promise<void>) {
    this.#current(authority, signal); const before = this.snapshot();
    if (input.expectedRevision !== before.revision) throw new AntigravityError("antigravity_runtime_revision_changed");
    const wasFrozen = this.#frozen; this.#frozen = true;
    try {
      if (!input.force) {
        // Compare the operator's stable ownership revision before any refresh.
        // Fence admission while checking native work which may have started
        // independently since the last inspection, then refuse every blocker.
        await this.#refreshSessions(signal);
        this.#current(authority, signal);
        if (this.snapshot().blockers.length) throw new AntigravityError("antigravity_runtime_busy");
      }
      // A failed quota launch can retain ownership without a channel.
      // Still stop every other admitted group before reporting uncertainty.
      const [quota] = await Promise.allSettled([this.#quota.stop()]);
      const record = async (phase: "before_shutdown" | "after_shutdown") => {
        try { await recordAbandonment?.({ phase, state: before.state, blockers: before.blockers,
          creationCount: this.#creating.size, creationOperationIds: [...this.#creating.keys()].slice(0, 128),
          sessions: [...this.#sessions.values()].map(session => ({ sessionId: session.identity.sessionId,
            providerState: this.#busy(session) ? "active" : "idle", liveWork: this.#busy(session),
            background: { state: session.nativeUnknown ? "unknown" : "known", ...session.nativeCounts },
            activeOperationIds: [...session.activePrompts], operationCount: session.operations.size,
            retainedOperationIds: [...session.operations.keys()].slice(0, 32), pendingInputIds: [], retainedEventCount: session.events.length })) }); }
        catch { /* Diagnostic retention cannot prevent authorized cleanup. */ }
      };
      if (input.force && before.blockers.length) await record("before_shutdown");
      for (const controller of this.#launchControllers) controller.abort(new AntigravityError("antigravity_runtime_stopping"));
      await Promise.allSettled([...this.#pendingWork, ...[...this.#ephemeral].map(peer => this.#closeEphemeral(peer))]);
      for (const session of this.#sessions.values()) {
        for (const permission of session.permissions.values()) permission.resolve({ outcome: { outcome: "cancelled" } }); session.permissions.clear();
      }
      const cancellations = [...this.#sessions.values()].flatMap(session => session.cancelDrain ? [session.cancelDrain] : []);
      const outcomes = await Promise.allSettled([
        ...[...this.#sessions.values()].map(session => this.#retire(session)),
        ...[...this.#ephemeral].map(peer => this.#closeEphemeral(peer)),
        ...[...this.#orphanedTransports].map(async transport => { await transport.close("antigravity_stop"); this.#orphanedTransports.delete(transport); }),
      ]);
      await Promise.allSettled(cancellations);
      const historyClosed = await Promise.allSettled([this.#closeHistory()]);
      if (quota.status === "rejected" || outcomes.some(outcome => outcome.status === "rejected") || historyClosed.some(outcome => outcome.status === "rejected") || this.#launchCleanupUnproven)
        throw new AntigravityError("antigravity_cleanup_unproven", "sent_outcome_unknown");
      if (input.force && before.blockers.length) await record("after_shutdown");
      // Unidentified crossed creations are never adopted or replayed. Explicit
      // forced retirement clears their uncertainty only after every owned
      // process has positively closed and abandonment evidence was attempted.
      this.#creating.clear(); this.#creationReceipts.clear(); this.#creationOrigins.clear();
      this.input.releaseNativeOwner?.();
      this.#closed = true; this.runtimeVersion = null;
    } finally { if (!this.#closed) this.#frozen = wasFrozen; }
  }
  async close() { await this.stop({ expectedRevision: this.snapshot().revision, force: true }); }
}
function digest(value: unknown) { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
function categoryOption(options: AntigravitySetup["session"]["configOptions"], category: string) {
  const found = options?.filter(option => option.category === category) ?? [];
  if (found.length > 1) throw new AntigravityError("antigravity_config_category_ambiguous", "rejected");
  return found[0];
}
function selectOptions(options: AntigravitySetup["session"]["configOptions"], category: string) {
  const option = categoryOption(options, category);
  return option?.type === "select" ? option.options.flatMap(entry => "value" in entry ? [entry] : entry.options) : [];
}
function failure(error: unknown, kind: AntigravityCommand["type"]): AntigravityFailure {
  if (error instanceof AntigravityError) return { code: error.code, delivery: error.delivery };
  if (error instanceof AcpDeliveryError) return { code: "antigravity_request_unavailable", delivery: error.delivery };
  if (error instanceof AcpRemoteError) {
    if (kind !== "prompt" && kind !== "steer") return { code: "antigravity_request_rejected", delivery: "rejected" };
    // Only JSON-RPC parse, request, method and parameter validation prove
    // non-execution. In particular, Stop can race an internal error (-32603).
    if ([-32700, -32600, -32601, -32602].includes(error.remoteCode))
      return { code: antigravityInputValidationFailure, delivery: "rejected" };
  }
  return { code: "antigravity_request_unavailable", delivery: "sent_outcome_unknown" };
}
