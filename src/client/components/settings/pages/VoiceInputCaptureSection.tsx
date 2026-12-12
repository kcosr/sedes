import { Capacitor, registerPlugin } from "@capacitor/core";
import { useEffect, useState } from "react";
import { isAndroidClient } from "../../../app/client-platform.js";
import { Button } from "@client/components/ui/button";
import { SettingsActionRow, SwitchField } from "../SettingsField.js";
import { SettingsSection } from "../SettingsSection.js";

type CaptureStatus = { enabled: boolean; count: number };
interface VoiceInputCapture {
  status(): Promise<CaptureStatus>;
  setEnabled(input: { enabled: boolean }): Promise<CaptureStatus>;
  exportZip(): Promise<{ saved: boolean }>;
  clear(): Promise<CaptureStatus>;
}

const capture = registerPlugin<VoiceInputCapture>("VoiceInputCapture");

export function VoiceInputCaptureSection(): React.JSX.Element | null {
  const [state, setState] = useState<CaptureStatus>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const available = isAndroidClient() && Capacitor.isPluginAvailable("VoiceInputCapture");

  useEffect(() => {
    if (!available || busy) return;
    let live = true;
    const refresh = async () => {
      try {
        const next = await capture.status();
        if (live) setState(next);
      } catch {
        if (live) setMessage("Could not read voice input capture status.");
      }
    };
    void refresh();
    const timer = state?.enabled ? window.setInterval(refresh, 2000) : undefined;
    return () => { live = false; window.clearInterval(timer); };
  }, [available, busy, state?.enabled]);

  if (!available) return null;
  async function action(run: () => Promise<void>) {
    setBusy(true);
    setMessage("");
    try { await run(); }
    catch { setMessage("Voice input diagnostics failed. Please try again."); }
    finally { setBusy(false); }
  }

  return (
    <SettingsSection title="Android dictation" card>
      <SwitchField
        id="voice-input-capture"
        label="Voice input capture"
        description="Save microphone audio, transcripts and timing in memory, including auto-listen. Disconnecting, losing authentication or exiting the app process clears recordings and turns capture off."
        checked={state?.enabled ?? false}
        disabled={!state || busy}
        onCheckedChange={(enabled) => void action(async () => { setState(await capture.setEnabled({ enabled })); })}
      />
      <SettingsActionRow
        title={state ? `${state.count} of 10 recordings` : "Recordings"}
        description="Keeps the last 90 seconds of audio per recording. Export saves a ZIP with private audio and text. Copy log excludes these recordings."
        actions={<>
          <Button type="button" variant="outline" disabled={busy || (!state?.count && !state?.enabled)}
            onClick={() => void action(async () => {
              setState(await capture.clear());
              setMessage(!state?.enabled ? "Recordings cleared." : state.count ? "Recordings cleared and capture turned off." : "Capture turned off.");
            })}>Clear recordings</Button>
          <Button type="button" variant="outline" disabled={busy || !state?.count}
            onClick={() => void action(async () => {
              const result = await capture.exportZip();
              setMessage(result.saved ? "Voice diagnostics ZIP saved." : "Export canceled.");
            })}>Export voice diagnostics</Button>
        </>}
      >
        {message && <p data-slot="settings-action-row-description" role="status">{message}</p>}
      </SettingsActionRow>
    </SettingsSection>
  );
}
