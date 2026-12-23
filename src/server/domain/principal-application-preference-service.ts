import type {
  ApplicationPreferences,
  UpdateApplicationPreferencesRequest,
} from "../../shared/protocol/application-preferences.js";
import type { TextHighlightSettings, UpdateTextHighlightsRequest } from "../../shared/protocol/text-highlights.js";
import type { PrincipalApplicationPreferenceRepository } from "../db/repositories/principal-application-preference-repository.js";
import type { RequestScope } from "../identity/identity-provider.js";

export class PrincipalApplicationPreferenceService {
  constructor(
    readonly input: {
      readonly repository: PrincipalApplicationPreferenceRepository;
      readonly now?: () => number;
      readonly onChanged?: () => void;
    },
  ) {}

  readTextHighlights(scope: RequestScope): TextHighlightSettings {
    return this.input.repository.readTextHighlights(scope);
  }

  updateTextHighlights(scope: RequestScope, input: UpdateTextHighlightsRequest): TextHighlightSettings {
    return this.input.repository.updateTextHighlights(scope, input);
  }

  read(scope: RequestScope): ApplicationPreferences {
    return this.input.repository.read(scope);
  }

  update(
    scope: RequestScope,
    input: UpdateApplicationPreferencesRequest,
  ): ApplicationPreferences {
    const updated = this.input.repository.update(scope, {
      ...input,
      now: this.input.now?.() ?? Date.now(),
    });
    this.input.onChanged?.();
    return updated;
  }
}
