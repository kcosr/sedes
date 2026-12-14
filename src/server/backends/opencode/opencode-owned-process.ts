import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { launchOpenCodeProcess, OpenCodeOwnedCleanupUnprovedError, type OpenCodeLaunchControls } from "./opencode-process-cleanup.js";
import { OpenCodeHttpClient, openCodeEndpoint } from "./opencode-http-client.js";
import { admitOpenCodeExecutable, openCodeOwnedEnvironment, decodeOpenCodeReleaseProbe, OpenCodeRuntimeError } from "./opencode-release.js";

export interface OpenCodeOwnedProcess {
  readonly pid: number;
  readonly executablePath: string;
  readonly runtimeVersion: string;
  readonly endpoint: string;
  readonly client: OpenCodeHttpClient;
  readonly exited: Promise<void>;
  /** Exact applied launch baseline after native CLI credential removal; never a public snapshot. */
  readonly shellEnvironment: Readonly<Record<string, string>>;
  stop(): Promise<void>;
}

function readProbe(child: ChildProcessWithoutNullStreams, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    let output = "", exited = false, done = false;
    let drain: NodeJS.Timeout | undefined;
    const finish = (code?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(drain);
      signal.removeEventListener("abort", aborted);
      if (code) reject(new OpenCodeRuntimeError(code));
      else resolve(output);
    };
    const failed = () => finish("opencode_version_probe_failed");
    const aborted = () => finish("opencode_request_aborted");
    const timer = setTimeout(failed, 10_000);
    signal.addEventListener("abort", aborted, { once: true });
    child.stdin.end();
    child.stdout.on("data", (chunk: Buffer) => {
      if (done) return;
      if (Buffer.byteLength(output) + chunk.length > 128) { failed(); return; }
      output += chunk.toString("utf8");
    });
    child.stdout.once("error", failed);
    child.once("error", failed);
    child.stdout.once("end", () => { if (exited) finish(); });
    child.once("exit", code => {
      exited = true;
      if (done) return;
      if (code !== 0) failed();
      else if (child.stdout.readableEnded) finish();
      // A detached tool can keep stdout open. Drain bytes already in flight
      // without waiting indefinitely for an EOF beyond our ownership.
      else drain = setTimeout(() => finish(), 250);
    });
    if (signal.aborted) aborted();
  });
}

export async function probeOpenCodeRelease(executablePath: string, environment: NodeJS.ProcessEnv,
  input: OpenCodeLaunchControls & { readonly workingDirectory?: string }): Promise<string> {
  const probe = await launchOpenCodeProcess(input, "probe", () =>
    spawn(executablePath, ["--version"], { cwd: input.workingDirectory, env: environment, detached: true, stdio: "pipe" }), readProbe);
  try { await probe.stop(); }
  catch { throw new OpenCodeOwnedCleanupUnprovedError(probe.stop); }
  return decodeOpenCodeReleaseProbe(probe.value);
}

function readEndpoint(launched: ChildProcessWithoutNullStreams, signal: AbortSignal): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    let settled = false;
    const finish = (error?: OpenCodeRuntimeError, value?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", aborted);
      launched.stdout.off("data", data);
      launched.stdout.off("end", ended);
      launched.off("error", ended);
      launched.off("exit", ended);
      buffer = Buffer.alloc(0);
      launched.stdout.resume();
      if (error) reject(error); else resolve(value!);
    };
    const ended = () => finish(new OpenCodeRuntimeError("opencode_startup_exited"));
    const aborted = () => finish(new OpenCodeRuntimeError("opencode_request_aborted"));
    const data = (chunk: Buffer) => {
      if (buffer.length + chunk.length > 4_096) return finish(new OpenCodeRuntimeError("opencode_startup_frame_too_large"));
      buffer = Buffer.concat([buffer, chunk]);
      const newline = buffer.indexOf(10);
      if (newline < 0) return;
      try {
        const frame: unknown = JSON.parse(buffer.subarray(0, newline).toString("utf8"));
        if (!frame || typeof frame !== "object" || Array.isArray(frame) || Object.keys(frame).length !== 1 || !("url" in frame) || typeof frame.url !== "string") throw new Error();
        const url = openCodeEndpoint(frame.url);
        if (!url.startsWith("http://127.0.0.1:")) throw new Error();
        finish(undefined, url);
      } catch { finish(new OpenCodeRuntimeError("opencode_startup_frame_invalid")); }
    };
    const timer = setTimeout(() => finish(new OpenCodeRuntimeError("opencode_startup_timeout")), 30_000);
    launched.stdout.on("data", data);
    launched.stdout.once("end", ended);
    launched.once("error", ended);
    launched.stdout.on("error", ended);
    launched.once("exit", ended);
    signal.addEventListener("abort", aborted, { once: true });
    if (signal.aborted) aborted();
  });
}

export function launchOpenCodeServer(executablePath: string, environment: NodeJS.ProcessEnv,
  input: OpenCodeLaunchControls & { readonly workingDirectory?: string }) {
  return launchOpenCodeProcess(input, "serve", () =>
    spawn(executablePath, ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"], {
      cwd: input.workingDirectory, env: environment, detached: true, stdio: "pipe",
    }), readEndpoint);
}

export async function startOpenCodeOwnedProcess(input: OpenCodeLaunchControls & {
  readonly executablePath?: string;
  readonly workingDirectory?: string;
  readonly nativeStorePath?: string;
  readonly configDirectory?: string;
  readonly environment: Readonly<NodeJS.ProcessEnv>;
}): Promise<OpenCodeOwnedProcess> {
  if (input.signal?.aborted) throw new OpenCodeRuntimeError("opencode_request_aborted");
  if (process.platform !== "linux" || (input.workingDirectory !== undefined && !path.isAbsolute(input.workingDirectory))) throw new OpenCodeRuntimeError("opencode_owned_platform_unavailable");
  const workingDirectory = input.workingDirectory === undefined ? undefined : await realpath(input.workingDirectory);
  const executablePath = await admitOpenCodeExecutable(input.executablePath, input.environment, workingDirectory);
  const password = randomBytes(32).toString("base64url");
  const environment = openCodeOwnedEnvironment({ ...input, password });
  const shellEnvironment = Object.freeze(Object.fromEntries(Object.entries(environment)
    .filter((entry): entry is [string, string] => entry[1] !== undefined && !["OPENCODE_PASSWORD", "OPENCODE_SERVER_PASSWORD"].includes(entry[0]))));
  const runtimeVersion = await probeOpenCodeRelease(executablePath, environment, { ...input, workingDirectory });
  const server = await launchOpenCodeServer(executablePath, environment, { ...input, workingDirectory });
  try {
    const client = new OpenCodeHttpClient({ endpoint: server.value, password });
    return Object.freeze({ pid: server.pid, executablePath, runtimeVersion, endpoint: server.value, client,
      exited: server.exited, shellEnvironment, stop: () => { client.close(); return server.stop(); } });
  } catch {
    try { await server.stop(); }
    catch { throw new OpenCodeOwnedCleanupUnprovedError(server.stop); }
    throw new OpenCodeRuntimeError("opencode_owned_start_failed");
  }
}
