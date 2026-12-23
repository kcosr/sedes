import type { PluginListenerHandle } from "@capacitor/core";
import { Mic } from "lucide-react";
import { useEffect, useState } from "react";
import { isAndroidClient, isElectronClient } from "../app/client-platform.js";
import { SettingsField } from "../components/settings/SettingsField.js";
import { NativeSelect } from "../components/ui/native-select.js";
import type { NativeVoiceStore } from "./NativeVoiceStore.js";
import { inputPreference, selectedInputDevice } from "./native-voice-input.js";
import type { NativeVoiceInputDevice, NativeVoiceState } from "./native-voice-plugin.js";
import { VoiceSheetSelect } from "./VoiceSheetRows.js";

export function hasRecordingWork(native: NativeVoiceState): boolean {
  return (native.active?.recording != null && ["arming", "listening", "recognizing"].includes(native.phase)) ||
    native.recordingRecovery?.stage === "recognizing" || native.realtime.phase !== "idle";
}

export function VoiceMicrophone({ store, native, pending, quick = false }: {
  store: NativeVoiceStore; native: NativeVoiceState; pending: boolean; quick?: boolean;
}) {
  const [devices, setDevices] = useState<NativeVoiceInputDevice[]>([]);
  useEffect(() => {
    let disposed = false, revision = 0;
    let handle: PluginListenerHandle | undefined;
    const refresh = async () => {
      const request = ++revision;
      try {
        const result = await store.plugin.listInputDevices();
        if (!disposed && request === revision) setDevices(result.devices);
      } catch { /* Keep the last inventory until a native callback or foreground refresh succeeds. */ }
    };
    void store.plugin.addListener("inputDevicesChanged", result => {
      if (!disposed) { revision++; setDevices(result.devices); }
    }).then(registered => {
      handle = registered;
      if (disposed) void registered.remove(); else void refresh();
    }).catch(() => { if (!disposed) void refresh(); });
    const foreground = () => { if (document.visibilityState === "visible") void refresh(); };
    document.addEventListener("visibilitychange", foreground);
    return () => { disposed = true; document.removeEventListener("visibilitychange", foreground); void handle?.remove(); };
  }, [store]);
  const preferred = native.settings.inputDevice;
  const labels = inputDeviceLabels(devices);
  const selected = selectedInputDevice(preferred, devices);
  const unavailable = preferred && !selected ? `${preferred.name} (unavailable)` : null;
  const value = preferred ? selected?.id ?? "unavailable" : "";
  const busy = hasRecordingWork(native);
  const change = (id: string) => {
    if (pending || busy) return;
    const device = devices.find(item => item.id === id);
    if (id && !device) return;
    void store.update(current => {
      if (current.connectionGeneration !== native.connectionGeneration || hasRecordingWork(current)) {
        throw new Error("Voice state changed. Choose the microphone again when idle.");
      }
      return { inputDevice: device ? inputPreference(device) : null };
    }).catch(() => undefined);
  };
  const options = <>
    <option value="">System default</option>
    {devices.map(device => <option key={device.id} value={device.id}
      disabled={selectedInputDevice(inputPreference(device), devices)?.id !== device.id}>{labels.get(device.id)}</option>)}
    {unavailable && <option value="unavailable">{unavailable}</option>}
  </>;
  if (quick) return <>
    <VoiceSheetSelect icon={<Mic aria-hidden="true" />} label="Microphone input"
      choice={unavailable ?? labels.get(value) ?? "System default"} value={value} pending={pending} disabled={busy} onChange={change}>
      {options}
    </VoiceSheetSelect>
    {native.realtime.phase !== "idle" && <p className="voice-sheet-help mx-3">Finish the call to change microphones.</p>}
  </>;

  const androidRealtime = native.settings.audioMode === "realtime" && isAndroidClient();
  return <SettingsField label={androidRealtime ? "Dictation microphone" : "Microphone input"} description={androidRealtime
    ? "Realtime audio routing controls the microphone for calls."
    : unavailable ? "Recording requires this microphone. Reconnect it or choose another input."
    : isElectronClient() ? "Uses the selected microphone while it is available."
    : "Remembers this microphone when it reconnects. Indistinguishable inputs cannot be selected individually."}>
    <NativeSelect value={value} disabled={pending || busy} onChange={event => change(event.currentTarget.value)}>{options}</NativeSelect>
  </SettingsField>;
}

const inputTypes: Record<number, string> = { 3: "Wired headset", 5: "Line in", 6: "Digital line in", 7: "Bluetooth", 9: "HDMI", 11: "USB", 12: "USB accessory",
  13: "Dock", 15: "Built-in", 16: "FM tuner", 17: "TV tuner", 18: "Telephony", 19: "Aux line", 20: "IP", 21: "Bus", 22: "USB headset", 23: "Hearing aid",
  25: "Remote submix", 26: "Bluetooth LE", 31: "Dock" };
/** Android often reports several inputs under one product name; add the input type, then a number, until each label is distinct. */
export function inputDeviceLabels(devices: readonly ({ id: string; label: string; type: number } | { platform: "electron"; id: string; label: string })[]): Map<string, string> {
  const count = (values: readonly string[], value: string) => values.filter(entry => entry === value).length;
  const names = devices.map(device => device.label.trim() || "Microphone");
  const typed = devices.map((device, index) => count(names, names[index]!) > 1 && "type" in device && inputTypes[device.type] ? `${names[index]} (${inputTypes[device.type]})` : names[index]!);
  const seen = new Map<string, number>();
  return new Map(devices.map((device, index) => {
    const label = typed[index]!;
    if (count(typed, label) === 1) return [device.id, label];
    const number = (seen.get(label) ?? 0) + 1;
    seen.set(label, number);
    return [device.id, `${label} #${number}`];
  }));
}
