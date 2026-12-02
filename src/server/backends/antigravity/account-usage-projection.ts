import { z } from "zod";
import type { BackendAccountUsageReport } from "../../../shared/protocol/account-usage.js";

const gemini = { kind: "model", label: "Gemini", key: "antigravity:gemini" } as const;
const thirdParty = { kind: "model", label: "Claude and GPT", key: "antigravity:third-party" } as const;

/** ACP config options use base model slugs. Orchestrators can use both pools. */
export function antigravityAccountUsageModelKeys(model: string | null | undefined, label?: string): string[] | undefined {
  if (!model || model.includes("orchestrator") || /\borchestrator\b/iu.test(label ?? "")) return undefined;
  if (/^gemini-\d+(?:\.\d+)*-[a-z0-9]+(?:[.-][a-z0-9]+)*$/u.test(model)) return [gemini.key];
  if (/^(?:claude-(?:[a-z]+-)?|gpt-(?:oss-)?)\d[a-z0-9]*(?:[.-][a-z0-9]+)*$/u.test(model)) return [thirdParty.key];
  return undefined;
}

const envelope = z.object({
  status: z.literal("SUCCESS"), num_turns: z.literal(0), conversation_id: z.literal("").nullish(),
  command: z.object({ name: z.literal("usage"), data: z.object({
    groups: z.array(z.object({ buckets: z.array(z.object({ id: z.string().max(160) }).passthrough()).max(64) })).max(32),
  }) }),
});
const bucket = z.object({
  window: z.enum(["weekly", "5h"]),
  remaining_fraction: z.number().min(0).max(1),
  reset_time: z.iso.datetime({ offset: true }),
});

/** Only complete, unambiguous native families leave the execution host. */
export function projectAntigravityQuota(value: unknown, capturedAt: number): BackendAccountUsageReport | null {
  const { command } = envelope.parse(value);
  const buckets = command.data.groups.flatMap(group => group.buckets);
  const windows: BackendAccountUsageReport["windows"] = [];
  for (const [prefix, scope] of [["gemini", gemini], ["3p", thirdParty]] as const) {
    const family: BackendAccountUsageReport["windows"] = [];
    for (const period of ["weekly", "5h"] as const) {
      const matching = buckets.filter(row => row.id === `${prefix}-${period}`);
      if (matching.length !== 1) break;
      const parsed = bucket.safeParse(matching[0]);
      if (!parsed.success || parsed.data.window !== period) break;
      const reset = Date.parse(parsed.data.reset_time);
      if (!Number.isSafeInteger(reset) || reset < 0) break;
      family.push({ scope, durationMinutes: period === "weekly" ? 10_080 : 300,
        remainingPercent: parsed.data.remaining_fraction * 100, resetsAt: reset === 0 ? null : reset });
    }
    if (family.length === 2) windows.push(...family.sort((a, b) => a.remainingPercent - b.remainingPercent));
  }
  return windows.length ? { capturedAt, accountId: null, plan: null, includedUsageAllowed: null, windows } : null;
}
