import { Check, X } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { SettingsField } from "../components/settings/SettingsField.js";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";
import type { NativeVoiceStore } from "./NativeVoiceStore.js";
import type { NativeVoiceState } from "./native-voice-plugin.js";

const names = { ttsGain: "Voice volume", realtimeGain: "Call volume", cueGain: "Cue volume" };
const rangeKeys = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"]);

interface Props {
  store: NativeVoiceStore;
  native: NativeVoiceState;
  pending: boolean;
  setting: keyof typeof names;
  quick?: boolean;
}

/** A draft belongs to one destination. Never carry a drag or exact edit to another connection or mode. */
export function VoiceVolume(props: Props) {
  return <Level key={props.native.connectionGeneration + ":" + props.setting} {...props} />;
}

function Level({ store, native, pending, setting, quick }: Props) {
  const id = useId();
  const label = quick && setting === "realtimeGain" ? "Voice volume" : names[setting];
  const saved = native.settings[setting];
  const [draft, setDraft] = useState<number>();
  const [edit, setEdit] = useState<string>();
  const [error, setError] = useState<string>();
  const gesture = useRef<"keys" | number | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  const value = draft ?? saved;
  const help = setting === "realtimeGain"
    ? value === 0 ? "You won’t hear replies. Your call and microphone stay connected."
      : value > 100 ? "Louder calls may distort." : quick ? null : "Applies to the current call. At 0% your mic stays connected."
    : setting === "ttsGain" && value === 0 && native.settings.interruptByVoice ? "Set volume above 0% to interrupt spoken replies." : null;

  const close = () => { setEdit(undefined); setError(undefined); returnFocus.current = true; };
  useLayoutEffect(() => {
    if (edit === undefined && returnFocus.current) {
      returnFocus.current = false;
      button.current?.focus({ preventScroll: true });
    }
  }, [edit]);

  const save = async (next: number) => {
    gesture.current = null;
    if (pending || store.getSnapshot().pending) { setDraft(undefined); return; }
    if (next !== saved) {
      setDraft(next);
      try {
        await store.update(current => current.connectionGeneration === native.connectionGeneration ? { [setting]: next } : null);
      } catch {
        // The sheet or settings page reports the native error. Keep exact input available for retry.
        return;
      } finally { setDraft(undefined); }
    } else setDraft(undefined);
    if (edit !== undefined) close();
  };
  const saveExact = () => {
    if (pending) return;
    if (edit === undefined || !/^\d+$/.test(edit) || Number(edit) > 200) {
      setError("Enter a whole number from 0 to 200.");
    } else void save(Number(edit));
  };
  // Only the final level may reach native. Crossing zero mid-drag must not disarm interruption.
  const finish = (input: HTMLInputElement) => {
    if (gesture.current !== null) void save(input.valueAsNumber);
  };
  const cancel = () => { gesture.current = null; setDraft(undefined); };
  const controls = <div className="voice-volume">
    {edit === undefined ? <>
      <input id={id} className="settings-slider-input touch-pan-y" type="range" min={0} max={200} step={1}
        aria-valuetext={value + "%"} aria-describedby={help ? id + "-help" : undefined}
        value={value} aria-disabled={pending || undefined}
        onPointerDown={event => {
          if (pending) { event.preventDefault(); return; }
          if (!event.isPrimary || event.button !== 0) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          gesture.current = event.pointerId;
        }}
        onPointerUp={event => { if (gesture.current === event.pointerId) finish(event.currentTarget); }}
        onPointerCancel={event => { if (gesture.current === event.pointerId) cancel(); }}
        onLostPointerCapture={event => { if (gesture.current === event.pointerId) cancel(); }}
        onKeyDown={event => {
          if (!rangeKeys.has(event.key)) return;
          if (pending) event.preventDefault();
          else gesture.current = "keys";
        }}
        onKeyUp={event => { if (rangeKeys.has(event.key)) finish(event.currentTarget); }}
        onBlur={event => { if (gesture.current === "keys") finish(event.currentTarget); else if (gesture.current !== null) cancel(); }}
        onChange={event => {
          if (pending) return;
          if (gesture.current !== null) setDraft(event.currentTarget.valueAsNumber);
          else void save(event.currentTarget.valueAsNumber);
        }} />
      <Button type="button" ref={button} variant="ghost" className="min-h-11 min-w-14 px-1 tabular-nums"
        aria-label={"Edit " + label.toLowerCase() + ", " + value + "%"} aria-disabled={pending || undefined}
        onClick={() => { if (!pending) setEdit(String(saved)); }}>{value}%</Button>
    </> : <div className="flex min-w-0 items-center gap-1" data-voice-volume-editor=""
      onKeyDown={event => {
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
      }}>
      <Input id={id} type="number" inputMode="numeric" min={0} max={200} step={1} autoFocus readOnly={pending}
        aria-invalid={!!error} aria-describedby={error ? id + "-error" : undefined} className="min-w-0 flex-1"
        value={edit} onFocus={event => event.target.select()} onChange={event => { setEdit(event.target.value); setError(undefined); }}
        onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); saveExact(); } }} />
      <span aria-hidden="true">%</span>
      <Button type="button" variant="ghost" size="icon" className="size-11" aria-label={"Save " + label.toLowerCase()}
        aria-disabled={pending || undefined} onClick={saveExact}><Check /></Button>
      <Button type="button" variant="ghost" size="icon" className="size-11" aria-label={"Cancel " + label.toLowerCase()}
        onClick={close}><X /></Button>
    </div>}
  </div>;
  const info = <>
    {error && <p id={id + "-error"} className="text-sm text-destructive" role="alert">{error}</p>}
    {help && <p id={id + "-help"} className="voice-sheet-help">{help}</p>}
  </>;
  if (!quick) return <SettingsField id={id} label={label}>{controls}{info}</SettingsField>;
  return <div className="voice-level-row">
    <label htmlFor={id}>{label}</label>
    {controls}{info}
  </div>;
}
