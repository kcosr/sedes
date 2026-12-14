import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { admitOpenCodeExecutable } from "../../src/server/backends/opencode/opencode-release.js";
import { launchOpenCodeServer, probeOpenCodeRelease } from "../../src/server/backends/opencode/opencode-owned-process.js";
import { createOpenCodeRuntimeOwnershipLifecycle, type OpenCodeRuntimeOwnershipLease } from "../../src/server/backends/opencode/opencode-runtime-ownership.js";

// Qualification only. This deliberately does not register a production backend
// or use the operator's native account, configuration, or conversation store.
export const RUN_REAL_OPENCODE = process.env.SEDES_RUN_REAL_OPENCODE === "1";
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

export interface OpenCodeNativeFixture {
  readonly account: OpenCodeNativeAccount;
  readonly rootDirectory: string;
  readonly workspace: string;
  readonly url: string;
  readonly pid: number;
  api(method: string, route: string, body?: unknown): Promise<{ status: number; body: any }>;
  stream(route: string, signal: AbortSignal): Promise<Response>;
  stop(): Promise<void>;
}

export interface OpenCodeNativeAccount {
  readonly executable: string;
  readonly ownershipLease: OpenCodeRuntimeOwnershipLease;
  readonly runtimeVersion: string;
  readonly rootDirectory: string;
  readonly workspace: string;
  readonly configDirectory: string;
  readonly nativeStorePath: string;
  readonly password: string;
  readonly environment: NodeJS.ProcessEnv;
  close(): Promise<void>;
}
/** Isolated native identity without launching a server; owned-runtime tests launch through production. */
export async function prepareOpencodeNativeAccount(input: {
  config?: Record<string, unknown>; environment?: Record<string, string>;
} = {}): Promise<OpenCodeNativeAccount> {
  if (!RUN_REAL_OPENCODE) throw new Error("Set SEDES_RUN_REAL_OPENCODE=1 for isolated native qualification");
  if (process.platform !== "linux") throw new Error("OpenCode qualification cleanup currently requires Linux /proc");
  const executable = await admitOpenCodeExecutable(process.env.SEDES_REAL_OPENCODE_EXECUTABLE, { PATH: process.env.PATH });
  const rootDirectory = await mkdtemp(path.join(os.tmpdir(), "sedes-opencode-"));
  const workspace = path.join(rootDirectory, "workspace");
  const configDirectory = path.join(rootDirectory, "config", "opencode");
  const password = randomBytes(32).toString("hex");
  // Construct from an allowlist; in particular no provider credentials, hooks,
  // loader variables, inherited OPENCODE_* overrides, or real HOME survive.
  const environment: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    LANG: "C.UTF-8",
    SHELL: "/bin/sh",
    ...input.environment,
    HOME: path.join(rootDirectory, "home"),
    XDG_CONFIG_HOME: path.join(rootDirectory, "config"),
    XDG_DATA_HOME: path.join(rootDirectory, "data"),
    XDG_CACHE_HOME: path.join(rootDirectory, "cache"),
    XDG_STATE_HOME: path.join(rootDirectory, "state"),
    OPENCODE_CONFIG_DIR: configDirectory,
    OPENCODE_CONFIG_PROJECT_DISABLE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_MODELS_PATH: path.join(rootDirectory, "models.json"),
    OPENCODE_DISABLE_FFF: "1",
    OPENCODE_FILEWATCHER_DISABLE: "1",
    OPENCODE_PASSWORD: password,
  };
  let runtimeVersion: string;
  let ownershipLease: OpenCodeRuntimeOwnershipLease | undefined;
  try {
    await Promise.all([mkdir(workspace), mkdir(configDirectory, { recursive: true }), mkdir(environment.HOME!)]);
    await writeFile(environment.OPENCODE_MODELS_PATH!, "{}", { mode: 0o600 });
    await writeFile(path.join(configDirectory, "opencode.json"), JSON.stringify({ ...input.config, update: "disable" }), { mode: 0o600 });
    ownershipLease = await createOpenCodeRuntimeOwnershipLifecycle({
      authority: { tenantId: "fixture", principalId: "fixture", executionEnvironmentId: "local", backendInstanceId: "opencode" },
      ownershipDirectory: path.join(rootDirectory, "fixture-owners"), label: "Fixture OpenCode", ownership: "owned", installationId: "fixture", hostIncarnation: "fixture",
    }).acquire();
    runtimeVersion = await probeOpenCodeRelease(executable, environment, { ownershipLease, workingDirectory: workspace });
  } catch (error) {
    // A lease with uncertain cleanup refuses release and preserves its directory.
    await ownershipLease?.release();
    await rm(rootDirectory, { recursive: true, force: true });
    throw error;
  }

  const lease = ownershipLease;
  return { executable, ownershipLease: lease, runtimeVersion, rootDirectory, workspace, configDirectory, password, environment,
    nativeStorePath: path.join(rootDirectory, "data", "opencode", "opencode.db"),
    close: async () => { await lease.release(); await rm(rootDirectory, { recursive: true, force: true }); } };
}

export async function startOpencodeNativeFixture(input: {
  config?: Record<string, unknown>;
  environment?: Record<string, string>;
} = {}): Promise<OpenCodeNativeFixture> {
  const account = await prepareOpencodeNativeAccount(input);
  const { executable, rootDirectory, workspace, password, environment, ownershipLease } = account;
  // Preserve the raw characterization environment, including the fixture's
  // password, while using the same verified launch and teardown as production.
  const server = await launchOpenCodeServer(executable, environment, { ownershipLease, workingDirectory: workspace })
    .catch(async error => { await account.close(); throw error; });
  const url = server.value;
  const stop = async () => { await server.stop(); await account.close(); };
  const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  const request = (method: string, route: string, body: unknown, signal: AbortSignal) => {
    if (!route.startsWith("/api/") || route.startsWith("//")) throw new Error("Fixture route must be an API path");
    const endpoint = new URL(route, url);
    if (endpoint.origin !== url) throw new Error("Fixture request cannot leave its owned server");
    return fetch(endpoint, {
      method, redirect: "error", signal,
      headers: { authorization, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  };
  return {
    account, rootDirectory, workspace, url, pid: server.pid, stop,
    stream: (route, signal) => request("GET", route, undefined, signal),
    api: async (method, route, body) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30_000);
      try {
        const response = await request(method, route, body, controller.signal);
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        if (response.body) for await (const chunk of response.body) {
          bytes += chunk.byteLength;
          if (bytes > MAX_RESPONSE_BYTES) throw new Error("OpenCode fixture response exceeded acquisition bound");
          chunks.push(chunk);
        }
        const raw = Buffer.concat(chunks).toString("utf8");
        return { status: response.status, body: raw ? JSON.parse(raw) : null };
      } finally { controller.abort(); clearTimeout(timer); }
    },
  };
}
