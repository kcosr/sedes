import { z } from "zod";
import type { BackendModelDescriptor } from "../contracts.js";
import { preferredModelEffort } from "../model-policy.js";
import type { ClaudeDesiredSettings } from "./claude-thread-repository.js";

const modelSetting = z.tuple([z.string().min(1).max(240), z.string().min(1).max(120).nullable()]);

export function encodeClaudeModelSetting(modelId: string, effort: string | null): string {
  return JSON.stringify(modelSetting.parse([modelId, effort]));
}

/** Claude's SDK advertises ordered choices without a default. Only new
 * draft and Saved Agent initialization use the first admitted effort. */
export function initialClaudeEffort(model: BackendModelDescriptor): string | undefined {
  return model.defaultReasoningEffort ?? model.supportedReasoningEfforts?.[0];
}

export function claudeModelChoices(model: BackendModelDescriptor, current: ClaudeDesiredSettings) {
  const efforts = model.supportedReasoningEfforts ?? [];
  if (!efforts.length) return [{ effort: null, explicit: false }];
  const preferred = preferredModelEffort(model, current.effort, model.id === current.model);
  return preferred
    ? [{ effort: preferred, explicit: false }]
    : efforts.map(effort => ({ effort, explicit: true }));
}

const MAXIMUM_CACHED_THREAD_CATALOGS = 1_024;

/**
 * Retains the exact catalog tuple that the normalized presentation validated
 * immediately before a local model-setting mutation is persisted.
 */
export class ClaudeModelEffortCatalog {
  readonly #byThreadTarget = new Map<
    string,
    ReadonlyMap<string, BackendModelDescriptor>
  >();

  replace(
    applicationThreadId: string,
    connectionProfileId: string,
    models: readonly BackendModelDescriptor[],
  ): void {
    const selections = new Map<string, BackendModelDescriptor>();
    for (const model of models.slice(0, 512)) {
      if (model.provider !== connectionProfileId) continue;
      selections.set(model.id, model);
    }
    const key = `${connectionProfileId}\0${applicationThreadId}`;
    this.#byThreadTarget.delete(key);
    this.#byThreadTarget.set(key, selections);
    while (this.#byThreadTarget.size > MAXIMUM_CACHED_THREAD_CATALOGS) {
      const oldest = this.#byThreadTarget.keys().next().value as
        string | undefined;
      if (oldest === undefined) break;
      this.#byThreadTarget.delete(oldest);
    }
  }

  resolve(
    applicationThreadId: string,
    connectionProfileId: string,
    value: string,
    current: ClaudeDesiredSettings,
  ): { model: string; effort: string | null } | undefined {
    let modelId: string, effort: string | null;
    try {
      [modelId, effort] = modelSetting.parse(JSON.parse(value));
    } catch { return undefined; }
    const selection = this.#byThreadTarget
      .get(`${connectionProfileId}\0${applicationThreadId}`)
      ?.get(modelId);
    if (!selection || !claudeModelChoices(selection, current).some(choice => choice.effort === effort)) return;
    return { model: modelId, effort };
  }

  allows(
    applicationThreadId: string,
    connectionProfileId: string,
    modelId: string,
    effort: string,
  ): boolean {
    return (
      this.#byThreadTarget
        .get(`${connectionProfileId}\0${applicationThreadId}`)
        ?.get(modelId)
        ?.supportedReasoningEfforts?.includes(effort) === true
    );
  }
}
