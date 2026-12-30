import { PanelTopClose, PanelTopOpen } from "lucide-react";
import { useLayoutEffect, useState, type ReactNode } from "react";
import { connectionScopeKey, useConnectionScope } from "../../app/connection-scope.js";
import type { WorkspacePanelHost } from "../../workspace-panels/registry.js";
import "./preview-headers.css";

// A failed write must still win over an older stored choice for this session.
const sessionChoices = new Map<string, boolean>();

function readHidden(key: string): boolean {
  const choice = sessionChoices.get(key);
  if (choice !== undefined) return choice;
  try {
    // Missing and malformed values both default to hidden.
    return localStorage.getItem(key) !== "false";
  } catch {
    return true;
  }
}

function saveHidden(key: string, hidden: boolean): void {
  try {
    localStorage.setItem(key, String(hidden));
    sessionChoices.delete(key);
  } catch {
    sessionChoices.set(key, hidden);
  }
}

/** Each open viewer takes its own snapshot of the shared default. */
export function usePreviewHeaders({
  host,
  enabled,
  viewKey,
}: {
  readonly host: WorkspacePanelHost | undefined;
  readonly enabled: boolean;
  readonly viewKey: string | undefined;
}): { hidden: boolean; action: ReactNode } {
  const key = `sedes:hidePreviewHeaders:${connectionScopeKey(useConnectionScope())}`;
  const [view, setView] = useState(() => ({ key, viewKey, hidden: readHidden(key) }));
  if (view.key !== key || view.viewKey !== viewKey) {
    setView({ key, viewKey, hidden: readHidden(key) });
  }

  const available = enabled && host !== undefined && viewKey !== undefined;
  const hidden = available && view.hidden;
  useLayoutEffect(() => {
    if (!host || !hidden) return;
    host.setChromeHidden(true);
    return () => host.setChromeHidden(false);
  }, [host, hidden]);

  if (!available) return { hidden: false, action: null };
  const label = hidden ? "Show headers" : "Hide headers";
  const Icon = hidden ? PanelTopOpen : PanelTopClose;
  return {
    hidden,
    action: (
      <>
        <span className="wb-media-zoom-divider" aria-hidden="true" />
        <button
          type="button"
          className="wb-media-zoom-button preview-header-toggle"
          aria-label={label}
          aria-expanded={!hidden}
          title={label}
          onClick={() => {
            saveHidden(key, !hidden);
            setView({ key, viewKey, hidden: !hidden });
          }}
        >
          <Icon size={16} aria-hidden="true" />
          <span>{label}</span>
        </button>
      </>
    ),
  };
}
