import type { InitializeResponse, LoadSessionResponse, PromptRequest, RequestPermissionRequest, RequestPermissionResponse, SessionNotification } from "@agentclientprotocol/sdk";
import type { BackendAccountUsageReport } from "../../../shared/protocol/account-usage.js";
import type { EnvironmentVariableOverrides } from "../../../shared/protocol/environment-variables.js";
import type { EnvironmentChannelScope } from "../../execution/environment-channel.js";
import type { AntigravityNativeHistory } from "./native-schema.js";

/** Provider-private values; all paths refer to the execution host. */
export interface AntigravityRuntimeConfiguration extends EnvironmentChannelScope {
  readonly executablePath?: string;
  readonly geminiDirectory?: string;
  readonly initializationTimeoutMs: number;
  readonly startupEnvironmentVariables?: EnvironmentVariableOverrides;
}
export interface AntigravityIdentity { readonly sessionId: string; readonly cwd: string; }
export interface AntigravitySessionSummary extends AntigravityIdentity { readonly title?: string; readonly updatedAt?: string; }
export interface AntigravityAgentTools {
  readonly surface: "native" | "cli";
  readonly mode: "progressive" | "individual";
  readonly endpoint: string;
  readonly sourceCapability: string;
  readonly executableDirectory: string;
  readonly inheritedPath: string;
}
export interface AntigravitySessionLaunch {
  readonly executionEnvironment?: EnvironmentVariableOverrides;
  readonly agentTools?: AntigravityAgentTools;
  readonly skipToolPermissions?: boolean;
}
export interface AntigravitySetup {
  readonly initialize: InitializeResponse;
  readonly session: LoadSessionResponse;
  readonly modelOptions?: readonly { readonly modelId: string; readonly thinkingLevels: readonly string[]; readonly defaultThinkingLevel?: string }[];
}
export interface AntigravityHistory extends AntigravityIdentity {
  readonly setup?: AntigravitySetup;
  readonly native: AntigravityNativeHistory;
}
export type AntigravityCommand =
  | { readonly type: "prompt"; readonly prompt: PromptRequest["prompt"] }
  | { readonly type: "steer"; readonly prompt: PromptRequest["prompt"] }
  | { readonly type: "cancel" }
  | { readonly type: "set_config"; readonly origin: "session_configuration" | "thread_action"; readonly configId: string; readonly value: string }
  | { readonly type: "set_mode"; readonly origin: "session_configuration" | "thread_action"; readonly modeId: string }
  | { readonly type: "permission"; readonly requestId: string; readonly response: RequestPermissionResponse };
export type AntigravityFailure = { readonly code: string; readonly delivery: "not_sent" | "sent_outcome_unknown" | "rejected" };
export type AntigravityOutcome =
  | { readonly status: "pending"; readonly strandedAfterPermissionRejection?: true }
  | { readonly status: "completed"; readonly result: unknown; readonly cancelledAtNativeRevision?: string }
  | { readonly status: "failed"; readonly failure: AntigravityFailure };

export const antigravityInputValidationFailure = "antigravity_input_validation_failed";

/** Retained input receipts can outlive the host code that classified them.
 * A generic JSON-RPC rejection does not prove the prompt handler never ran. */
export function antigravityInputOutcome<T extends AntigravityOutcome>(outcome: T): T | Extract<AntigravityOutcome, { status: "failed" }> {
  if (outcome.status !== "failed" || outcome.failure.delivery !== "rejected" || outcome.failure.code === antigravityInputValidationFailure)
    return outcome;
  return { status: "failed", failure: { code: outcome.failure.code, delivery: "sent_outcome_unknown" } };
}

export type AntigravityEvent = { readonly sequence: number } & (
  | { readonly kind: "update"; readonly notification: SessionNotification }
  | { readonly kind: "session_loaded"; readonly session: LoadSessionResponse }
  | { readonly kind: "permission"; readonly requestId: string; readonly openedAt: string; readonly request: RequestPermissionRequest }
  | { readonly kind: "permission_resolved"; readonly requestId: string }
  | { readonly kind: "operation"; readonly operationId: string; readonly outcome: AntigravityOutcome }
  | { readonly kind: "failure"; readonly failure: AntigravityFailure });
export interface AntigravityAttachment extends AntigravityIdentity {
  /** The permission flag actually passed when this peer was launched. */
  readonly skipToolPermissions: boolean;
  /** Exact bound session awaiting its load response after an early permission. */
  readonly loading?: true;
  /** A dead generation retained for delivery of its events and operation receipts. */
  readonly closed?: true;
  readonly toolPeerStamp?: string;
  readonly createdByOperationId?: string;
  readonly handleId: string;
  readonly generation: string;
  readonly setup: AntigravitySetup;
  readonly throughSequence: number;
  readonly retainedAfterSequence: number;
  readonly retainedOperationIds: readonly string[];
  readonly activePromptIds: readonly string[];
  readonly pendingPermissions: readonly { readonly requestId: string; readonly openedAt: string; readonly request: RequestPermissionRequest }[];
}
export interface AntigravityObservation {
  /** Pending ACP prompts at the time this event page was read. */
  readonly activePromptIds: readonly string[];
  readonly events: readonly AntigravityEvent[];
  readonly throughSequence: number;
  readonly retainedAfterSequence: number;
  readonly closed: boolean;
}
export interface AntigravityArchiveOwner extends AntigravityIdentity {
  readonly handleId: string;
  readonly generation: string;
}
export type AntigravityArchiveProbe =
  | (AntigravityArchiveOwner & { readonly retainedOutput: boolean; readonly attached: boolean; readonly inheritedOwners?: readonly string[] })
  | (AntigravityIdentity & { readonly pendingCreation: string });
export interface AntigravityArchiveOperation {
  readonly operationId: string;
  readonly kind: AntigravityCommand["type"];
  /** Setters must prove the exact native target value independently of response delivery. */
  readonly setterConfirmed: boolean;
  readonly commandFingerprint: string;
  /** Stable across an exact host handoff to a successor generation. */
  readonly originOwner: string;
  readonly sessionConfiguration: boolean;
}
export type AntigravityArchiveState =
  | { readonly state: "busy" | "unproven" | "changed" }
  | { readonly state: "idle"; readonly acknowledged: number; readonly throughSequence: number;
      readonly pendingCreation?: string; readonly operations: readonly AntigravityArchiveOperation[]; readonly deliveredOperationIds: readonly string[];
      readonly history: AntigravityHistory; readonly setup: AntigravitySetup };
export interface AntigravityRetiredArchive {
  readonly ownerKey: string;
  readonly history: AntigravityHistory;
  readonly setup: AntigravitySetup;
  readonly operations: readonly { readonly operation: AntigravityArchiveOperation; readonly outcome: AntigravityOutcome }[];
  readonly creation?: string;
}
export interface AntigravityInspection {
  readonly runtimeId: string;
  readonly state: "idle" | "active" | "unknown";
  readonly revision: string;
  readonly blockers: readonly ("active_work" | "pending_interaction" | "unsettled_outcome" | "cleanup_unproven" | "unknown_state")[];
  readonly retainedSessions: readonly (AntigravityIdentity & { readonly handleId: string; readonly generation: string; readonly closed: boolean })[];
}
export interface AntigravityQuotaHandle {
  readonly handleId: string;
  readonly generation: string;
}
/** A profile probe can run independently. An attached read always requires matching sessions. */
export interface AntigravityQuotaRequest {
  readonly scope: "attached" | "profile";
  readonly handles: readonly AntigravityQuotaHandle[];
  readonly observationId?: string;
}
export interface AntigravityQuotaObservation {
  readonly ageMs: number;
  readonly observationId: string;
  readonly usage: BackendAccountUsageReport;
  readonly handles: readonly AntigravityQuotaHandle[];
}
/** Closing a remote proxy releases its attachment, never its persistent host. */
export interface AntigravityPort {
  readAccountUsage(input: AntigravityQuotaRequest, signal: AbortSignal): Promise<AntigravityQuotaObservation | null>;
  /** A successor execution-host service proves the bound runtime retired with its predecessor. */
  readonly serviceReplaced?: boolean;
  connect(signal?: AbortSignal): Promise<{ readonly runtimeId: string; readonly version: string }>;
  catalog(input: { readonly cwd: string }, signal?: AbortSignal): Promise<AntigravitySetup>;
  create(input: AntigravitySessionLaunch & { readonly cwd: string; readonly operationId: string; readonly title?: string }, signal?: AbortSignal): Promise<AntigravityIdentity>;
  acknowledgeCreation(input: AntigravityIdentity & { readonly operationId: string }, signal?: AbortSignal): Promise<void>;
  listSessions(input: { readonly cwd: string; readonly cursor?: string }, signal?: AbortSignal): Promise<{ readonly sessions: readonly AntigravitySessionSummary[]; readonly cursor?: string }>;
  /** Null proves the exact requested native revision is still current. */
  readHistory(input: AntigravityIdentity & { readonly knownRevision?: string }, signal?: AbortSignal): Promise<AntigravityHistory | null>;
  attach(input: AntigravityIdentity & AntigravitySessionLaunch, signal?: AbortSignal): Promise<AntigravityAttachment>;
  probeArchiveOwner(input: AntigravityIdentity, signal?: AbortSignal): Promise<AntigravityArchiveProbe | null>;
  readRetiredArchive(input: AntigravityIdentity & { readonly ownerKey: string }, signal?: AbortSignal): Promise<AntigravityRetiredArchive | null>;
  releaseArchiveClaim(input: AntigravityArchiveOwner, signal?: AbortSignal): Promise<void>;
  confirmArchiveCut(input: AntigravityArchiveOwner & { throughSequence: number; nativeRevision: string }, signal?: AbortSignal): Promise<boolean>;
  readArchiveState(input: AntigravityArchiveOwner, signal?: AbortSignal): Promise<AntigravityArchiveState>;
  attachExisting(input: AntigravityIdentity & { readonly expected?: AntigravityArchiveOwner }, signal?: AbortSignal): Promise<AntigravityAttachment | null>;
  request(input: { readonly handleId: string; readonly operationId: string; readonly command: AntigravityCommand }, signal?: AbortSignal): Promise<AntigravityOutcome>;
  outcome(input: { readonly handleId: string; readonly operationId: string }, signal?: AbortSignal): Promise<AntigravityOutcome>;
  acknowledgeOperation(input: { readonly handleId: string; readonly operationId: string; readonly archiveGeneration?: string }, signal?: AbortSignal): Promise<void>;
  observe(input: { readonly handleId: string; readonly afterSequence: number }, signal?: AbortSignal): Promise<AntigravityObservation>;
  acknowledge(input: { readonly handleId: string; readonly throughSequence: number }, signal?: AbortSignal): Promise<void>;
  release(input: { readonly handleId: string }, signal?: AbortSignal): Promise<void>;
  retireSession(input: AntigravityIdentity & { readonly expected?: AntigravityArchiveOwner; readonly settledNativeRevision?: string }, signal?: AbortSignal): Promise<"retired" | "absent" | "busy" | "undelivered">;
  inspect(signal?: AbortSignal): Promise<AntigravityInspection>;
  stop(input: { readonly expectedRevision: string; readonly force: boolean }, signal?: AbortSignal): Promise<void>;
  close(): Promise<void>;
}
export class AntigravityError extends Error {
  constructor(readonly code: string, readonly delivery: AntigravityFailure["delivery"] = "not_sent", options?: ErrorOptions) {
    super(code, options); this.name = "AntigravityError";
  }
}
