import { SwitchField } from "../components/settings/SettingsField.js";
import { SettingsSection } from "../components/settings/SettingsSection.js";
import { useDesktopStatus } from "./desktop-status.js";

export function DesktopSettings() {
  const status = useDesktopStatus();
  const desktop = window.sedesDesktop;
  if (!desktop || !status) return null;
  const { preferences, wayland } = status;
  return (
    <SettingsSection title="Desktop activity" card>
      <SwitchField
        id="desktop-activity"
        label="Show desktop activity"
        description="See activity across this server from other apps. This setting applies to all connections on this device."
        checked={preferences.enabled}
        onCheckedChange={enabled => desktop.configure({ enabled })}
      />
      {preferences.enabled && <>
        <SwitchField
          id="desktop-pinned"
          label={wayland ? "Show activity window" : "Pin floating widget"}
          description={wayland
            ? "Your Wayland desktop controls window placement and which windows stay on top."
            : "Keep activity above other windows. Drag the handle to move it."}
          checked={preferences.pinned}
          onCheckedChange={pinned => desktop.configure({ pinned })}
        />
        {preferences.pinned && <SwitchField
          id="desktop-hide-focused"
          label="Hide while using Sedes"
          description="Hide the widget when the main window has focus."
          checked={preferences.hideWhenFocused}
          onCheckedChange={hideWhenFocused => desktop.configure({ hideWhenFocused })}
        />}
        <SwitchField
          id="desktop-hide-titles"
          label="Hide thread titles"
          description="Replace thread titles with numbers and hide project names in the widget."
          checked={preferences.hideTitles}
          onCheckedChange={hideTitles => desktop.configure({ hideTitles })}
        />
        <p className="supporting" role="status">
          {status.closeToTray
            ? "Closing the main window keeps Sedes running. Choose Quit Sedes from the tray or menu bar to exit."
            : status.tray
              ? "Closing the main window exits Sedes on this desktop."
              : "Tray unavailable. Closing the main window exits Sedes."}
        </p>
      </>}
    </SettingsSection>
  );
}
