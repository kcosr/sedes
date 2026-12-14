import {
  getSessionInfo,
  listSessions,
  query,
  renameSession,
  type GetSessionInfoOptions,
  type GetSessionMessagesOptions,
  type ListSessionsOptions,
  type Options,
  type Query,
  type SDKSessionInfo,
  type SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { ClaudeChildProcessSupervisor } from "./worker/claude-child-process-supervisor.js";
import { ClaudeOuterProcessSupervisor } from "./worker/claude-outer-process-supervisor.js";
import {
  assertClaudeSdkHelperEnvironment,
  resolveClaudeExecutable,
  type ClaudeChildEnvironment,
} from "./claude-child-environment.js";
import {
  locateClaudeSessionTranscript,
  readClaudeSessionMessages,
  type ClaudeTranscriptReadOptions,
} from "./claude-native-transcript.js";
import { isRecord } from "../../../shared/json-guards.js";
import { parseClaudeQuotaAccount, type ClaudeQuotaAccount } from "./claude-quota-account.js";

export interface ClaudeCliAuthStatus {
  /** Private execution-host evidence. Never projected into the runtime protocol. */
  readonly quotaAccount?: ClaudeQuotaAccount;
  readonly loggedIn: boolean;
  readonly authMethod?: string;
  readonly apiProvider?: string;
  readonly subscriptionType?: string;
  readonly apiKeySource?: string;
}

/** The worker consumes identity locally and projects only non-identifying fields. */
export function parseClaudeCliAuthStatus(stdout: string): ClaudeCliAuthStatus {
  let decoded: unknown;
  try {
    decoded = JSON.parse(stdout);
  } catch {
    throw new Error("claude_cli_auth_status_output_invalid");
  }
  if (!isRecord(decoded) || typeof decoded.loggedIn !== "boolean") {
    throw new Error("claude_cli_auth_status_output_invalid");
  }
  const authMethod = readOptionalString(decoded, "authMethod");
  const apiProvider = readOptionalString(decoded, "apiProvider");
  const subscriptionType = readOptionalString(decoded, "subscriptionType");
  const apiKeySource = readOptionalString(decoded, "apiKeySource");
  const quotaAccount = parseClaudeQuotaAccount(decoded);
  return Object.freeze({
    ...(quotaAccount ? { quotaAccount } : {}),
    loggedIn: decoded.loggedIn,
    ...(authMethod !== undefined ? { authMethod } : {}),
    ...(apiProvider !== undefined ? { apiProvider } : {}),
    ...(subscriptionType !== undefined ? { subscriptionType } : {}),
    ...(apiKeySource !== undefined ? { apiKeySource } : {}),
  });
}

function readOptionalString(
  value: Readonly<Record<string, unknown>>,
  field: string,
): string | undefined {
  const candidate = value[field];
  if (candidate === undefined || candidate === null) return undefined;
  if (
    typeof candidate !== "string" ||
    candidate.length === 0 ||
    candidate.length > 256 ||
    /[\u0000-\u001f\u007f]/u.test(candidate)
  ) {
    throw new Error("claude_cli_auth_status_output_invalid");
  }
  return candidate;
}

/** Exact SDK release whose exported contracts this backend compiles against. */
export const CLAUDE_AGENT_SDK_RELEASE = "0.3.319";

export interface ClaudeQueryInput {
  readonly prompt: Parameters<typeof query>[0]["prompt"];
  readonly options: Options;
}

/**
 * Injectable, provider-private boundary around the official SDK and Claude
 * Code's native store. Tests fake this interface rather than recreating Claude
 * Code's private wire protocol.
 */
export interface ClaudeSdkFacade {
  readCliRelease(
    executablePath: string,
    timeoutMs: number,
    environment?: Readonly<Record<string, string | undefined>>,
    cwd?: string,
    signal?: AbortSignal,
  ): Promise<string>;
  readCliAuthStatus(
    executablePath: string,
    timeoutMs: number,
    environment?: Readonly<Record<string, string | undefined>>,
    cwd?: string,
    signal?: AbortSignal,
  ): Promise<ClaudeCliAuthStatus>;
  createQuery(input: ClaudeQueryInput): Query;
  listSessions(
    options: ListSessionsOptions,
    environment: ClaudeChildEnvironment,
  ): Promise<SDKSessionInfo[]>;
  getSessionInfo(
    sessionId: string,
    options: GetSessionInfoOptions,
    environment: ClaudeChildEnvironment,
  ): Promise<SDKSessionInfo | undefined>;
  /**
   * Sedes-owned native history read through the transcript's true tip, never
   * the SDK's leaf heuristic. `dir` is required. `resumableOnly` is
   * Sedes-private and never reaches the SDK.
   */
  getSessionMessages(
    sessionId: string,
    options: GetSessionMessagesOptions & Pick<ClaudeTranscriptReadOptions, "resumableOnly">,
    environment: ClaudeChildEnvironment,
  ): Promise<SessionMessage[]>;
  /** Whether Claude Code has a non-empty transcript for this workspace session. */
  hasSessionTranscript(
    sessionId: string,
    options: { readonly dir: string },
    environment: ClaudeChildEnvironment,
  ): Promise<boolean>;
  renameSession(
    sessionId: string,
    title: string,
    options: { readonly dir: string },
    environment: ClaudeChildEnvironment,
  ): Promise<void>;
}

export class ClaudeCliProbes {
  constructor(private readonly runProbe: ClaudeChildProcessSupervisor["executeProbe"]) {}

  async readCliRelease(
    executablePath: string,
    timeoutMs: number,
    environment?: Readonly<Record<string, string | undefined>>,
    cwd?: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const stdout = await this.runProbe({
      executablePath,
      arguments: ["--version"],
      timeoutMilliseconds: timeoutMs,
      ...(environment ? { environment } : {}),
      ...(cwd ? { cwd } : {}),
      ...(signal ? { signal } : {}),
    });
    const match = /^([^\s]+) \(Claude Code\)\s*$/u.exec(stdout);
    if (!match) throw new Error("claude_cli_release_output_invalid");
    return match[1]!;
  }

  async readCliAuthStatus(
    executablePath: string,
    timeoutMs: number,
    environment?: Readonly<Record<string, string | undefined>>,
    cwd?: string,
    signal?: AbortSignal,
  ): Promise<ClaudeCliAuthStatus> {
    const stdout = await this.runProbe({
      executablePath,
      arguments: ["auth", "status", "--json"],
      timeoutMilliseconds: timeoutMs,
      ...(environment ? { environment } : {}),
      ...(cwd ? { cwd } : {}),
      ...(signal ? { signal } : {}),
    });
    return parseClaudeCliAuthStatus(stdout);
  }
}

// Direct SDK qualification has no worker IPC. Use the same verified gates
// and cleanup with an in-process registrar. Managed workers supply their
// own supervisor, including sidecar launch evidence, in TrackedClaudeSdkFacade.
const standaloneProbe: ClaudeChildProcessSupervisor["executeProbe"] = async input => {
  const supervisor = new ClaudeChildProcessSupervisor({
    processGroupRegistrar: new ClaudeOuterProcessSupervisor({ workerPid: process.pid }),
  });
  try {
    const environment = input.environment ?? process.env;
    return await supervisor.executeProbe({
      ...input, environment,
      executablePath: input.executablePath === "claude"
        ? await resolveClaudeExecutable("claude", environment.PATH)
        : input.executablePath,
    });
  } finally {
    await supervisor.close();
  }
};

export class OfficialClaudeSdkFacade extends ClaudeCliProbes implements ClaudeSdkFacade {
  constructor() {
    super(standaloneProbe);
  }

  createQuery(input: ClaudeQueryInput): Query {
    return query({ prompt: input.prompt, options: input.options });
  }

  listSessions(
    options: ListSessionsOptions,
    environment: ClaudeChildEnvironment,
  ): Promise<SDKSessionInfo[]> {
    assertClaudeSdkHelperEnvironment(environment);
    return listSessions(options);
  }

  getSessionInfo(
    sessionId: string,
    options: GetSessionInfoOptions,
    environment: ClaudeChildEnvironment,
  ): Promise<SDKSessionInfo | undefined> {
    assertClaudeSdkHelperEnvironment(environment);
    return getSessionInfo(sessionId, options);
  }

  async getSessionMessages(
    sessionId: string,
    options: GetSessionMessagesOptions & Pick<ClaudeTranscriptReadOptions, "resumableOnly">,
    environment: ClaudeChildEnvironment,
  ): Promise<SessionMessage[]> {
    assertClaudeSdkHelperEnvironment(environment);
    const { dir, ...readOptions } = options;
    if (!dir) throw new Error("claude_session_history_directory_required");
    return await readClaudeSessionMessages(sessionId, { ...readOptions, dir }, environment);
  }

  async hasSessionTranscript(
    sessionId: string,
    options: { readonly dir: string },
    environment: ClaudeChildEnvironment,
  ): Promise<boolean> {
    assertClaudeSdkHelperEnvironment(environment);
    return (await locateClaudeSessionTranscript(sessionId, options.dir, environment)) !== undefined;
  }

  renameSession(
    sessionId: string,
    title: string,
    options: { readonly dir: string },
    environment: ClaudeChildEnvironment,
  ): Promise<void> {
    assertClaudeSdkHelperEnvironment(environment);
    return renameSession(sessionId, title, options);
  }
}
