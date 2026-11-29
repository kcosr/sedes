import { useId, useState, useSyncExternalStore, type RefObject } from "react";
import { Volume2 } from "lucide-react";
import type { MenuParts } from "../components/thread/menu-parts.js";
import type { ThreadPlaybackOverride } from "../../shared/protocol/thread-playback.js";
import { Button } from "../components/ui/button.js";
import { Dialog, DialogAlert, DialogBody, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../components/ui/dialog.js";
import { Field } from "../components/ui/field.js";
import { NativeSelect } from "../components/ui/native-select.js";
import { SegmentedControl, SegmentedControlItem } from "../components/ui/segmented-control.js";
import { SwitchField } from "../components/settings/SettingsField.js";
import { useThreadPlayback, type ThreadPlaybackStore } from "../stores/ThreadPlaybackStore.js";
import { useNativeVoice } from "./VoiceProvider.js";

const labels = { none: "None", messages: "Full replies", summaries: "Summaries" } as const;
const subscribeNone = () => () => {};
const newOverride: ThreadPlaybackOverride = { readAloud: "messages", announceEvents: false };

export function ThreadPlaybackMenuItem({ Item, store, threadId, onSelect }: {
  Item: MenuParts["Item"];
  store: ThreadPlaybackStore;
  threadId: string;
  onSelect: () => void;
}) {
  const voice = useNativeVoice();
  const enabled = useSyncExternalStore(voice?.subscribe ?? subscribeNone, () => {
    const mode = voice?.getSnapshot().native?.settings.audioMode;
    return mode === "input" || mode === "speak";
  });
  const valueId = useId();
  if (!enabled) return null;
  return <Item aria-label="Voice playback…" aria-describedby={valueId} onSelect={onSelect}>
    <Volume2 aria-hidden="true" />Voice playback…
    <ThreadPlaybackMenuValue id={valueId} store={store} threadId={threadId} />
  </Item>;
}

function ThreadPlaybackMenuValue({ store, threadId, id }: { store: ThreadPlaybackStore; threadId: string; id: string }) {
  const { data, loadingError } = useThreadPlayback(store);
  if (!data || loadingError) return null;
  const value = data.overrides[threadId];
  const text = !value ? "Use default" : value.readAloud === "none" ? (value.announceEvents ? "Announcements" : "Off") : labels[value.readAloud];
  return <span id={id} className="ml-auto text-(length:--text-meta) text-muted-foreground">{text}</span>;
}

export function ThreadPlaybackDialog({ store, threadId, title, onClose, returnFocusRef }: {
  store: ThreadPlaybackStore;
  threadId: string;
  title: string;
  onClose: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
}) {
  const { data, loadingError } = useThreadPlayback(store);
  const voice = useNativeVoice();
  const defaults = useSyncExternalStore(voice?.subscribe ?? subscribeNone, () => voice?.getSnapshot().native?.settings);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const override = data?.overrides[threadId];
  const settings = override ?? defaults;
  const disabled = pending || !data || !!loadingError;
  async function set(value: ThreadPlaybackOverride | null) {
    if (disabled || !data) return;
    setPending(true);
    setError("");
    try {
      await store.set(threadId, value, data.revision);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save thread playback.");
    } finally {
      setPending(false);
    }
  }
  return <Dialog open onOpenChange={open => { if (!open && !pending) onClose(); }}>
    <DialogContent size="sm" layer="over-dialog" returnFocusRef={returnFocusRef} dismissible={!pending}>
      <DialogHeader><DialogTitle>Voice playback</DialogTitle><DialogDescription>{title}</DialogDescription></DialogHeader>
      <DialogBody className="grid gap-4">
        {data && <>
          <SegmentedControl aria-label="Playback setting" className="w-full" value={override ? "override" : "default"}
            disabled={disabled} onValueChange={mode => void set(mode === "default" ? null : newOverride)}>
            <SegmentedControlItem className="flex-1" value="default">Use default</SegmentedControlItem>
            <SegmentedControlItem className="flex-1" value="override">Override for thread</SegmentedControlItem>
          </SegmentedControl>
          {settings ? <>
            <Field label="Read aloud" orientation="horizontal">
              <NativeSelect disabled={disabled || !override} value={settings.readAloud} onChange={event => {
                if (override) void set({ ...override, readAloud: event.currentTarget.value as ThreadPlaybackOverride["readAloud"] });
              }}>
                {Object.entries(labels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </NativeSelect>
            </Field>
            <SwitchField label="Announce events" checked={settings.announceEvents} disabled={disabled || !override}
              onCheckedChange={announceEvents => { if (override) void set({ ...override, announceEvents }); }} />
          </> : <p className="text-sm text-muted-foreground">Each device uses its voice defaults.</p>}
        </>}
        {!data && !loadingError && <p role="status">Loading voice playback…</p>}
        {loadingError ? <DialogAlert tone="danger">{loadingError} <Button variant="outline" size="sm" onClick={() => void store.refresh()}>Retry</Button></DialogAlert>
          : error && <DialogAlert tone="danger">{error}</DialogAlert>}
      </DialogBody>
    </DialogContent>
  </Dialog>;
}
