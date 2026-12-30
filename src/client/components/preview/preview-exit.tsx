import { ArrowLeft, Minimize2, X } from "lucide-react";
import { createContext, useContext, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { isPanelEscape } from "../../workspace-panels/panel-dom.js";

export interface PreviewExit {
  readonly label: "Back to Chat" | "Restore panel" | "Close Pages" | "Close Files";
  readonly run: () => void;
}

/** The workbench owns navigation. A document can only ask to leave its own view. */
export const PreviewExitContext = createContext<PreviewExit | undefined>(undefined);

export function usePreviewExit(hiddenHeaders: boolean) {
  const exit = useContext(PreviewExitContext);
  const Icon = exit?.label === "Back to Chat" ? ArrowLeft :
    exit?.label === "Restore panel" ? Minimize2 : X;
  return {
    onEscape: exit?.run,
    onKeyDown(event: ReactKeyboardEvent) {
      if (!exit || !isPanelEscape(event.nativeEvent)) return;
      event.preventDefault();
      exit.run();
    },
    button: hiddenHeaders && exit ? (
      <button type="button" className="wb-media-zoom-button"
        aria-label={exit.label} aria-keyshortcuts="Escape" title={exit.label} onClick={exit.run}>
        <Icon size={16} aria-hidden="true" />
      </button>
    ) : null,
  };
}
