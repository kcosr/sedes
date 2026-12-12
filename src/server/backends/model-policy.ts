import { z } from "zod";
import type { BackendModelDescriptor } from "./contracts.js";
import { deepFreeze } from "../../shared/json-guards.js";

export type BackendModelPolicyMatcher = Readonly<{
  providerIds?: readonly string[];
  modelIds?: readonly string[];
  reasoningEfforts?: readonly string[];
}>;

export type BackendModelPolicy =
  | Readonly<{ type: "catalog" }>
  | Readonly<{
      type: "allowlist";
      allowed: readonly BackendModelPolicyMatcher[];
    }>
  | Readonly<{
      type: "denylist";
      denied: readonly BackendModelPolicyMatcher[];
    }>;

const matcherValueSchemas = {
  providerIds: opaqueIdentifierSchema("Provider IDs", 120),
  modelIds: opaqueIdentifierSchema("Model IDs", 240),
  reasoningEfforts: opaqueIdentifierSchema("Reasoning efforts", 120),
} as const;

function opaqueIdentifierSchema(label: string, maximumLength: number) {
  return z
    .string()
    .min(1)
    .max(maximumLength)
    .refine(
      (value) => !/\p{Cc}/u.test(value),
      `${label} cannot contain control characters.`,
    );
}

function uniqueIdentifierList(valueSchema: z.ZodString, label: string) {
  return z
    .array(valueSchema)
    .min(1)
    .max(64)
    .superRefine((values, context) => {
      const seen = new Set<string>();
      for (const [index, value] of values.entries()) {
        if (seen.has(value)) {
          context.addIssue({
            code: "custom",
            message: `${label} contains a duplicate value.`,
            path: [index],
          });
        }
        seen.add(value);
      }
    });
}

export const backendModelPolicyMatcherSchema: z.ZodType<BackendModelPolicyMatcher> =
  z
    .object({
      providerIds: uniqueIdentifierList(
        matcherValueSchemas.providerIds,
        "Provider IDs",
      ).optional(),
      modelIds: uniqueIdentifierList(
        matcherValueSchemas.modelIds,
        "Model IDs",
      ).optional(),
      reasoningEfforts: uniqueIdentifierList(
        matcherValueSchemas.reasoningEfforts,
        "Reasoning efforts",
      ).optional(),
    })
    .strict()
    .refine(
      (matcher) =>
        matcher.providerIds !== undefined ||
        matcher.modelIds !== undefined ||
        matcher.reasoningEfforts !== undefined,
      "A model-policy matcher must contain at least one dimension.",
    );

const matcherListSchema = z
  .array(backendModelPolicyMatcherSchema)
  .min(1)
  .max(64)
  .superRefine((matchers, context) => {
    const seen = new Set<string>();
    for (const [index, matcher] of matchers.entries()) {
      const signature = matcherSignature(matcher);
      if (seen.has(signature)) {
        context.addIssue({
          code: "custom",
          message: "The model policy contains a duplicate matcher.",
          path: [index],
        });
      }
      seen.add(signature);
    }
  });

export const backendModelPolicySchema: z.ZodType<BackendModelPolicy> =
  z.discriminatedUnion("type", [
    z.object({ type: z.literal("catalog") }).strict(),
    z
      .object({
        type: z.literal("allowlist"),
        allowed: matcherListSchema,
      })
      .strict(),
    z
      .object({
        type: z.literal("denylist"),
        denied: matcherListSchema,
      })
      .strict(),
  ]);

export type BackendModelPolicyIdentityDisposition =
  "provider_model_effort" | "model_effort";

export interface BackendModelSelection {
  readonly providerId?: string;
  readonly modelId: string;
  readonly reasoningEffort?: string;
}

export interface BackendModelIdentity {
  readonly providerId?: string;
  readonly modelId: string;
}

export interface CompiledBackendModelPolicy {
  readonly policy: BackendModelPolicy;
  isSelectionAllowed(selection: BackendModelSelection): boolean;
  isModelWithoutReasoningEffortAllowed(identity: BackendModelIdentity): boolean;
  filterReasoningEfforts(
    identity: BackendModelIdentity,
    reasoningEfforts: readonly string[],
  ): readonly string[];
}

/** Resolve a thread model switch against the destination's policy-filtered
 * catalog. An unresolved effort needs an explicit choice if the model has
 * an effort selector. Never infer a default from the order of the options. */
export function preferredModelEffort(
  model: Pick<BackendModelDescriptor, "supportedReasoningEfforts" | "defaultReasoningEffort">,
  current: string | null | undefined,
  isCurrentModel = false,
): string | undefined {
  const supported = model.supportedReasoningEfforts ?? [];
  // Keep a literal Default option selected on the original model. A switch
  // resolves it against the destination, regardless of the old effective value.
  if (current && (isCurrentModel || current !== "default") && supported.includes(current)) return current;
  const fallback = model.defaultReasoningEffort;
  return fallback && supported.includes(fallback) ? fallback : undefined;
}

/** Apply saved policy at delivery so a warm provider catalog reflects live edits. */
export function filterCatalogModels(
  models: readonly BackendModelDescriptor[],
  policy: CompiledBackendModelPolicy,
  dimension: BackendModelPolicyIdentityDisposition,
): readonly BackendModelDescriptor[] {
  return models.flatMap((model) => {
    const identity = dimension === "provider_model_effort"
      ? { providerId: model.provider, modelId: model.id } : { modelId: model.id };
    if (model.supportedReasoningEfforts === undefined)
      return policy.isModelWithoutReasoningEffortAllowed(identity) ? [model] : [];
    const supportedReasoningEfforts = policy.filterReasoningEfforts(identity, model.supportedReasoningEfforts);
    if (!supportedReasoningEfforts.length) return [];
    if (model.defaultReasoningEffort !== undefined && !supportedReasoningEfforts.includes(model.defaultReasoningEffort)) {
      const { defaultReasoningEffort, isDefault, ...descriptor } = model;
      return [{ ...descriptor, supportedReasoningEfforts }];
    }
    return [{ ...model, supportedReasoningEfforts }];
  });
}

export class BackendModelPolicyConfigurationError extends Error {
  readonly code = "backend_model_policy_provider_dimension_unsupported";

  constructor() {
    super(
      "This backend does not expose a native provider identity and cannot configure providerIds in modelPolicy.",
    );
    this.name = "BackendModelPolicyConfigurationError";
  }
}

/**
 * Compiles an already operator-owned policy into exact native-selection
 * checks. The policy is parsed again here so direct module callers receive the
 * same closed-shape and bound enforcement as configuration-file callers.
 */
export function compileBackendModelPolicy(
  policy: BackendModelPolicy,
  identityDisposition: BackendModelPolicyIdentityDisposition,
): CompiledBackendModelPolicy {
  const parsed = backendModelPolicySchema.parse(policy);
  const matchers =
    parsed.type === "catalog"
      ? []
      : parsed.type === "allowlist"
        ? parsed.allowed
        : parsed.denied;
  if (
    identityDisposition === "model_effort" &&
    matchers.some(({ providerIds }) => providerIds !== undefined)
  ) {
    throw new BackendModelPolicyConfigurationError();
  }

  const compiledMatchers = matchers.map((matcher) => ({
    providerIds:
      matcher.providerIds === undefined
        ? undefined
        : new Set(matcher.providerIds),
    modelIds:
      matcher.modelIds === undefined ? undefined : new Set(matcher.modelIds),
    reasoningEfforts:
      matcher.reasoningEfforts === undefined
        ? undefined
        : new Set(matcher.reasoningEfforts),
  }));

  const isSelectionAllowed = (selection: BackendModelSelection): boolean => {
    if (parsed.type === "catalog") return true;
    if (
      identityDisposition === "provider_model_effort" &&
      !selection.providerId
    ) {
      return false;
    }
    const matched = compiledMatchers.some((matcher) =>
      selectionMatches(matcher, selection),
    );
    switch (parsed.type) {
      case "allowlist":
        return matched;
      case "denylist":
        return !matched;
    }
  };

  return Object.freeze({
    policy: deepFreeze(parsed),
    isSelectionAllowed,
    isModelWithoutReasoningEffortAllowed(identity: BackendModelIdentity) {
      return isSelectionAllowed(identity);
    },
    filterReasoningEfforts(
      identity: BackendModelIdentity,
      reasoningEfforts: readonly string[],
    ) {
      return reasoningEfforts.filter((reasoningEffort) =>
        isSelectionAllowed({ ...identity, reasoningEffort }),
      );
    },
  });
}

type CompiledMatcher = Readonly<{
  providerIds?: ReadonlySet<string>;
  modelIds?: ReadonlySet<string>;
  reasoningEfforts?: ReadonlySet<string>;
}>;

function selectionMatches(
  matcher: CompiledMatcher,
  selection: BackendModelSelection,
): boolean {
  return (
    (matcher.providerIds === undefined ||
      (selection.providerId !== undefined &&
        matcher.providerIds.has(selection.providerId))) &&
    (matcher.modelIds === undefined ||
      matcher.modelIds.has(selection.modelId)) &&
    (matcher.reasoningEfforts === undefined ||
      (selection.reasoningEffort !== undefined &&
        matcher.reasoningEfforts.has(selection.reasoningEffort)))
  );
}

function matcherSignature(matcher: BackendModelPolicyMatcher): string {
  return JSON.stringify({
    providerIds: matcher.providerIds ? [...matcher.providerIds].sort() : null,
    modelIds: matcher.modelIds ? [...matcher.modelIds].sort() : null,
    reasoningEfforts: matcher.reasoningEfforts
      ? [...matcher.reasoningEfforts].sort()
      : null,
  });
}

/** The runtime owns its process configuration. Model admission reads the
 * principal's current saved policy on every check, including existing handles.
 * Compiled matchers are cached until the document snapshot changes. */
export function configuredModelPolicy(input: {
  readonly backend: Pick<import("./module.js").BackendModuleBackendConfiguration, "id" | "kind" | "enabled" | "modelPolicy">;
  readonly readCurrentBackend?: import("./module.js").BackendModuleConfigurationInput["readCurrentBackend"];
},
  dimension: BackendModelPolicyIdentityDisposition): CompiledBackendModelPolicy {
  let source = input.backend.modelPolicy;
  let compiled = compileBackendModelPolicy(source, dimension);
  if (!input.backend.enabled || !input.readCurrentBackend) return compiled;
  const current = (): CompiledBackendModelPolicy => {
    const definition = input.readCurrentBackend!();
    if (!definition?.enabled || definition.id !== input.backend.id || definition.kind !== input.backend.kind)
      throw new Error("backend_policy_unavailable");
    if (source !== definition.modelPolicy) {
      compiled = compileBackendModelPolicy(definition.modelPolicy, dimension);
      source = definition.modelPolicy;
    }
    return compiled;
  };
  return Object.freeze({
    get policy() { return current().policy; },
    isSelectionAllowed: (value: BackendModelSelection) => current().isSelectionAllowed(value),
    isModelWithoutReasoningEffortAllowed: (value: BackendModelIdentity) => current().isModelWithoutReasoningEffortAllowed(value),
    filterReasoningEfforts: (value: BackendModelIdentity, efforts: readonly string[]) => current().filterReasoningEfforts(value, efforts),
  });
}
