import { useId } from "react";
import { SettingsField } from "../components/settings/SettingsField.js";
import { NativeSelect } from "../components/ui/native-select.js";
import type { NativeDictationEnvironment, NativeVoiceSettings, NativeVoiceState } from "./native-voice-plugin.js";
import type { NativeVoiceStore } from "./NativeVoiceStore.js";
import { VoiceSheetSelect } from "./VoiceSheetRows.js";

interface Props {
  native: NativeVoiceState;
  store: NativeVoiceStore;
  pending: boolean;
  quick?: boolean;
}

const environments = { quiet: "Quiet", everyday: "Everyday", loud: "Loud" };
export function DictationEnvironment({ native, store, pending, quick }: Props) {
  const id = useId();
  const value = native.speech.dictationEnvironment?.preset;
  if (!value) return null;
  const label = "Dictation environment";
  const options = Object.entries(environments).map(([key, name]) => <option key={key} value={key}>{name}</option>);
  const change = (next: string) => {
    if (!pending) void store.setDictationEnvironment(next as NativeDictationEnvironment).catch(() => undefined);
  };
  const help = "Changes apply to the next recording.";
  if (quick) return <>
    <VoiceSheetSelect label={label} choice={environments[value]} value={value} pending={pending} onChange={change}
      describedBy={native.active ? id : undefined}>{options}</VoiceSheetSelect>
    {native.active && <p id={id} className="voice-sheet-help mx-3">{help}</p>}
  </>;
  return <SettingsField label={label} description={help}>
    <NativeSelect value={value} disabled={pending} onChange={event => change(event.currentTarget.value)}>{options}</NativeSelect>
  </SettingsField>;
}

const routes = { automatic: "Automatic", media_phone_mic: "Media output + phone mic" };
export function CallRouting({ native, store, pending, quick }: Props) {
  const id = useId();
  const label = "Audio routing";
  const value = native.settings.realtimeAudioRouting ?? "automatic";
  const options = Object.entries(routes).map(([key, name]) => <option key={key} value={key}>{name}</option>);
  const change = (next: string) => {
    if (!pending) void store.update({ realtimeAudioRouting: next as NativeVoiceSettings["realtimeAudioRouting"] }).catch(() => undefined);
  };
  if (quick) return <>
    <VoiceSheetSelect label={label} choice={routes[value]} value={value} pending={pending} onChange={change} describedBy={id}>{options}</VoiceSheetSelect>
    <p id={id} className="voice-sheet-help mx-3">Applies to your next call.</p>
  </>;
  return <SettingsField label={label}
    description="For your next call. Media output pairs the selected speaker or Bluetooth headset with the phone mic. Speakers may echo. Disconnecting can end the call.">
    <NativeSelect value={value} disabled={pending} onChange={event => change(event.currentTarget.value)}>{options}</NativeSelect>
  </SettingsField>;
}
