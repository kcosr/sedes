import { AttachedAccountUsageSource } from "../attached-account-usage-source.js";
import { antigravityAccountUsageModelKeys } from "./account-usage-projection.js";
import type { AntigravityPort, AntigravityQuotaHandle } from "./port.js";

export const ANTIGRAVITY_QUOTA_REFRESH_MS = 5 * 60_000;

export class AntigravityAccountUsageSource extends AttachedAccountUsageSource<AntigravityQuotaHandle & { applicationThreadId: string }> {
  constructor(port: Pick<AntigravityPort, "readAccountUsage">) {
    super({
      reportedBy: "Antigravity CLI for the backend profile", refreshIntervalMs: ANTIGRAVITY_QUOTA_REFRESH_MS,
      modelKeys: model => antigravityAccountUsageModelKeys(model) ?? [],
      async read(attachments, signal, observationId, explicit) {
        const handles = attachments.map(({ handleId, generation }) => ({ handleId, generation }));
        const observation = await port.readAccountUsage({ scope: explicit ? "profile" : "attached", handles, observationId }, signal);
        if (!observation) return null;
        const verified = new Map(observation.handles.map(handle => [handle.handleId, handle.generation]));
        return { observationId: observation.observationId, usage: observation.usage, ageMs: observation.ageMs,
          verified: handle => verified.get(handle.handleId) === handle.generation };
      },
    });
  }
}
