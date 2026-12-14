import React from "react";
import { createRoot } from "react-dom/client";
import { installAndroidStartupDiagnostics } from "./app/android-startup-diagnostics.js";
import { App } from "./app/App";
import { AppErrorBoundary } from "./app/AppErrorBoundary";
import { installNativeVoiceDiagnostics } from "./voice/native-voice-diagnostics.js";
import { installAppearance } from "./app/appearance";
import { installEnvironmentColors } from "./app/environment-palette";
import { installSidebarCollapsed } from "./app/sidebar-collapsed";
import { installSidebarWidth } from "./app/sidebar-width";
import type { WorkspacePanelTenantRegistry } from "./workspace-panels/registry";
import "./styles.css";

export function startApplication(
  panelTenants: WorkspacePanelTenantRegistry,
): void {
  const startup = installAndroidStartupDiagnostics();
  const removeVoiceDiagnostics = installNativeVoiceDiagnostics();
  const removeAppearanceListener = installAppearance();
  const removeEnvironmentColorListener = installEnvironmentColors();
  installSidebarWidth();
  installSidebarCollapsed();
  if (import.meta.hot) {
    import.meta.hot.dispose(() => {
      startup?.dispose();
      removeVoiceDiagnostics();
      removeAppearanceListener();
      removeEnvironmentColorListener();
    });
  }

  const root = document.getElementById("root");
  if (!root) throw new Error("Missing application root");

  createRoot(root).render(
    <React.StrictMode>
      {startup && <StartupCommit onCommit={startup.reactCommitted} />}
      <AppErrorBoundary>
        <App panelTenants={panelTenants} />
      </AppErrorBoundary>
    </React.StrictMode>,
  );
}

function StartupCommit({ onCommit }: { onCommit: () => void }) {
  React.useLayoutEffect(onCommit, [onCommit]);
  return null;
}
