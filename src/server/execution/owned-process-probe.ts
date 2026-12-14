import { withAbort } from "../runtime/with-abort.js";
import type {
  EnvironmentChannelScope,
  EnvironmentProcessClosure,
  ExecutionEnvironmentChannelProvider,
  PreparedEnvironmentOwnedProcess,
} from "./environment-channel.js";

/** A noninteractive probe has its own launch, deadline and cleanup obligation.
 * The caller validates the provider's exit status and wire format. */
export async function runOwnedProcessProbe(input: {
  readonly channels: Pick<ExecutionEnvironmentChannelProvider, "openOwnedProcess">;
  readonly scope: EnvironmentChannelScope;
  readonly prepared: PreparedEnvironmentOwnedProcess;
  readonly arguments: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
  readonly assertLaunchAdmission?: () => void;
  readonly signal: AbortSignal;
  readonly outputLimitBytes: number;
  readonly outputLimitCode: string;
}): Promise<{ exitCode: number | null; stdout: Buffer; stderr: Buffer }> {
  const channel = await input.channels.openOwnedProcess(input.scope, {
    prepared: input.prepared,
    arguments: input.arguments,
    environment: input.environment,
    assertLaunchAdmission: input.assertLaunchAdmission,
    cleanup: { gracefulCloseMilliseconds: 250, terminateMilliseconds: 500, killMilliseconds: 500 },
  }, input.signal);
  let closing: Promise<void> | undefined;
  const close = () => closing ??= channel.close("owned_process_probe_complete");
  let oversized = false;
  let observedExit: EnvironmentProcessClosure | undefined;
  async function read(source: AsyncIterable<Uint8Array>): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let bytes = 0;
    try {
      for await (const chunk of source) {
        if (bytes + chunk.byteLength > input.outputLimitBytes) {
          oversized = true;
          await close();
          break;
        }
        bytes += chunk.byteLength;
        if (chunk.byteLength) chunks.push(Buffer.from(chunk));
      }
    } catch (error) {
      // Closing an inherited pipe after the leader exits can interrupt a
      // pending Node read. Only a terminated line is usable without EOF.
      // Promise.all below also requires verified cleanup before returning it.
      if (observedExit?.reason !== "exit" || !(error instanceof Error) ||
          (error as NodeJS.ErrnoException).code !== "ERR_STREAM_PREMATURE_CLOSE") throw error;
      if (observedExit.exitCode !== 0) return Buffer.alloc(0);
      if (bytes && chunks.at(-1)?.at(-1) !== 0x0a) throw error;
    }
    return Buffer.concat(chunks, bytes);
  }

  try {
    channel.closeStdin();
    // Keep the deadline on both pipes too. An escaped process may still hold
    // a descriptor after the leader exits. A reader failure must stop the
    // group immediately even if the leader never exits on its own.
    const [closure, stdout, stderr] = await withAbort(Promise.all([
      channel.closed.then(async closure => {
        observedExit = closure;
        await close();
        return closure;
      }),
      read(channel.stdout), read(channel.stderr),
    ]), input.signal);
    input.signal.throwIfAborted();
    // Preserve an explicit provider error over malformed diagnostic output.
    if (oversized && !closure.exitCode) throw new Error(input.outputLimitCode);
    return { exitCode: closure.exitCode, stdout, stderr };
  } finally {
    try {
      await close();
    } catch (cause) {
      throw new Error("environment_owned_process_cleanup_unconfirmed", { cause });
    }
  }
}
