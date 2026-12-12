import { buildProductionSidecarArtifact, buildProductionOutboundConnector, startProductionSshServer, terminateChild } from "./production-carrier-fixture.js";
import { AuthenticationRepository } from "../../src/server/authentication/authentication-repository.js";
import Database from "better-sqlite3";
import { threadArchiveImpactSchema } from "../../src/shared/protocol/api.js";
import { SingleUserIdentityProvider } from "../../src/server/identity/identity-provider.js";
import { loadOrCreateToolProvenanceKey, deriveSidecarInstallationIdentity } from "../../src/server/security/installation-secret.js";
import { execFile as execFileCallback, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { LIVE_CLAUDE_EFFORT, LIVE_CLAUDE_MODEL } from "./live-claude-model.js";
import { encodeClaudeModelSetting } from "../../src/server/backends/claude/claude-model-effort-catalog.js";
import { buildToolDisabledWorker } from "./live-claude-worker.js";
import path from "node:path";
import { promisify } from "node:util";
import { OUTBOUND_CLAUDE_AUTH_STATUS, type OutboundClaudeFixtureEvent } from "./outbound-claude-sdk-fixture.js";
import { normalizedThreadSnapshotSchema, threadEventEnvelopeSchema } from "../../src/shared/protocol/conversation.js";
import { OutboundCodexFixture } from "./outbound-codex-fixture.js";
import { decodeCodexModelSetting } from "../../src/server/backends/codex/codex-setting-values.js";
import { terminalAdmissionSchema, terminalResourceSchema, terminalServerFrameSchema, decodeTerminalBinaryFrame, encodeTerminalBinaryFrame, TERMINAL_WEBSOCKET_PATH, TERMINAL_WEBSOCKET_PROTOCOL, type TerminalServerFrame, type TerminalResource } from "../../src/shared/protocol/terminals.js";
import { WebSocket } from "ws";
import { expect } from "vitest";
import { OUTBOUND_RUNTIME_PATH, OUTBOUND_RUNTIME_PROTOCOL } from "../../src/internal/outbound-protocol.js";
import { readSidecarManagementRecord, writeSidecarManagementRecord } from "../../src/internal/sidecar-protocol/service-management-channel.js";
import { sidecarManagementResponseSchema, type SidecarServiceScope } from "../../src/internal/sidecar-protocol/service-management-v1.js";
import { startProductionApplication, type RunningApplication } from "../../src/server/production-application.js";
import { loadSidecarArtifactRegistration, type SidecarArtifactRegistration } from "../../src/server/sidecar/sidecar-artifact.js";
import { inspectAtEndpoint } from "../../src/server/sidecar/persistent-sidecar-bootstrap.js";
import { persistentSidecarPaths } from "../../src/server/sidecar/persistent-sidecar-paths.js";
import { sidecarSocketByteStream } from "../../src/server/sidecar/sidecar-socket-byte-stream.js";
import { normalizedApplicationSessionSchema, normalizedApplicationSnapshotSchema } from "../../src/shared/protocol/application.js";
import { configurationSnapshotSchema, configurationLifecycleImpactSchema, configurationLifecycleResultSchema } from "../../src/shared/protocol/configuration-admin.js";
import { acceptHostRegistrationResultSchema, hostPairingListSchema } from "../../src/shared/protocol/host-pairing.js";
import { terminateProcessesReferencing } from "./process-cleanup.js";
import { writeFreshStateDatabase } from "./database-snapshot.js";

// Shared by the outbound production composition test files. Vitest isolates
// each file's module graph, so every file has its own cleanup list.
const execFile = promisify(execFileCallback);
export const cleanups: (() => Promise<void>)[] = [];

/** Runs and clears the registered cleanups; register it with `afterEach`. */
export async function runOutboundCleanups(): Promise<void> {
  const failures: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup(); } catch (error) { failures.push(error); }
  }
  if (failures.length > 0) throw failures[0];
}

export function parseCompleteClaudeEvents(content: string): OutboundClaudeFixtureEvent[] {
  // The worker appends newline-delimited records. A concurrent read can stop
  // during the last append, so only its newline makes a record complete.
  return content.split("\n").slice(0, -1).filter(Boolean)
    .map(line => JSON.parse(line) as OutboundClaudeFixtureEvent);
}

export class OutboundFixture {
  sshServer?: Awaited<ReturnType<typeof startProductionSshServer>>;
  application: RunningApplication | undefined;
  connector: ChildProcess | undefined;
  codex: OutboundCodexFixture | undefined;
  readonly codexFixtures: OutboundCodexFixture[] = [];
  environmentId = "";
  readonly terminalIds: string[] = [];
  readonly terminalProducerId = randomUUID();
  readonly viewers = new Set<WebSocket>();
  readonly threadStreams = new Set<AbortController>();
  readonly threadStreamTasks = new Set<Promise<void>>();
  readonly threadStreamErrors: string[] = [];
  readonly threadStreamDiagnostics: string[] = [];
  serviceScope: SidecarServiceScope | undefined;
  port = 0;
  logs = "";
  readonly authentication: AuthenticationRepository;
  readonly credential: string;
  private enrolledConnector = false;
  private constructor(readonly directory: string, readonly hostHome: string, readonly workspace: string,
    readonly configurationPath: string, readonly stateDirectory: string, readonly connectorPath: string, readonly artifact: SidecarArtifactRegistration) {
      this.authentication = new AuthenticationRepository(stateDirectory);
      const pairing = this.authentication.createPairing({ kind: "management" });
      this.credential = this.authentication.exchangePairing({ token: pairing.token, clientName: "Outbound fixture", kind: "device" })!.credential;
    }
  get url() { return `http://127.0.0.1:${this.port}`; }
  static async create(worker: "release" | "offline" | "live" = "release") {
    // Keep the fake provider UDS short on macOS too; the host HOME remains
    // long enough to cover the old agent CLI endpoint length regression.
    const directory = await mkdtemp(path.join(await realpath("/tmp"), "sedes-out-prod-"));
    try {
      const hostHome = path.join(directory, "host");
      const workspace = path.join(hostHome, "workspace");
      await mkdir(workspace, { recursive: true, mode: 0o700 });
      await chmod(hostHome, 0o700);
      await writeFile(path.join(workspace, "example.txt"), "before\n");
      await mkdir(path.join(workspace, "extra"));
      await writeFile(path.join(workspace, "extra", "nested.txt"), "supplemental\n");
      await execFile("git", ["init", "--quiet", workspace]);
      await execFile("git", ["-C", workspace, "add", "."]);
      await execFile("git", ["-C", workspace, "-c", "user.name=Outbound Fixture", "-c", "user.email=fixture@example.test", "commit", "--quiet", "-m", "Fixture"]);
      const configurationPath = path.join(directory, "server.json");
      await writeFile(configurationPath, JSON.stringify({ schemaVersion: 11, packagedClients: [] }));
      const artifactDirectory = path.join(directory, "artifact");
      const artifact = worker !== "release" ? await (async () => {
        const { NODE_ENV: _nodeEnvironment, ...buildEnvironment } = process.env;
        const installed = worker === "live" ? await buildToolDisabledWorker(directory, path.join(directory, "claude-audit.jsonl")) : undefined;
        await execFile(process.execPath, ["tests/support/build-outbound-claude-sidecar-fixture.mjs", artifactDirectory, ...(installed ? [installed.executablePath] : [])], { cwd: process.cwd(), env: buildEnvironment, maxBuffer: 2 * 1024 * 1024 });
        return loadSidecarArtifactRegistration(path.join(artifactDirectory, "manifest.json"));
      })() : await buildProductionSidecarArtifact(artifactDirectory);
      const connectorPath = path.join(directory, "connector.mjs");
      await buildProductionOutboundConnector(connectorPath);
      writeFreshStateDatabase(path.join(directory, "main"));
      return new OutboundFixture(directory, hostHome, workspace, configurationPath, path.join(directory, "main"), connectorPath, artifact);
    } catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
  }
  async startBusyHost(carrier: "outbound" | "ssh", agentTools = false) {
    const operations = { kind: "sidecar" as const, enabledCapabilities: [
      "interactive_terminal" as const, ...(agentTools ? ["agent_tools_cli" as const] : []),
    ] };
    if (carrier === "ssh") {
      const binDirectory = path.join(this.directory, "bin");
      await mkdir(binDirectory);
      this.sshServer = await startProductionSshServer({ directory: this.directory, binDirectory, remoteHome: this.hostHome });
      const originalPath = process.env.PATH;
      process.env.PATH = `${binDirectory}${path.delimiter}${originalPath ?? ""}`;
      cleanups.push(async () => { if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath; });
      await this.startMain();
      const saved = await this.configuration();
      this.environmentId = randomUUID();
      const database = new Database(path.join(this.stateDirectory, "overlay.sqlite"), { readonly: true });
      try {
        this.serviceScope = { ...new SingleUserIdentityProvider(database).getScope(),
          installationId: deriveSidecarInstallationIdentity(await loadOrCreateToolProvenanceKey(this.stateDirectory)), executionEnvironmentId: this.environmentId };
      } finally { database.close(); }
      saved.configuration.executionEnvironments.push({ kind: "ssh", id: this.environmentId, label: "Disposable SSH host",
        hostAlias: "sedes-production-fixture", connectionCompression: true, workspaceRoots: [this.workspace], operations });
      await this.json("/api/configuration", "PUT", { mutationId: randomUUID(), expectedRevision: saved.revision, configuration: saved.configuration });
      await this.waitFor(async () => (await this.configuration()).runtimes.some(runtime =>
        runtime.resourceId === this.environmentId && runtime.supportedActions.includes("connect")));
      const current = await this.configuration();
      const environment = current.runtimes.find(runtime => runtime.resourceId === this.environmentId)!;
      if (environment.connectionState !== "connected") await this.json("/api/configuration/lifecycle", "POST", {
        mutationId: randomUUID(), resourceKind: "environment", resourceId: this.environmentId, action: "connect",
        expectedRevision: current.revision, expectedIncarnation: environment.incarnation, impactToken: null,
      });
    } else {
      await this.startMain();
      this.startConnector();
      await this.waitFor(async () => (await this.pairings()).registrations.length === 1);
      const pending = (await this.pairings()).registrations[0]!;
      const accepted = acceptHostRegistrationResultSchema.parse(await this.json("/api/host-registrations/accept", "POST", {
        mutationId: randomUUID(), registrationId: pending.id, expectedRegistrationRevision: pending.revision,
        expectedConfigurationRevision: (await this.configuration()).revision, label: "Disposable paired host", workspaceRoots: [this.workspace], operations,
      }));
      this.environmentId = accepted.pairing.executionEnvironmentId;
      await this.waitFor(async () => { try { await this.readBinding(); return true; } catch { return false; } });
    }
    await this.waitFor(async () => (await this.snapshot()).environments.some(environment => environment.id === this.environmentId && environment.available));
  }

  async createThread(workspaceId: string, targetId: string, title: string, live?: "luna" | "haiku") {
    let threadId: string | undefined;
    await this.waitFor(async () => {
      const response = await this.request("/api/threads", "POST", { workspaceId, title,
        executionWorkspace: { kind: "direct" }, configuration: { kind: "custom", targetId } });
      const body = await response.json() as { threadId?: string; error?: { code: string; retryable: boolean } };
      // A probe can temporarily withdraw a target while the previous draft's settings settle.
      if (response.status === 503 && body.error?.code === "runtime_unavailable" && body.error.retryable) return false;
      expect(response.ok, JSON.stringify(body)).toBe(true);
      threadId = body.threadId;
      return true;
    });
    if (!threadId) throw new Error("outbound_fixture_thread_missing");
    const route = `/api/threads/${threadId}`;
    let snapshot = await this.thread(threadId);
    for (const settingId of ["model", "thinking_level"] as const) {
      const options = snapshot.capabilities.settings.find(setting => setting.id === settingId)?.options.filter(option => option.available) ?? [];
      const option = options.find(option => !live || (settingId === "model"
        ? (live === "haiku" ? option.value === encodeClaudeModelSetting(LIVE_CLAUDE_MODEL, LIVE_CLAUDE_EFFORT)
          : decodeCodexModelSetting(option.value).modelId === "gpt-5.6-luna")
        : option.value === "low"));
      if (!option) {
        if (live) throw new Error(`live_settings_missing_${settingId}`);
        continue;
      }
      await this.json(`${route}/operations`, "POST", { kind: "perform", mutationId: randomUUID(), expectedThreadRevision: snapshot.thread.threadRevision,
        expectedSettingsRevision: snapshot.settings.revision, operation: { action: "set_setting", settingId, value: option.value } });
      snapshot = await this.thread(threadId);
    }
    return threadId;
  }
  async submit(workspaceId: string, targetId: string, text: string, live?: "luna" | "haiku") {
    const threadId = await this.createThread(workspaceId, targetId, text, live);
    const route = `/api/threads/${threadId}`;
    let snapshot = await this.thread(threadId);
    await this.json(`${route}/draft`, "PUT", { text, contextExcerpts: [], attachmentIds: [], taskReferenceIds: [], expectedRevision: snapshot.draft.revision });
    snapshot = await this.thread(threadId);
    await this.openThreadEvents(threadId);
    const delivery = await this.json(`${route}/operations`, "POST", { kind: "deliver", mode: "submit", mutationId: randomUUID(),
      expectedThreadRevision: snapshot.thread.threadRevision, expectedDraftRevision: snapshot.draft.revision });
    expect(delivery, `Delivery: ${JSON.stringify(delivery)}; fixture: ${JSON.stringify(this.codex?.requests.map(request => request.method))} ${this.codex?.errors.map(String).join(",")}`).toMatchObject({ status: "delivery_accepted" });
    await this.openThreadEvents(threadId);
    return threadId;
  }
  async startMain() {
    this.application = await startProductionApplication({ ...process.env, APP_STATE_DIR: this.stateDirectory,
      SEDES_CONFIG_FILE: this.configurationPath, PORT: String(this.port) }, { sidecarArtifactRegistration: this.artifact, ...(this.sshServer ? { sidecarAccountHomeForTests: this.hostHome } : {}) });
    this.port = this.application.listening.port;
  }
  async addCodexBackend(id = "outbound-codex", liveSocket?: string) {
    const socketPath = liveSocket ?? path.join(this.hostHome, `${id}.sock`);
    if (!liveSocket) {
      const codex = await OutboundCodexFixture.start(socketPath, { codexHome: path.join(this.hostHome, `.${id}`), workspacePath: this.workspace });
      this.codex ??= codex;
      this.codexFixtures.push(codex);
    }
    const backendId = `${id}-backend`;
    const snapshot = await this.configuration();
    const configuration = snapshot.configuration;
    configuration.backends.push({ id: backendId, kind: "codex_app_server", label: id, enabled: true, modelPolicy: liveSocket ? { type: "allowlist", allowed: [{ modelIds: ["gpt-5.6-luna"], reasoningEfforts: ["low"] }] } : { type: "catalog" }, moduleConfiguration: {
      connection: { ownership: "external", channel: { type: "unix_websocket", socketPath } },
      policy: { allowedSandboxModes: ["read-only"], allowedNetworkAccess: ["disabled"], allowedApprovalPolicies: ["never"], allowedApprovalReviewers: ["user"] },
    } });
    configuration.targets.push({ id, kind: "codex_app_server", label: id, backendInstanceId: backendId, executionEnvironmentId: this.environmentId, enabled: true, moduleConfiguration: { defaults: { sandboxMode: "read-only", networkAccess: "disabled", approvalPolicy: "never", approvalReviewer: "user", model: liveSocket ? { type: "fixed", modelId: "gpt-5.6-luna" } : { type: "catalogDefault" } } } });
    configuration.defaultTargetId = id;
    await this.json("/api/configuration", "PUT", { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
    await this.waitFor(async () => (await this.snapshot()).executionTargets.some(target => target.backendInstanceId === backendId && target.available));
    return (await this.snapshot()).executionTargets.find(target => target.backendInstanceId === backendId && target.available)!.id;
  }
  async addClaudeBackend(live?: { executablePath: string; configDirectory: string }) {
    const configDirectory = live?.configDirectory ?? path.join(this.hostHome, "claude-config");
    const executablePath = live?.executablePath ?? path.join(this.hostHome, "claude-fixture");
    if (!live) {
      await mkdir(configDirectory, { mode: 0o700 });
      // Only the documented version/auth commands are supplied by this executable.
      await writeFile(executablePath, `#!${process.execPath}
if (process.argv.slice(2).join(" ") === "--version") console.log("2.1.287 (Claude Code)");
else if (process.argv.slice(2).join(" ") === "auth status --json") console.log(JSON.stringify(${JSON.stringify(OUTBOUND_CLAUDE_AUTH_STATUS)}));
else process.exit(64);
`, { mode: 0o700 });
    }
    const snapshot = await this.configuration();
    const configuration = snapshot.configuration;
    configuration.backends.push({ id: "outbound-claude-backend", kind: "claude_agent_sdk", label: "Remote Claude", enabled: true, modelPolicy: { type: "catalog" }, moduleConfiguration: {
      executablePath, configDirectory, initializationTimeoutMs: live ? 30_000 : 10_000, permissionPolicy: { allowedModes: [live ? "dontAsk" : "default"] },
    } });
    configuration.targets.push({ id: "outbound-claude", kind: "claude_agent_sdk", label: "Remote Claude fixture", backendInstanceId: "outbound-claude-backend", executionEnvironmentId: this.environmentId, enabled: true, moduleConfiguration: { defaults: { permissionMode: live ? "dontAsk" : "default" } } });
    configuration.defaultTargetId = "outbound-claude";
    await this.json("/api/configuration", "PUT", { mutationId: randomUUID(), expectedRevision: snapshot.revision, configuration });
    await this.waitFor(async () => {
      const state = await this.snapshot();
      return state.executionTargets.some(target => target.id === state.defaultNewThreadTargetId && target.backend.brand === "claude" && target.available);
    });
    return (await this.snapshot()).defaultNewThreadTargetId!;
  }
  async claudeEvents(): Promise<OutboundClaudeFixtureEvent[]> {
    const content = await readFile(path.join(this.hostHome, "claude-config", ".outbound-claude-events.jsonl"), "utf8").catch(() => "");
    return parseCompleteClaudeEvents(content);
  }
  async archiveFromSidebar(id: string) {
    const route = `/api/threads/${id}/inventory`;
    const summary = (await this.snapshot()).threads.find(thread => thread.id === id)!;
    const impact = threadArchiveImpactSchema.parse(await this.json(`${route}/archive-impact`));
    expect(impact.archiveOnly).toEqual({ available: true });
    return this.request(route, "PATCH", {
      action: "archive", mutationId: randomUUID(), expectedRevision: summary.inventoryRevision,
      expectedOpenTaskSnapshot: impact.openTasks.root.snapshot, expectedStashedPromptCount: impact.stashedPrompts.root,
      expectedPendingQuestionCount: impact.pendingQuestions.root, executionWorkspaceDisposition: { kind: "keep" },
    });
  }
  async thread(threadId: string) { return normalizedThreadSnapshotSchema.parse(await this.json(`/api/threads/${threadId}?activityDetail=full`)); }
  async stopBackend(resourceId = "outbound-codex-backend") {
    for (let attempt = 0; attempt < 3; attempt++) {
      const expectedRevision = (await this.configuration()).revision;
      const identity = { resourceKind: "backend", resourceId, action: "stop", expectedRevision };
      const impact = configurationLifecycleImpactSchema.parse(await this.json("/api/configuration/lifecycle/impact", "POST", identity));
      const mutationId = randomUUID();
      const result = configurationLifecycleResultSchema.parse(await this.json("/api/configuration/lifecycle", "POST", { ...identity, mutationId, expectedIncarnation: impact.incarnation, impactToken: impact.token }));
      expect(await this.json(`/api/configuration/lifecycle/${mutationId}`)).toEqual(result);
      if (result.state === "rejected") continue;
      expect(result.state, JSON.stringify({ result, service: result.state === "applied" ? undefined : await this.serviceStatus(), claudeEvents: result.state === "applied" ? undefined : (await this.claudeEvents()).filter(event => event.sendCount > 0) })).toBe("applied");
      return;
    }
    throw new Error("fixture_backend_stop_confirmation_unstable");
  }
  async openThreadEvents(threadId: string) {
    const controller = new AbortController();
    this.threadStreams.add(controller);
    const response = await fetch(`${this.url}/api/threads/${threadId}/events?activityDetail=full`, { signal: controller.signal, headers: { Authorization: `Bearer ${this.credential}` } });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body!.getReader();
    // Keep the same runtime subscription a browser owns while its thread is open.
    // GET snapshots alone are ephemeral readers and do not retain live events.
    const task = (async () => { try {
      let pending = "";
      const decoder = new TextDecoder();
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        pending += decoder.decode(chunk.value, { stream: true });
        if (pending.length > 2 * 1024 * 1024) throw new Error("fixture_thread_sse_frame_too_large");
        while (pending.includes("\n\n")) {
          const end = pending.indexOf("\n\n");
          const frame = pending.slice(0, end); pending = pending.slice(end + 2);
          const data = frame.split("\n").find(line => line.startsWith("data: "))?.slice(6);
          if (data && frame.split("\n").includes("event: thread")) {
            const { event } = threadEventEnvelopeSchema.parse(JSON.parse(data));
            const detail = event.type === "snapshot" ? { type: event.type, runState: event.snapshot.runState, interactions: event.snapshot.interactions } : event;
            this.threadStreamDiagnostics.push(JSON.stringify(detail).slice(0, 2000));
            if (this.threadStreamDiagnostics.length > 32) this.threadStreamDiagnostics.shift();
          } else if (data && frame.includes("event: thread-load-error")) {
            throw new Error(`fixture_thread_stream_load_failed: ${data.slice(0, 2000)}`);
          }
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        this.threadStreamErrors.push(String(error).slice(0, 2000));
        if (this.threadStreamErrors.length > 16) this.threadStreamErrors.shift();
      }
    } finally { reader.releaseLock(); this.threadStreams.delete(controller); } })();
    const tracked = task.finally(() => { this.threadStreamTasks.delete(tracked); });
    this.threadStreamTasks.add(tracked);
  }
  async closeThreadEvents() {
    for (const controller of this.threadStreams) controller.abort();
    this.threadStreams.clear();
    await Promise.all([...this.threadStreamTasks]);
  }
  async stopMain() { await this.closeThreadEvents(); const application = this.application; this.application = undefined; await application?.close(); }
  startConnector(resumePairing = false) {
    if (this.connector) throw new Error("fixture_connector_already_running");
    const enrollment = !this.enrolledConnector || resumePairing ? ["--pairing-code", this.authentication.createPairing({ kind: "sidecar" }).token] : [];
    this.enrolledConnector = true;
    const child = spawn(process.execPath, [this.connectorPath, "connect", "--server", this.url, "--state-directory", path.join(this.hostHome, "connector"), ...enrollment, ...(resumePairing ? ["--resume-pairing"] : [])],
      { env: { ...process.env, HOME: this.hostHome, USERPROFILE: this.hostHome }, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout?.on("data", data => { this.logs += data.toString(); });
    child.stderr?.on("data", data => { this.logs += data.toString(); });
    this.connector = child;
  }
  async stopConnector() {
    const child = this.connector; this.connector = undefined;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
    try { await exited; } finally { clearTimeout(timer); }
  }
  async request(route: string, method = "GET", body?: unknown) {
    const headers: Record<string, string> = { Authorization: `Bearer ${this.credential}` };
    if (method !== "GET") {
      const session = normalizedApplicationSessionSchema.parse(await (await fetch(`${this.url}/api/application/session`, { headers })).json());
      headers["X-CSRF-Token"] = session.csrfToken; headers["Content-Type"] = "application/json";
    }
    return fetch(`${this.url}${route}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000) });
  }
  async json(route: string, method = "GET", body?: unknown): Promise<unknown> {
    const response = await this.request(route, method, body);
    const value: unknown = await response.json();
    expect([200, 201], `${route}: ${response.status} ${JSON.stringify(value)}\nConnector: ${this.logs}\nThread SSE: ${this.threadStreamDiagnostics.join("\n")}\nClaude: ${JSON.stringify((await this.claudeEvents()).filter(event => !["startup_probe", "query_open", "query_close"].includes(event.event)))}`).toContain(response.status);
    return value;
  }
  async pairings() { return hostPairingListSchema.parse(await this.json("/api/host-registrations")); }
  async configuration() { return configurationSnapshotSchema.parse(await this.json("/api/configuration")); }
  async snapshot() { return normalizedApplicationSnapshotSchema.parse(await this.json("/api/application/snapshot")); }
  async readBinding() {
    const value = JSON.parse(await readFile(path.join(this.hostHome, "connector", "identity.json"), "utf8")) as { binding: { scope: SidecarServiceScope } };
    this.serviceScope = value.binding.scope;
  }
  async serviceStatus() {
    if (!this.serviceScope) return undefined;
    return inspectAtEndpoint(persistentSidecarPaths(this.hostHome, process.getuid!(), this.serviceScope).endpointPath, this.serviceScope);
  }
  async waitFor(predicate: () => Promise<boolean>, pollMilliseconds = 50, timeoutMilliseconds = 20_000) {
    const deadline = Date.now() + timeoutMilliseconds;
    while (Date.now() < deadline) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, pollMilliseconds)); }
    throw new Error(`outbound_fixture_timeout\n${this.logs}\nThread SSE: ${this.threadStreamDiagnostics.join("\n")}\nThread stream errors: ${this.threadStreamErrors.join("\n")}\nCodex:${JSON.stringify(this.codex?.requests.slice(-32).map(request => request.method))} Errors:${this.codex?.errors.map(String).join(", ")}\nService:${JSON.stringify(await this.serviceStatus())}\nSnapshot:${JSON.stringify(await this.snapshot())}\n${JSON.stringify(await this.configuration())}`);
  }
  async stopSidecar() {
    const scope = this.serviceScope;
    if (!scope) return;
    for (let attempt = 0; attempt < 20; attempt++) {
      const status = await this.serviceStatus();
      if (!status || status.state === "stopped") return;
      const stream = sidecarSocketByteStream(connect(persistentSidecarPaths(this.hostHome, process.getuid!(), scope).endpointPath));
      try {
        const requestId = randomUUID();
        await writeSidecarManagementRecord(stream, { managementVersion: 1, requestId, scope, operation: "stop",
          expectedServiceIncarnation: status.serviceIncarnation, controllerEpoch: status.controllerEpoch,
          expectedConfiguration: status.desiredConfiguration, expectedResourcesFingerprint: status.resourcesFingerprint, force: true });
        const response = await readSidecarManagementRecord(stream, sidecarManagementResponseSchema, AbortSignal.timeout(5_000));
        if (response.value.outcome === "ok") return;
        if (response.value.outcome !== "error" || response.value.code !== "sidecar_service_confirmation_stale" || attempt === 19) throw new Error(`fixture_stop_failed:${JSON.stringify(response.value)}`);
      } finally { await stream.close("fixture_stop"); }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  async close() {
    const failures: unknown[] = [];
    const attempt = async (step: () => Promise<unknown>) => {
      try { await step(); } catch (error) { failures.push(error); }
    };
    await this.readBinding().catch(() => undefined);
    for (const socket of this.viewers) socket.terminate();
    if (this.application) for (const id of this.terminalIds) {
      try {
        const current = terminalResourceSchema.parse(await this.json(`/api/terminals/${id}`));
        await this.json(`/api/terminals/${id}/actions/end`, "POST", { mutationId: randomUUID(), expectedRevision: current.lifecycleRevision });
      } catch { /* Already ended terminals have no live owned process. */ }
    }
    await attempt(() => this.stopConnector());
    await attempt(() => this.stopMain());
    const scope = this.serviceScope;
    await attempt(() => this.stopSidecar());
    // A failed, unconfirmed, or never-attempted stop (the binding may not have
    // been written yet) must not leave the detached `sedes service daemon`
    // running with ppid 1: every fixture process runs from this directory.
    await attempt(() => terminateProcessesReferencing(this.directory));
    if (scope) await attempt(() => rm(persistentSidecarPaths(this.hostHome, process.getuid!(), scope).socketDirectory, { recursive: true, force: true }));
    if (this.sshServer) await attempt(() => terminateChild(this.sshServer!.child));
    for (const codex of this.codexFixtures) await attempt(() => codex.close());
    await attempt(async () => this.authentication.close());
    await attempt(() => rm(this.directory, { recursive: true, force: true }));
    if (failures.length > 0) throw failures[0];
  }
}

export async function rejectUnissuedRuntime(url: string, credential: string): Promise<boolean> {
  const socket = new WebSocket(url.replace("http:", "ws:") + OUTBOUND_RUNTIME_PATH, [OUTBOUND_RUNTIME_PROTOCOL, "x".repeat(43)], { headers: { Authorization: `Bearer ${credential}` } });
  return new Promise<boolean>(resolve => {
    const timer = setTimeout(() => { socket.terminate(); resolve(false); }, 5_000);
    socket.once("open", () => { clearTimeout(timer); socket.close(); resolve(false); });
    socket.once("error", () => { clearTimeout(timer); resolve(true); });
  });
}

export class TerminalViewer {
  output = "";
  readonly frames: TerminalServerFrame[] = [];
  private lastSentInputSeq = 0;
  private constructor(readonly fixture: OutboundFixture, readonly socket: WebSocket, readonly terminal: TerminalResource, readonly producerId: string) {}
  static async open(fixture: OutboundFixture, terminal: TerminalResource): Promise<TerminalViewer> {
    const deadline = Date.now() + 20_000;
    // A host becomes reachable before its retained terminal finishes
    // controller recovery; browser clients obtain a fresh admission on retry.
    while (true) {
      const viewer = await TerminalViewer.attempt(fixture, terminal);
      if (viewer.frames.some(frame => frame.type === "caught_up")) return viewer;
      await viewer.close();
      if (Date.now() >= deadline) throw new Error(`terminal_attach_failed:${fixture.logs}:${JSON.stringify(viewer.frames)}`);
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
  private static async attempt(fixture: OutboundFixture, terminal: TerminalResource) {
    const producerId = fixture.terminalProducerId;
    const admission = terminalAdmissionSchema.parse(await fixture.json(`/api/terminals/${terminal.terminalId}/admissions`, "POST", { producerId, requestedRole: "controller", emulator: { family: "ghostty-web", version: "0.4.0", unicodeVersion: "11", restoreFormat: "ansi-checkpoint-v1" }, restore: { kind: "checkpoint" } }));
    const socket = new WebSocket(fixture.url.replace("http:", "ws:") + TERMINAL_WEBSOCKET_PATH, [TERMINAL_WEBSOCKET_PROTOCOL, admission.token], { origin: fixture.url, headers: { Authorization: `Bearer ${fixture.credential}`, "Sec-Fetch-Mode": "websocket", "Sec-Fetch-Site": "same-origin" } });
    const viewer = new TerminalViewer(fixture, socket, terminal, producerId);
    fixture.viewers.add(socket);
    socket.once("close", (code, reason) => { fixture.viewers.delete(socket); fixture.logs += `terminal_close:${code}:${reason.toString()}\n`; });
    socket.on("message", (data, binary) => {
      const frame = binary ? (() => { const decoded = decodeTerminalBinaryFrame(Buffer.from(data as Buffer)); return terminalServerFrameSchema.parse({ ...(decoded.header as object), data: Buffer.from(decoded.payload).toString("base64url") }); })() : terminalServerFrameSchema.parse(JSON.parse(data.toString()));
      viewer.frames.push(frame);
      if (frame.type === "output" || frame.type === "snapshot_chunk") viewer.output += Buffer.from(frame.data, "base64url").toString();
      if (frame.type === "snapshot_chunk") viewer.send({ type: "ack_snapshot", checkpointSeq: frame.checkpointSeq, chunkIndex: frame.chunkIndex });
      if (frame.type === "output") viewer.send({ type: "ack_output", appliedSeq: frame.seq });
    });
    socket.on("error", error => { fixture.logs += `terminal:${error.message}\n`; });
    try { await fixture.waitFor(async () => socket.readyState === WebSocket.CLOSED || viewer.frames.some(frame => frame.type === "caught_up")); }
    catch (error) { throw new Error(`terminal_attach_failed:${JSON.stringify(viewer.frames)}`, { cause: error }); }
    return viewer;
  }
  send(frame: object) { this.socket.send(JSON.stringify({ v: 2, terminalId: this.terminal.terminalId, incarnationId: this.terminal.incarnationId, ...frame })); }
  async command(command: string) {
    const control = this.frames.findLast(frame => frame.type === "attached" || frame.type === "control_changed");
    if (!control || !("controllerEpoch" in control)) throw new Error("fixture_terminal_no_control");
    const inputSeq = Math.max(this.lastSentInputSeq, control.lastAcceptedInputSeq) + 1;
    this.lastSentInputSeq = inputSeq;
    this.socket.send(encodeTerminalBinaryFrame("input", { v: 2, type: "input", terminalId: this.terminal.terminalId, incarnationId: this.terminal.incarnationId, controllerEpoch: control.controllerEpoch, producerId: this.producerId, inputSeq }, Buffer.from(command)));
    await this.fixture.waitFor(async () => this.frames.some(frame => frame.type === "input_result" && frame.inputSeq === inputSeq));
    expect(this.frames.find(frame => frame.type === "input_result" && frame.inputSeq === inputSeq), this.fixture.logs).toMatchObject({ type: "input_result", inputSeq, outcome: "accepted" });
  }
  async close() {
    if (this.socket.readyState === WebSocket.CLOSED) return;
    const closed = new Promise<void>(resolve => this.socket.once("close", () => resolve()));
    this.socket.close();
    await closed;
  }
}
