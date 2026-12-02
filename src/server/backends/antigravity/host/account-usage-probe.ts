import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type { ExecutionEnvironmentChannelProvider, EnvironmentOwnedProcessChannel } from "../../../execution/environment-channel.js";
import { withAbort } from "../../../runtime/with-abort.js";
import { MAXIMUM_ACCOUNT_USAGE_AGE_MS, type BackendAccountUsageReport } from "../../../../shared/protocol/account-usage.js";
import { projectAntigravityQuota } from "../account-usage-projection.js";
import type { AntigravityQuotaHandle, AntigravityQuotaObservation, AntigravityRuntimeConfiguration } from "../port.js";

type Sample = { observationId: string; usage: BackendAccountUsageReport; context: string; measuredAt: number };
export type QuotaProcessContext = { executablePath: string; appDataDirectory: string; environment: Readonly<Record<string, string>>; fingerprint: string };

/** Compare launch contexts on the execution host, including a replaced executable or symlinked profile. */
export async function antigravityQuotaContext(executablePath: string, environment: Readonly<Record<string, string>>,
  configuration: AntigravityRuntimeConfiguration): Promise<QuotaProcessContext | undefined> {
  if (process.platform !== "linux") return undefined;
  if (["GEMINI_API_KEY", "AGY_ADC_AUTH", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_QUOTA_PROJECT",
    "GOOGLE_GEMINI_BASE_URL"].some(key => environment[key])) return undefined;
  try {
    const profile = await realpath(configuration.geminiDirectory ?? path.join(environment.HOME!, ".gemini"));
    if (!configuration.geminiDirectory && profile !== await realpath(path.join(homedir(), ".gemini"))) return undefined;
    const appDataDirectory = await realpath(path.join(profile, "antigravity-cli"));
    const [binary, directory] = await Promise.all([stat(executablePath, { bigint: true }), stat(appDataDirectory, { bigint: true })]);
    const fingerprint = createHash("sha256").update(JSON.stringify([executablePath, binary.dev, binary.ino, binary.size, binary.ctimeNs,
      profile, appDataDirectory, directory.dev, directory.ino, Object.entries(environment).sort(([a], [b]) => a.localeCompare(b))],
      (_key, value) => typeof value === "bigint" ? value.toString() : value)).digest("hex");
    return { executablePath, appDataDirectory, environment, fingerprint };
  } catch { return undefined; }
}

// CLI startup can prune existing native history even when a command consumes zero turns.
// Add releases only after qualifying the isolated read against backdated conversations.
const qualifiedQuotaVersions = new Set(["1.5.15", "1.5.16", "1.5.17", "1.5.18", "1.5.19", "1.5.20", "1.5.21", "1.5.22"]);
export function supportsAntigravityQuota(version: string | undefined): boolean {
  return version !== undefined && qualifiedQuotaVersions.has(version);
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
  #pending?: { controller: AbortController; read: Promise<Sample | null> };
  #cached?: Sample;
  #disabled = false;
  #unclosed?: { channel: EnvironmentOwnedProcessChannel; cwd: string };
  constructor(readonly channels: ExecutionEnvironmentChannelProvider, readonly configuration: AntigravityRuntimeConfiguration) {}

  get cleanupUnproven(): boolean { return this.#unclosed !== undefined; }

  async observe(context: QuotaProcessContext, observationId: string | undefined, signal: AbortSignal,
    eligible: () => readonly AntigravityQuotaHandle[], assertAdmission: () => void): Promise<AntigravityQuotaObservation | null> {
    if (this.#disabled || this.cleanupUnproven || !eligible().length) return null;
    let sample = this.#cached;
    if (observationId !== undefined) {
      if (sample?.observationId !== observationId) return null;
    } else {
      // The attached source schedules fresh reads. Membership calls always carry a sample ID.
      if (!this.#pending) {
        this.#cached = undefined;
        const controller = new AbortController();
        const read = this.#run(context, AbortSignal.any([controller.signal, signal, AbortSignal.timeout(20_000)]),
          () => { assertAdmission(); if (!eligible().length) throw new Error("antigravity_quota_detached"); })
          .then(usage => usage && !controller.signal.aborted && !signal.aborted ? this.#cached = {
            usage, observationId: randomUUID(), context: context.fingerprint, measuredAt: performance.now(),
          } : null).finally(() => { this.#pending = undefined; });
        this.#pending = { controller, read };
      }
      sample = (await withAbort(this.#pending.read, signal)) ?? undefined;
    }
    assertAdmission(); signal.throwIfAborted();
    const handles = eligible();
    return sample && sample.context === context.fingerprint && performance.now() - sample.measuredAt < MAXIMUM_ACCOUNT_USAGE_AGE_MS && handles.length
      ? { observationId: sample.observationId, usage: sample.usage, ageMs: Math.max(0, Math.floor(performance.now() - sample.measuredAt)), handles } : null;
  }

  async #run(context: QuotaProcessContext, signal: AbortSignal, assertAdmission: () => void): Promise<BackendAccountUsageReport | null> {
    const cwd = await mkdtemp(path.join(await realpath(tmpdir()), "sedes-agy-quota-"));
    let channel: EnvironmentOwnedProcessChannel | undefined;
    try {
      const prepared = await this.channels.prepareOwnedProcess(this.configuration, { executablePath: context.executablePath, workingDirectory: cwd });
      signal.throwIfAborted();
      channel = await this.channels.openOwnedProcess(this.configuration, {
        prepared, environment: context.environment, assertLaunchAdmission: assertAdmission,
        // Print mode joins app_data_dir to gemini_dir. Preserve the native login/data directory
        // while isolating customization discovery so a quota poll cannot start the profile's MCP servers.
        arguments: ["--gemini_dir", cwd, "--app_data_dir", path.relative(cwd, context.appDataDirectory),
          "--settings", '{"disableSlashCommands":false}', "--output-format", "json", "-p", "/usage"],
        cleanup: { gracefulCloseMilliseconds: 250, terminateMilliseconds: 500, killMilliseconds: 500 },
      }, signal);
      // An empty closed pipe is required for true noninteractive dispatch and authentication failure.
      channel.closeStdin();
      const [stdout, , closure] = await withAbort(Promise.all([readPipe(channel.stdout, true), readPipe(channel.stderr, false), channel.closed]), signal);
      if (closure.exitCode !== 0) return null;
      try { return projectAntigravityQuota(JSON.parse(stdout.toString("utf8")), Date.now()); }
      catch { this.#disabled = true; return null; }
    } finally {
      if (channel) {
        try { await channel.close("antigravity_quota_complete"); }
        catch (error) { this.#unclosed = { channel, cwd }; throw error; }
      }
      await rm(cwd, { recursive: true, force: true });
    }
  }

  cancel(): void {
    this.#pending?.controller.abort();
  }

  async stop(): Promise<void> {
    this.cancel();
    await this.#pending?.read.catch(() => undefined);
    if (this.#unclosed) {
      await this.#unclosed.channel.close("antigravity_quota_stop");
      await rm(this.#unclosed.cwd, { recursive: true, force: true });
      this.#unclosed = undefined;
    }
    this.#cached = undefined;
  }
}
