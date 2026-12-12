import { ANTIGRAVITY_CATALOG_TTL_MS, antigravityConfigOption, antigravitySelectOptions } from "./catalog.js";
import { antigravitySettingDiagnostic } from "./errors.js";
import { ANTIGRAVITY_MODES, type AntigravityMode } from "./mode-feature.js";
import type { AntigravitySetup } from "./port.js";

/** Runtime-owned evidence for the mode feature and backend-owned Saved Agent
 * configuration. The live session rechecks its exact selector before each prompt. */
export class AntigravityModeCatalog {
  #modes: readonly AntigravityMode[] = [];
  #revision = 0;
  #current?: { expires: number; advertised: ReadonlySet<string> | undefined };
  get modes() { return this.#modes; }
  get revision() { return this.#revision; }
  /** A slow probe cannot supersede live evidence acquired while it was running. */
  beginProbe() {
    const previous = this.#current;
    return (setup: AntigravitySetup) => { if (this.#current === previous) this.observe(setup); };
  }
  observe(setup: AntigravitySetup): void {
    const selector = antigravityConfigOption(setup, "mode");
    const advertised = selector?.type === "select" && selector.id
      ? new Set(antigravitySelectOptions(selector).map(option => option.value)) : undefined;
    this.#current = { expires: Date.now() + ANTIGRAVITY_CATALOG_TTL_MS, advertised };
    const modes = ANTIGRAVITY_MODES.filter(mode => advertised?.has(mode));
    if (JSON.stringify(modes) !== JSON.stringify(this.#modes)) { this.#modes = modes; this.#revision++; }
  }
  /** No probe or an expired observation leaves validation to the native session. */
  unavailableReason(mode: string | null): string | undefined {
    if (mode === null || !this.#current || this.#current.expires <= Date.now() || this.#current.advertised?.has(mode)) return;
    return antigravitySettingDiagnostic("mode", mode, this.#current.advertised ? "value" : "selector");
  }
  allows(mode: string): mode is AntigravityMode { return this.#modes.some(value => value === mode); }
}
