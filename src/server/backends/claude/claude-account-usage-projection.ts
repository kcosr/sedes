import type { SDKControlGetUsageResponse } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import {
  MAXIMUM_ACCOUNT_USAGE_MODEL_LABEL_LENGTH,
  MAXIMUM_ACCOUNT_USAGE_WINDOWS,
  type BackendAccountUsageReport,
} from "../../../shared/protocol/account-usage.js";

type UsageWindow = BackendAccountUsageReport["windows"][number];
type Limits = NonNullable<SDKControlGetUsageResponse["rate_limits"]>;
const WEEK = 7 * 24 * 60;
const resetTimestamp = z.iso.datetime({ offset: true });
const fableFamily = "claude:fable";

/** Catalog choices already use resolved IDs; an unresolved alias has no quota key. */
export function claudeAccountUsageModelKeys(model: string | null): string[] | undefined {
  if (!model || model.length > 160) return undefined;
  const version = /^claude-fable-(\d+(?:-\d+)*)(?:\[1m\])?$/.exec(model)?.[1];
  return version ? [`${fableFamily}-${version}`, fableFamily] : undefined;
}

function modelKey(label: string): string | null {
  const match = /^(?:Claude )?(Fable|Opus|Sonnet|Haiku)(?: (\d+(?:\.\d+)*))?$/i.exec(label);
  if (!match) return null;
  const family = `claude:${match[1]!.toLowerCase()}`;
  return match[2] ? `${family}-${match[2].replaceAll(".", "-")}` : family;
}

/** Dispatch also has to respect optional model caps the composer shows only in details. */
export function claudeAgentQuotaModelKeys(model: string, windows: readonly UsageWindow[]): string[] | undefined {
  const fable = claudeAccountUsageModelKeys(model);
  const match = /^claude-(opus|sonnet|haiku)-(\d{1,3}(?:-\d{1,3})?)(?:-\d{8})?(?:\[1m\])?$/.exec(model);
  const candidates = fable ?? (match && [`claude:${match[1]}-${match[2]}`, `claude:${match[1]}`]);
  if (!candidates) return [];
  const keys = windows.flatMap(({ scope, remainingPercent }) =>
    scope.kind === "model" && scope.key !== null && candidates.includes(scope.key)
      ? [{ key: scope.key, remainingPercent }] : []);
  // The agent service selects the first available model key in addition to
  // all account windows. Prefer the tighter of overlapping weekly caps.
  if (keys.length) return keys.sort((a, b) => a.remainingPercent - b.remainingPercent).map(row => row.key);
  return fable ?? (windows.some(({ scope }) => scope.kind === "account") ? undefined : []);
}

function projectWindow(
  row: Limits["seven_day"],
  durationMinutes: number,
  scope: UsageWindow["scope"],
): UsageWindow | null {
  if (!row || typeof row.utilization !== "number" || !Number.isFinite(row.utilization)) return null;
  let resetsAt: number | null = null;
  if (row.resets_at !== null) {
    if (!resetTimestamp.safeParse(row.resets_at).success) return null;
    resetsAt = Date.parse(row.resets_at);
    if (!Number.isSafeInteger(resetsAt) || resetsAt < 0) return null;
  }
  return {
    durationMinutes,
    remainingPercent: 100 - Math.max(0, Math.min(100, row.utilization)),
    resetsAt,
    scope,
  };
}

/** Only included subscription quota can leave the execution host. */
export function projectClaudeAccountUsage(
  result: SDKControlGetUsageResponse,
  capturedAt: number,
): BackendAccountUsageReport | null {
  if (result.behaviors !== null || result.rate_limits_available !== true || !result.rate_limits) return null;
  const limits = result.rate_limits;
  const account = { kind: "account" } as const;
  const windows = [
    projectWindow(limits.five_hour, 5 * 60, account),
    projectWindow(limits.seven_day, WEEK, account),
  ].filter(window => window !== null);

  // Keep recognized family limits ahead of versioned and informational rows
  // so a long list of unrelated labels cannot crowd out an Opus/Sonnet cap.
  const families = new Map<string, UsageWindow>();
  const versions = new Map<string, UsageWindow>();
  const otherModels = new Map<string, UsageWindow>();
  function addModel(label: string, row: Limits["seven_day"]) {
    if (!label || label.length > MAXIMUM_ACCOUNT_USAGE_MODEL_LABEL_LENGTH) return;
    const key = modelKey(label);
    const window = projectWindow(row, WEEK, { kind: "model", label, key });
    if (!window) return;
    const bucket = key === null ? otherModels : key.includes("-") ? versions : families;
    const id = key ?? label.toLowerCase();
    const previous = bucket.get(id);
    if (previous ? window.remainingPercent < previous.remainingPercent : bucket.size < MAXIMUM_ACCOUNT_USAGE_WINDOWS) {
      bucket.set(id, window);
    }
  }
  if (Array.isArray(limits.model_scoped)) {
    for (const row of limits.model_scoped) {
      if (typeof row?.display_name === "string") addModel(row.display_name.trim(), row);
    }
  }
  addModel("Opus", limits.seven_day_opus);
  addModel("Sonnet", limits.seven_day_sonnet);
  windows.push(...families.values(), ...versions.values(), ...otherModels.values());
  if (!windows.length) return null;

  const plan = typeof result.subscription_type === "string" ? result.subscription_type.trim() : "";
  return {
    capturedAt,
    accountId: null,
    includedUsageAllowed: null,
    plan: plan && plan.length <= 80 ? plan[0]!.toUpperCase() + plan.slice(1) : null,
    windows: windows.slice(0, MAXIMUM_ACCOUNT_USAGE_WINDOWS),
  };
}
