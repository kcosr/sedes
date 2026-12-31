import { createContext } from "react";

/**
 * The current foreground thread's Chat composer can receive voice even while
 * another workspace panel covers it. A selected TUI or inactive workbench cannot.
 * Standalone composers represent an active Chat target by default.
 */
export const VoiceComposerTargetContext = createContext(true);

/**
 * Only the panel on screen determines the appearance of the voice dock.
 * A read-only Chat can be visible without a composer.
 */
export interface VoiceDockLayout {
  readonly chatVisible: boolean;
  readonly composer: "chat" | "tui" | undefined;
}

export const VoiceDockLayoutContext = createContext<
  ((layout: VoiceDockLayout | undefined) => void) | null
>(null);
