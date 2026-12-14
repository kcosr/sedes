import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server, type ServerResponse } from "node:http";
import { link, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { OpenCodeHttpClient, openCodeEndpoint } from "../../src/server/backends/opencode/opencode-http-client.js";
import { admitOpenCodeNativeProfile, admitOpenCodeRelease, openCodeOwnedEnvironment } from "../../src/server/backends/opencode/opencode-release.js";
import { canonicalOpenCodeStore } from "../../src/server/backends/opencode/opencode-native-identity.js";
import { createOpenCodeRuntimeOwnershipLifecycle } from "../../src/server/backends/opencode/opencode-runtime-ownership.js";
import { OpenCodeRuntime } from "../../src/server/backends/opencode/opencode-runtime.js";
import { OpenCodeHostAgentTools } from "../../src/server/backends/opencode/opencode-host-agent-tools.js";
import { configurationFingerprint } from "../../src/server/config/configuration-fingerprint.js";
import { openCodeTestMutationControl } from "../helpers/opencode-native-port-fixture.js";
import { startExternalOpenCodeSidecar } from "../helpers/persistent-opencode-fixture.js";
import * as ownedProcesses from "../../src/server/backends/opencode/opencode-owned-process.js";

const roots: string[] = [];
const servers: Server[] = [];
const password = "fixture-private-password";
const authority = { tenantId: "tenant", principalId: "principal", backendInstanceId: "backend", executionEnvironmentId: "local" };
afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});
async function directory(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "opencode-runtime-test-")); roots.push(root); return root;
}
async function server(input: { authenticated?: boolean; version?: string; redirect?: string; oversized?: boolean; sessionDirectory?: string; runningSession?: string } = {}) {
  const requests: string[] = [];
  const eventStreams = new Set<ServerResponse>();
  const http = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    if (input.authenticated !== false && request.headers.authorization !== `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`) {
      response.writeHead(401).end(); return;
    }
    if (input.redirect) { response.writeHead(302, { location: input.redirect }).end(); return; }
    if (request.url === "/api/event") {
      response.writeHead(200, { "content-type": "text/event-stream" });
      eventStreams.add(response); response.once("close", () => eventStreams.delete(response));
      response.write('data: {"id":"evt_connected","type":"server.connected","data":{}}\n\n'); return;
    }
    response.setHeader("content-type", "application/json");
    if (input.runningSession && request.url === "/api/session/active") {
      response.end(JSON.stringify({ data: { [input.runningSession]: { type: "running" } } })); return;
    }
    if (input.sessionDirectory && request.url === "/api/session/ses_fixture") {
      response.end(JSON.stringify({ data: { id: "ses_fixture", projectID: "prj_fixture", title: "Fixture", location: { directory: input.sessionDirectory },
        cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, time: { created: 1, updated: 1 } } })); return;
    }
    response.end(input.oversized ? JSON.stringify("s".repeat(17 * 1024 * 1024)) : JSON.stringify({
      version: input.version ?? "2.3.0", pid: process.pid, urls: [], paths: { tmp: os.tmpdir() },
    }));
  });
  servers.push(http);
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  const address = http.address(); if (!address || typeof address === "string") throw new Error();
  return { endpoint: `http://127.0.0.1:${address.port}`, requests,
    send: (event: unknown) => { for (const response of eventStreams) response.write(`data: ${JSON.stringify(event)}\n\n`); } };
}

describe("OpenCode v2 transport admission", () => {
  it.each(["2.3.1", "2.4.0"])("rejects owned startup when CLI 2.3.0 and HTTP %s evidence disagree", async version => {
    const root = await directory(), store = path.join(root, "opencode.db"); await writeFile(store, "native history");
    const fixture = await server({ version }), client = new OpenCodeHttpClient({ endpoint: fixture.endpoint, password }), stop = vi.fn(async () => {});
    vi.spyOn(ownedProcesses, "startOpenCodeOwnedProcess").mockResolvedValue({ pid: process.pid,
      executablePath: process.execPath, runtimeVersion: "2.3.0", endpoint: fixture.endpoint, client,
      exited: new Promise(() => {}), shellEnvironment: {}, stop });
    const runtime = new OpenCodeRuntime({ installationId: "fixture", hostIncarnation: "fixture-host", authority, nativeStorePath: store,
      ownershipDirectory: root, environment: {}, connection: { ownership: "owned", channel: { type: "process_stdio" } } });
    try {
      await expect(runtime.start()).rejects.toThrow("opencode_release_incompatible");
      expect(runtime.snapshot().state).toBe("stopped"); expect(stop).toHaveBeenCalledOnce();
    } finally { await runtime.close(); }
  });
  it.each(["2.3.0", "2.3.0+vendor.1", "2.3.1+vendor.1", "3.0.0"])("admits external HTTP runtime %s through the same stable floor policy", async version => {
    const fixture = await server({ version });
    const client = new OpenCodeHttpClient({ endpoint: fixture.endpoint, password });
    try { await expect(client.info()).resolves.toMatchObject({ version }); }
    finally { client.close(); }
  });
  it.each(["1.18.30", "2.0.32", "2.1.0", "2.1.0+build.1", "2.1.1", "2.1.1+build.1", "2.2.5", "2.2.5+build.1", "2.2.6", "2.2.6+build.1", "2.2.99", "2.3.0-beta.1", "2.01.1"])("rejects incompatible external HTTP runtime %s", async version => {
    const fixture = await server({ version });
    const client = new OpenCodeHttpClient({ endpoint: fixture.endpoint, password });
    try { await expect(client.info()).rejects.toThrow("opencode_release_incompatible"); }
    finally { client.close(); }
  });
  it("records the observed runtime version and clears assessment when its same-process identity changes version", async () => {
    const root = await directory(), store = path.join(root, "opencode.db"); await writeFile(store, "native history");
    const input = { version: "2.3.1+vendor.1" }, fixture = await server(input), observeVersion = vi.fn();
    const runtime = new OpenCodeRuntime({ installationId: "fixture", hostIncarnation: "fixture-host", authority, nativeStorePath: store,
      ownershipDirectory: root, environment: {}, externalPassword: async () => password,
      onRuntimeVersionAssessment: observeVersion,
      connection: { ownership: "external", channel: { type: "http", url: fixture.endpoint } } });
    try {
      await runtime.start();
      expect(runtime.snapshot().runtimeVersion).toBe("2.3.1+vendor.1");
      expect(observeVersion).toHaveBeenLastCalledWith({ version: "2.3.1+vendor.1", newerThanTested: true });
      input.version = "2.3.1+daemon.2";
      await expect(runtime.assertCurrent()).resolves.toBeUndefined();
      input.version = "2.3.0";
      await expect(runtime.assertCurrent()).rejects.toThrow("opencode_runtime_identity_changed");
      expect(runtime.snapshot().state).toBe("disconnected");
      expect(observeVersion).toHaveBeenLastCalledWith(undefined);
    } finally { await runtime.close(); }
  });
  it.each(["http://localhost:1234", "http://127.1:1234", "http://2130706433:1234", "http://127.00.0.1:1234", "https://127.0.0.1:1234", "http://127.0.0.1", "http://user:secret@127.0.0.1:1234", "http://127.0.0.1:1234/path", "http://127.0.0.1:1234?credential=secret", "http://[::]:1234"])("rejects nonadmitted endpoint %s", value => {
    expect(() => openCodeEndpoint(value)).toThrow("opencode_endpoint_invalid");
  });
  it("accepts literal loopback and compatible stable runtime releases", () => {
    expect(openCodeEndpoint("http://127.0.0.1:80/")).toBe("http://127.0.0.1:80");
    expect(openCodeEndpoint("http://[::1]:1234")).toBe("http://[::1]:1234");
    for (const version of ["2.3.0", "2.3.0+build.1", "2.3.1+build.1", "3.0.0"]) expect(admitOpenCodeRelease(version)).toBe(version);
    for (const version of ["1.0.0", "2.0.32", "2.1.0", "2.1.0+build.1", "2.1.1", "2.1.1+build.1", "2.2.5", "2.2.5+build.1", "2.2.6", "2.2.6+build.1", "2.2.99", "v2.3.0", "2.3.0-beta"]) expect(() => admitOpenCodeRelease(version)).toThrow();
  });
  it("preserves native HOME/provider authentication while removing incompatible process inputs", () => {
    const ambientSedesSecrets = {
      SEDES_AGENT_TOOL_ENDPOINT: "outer-endpoint", SEDES_AGENT_TOOL_SOURCE_CAPABILITY: "outer-capability",
      SEDES_AGENT_TOOL_CLIENT_TOKEN: "outer-token", SEDES_AGENT_TOOL_CLI_MODE: "outer-mode",
      SEDES_OPENCODE_EXTERNAL_PASSWORD: "other-opencode-secret", SEDES_OPENCODE_PASSWORD_LOCAL: "another-secret",
      SEDES_CODEX_REMOTE_TOKEN: "other-codex-secret", SEDES_CODEX_TOKEN_LOCAL: "another-token",
    };
    const environment = { ...ambientSedesSecrets, HOME: "/operator", XDG_CONFIG_HOME: "/operator/config", PROVIDER_API_KEY: "native-secret", OPENCODE_SIMULATE: "1", OPENCODE_CONFIG: "/wrong", OPENCODE_CONFIG_CONTENT: "secret-content", OPENCODE_CLIENT: "wrong", OPENCODE_MODELS_URL: "https://wrong", OPENCODE_SERVER_PASSWORD: "old", OPENCODE_PASSWORD: "old", OPENCODE_DISABLE_AUTOUPDATE: "0" };
    const launch = openCodeOwnedEnvironment({ environment, nativeStorePath: "/operator/data/opencode.db", configDirectory: "/operator/config/opencode", password });
    expect(launch.HOME).toBe(environment.HOME);
    expect(launch.PROVIDER_API_KEY).toBe("native-secret");
    for (const name of Object.keys(ambientSedesSecrets)) expect(launch[name]).toBeUndefined();
    expect(launch.OPENCODE_DISABLE_AUTOUPDATE).toBe("1");
    expect(launch.OPENCODE_PASSWORD).toBe(password);
    expect(launch.OPENCODE_SIMULATE).toBeUndefined();
    expect(launch.OPENCODE_CONFIG_CONTENT).toBeUndefined();
    expect(launch.OPENCODE_SERVER_PASSWORD).toBeUndefined();
    expect(environment.OPENCODE_PASSWORD).toBe("old");
    expect(() => admitOpenCodeNativeProfile(Object.entries(launch).map(([name, value]) => `${name}=${value}`))).not.toThrow();
    expect(() => admitOpenCodeNativeProfile(["OPENCODE_SIMULATE=true"])).toThrow("opencode_simulation_profile_rejected");
    for (const name of ["OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT", "OPENCODE_CLIENT", "OPENCODE_MODELS_URL"]) {
      expect(() => admitOpenCodeNativeProfile([`${name}=incompatible-canary`])).toThrow("opencode_native_profile_incompatible");
    }
    expect(openCodeOwnedEnvironment({ environment: { ...environment, OPENCODE_DB: "/another/db", OPENCODE_CONFIG_DIR: "/another/config" }, nativeStorePath: "/operator/data/opencode.db", configDirectory: "/operator/config/opencode", password })).toMatchObject({ OPENCODE_DB: "/operator/data/opencode.db", OPENCODE_CONFIG_DIR: "/operator/config/opencode" });
  });
  it("leaves native database and config selection untouched when no overrides are selected", () => {
    const native = { HOME: "/operator", OPENCODE_DB: "custom.db", OPENCODE_CONFIG_DIR: "/native/config", XDG_DATA_HOME: "/native/data" };
    expect(openCodeOwnedEnvironment({ environment: native, password })).toMatchObject(native);
    const defaults = openCodeOwnedEnvironment({ environment: { HOME: "/operator" }, password });
    expect(defaults).not.toHaveProperty("OPENCODE_DB");
    expect(defaults).not.toHaveProperty("OPENCODE_CONFIG_DIR");
  });
  it("authenticates and validates the official generated server response", async () => {
    const fixture = await server();
    const client = new OpenCodeHttpClient({ endpoint: fixture.endpoint, password });
    await client.requireAuthentication();
    await expect(client.info()).resolves.toMatchObject({ version: "2.3.0", pid: process.pid });
    client.close();
    await expect(client.info()).rejects.toThrow("opencode_request_aborted");
    expect(JSON.stringify(client)).not.toContain(password);
  });
  it("rejects absent server authentication, wrong credentials, redirects, unknown versions and oversized bodies", async () => {
    const unprotected = await server({ authenticated: false });
    await expect(new OpenCodeHttpClient({ endpoint: unprotected.endpoint, password }).requireAuthentication()).rejects.toThrow("opencode_authentication_required");
    const protectedServer = await server();
    await expect(new OpenCodeHttpClient({ endpoint: protectedServer.endpoint, password: "wrong" }).info()).rejects.toThrow("opencode_request_failed");
    const redirected = await server({ redirect: protectedServer.endpoint });
    await expect(new OpenCodeHttpClient({ endpoint: redirected.endpoint, password }).info()).rejects.toThrow();
    expect(protectedServer.requests).toEqual(["GET /api/info"]);
    const unknown = await server({ version: "1.0.0" });
    await expect(new OpenCodeHttpClient({ endpoint: unknown.endpoint, password }).info()).rejects.toThrow("opencode_release_incompatible");
    const oversized = await server({ oversized: true });
    await expect(new OpenCodeHttpClient({ endpoint: oversized.endpoint, password }).info()).rejects.toThrow();
  });
  it("bounds stalled response headers and cancels SSE subscribers without reconnecting", async () => {
    let requests = 0;
    const http = createServer((request, response) => {
      requests += 1;
      if (request.url === "/api/event") {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write('data: {"type":"server.connected","properties":{}}\n\n');
      }
      // Other routes deliberately never send headers.
    });
    servers.push(http);
    await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
    const address = http.address(); if (!address || typeof address === "string") throw new Error();
    const client = new OpenCodeHttpClient({ endpoint: `http://127.0.0.1:${address.port}`, password, requestMilliseconds: 50 });
    await expect(client.info()).rejects.toThrow("opencode_request_aborted");
    const subscription = client.events(value => {
      if (!value || typeof value !== "object" || !("type" in value) || value.type !== "server.connected") throw new Error();
      return value as import("@opencode/client").OpenCodeEvent;
    })[Symbol.asyncIterator]();
    await expect(subscription.next()).resolves.toMatchObject({ done: false, value: { type: "server.connected" } });
    const pending = subscription.next(); client.close();
    await expect(pending).resolves.toMatchObject({ done: true });
    expect(requests).toBe(2);
  });
});

describe.skipIf(process.platform !== "linux")("OpenCode native store and external ownership", () => {
  it.each(["authentication", "identity", "password"] as const)("cancels a stalled external %s startup and drains its ownership lease", async phase => {
    const root = await directory(); let requests = 0, passwordRequested = false;
    let resolvePassword!: (value: string) => void;
    const passwordWait = new Promise<string>(resolve => { resolvePassword = resolve; });
    const http = createServer((request, response) => {
      requests++;
      if (phase === "identity" && !request.headers.authorization) response.writeHead(401).end();
    });
    servers.push(http);
    await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
    const address = http.address(); if (!address || typeof address === "string") throw new Error();
    const runtime = new OpenCodeRuntime({ authority, installationId: "fixture", hostIncarnation: "cancel-test", ownershipDirectory: root,
      environment: {}, externalPassword: async () => { passwordRequested = true; return phase === "password" ? passwordWait : password; },
      connection: { ownership: "external", channel: { type: "http", url: `http://127.0.0.1:${address.port}` } } });
    const controller = new AbortController();
    const started = runtime.start(controller.signal), rejected = expect(started).rejects.toThrow("opencode_request_aborted");
    await vi.waitFor(() => {
      expect(passwordRequested).toBe(true);
      expect(requests).toBe(phase === "password" ? 0 : phase === "identity" ? 2 : 1);
    });
    // Both service cancellation and direct Disconnect drain the same startup.
    if (phase === "identity") controller.abort();
    const closed = runtime.close();
    await rejected; await closed;
    expect(runtime.snapshot().state).toBe("stopped");
    expect((await readdir(root)).filter(name => name.endsWith(".lock"))).toEqual([]);
    resolvePassword(password); await Promise.resolve();
    expect(requests).toBe(phase === "password" ? 0 : phase === "identity" ? 2 : 1);
  });
  it.each([false, true])("preserves the external daemon and its native work across sidecar retirement (retained tool route %s)", async keepRoute => {
    const root = await directory(), store = path.join(root, "opencode.db"); await writeFile(store, "native history");
    const fixture = await server({ version: "2.3.0", runningSession: "ses_independent", sessionDirectory: root });
    const { runtime, services, stop, epoch } = await startExternalOpenCodeSidecar({ ownershipDirectory: root,
      nativeStorePath: store, endpoint: fixture.endpoint, password });
    const independent = new OpenCodeHttpClient({ endpoint: fixture.endpoint, password });
    try {
      const target = { directory: root, session: { applicationThreadId: "thread", nativeSessionID: "ses_fixture", bindingFingerprint: "b".repeat(64) } };
      const port = runtime.acquire(target);
      await expect(port.client.read("getSession", { sessionID: target.session.nativeSessionID })).resolves.toMatchObject({ id: "ses_fixture" });
      expect(services.status().resources[0]?.blockers).toEqual([]);
      const pid = (await independent.info()).pid;
      if (keepRoute) {
        const route = runtime.admitToolSession(target, { sourceCapability: "mcp", catalog: [] });
        expect(services.status().resources[0]?.blockers).toEqual(["active_work"]);
        await route; port.release();
        // A retained native tool route can be used after detach even with no current call.
        services.detach(epoch);
        await expect(stop()).rejects.toThrow("upgrade_blocked");
        expect(runtime.snapshot().state).toBe("ready");
        return;
      }
      expect((await services.refreshStatus()).resources[0]).toMatchObject({ state: "idle", blockers: [] });
      const retiring = stop();
      expect(() => services.assertAdmission(epoch)).toThrow("not_accepting_work");
      await retiring;
      expect(port.client.lifetime.aborted).toBe(true);
      expect(runtime.snapshot().state).toBe("stopped");
      expect(services.status().state).toBe("stopped");
      await expect(independent.info()).resolves.toMatchObject({ pid, version: "2.3.0" });
      await expect(independent.call((client, signal) => client.session.active({ signal }), value => value))
        .resolves.toEqual({ ses_independent: { type: "running" } });
      expect(fixture.requests.every(request => request.startsWith("GET "))).toBe(true);
      expect((await readdir(root)).filter(name => name.endsWith(".lock"))).toEqual([]);
    } finally { independent.close(); await runtime.close(); }
  });

  it("retains host tool routing and native observation after the caller's last port closes", async () => {
    const root = await directory(), store = path.join(root, "opencode.db"); await writeFile(store, "native history");
    const fixture = await server({ sessionDirectory: root });
    const runtime = new OpenCodeRuntime({ installationId: "fixture", hostIncarnation: "fixture-host",
      authority: { tenantId: "tenant", principalId: "principal", backendInstanceId: "backend", executionEnvironmentId: "local" },
      nativeStorePath: store, ownershipDirectory: root, environment: {}, externalPassword: async () => password,
      connection: { ownership: "external", channel: { type: "http", url: fixture.endpoint } },
      agentTools: { cli: () => ({ endpoint: "http://127.0.0.1:4784", executableDirectory: "/host/bin" }),
        invoke: async () => { throw new Error("no relay attached"); } } });
    const target = { directory: root, session: { applicationThreadId: "thread", nativeSessionID: "ses_fixture", bindingFingerprint: "b".repeat(64) } };
    try {
      await runtime.start(); const lease = runtime.acquire(target);
      const admission = { sourceCapability: "mcp-capability", catalog: [], cli: { sourceCapability: "cli-first", mode: "individual" as const } };
      await runtime.admitToolSession(target, admission);
      lease.release(); expect(lease.client.lifetime.aborted).toBe(false);
      await vi.waitFor(() => expect(runtime.captureCliInvocation("cli-first")?.nativeConnected).toBe(true));
      fixture.send({ id: "evt_delivered", type: "session.inbox.delivered", created: 1,
        durable: { aggregateID: "ses_fixture", seq: 1, version: 1 }, data: { sessionID: "ses_fixture", inboxID: "msg_native_only" } });
      await vi.waitFor(() => expect(runtime.captureCliInvocation("cli-first")?.inputId).toBe("msg_native_only"));
      expect(runtime.snapshot().references).toBe(0);
      const cancelled = new AbortController(), admit = OpenCodeHostAgentTools.prototype.admit;
      vi.spyOn(OpenCodeHostAgentTools.prototype, "admit").mockImplementationOnce(async function (this: OpenCodeHostAgentTools, ...args) {
        const result = await admit.apply(this, args); cancelled.abort(); return result;
      });
      await expect(runtime.admitToolSession(target, { ...admission, cli: { ...admission.cli, sourceCapability: "cli-second" } }, cancelled.signal)).rejects.toThrow();
      expect(() => runtime.captureCliInvocation("cli-first")).toThrow();
      expect(runtime.captureCliInvocation("cli-second")?.inputId).toBe("msg_native_only");
      expect(fixture.requests.filter(request => request === "GET /api/event")).toHaveLength(1);
      await runtime.close(); expect(lease.client.lifetime.aborted).toBe(true);
      expect(runtime.captureCliInvocation("cli-second")).toBeUndefined();
    } finally { await runtime.close(); }
  });

  it("excludes duplicate Sedes owners and never deletes the canonical native database", async () => {
    const root = await directory();
    const store = path.join(root, "opencode.db"); await writeFile(store, "native history");
    const lifecycle = createOpenCodeRuntimeOwnershipLifecycle({ authority, ownershipDirectory: root, label: "test", ownership: "external", installationId: "fixture", hostIncarnation: "fixture-host" });
    const lease = await lifecycle.acquire();
    await expect(lifecycle.acquire()).rejects.toThrow("opencode_runtime_owner_already_owned");
    await lease.release(); await lease.release();
    expect(await readFile(store, "utf8")).toBe("native history");
    const next = await lifecycle.acquire();
    const independent = await createOpenCodeRuntimeOwnershipLifecycle({ authority: { ...authority, backendInstanceId: "another-backend" },
      ownershipDirectory: root, label: "test", ownership: "external", installationId: "fixture", hostIncarnation: "fixture-host" }).acquire();
    await next.release(); await independent.release();
  });
  it("rejects symlink aliases rather than silently changing the durable native namespace", async () => {
    const root = await directory(); const store = path.join(root, "opencode.db");
    await writeFile(store, "native history"); const alias = path.join(root, "alias.db"); await symlink(store, alias);
    await expect(canonicalOpenCodeStore(alias, false)).rejects.toThrow("opencode_native_store_not_canonical");
    const hardlink = path.join(root, "linked.db"); await link(store, hardlink);
    await expect(canonicalOpenCodeStore(hardlink, false)).rejects.toThrow("opencode_native_store_identity_ambiguous");
  });
  it("retains tampered ownership evidence instead of releasing an unproved lease", async () => {
    const root = await directory(); const store = path.join(root, "opencode.db"); await writeFile(store, "native history");
    const lifecycle = createOpenCodeRuntimeOwnershipLifecycle({ authority, ownershipDirectory: root, label: "test", ownership: "external", installationId: "fixture", hostIncarnation: "fixture-host" });
    const lease = await lifecycle.acquire();
    const lock = (await readdir(root)).find(name => name.endsWith(".lock"))!;
    await writeFile(path.join(root, lock, "owner.json"), JSON.stringify({ token: "replacement" }));
    await expect(lease.release()).rejects.toThrow("opencode_runtime_owner_release_unproved");
    await expect(lifecycle.acquire()).rejects.toThrow("opencode_runtime_owner_recovery_required");
  });
  it("keeps an external server alive after references and disconnect, and fences store replacement", async () => {
    const root = await directory(); const store = path.join(root, "opencode.db"); await writeFile(store, "native history");
    const fixture = await server();
    const runtime = new OpenCodeRuntime({
      installationId: "fixture", hostIncarnation: "fixture-host",
      authority: { tenantId: "tenant", principalId: "principal", backendInstanceId: "backend", executionEnvironmentId: "local" },
      nativeStorePath: store, ownershipDirectory: root, environment: {}, externalPassword: async () => password,
      connection: { ownership: "external", channel: { type: "http", url: fixture.endpoint } },
    });
    await runtime.start(); const first = runtime.acquire({ directory: root }); const second = runtime.acquire({ directory: root });
    first.release(); expect(second.client.lifetime.aborted).toBe(false);
    second.release(); expect(first.client.lifetime.aborted).toBe(true);
    expect(runtime.snapshot()).toMatchObject({ state: "ready", references: 0 });
    const bound = runtime.acquire({ directory: root, session: {
      applicationThreadId: "thread", nativeSessionID: "ses_fixture", bindingFingerprint: "binding",
    } });
    const control = openCodeTestMutationControl("external-environment");
    await expect(bound.client.mutate("installSessionEnvironment", { sessionID: "ses_fixture", definitions: {},
      definitionFingerprint: configurationFingerprint({}), cliAdmissionId: null }, control))
      .rejects.toMatchObject({ delivery: "not_sent", code: "opencode_environment_topology_unsupported" });
    await bound.client.acknowledgeMutation("installSessionEnvironment", control.identity); bound.release();
    const withoutTools = runtime.acquire({ directory: root, session: {
      applicationThreadId: "thread", nativeSessionID: "ses_fixture", bindingFingerprint: "binding",
    } });
    const register = openCodeTestMutationControl("unavailable-tools");
    await expect(withoutTools.client.mutate("ensureMcpRegistration", { directory: root, registrationAdmissionId: "missing-admission" }, register))
      .rejects.toMatchObject({ delivery: "not_sent", code: "opencode_agent_tools_unavailable" });
    await withoutTools.client.acknowledgeMutation("ensureMcpRegistration", register.identity); withoutTools.release();
    await expect(runtime.stop()).rejects.toThrow("opencode_external_stop_forbidden");
    await rename(store, `${store}.old`); await writeFile(store, "replacement");
    await expect(runtime.assertCurrent()).rejects.toThrow("opencode_runtime_identity_changed");
    await expect(runtime.start()).rejects.toThrow("opencode_runtime_requires_explicit_cleanup");
    await expect(runtime.close()).resolves.toEqual({ cleanup: "proved", nativeInterrupts: "not_owned" });
    const stillRunning = new OpenCodeHttpClient({ endpoint: fixture.endpoint, password });
    await expect(stillRunning.info()).resolves.toMatchObject({ pid: process.pid });
    expect(fixture.requests.every(value => value === "GET /api/info" || value === "GET /api/event")).toBe(true);
    stillRunning.close();
  });
  it.each(["owned", "external"] as const)("requires current offline proof after an unhealthy %s identity probe during archive", async ownership => {
    const root = await directory(), store = path.join(root, "opencode.db"); await writeFile(store, "native history");
    const fixture = await server(), http = servers.at(-1)!;
    let exited!: () => void;
    if (ownership === "owned") {
      vi.spyOn(ownedProcesses, "startOpenCodeOwnedProcess").mockResolvedValue({ pid: process.pid,
        executablePath: process.execPath, runtimeVersion: "2.3.0", endpoint: fixture.endpoint,
        client: new OpenCodeHttpClient({ endpoint: fixture.endpoint, password }), shellEnvironment: {},
        exited: new Promise<void>(resolve => { exited = resolve; }), stop: async () => {} });
    }
    const runtime = new OpenCodeRuntime({ installationId: "fixture", hostIncarnation: "fixture-host", authority, nativeStorePath: store,
      ownershipDirectory: root, environment: {}, externalPassword: async () => password,
      connection: ownership === "owned" ? { ownership, channel: { type: "process_stdio" } }
        : { ownership, channel: { type: "http", url: fixture.endpoint } } });
    const signal = AbortSignal.timeout(5_000);
    try {
      await runtime.start();
      http.removeAllListeners("request");
      http.on("request", (request, response) => {
        if (request.method === "HEAD") expect(request.headers.authorization).toBeUndefined();
        response.writeHead(503, { connection: "close" }).end();
      });
      await expect(runtime.assertCurrent()).rejects.toThrow("opencode_runtime_identity_changed");
      expect(runtime.snapshot().state).toBe("disconnected");
      expect(await runtime.archiveDaemonUnavailable(signal)).toBe(false);
      if (ownership === "owned") {
        exited(); await Promise.resolve();
      } else {
        http.closeAllConnections();
        await new Promise<void>(resolve => http.close(() => resolve()));
      }
      expect(await runtime.archiveDaemonUnavailable(signal)).toBe(true);
    } finally { await runtime.close(); }
  });
  it("does not revoke a healthy native owner when one identity probe is cancelled", async () => {
    const root = await directory(); const store = path.join(root, "opencode.db"); await writeFile(store, "native history");
    const fixture = await server();
    const runtime = new OpenCodeRuntime({
      installationId: "fixture", hostIncarnation: "fixture-host",
      authority: { tenantId: "tenant", principalId: "principal", backendInstanceId: "backend", executionEnvironmentId: "local" },
      nativeStorePath: store, ownershipDirectory: root, environment: {}, externalPassword: async () => password,
      connection: { ownership: "external", channel: { type: "http", url: fixture.endpoint } },
    });
    try {
      await runtime.start();
      const generation = runtime.snapshot().generation;
      const cancelled = new AbortController(); cancelled.abort();
      await expect(runtime.assertCurrent(cancelled.signal)).rejects.toThrow("opencode_request_aborted");
      expect(runtime.snapshot()).toMatchObject({ state: "ready", generation });
      // Stop the HTTP fixture from responding only after admission, then cancel
      // a request that has actually crossed the wire rather than only a preflight.
      const http = servers.at(-1)!;
      http.removeAllListeners("request");
      let observed!: () => void;
      const entered = new Promise<void>(resolve => { observed = resolve; });
      http.on("request", () => observed());
      const abort = new AbortController();
      const pending = runtime.assertCurrent(abort.signal);
      const rejected = expect(pending).rejects.toThrow("opencode_request_aborted");
      await entered; abort.abort(); await rejected;
      expect(runtime.snapshot()).toMatchObject({ state: "ready", generation });
      const lease = runtime.acquire({ directory: root }); expect(lease.client.lifetime.aborted).toBe(false); lease.release();
    } finally { await runtime.close(); }
  });
  it("revokes acquired ports synchronously when runtime retirement starts", async () => {
    const root = await directory(); const store = path.join(root, "opencode.db"); await writeFile(store, "native history");
    const fixture = await server();
    const runtime = new OpenCodeRuntime({
      installationId: "fixture", hostIncarnation: "fixture-host",
      authority: { tenantId: "tenant", principalId: "principal", backendInstanceId: "backend", executionEnvironmentId: "local" },
      nativeStorePath: store, ownershipDirectory: root, environment: {}, externalPassword: async () => password,
      connection: { ownership: "external", channel: { type: "http", url: fixture.endpoint } },
    });
    await runtime.start();
    const lease = runtime.acquire({ directory: root, session: { applicationThreadId: "thread", nativeSessionID: "ses_retiring", bindingFingerprint: "binding" } });
    const retiring = runtime.close();
    try {
      expect(lease.client.lifetime.aborted).toBe(true);
      await expect(lease.client.mutate("interruptSession", { sessionID: "ses_retiring" }, {
        identity: { origin: "application", applicationOperationId: "late-stop", operationKind: "interrupt", step: "interrupt" }, deadlineAt: Date.now() + 30_000,
      })).rejects.toMatchObject({ delivery: "sent_outcome_unknown" });
      expect(fixture.requests.every(request => request === "GET /api/info")).toBe(true);
    } finally { lease.release(); await retiring; }
  });
  it("can retry retirement of the unchanged lease after a temporary inspection failure", async () => {
    const root = await directory(), store = path.join(root, "opencode.db"); await writeFile(store, "native history");
    const fixture = await server();
    const runtime = new OpenCodeRuntime({
      installationId: "fixture", hostIncarnation: "fixture-host", authority, nativeStorePath: store, ownershipDirectory: root, environment: {},
      externalPassword: async () => password, connection: { ownership: "external", channel: { type: "http", url: fixture.endpoint } },
    });
    await runtime.start();
    const lock = (await readdir(root)).find(name => name.endsWith(".lock"))!;
    const obstacle = path.join(root, lock, "unrecognized");
    await writeFile(obstacle, "");
    await expect(runtime.close()).rejects.toThrow("opencode_owned_cleanup_unproved");
    await expect(runtime.start()).rejects.toThrow("opencode_runtime_requires_explicit_cleanup");
    await rm(obstacle);
    await expect(runtime.close()).resolves.toEqual({ cleanup: "proved", nativeInterrupts: "not_owned" });
    expect(await readdir(root)).not.toContain(lock);
  });
  it("fences restart when native ownership evidence cannot be safely released", async () => {
    const root = await directory(); const store = path.join(root, "opencode.db"); await writeFile(store, "native history");
    const fixture = await server();
    const runtime = new OpenCodeRuntime({
      installationId: "fixture", hostIncarnation: "fixture-host",
      authority: { tenantId: "tenant", principalId: "principal", backendInstanceId: "backend", executionEnvironmentId: "local" },
      nativeStorePath: store, ownershipDirectory: root, environment: {}, externalPassword: async () => password,
      connection: { ownership: "external", channel: { type: "http", url: fixture.endpoint } },
    });
    await runtime.start();
    const lock = (await readdir(root)).find(name => name.endsWith(".lock"))!;
    await writeFile(path.join(root, lock, "owner.json"), JSON.stringify({ token: "replacement" }));
    await expect(runtime.close()).rejects.toThrow("opencode_owned_cleanup_unproved");
    expect(runtime.snapshot().state).toBe("cleanup_unproved");
    await expect(runtime.start()).rejects.toThrow("opencode_runtime_requires_explicit_cleanup");
    expect(await readFile(store, "utf8")).toBe("native history");
  });
});
