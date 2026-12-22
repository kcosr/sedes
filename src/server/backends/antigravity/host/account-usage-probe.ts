import { createHash, randomUUID } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, open, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream";
import { promisify } from "node:util";
import { isOwnedProcessCleanupUncertain, type ExecutionEnvironmentChannelProvider, type EnvironmentOwnedProcessChannel } from "../../../execution/environment-channel.js";
import { withAbort } from "../../../runtime/with-abort.js";
import { MAXIMUM_ACCOUNT_USAGE_AGE_MS, type BackendAccountUsageReport } from "../../../../shared/protocol/account-usage.js";
import { projectAntigravityQuota } from "../account-usage-projection.js";
import type { AntigravityQuotaHandle, AntigravityQuotaObservation, AntigravityQuotaRequest, AntigravityRuntimeConfiguration } from "../port.js";

type Sample = { observationId: string; usage: BackendAccountUsageReport; context: string; measuredAt: number };
type ProbeCaller = {
  signal: AbortSignal;
  requiresAttachment: boolean;
  eligible: () => readonly AntigravityQuotaHandle[];
  assertAdmission: () => void;
};
type ProbeCleanup = { cwd: string; channel?: EnvironmentOwnedProcessChannel; launchCleanupUnproven?: boolean };
export type QuotaProcessContext = { executablePath: string; appDataDirectory: string; environment: Readonly<Record<string, string>>; fingerprint: string };

const APP_DATA_DIRECTORY = "antigravity-cli";
const OAUTH_TOKEN_FILE = "antigravity-oauth-token";
const copyStream = promisify(pipeline);

/** Match the admitted CLI and its native account directory across thread and backend environments. */
export async function antigravityQuotaContext(executablePath: string, environment: Readonly<Record<string, string>>,
  configuration: AntigravityRuntimeConfiguration): Promise<QuotaProcessContext | undefined> {
  if (process.platform !== "linux") return undefined;
  if (["GEMINI_API_KEY", "AGY_ADC_AUTH", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_QUOTA_PROJECT",
    "GOOGLE_GEMINI_BASE_URL", "AGY_LLM_GATEWAY_URL"].some(key => environment[key])) return undefined;
  try {
    const profile = await realpath(configuration.geminiDirectory ?? path.join(environment.HOME!, ".gemini"));
    if (!configuration.geminiDirectory && profile !== await realpath(path.join(homedir(), ".gemini"))) return undefined;
    const appDataDirectory = await realpath(path.join(profile, APP_DATA_DIRECTORY));
    const [binary, directory] = await Promise.all([stat(executablePath, { bigint: true }), stat(appDataDirectory, { bigint: true })]);
    const fingerprint = createHash("sha256").update(JSON.stringify([executablePath, binary.dev, binary.ino, binary.size, binary.ctimeNs,
      profile, appDataDirectory, directory.dev, directory.ino],
      (_key, value) => typeof value === "bigint" ? value.toString() : value)).digest("hex");
    return { executablePath, appDataDirectory, environment, fingerprint };
  } catch { return undefined; }
}

async function seedOAuthToken(sourceDirectory: string, appData: string, signal: AbortSignal): Promise<boolean> {
  let source;
  try {
    source = await open(path.join(sourceDirectory, OAUTH_TOKEN_FILE), constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  try {
    if (!(await source.stat()).isFile()) return false;
    await copyStream(source.createReadStream({ autoClose: false }),
      createWriteStream(path.join(appData, OAUTH_TOKEN_FILE), { flags: "wx", mode: 0o600 }), { signal });
    return true;
  } finally { await source.close(); }
}

async function readPipe(stream: AsyncIterable<Uint8Array>, keep: boolean): Promise<Buffer> {
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    bytes += chunk.byteLength;
    if (bytes > 64 * 1024) throw new Error("antigravity_quota_output_too_large");
    if (keep) chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/** Optional profile observations have their own process lifetime and never count as conversation work. */
export class AntigravityQuotaProbe {
  #pending?: { context: string; callers: Set<ProbeCaller>; controller: AbortController; read: Promise<Sample | null> };
  #cached?: Sample;
  #disabled = false;
  #incompleteCleanup?: ProbeCleanup;
  constructor(readonly channels: ExecutionEnvironmentChannelProvider, readonly configuration: AntigravityRuntimeConfiguration) {}

  get cleanupUnproven(): boolean { return this.#incompleteCleanup !== undefined; }

  async observe(context: QuotaProcessContext, input: AntigravityQuotaRequest, signal: AbortSignal,
    eligible: () => readonly AntigravityQuotaHandle[], assertAdmission: () => void): Promise<AntigravityQuotaObservation | null> {
    const { observationId } = input;
    const requiresAttachment = input.scope !== "profile";
    if (this.#disabled || this.cleanupUnproven || (requiresAttachment && !eligible().length)) return null;
    let sample = this.#cached;
    if (observationId !== undefined) {
      if (sample?.observationId !== observationId) return null;
    } else {
      signal.throwIfAborted();
      const caller = { signal, requiresAttachment, eligible, assertAdmission };
      const pending = this.#pending ??= this.#start(context);
      if (pending.context !== context.fingerprint || pending.controller.signal.aborted) return null;
      pending.callers.add(caller);
      try {
        sample = (await withAbort(pending.read, signal)) ?? undefined;
        if (!pending.callers.has(caller)) return null;
      } finally {
        pending.callers.delete(caller);
        if (!pending.callers.size && this.#pending === pending) pending.controller.abort();
      }
    }
    assertAdmission(); signal.throwIfAborted();
    const handles = eligible();
    return sample && sample.context === context.fingerprint && performance.now() - sample.measuredAt < MAXIMUM_ACCOUNT_USAGE_AGE_MS && (!requiresAttachment || handles.length)
      ? { observationId: sample.observationId, usage: sample.usage, ageMs: Math.max(0, Math.floor(performance.now() - sample.measuredAt)), handles } : null;
  }

  #start(context: QuotaProcessContext) {
    this.#cached = undefined;
    const callers = new Set<ProbeCaller>();
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]);
    // Launch and cache only while at least one matching caller is still
    // admitted. Each caller independently rechecks its own grant and handles.
    const admit = () => {
      signal.throwIfAborted();
      let failure: unknown;
      for (const caller of callers) {
        if (caller.signal.aborted || (caller.requiresAttachment && !caller.eligible().length)) continue;
        try { caller.assertAdmission(); return; }
        catch (error) { failure = error; }
      }
      throw failure ?? new Error("antigravity_quota_detached");
    };
    const read = this.#run(context, signal, admit).then(usage => {
      if (!usage || signal.aborted) return null;
      admit();
      return this.#cached = { usage, observationId: randomUUID(), context: context.fingerprint, measuredAt: performance.now() };
    }).finally(() => { this.#pending = undefined; });
    return { context: context.fingerprint, callers, controller, read };
  }

  async #run(context: QuotaProcessContext, signal: AbortSignal, assertAdmission: () => void): Promise<BackendAccountUsageReport | null> {
    const cwd = await mkdtemp(path.join(await realpath(tmpdir()), "sedes-agy-quota-"));
    const cleanup: ProbeCleanup = { cwd };
    try {
      signal.throwIfAborted();
      assertAdmission();
      const geminiDirectory = path.join(cwd, ".gemini");
      const appData = path.join(geminiDirectory, APP_DATA_DIRECTORY);
      await mkdir(appData, { recursive: true, mode: 0o700 });
      if (!(await seedOAuthToken(context.appDataDirectory, appData, signal))) return null;
      const prepared = await this.channels.prepareOwnedProcess(this.configuration, { executablePath: context.executablePath, workingDirectory: cwd });
      signal.throwIfAborted();
      const channel = await this.channels.openOwnedProcess(this.configuration, {
        prepared, assertLaunchAdmission: assertAdmission,
        environment: { ...context.environment, HOME: cwd, TMPDIR: cwd,
          XDG_CONFIG_HOME: path.join(cwd, ".config"), XDG_CACHE_HOME: path.join(cwd, ".cache"),
          XDG_DATA_HOME: path.join(cwd, ".local", "share"), XDG_STATE_HOME: path.join(cwd, ".local", "state") },
        // Print startup can prune history. The flags and the default home both point into the temporary profile.
        arguments: ["--gemini_dir", geminiDirectory, "--app_data_dir", APP_DATA_DIRECTORY,
          "--settings", '{"disableSlashCommands":false}', "--output-format", "json", "-p", "/usage"],
        cleanup: { gracefulCloseMilliseconds: 250, terminateMilliseconds: 500, killMilliseconds: 500 },
      }, signal);
      cleanup.channel = channel;
      // An empty closed pipe is required for true noninteractive dispatch and authentication failure.
      channel.closeStdin();
      const [stdout, , closure] = await withAbort(Promise.all([readPipe(channel.stdout, true), readPipe(channel.stderr, false), channel.closed]), signal);
      if (closure.exitCode !== 0) return null;
      try { return projectAntigravityQuota(JSON.parse(stdout.toString("utf8")), Date.now()); }
      catch { this.#disabled = true; return null; }
    } catch (error) {
      if (!cleanup.channel && isOwnedProcessCleanupUncertain(error)) cleanup.launchCleanupUnproven = true;
      throw error;
    } finally {
      try { await this.#clean(cleanup, "antigravity_quota_complete"); }
      catch (error) { this.#incompleteCleanup = cleanup; throw error; }
    }
  }

  async #clean(cleanup: ProbeCleanup, reason: string): Promise<void> {
    try {
      if (cleanup.launchCleanupUnproven) throw new Error("antigravity_quota_launch_cleanup_unproven");
      await cleanup.channel?.close(reason);
      cleanup.channel = undefined;
    } finally {
      // Even an unconfirmed process close must attempt to remove the credential copy.
      await rm(cleanup.cwd, { recursive: true, force: true });
    }
  }

  cancelAttached(): void {
    const pending = this.#pending;
    if (!pending) return;
    for (const caller of pending.callers) {
      if (caller.requiresAttachment) pending.callers.delete(caller);
    }
    if (!pending.callers.size) pending.controller.abort();
  }

  cancel(): void {
    this.#pending?.controller.abort();
  }

  async stop(): Promise<void> {
    this.cancel();
    await this.#pending?.read.catch(() => undefined);
    if (this.#incompleteCleanup) {
      await this.#clean(this.#incompleteCleanup, "antigravity_quota_stop");
      this.#incompleteCleanup = undefined;
    }
    this.#cached = undefined;
  }
}
