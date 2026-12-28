import { App as CapacitorApp } from "@capacitor/app";
import { PictureInPicture2 } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { isAndroidClient } from "../app/client-platform.js";
import { Button } from "../components/ui/button.js";
import { floatingVoice, hasFloatingVoice, type FloatingVoiceState } from "./floating-voice.js";
import type { NativeVoiceStore } from "./NativeVoiceStore.js";
import { VoiceShortcut } from "./VoiceSheetRows.js";
import { useHideFloatingBarInSedes } from "./voice-bar-preference.js";

interface Props {
  store: NativeVoiceStore;
  connectionGeneration: number;
  compact?: boolean;
}

export function FloatingVoiceButton(props: Props) {
  return isAndroidClient() && hasFloatingVoice()
    ? <FloatingControl key={props.connectionGeneration} {...props} /> : null;
}

function failureMessage(error: unknown): string {
  switch ((error as { code?: string } | null)?.code) {
    case "resume_from_visible_app": return "Resume voice in Sedes before showing the floating bar.";
    case "voice_changed": return "The voice connection changed. Try again.";
    case "floating_voice_unavailable": return "The floating bar is unavailable. Check Display over other apps for Sedes in Android settings.";
    default: return "Couldn’t change the floating bar. Try again.";
  }
}

function FloatingControl({ store, connectionGeneration, compact }: Props) {
  const [hideInApp] = useHideFloatingBarInSedes();
  const [state, setState] = useState<FloatingVoiceState>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const [showRequested, setShowRequested] = useState(false);
  const helpId = useId();
  const revision = useRef(0);
  const alive = useRef(false);
  const current = useCallback(() => alive.current && !store.disposed &&
    store.getSnapshot().native?.connectionGeneration === connectionGeneration, [store, connectionGeneration]);
  const accept = useCallback((next: FloatingVoiceState) => {
    if (!current()) return;
    ++revision.current;
    setState(next);
    setError(undefined);
    if (next.enabled) setShowRequested(false);
  }, [current]);
  const refresh = useCallback(async () => {
    if (!current()) return;
    const request = ++revision.current;
    try {
      const next = await floatingVoice.getState();
      if (request === revision.current) accept(next);
    } catch {
      if (!current() || request !== revision.current) return;
      setState(undefined);
      setError("Couldn’t check the floating bar. Try again.");
    }
  }, [current, accept]);
  useEffect(() => {
    alive.current = true;
    const visibility = floatingVoice.addListener("visibilityChanged", accept).catch(() => undefined);
    const resume = CapacitorApp.addListener("resume", refresh).catch(() => undefined);
    void refresh();
    return () => {
      alive.current = false;
      ++revision.current;
      for (const listener of [visibility, resume]) void listener.then(handle => handle?.remove()).catch(() => undefined);
    };
  }, [accept, refresh]);

  const change = async () => {
    if (pending || !current()) return;
    setPending(true);
    setError(undefined);
    const request = ++revision.current;
    try {
      if (state) {
        setShowRequested(!state.enabled);
        await floatingVoice.setEnabled({ enabled: !state.enabled, expectedConnectionGeneration: connectionGeneration });
      }
      // Permission setup may have opened. Only native state can confirm the window is enabled.
      if (request === revision.current) await refresh();
    } catch (error) {
      if (!current() || request !== revision.current) return;
      setShowRequested(false);
      setError(failureMessage(error));
    } finally {
      if (current()) setPending(false);
    }
  };

  if (state ? !state.supported : !error && !pending) return null;
  const hint = error ?? (showRequested && !pending && !state?.enabled
    ? "Allow Sedes to display over other apps in Android settings, then return here."
    : hideInApp && state?.enabled ? "The floating icon will appear when you leave Sedes." : undefined);
  if (compact) return <>
    <VoiceShortcut label={state ? "Floating bar" : "Retry floating bar"} checked={state?.enabled}
      locked={pending} description={hint} onClick={() => void change()}>
      <PictureInPicture2 aria-hidden="true" />
    </VoiceShortcut>
    {hint && <p className="voice-sheet-help col-span-full row-start-3" role={error ? "alert" : undefined}>{hint}</p>}
  </>;
  return <div className="grid gap-1.5">
    <Button type="button" variant="outline" className="h-(--control-touch) aria-disabled:opacity-(--disabled-opacity)"
      aria-disabled={pending || undefined} aria-describedby={hint ? helpId : undefined} onClick={() => void change()}>
      <PictureInPicture2 aria-hidden="true" />
      {!state ? "Retry floating bar" : state.enabled ? "Hide floating bar" : "Show floating bar"}
    </Button>
    {hint && <p className="voice-sheet-help" id={helpId} role={error ? "alert" : undefined}>{hint}</p>}
  </div>;
}
