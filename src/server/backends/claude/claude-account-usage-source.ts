import { AttachedAccountUsageSource } from "../attached-account-usage-source.js";
import type { ClaudeRuntimeClient } from "./claude-runtime-client.js";
import { CLAUDE_ACCOUNT_USAGE_REFRESH_INTERVAL_MS } from "./worker/claude-runtime-v4.js";

interface AttachedClaudeQuery {
  readonly applicationThreadId: string;
  readonly sessionId: string;
  readonly startupProbeUuid: string;
}

export class ClaudeAccountUsageSource extends AttachedAccountUsageSource<AttachedClaudeQuery> {
  constructor(runtime: Pick<ClaudeRuntimeClient, "readAccountUsage">) {
    super({
      reportedBy: "Claude Code", refreshIntervalMs: CLAUDE_ACCOUNT_USAGE_REFRESH_INTERVAL_MS,
      async read(_attachments, signal, observationId) {
        const observation = await runtime.readAccountUsage(signal, observationId);
        if (!observation) return null;
        const verified = new Map(observation.verifiedSessions.map(session => [session.sessionId, session.startupProbeUuid]));
        return { observationId: observation.observationId, usage: observation.usage,
          verified: query => verified.get(query.sessionId) === query.startupProbeUuid };
      },
    });
  }
}
