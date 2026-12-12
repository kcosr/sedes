import type { BackendModelDescriptor } from "../contracts.js";
import { preferredModelEffort } from "../model-policy.js";
import type { GrokDesiredSettings } from "./grok-thread-repository.js";

const MAXIMUM_CACHED_THREAD_CATALOGS = 1_024;

export class GrokModelEffortCatalog {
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
      if (model.supportedReasoningEfforts?.length) selections.set(model.id, model);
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

  allows(
    applicationThreadId: string,
    connectionProfileId: string,
    modelId: string,
    effort: string,
    switchingFrom: GrokDesiredSettings | undefined,
  ): boolean {
    const model = this.#byThreadTarget
      .get(`${connectionProfileId}\0${applicationThreadId}`)
      ?.get(modelId);
    if (!model?.supportedReasoningEfforts?.includes(effort)) return false;
    const preferred = switchingFrom && preferredModelEffort(model, switchingFrom.effort, model.id === switchingFrom.model);
    return preferred === undefined || preferred === effort;
  }
}
