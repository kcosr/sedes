import { ChevronDown, SlidersVertical } from "lucide-react";
import { useId } from "react";
import type { NotificationSettings } from "../../shared/protocol/notification.js";
import { type NotificationSettingsStore, useNotificationSettings } from "../stores/NotificationSettingsStore.js";
import type { NativeVoiceStore } from "../voice/NativeVoiceStore.js";
import { useNativeVoice, useVoiceState } from "../voice/VoiceProvider.js";
import { canEnableVoice, lastEnabledVoiceMode, voiceReadiness } from "../voice/voice-session.js";
import { Button } from "./ui/button.js";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "./ui/popover.js";
import { Switch } from "./ui/switch.js";

function QuickSwitch({ label, name, checked, disabled, hint, pending, onChange }: {
  label: string; name?: string; checked: boolean; disabled?: boolean; hint?: string;
  pending: boolean; onChange: (checked: boolean) => Promise<unknown>;
}) {
  const hintId = useId();
  return <div>
    <label className="quick-settings-row">
      <span>{label}</span>
      <Switch aria-label={name ?? label} checked={checked} disabled={disabled}
        aria-disabled={disabled || pending || undefined} aria-describedby={hint ? hintId : undefined}
        onCheckedChange={next => { if (!disabled && !pending) void onChange(next).catch(() => undefined); }} />
    </label>
    {hint && <p className="quick-settings-hint" id={hintId}>{hint}</p>}
  </div>;
}

function VoiceSection({ store }: { store: NativeVoiceStore }) {
  const { native, pending, loading, error } = useVoiceState(store);
  const enabled = Boolean(native && native.settings.audioMode !== "off");
  const needsSetup = native && !enabled && lastEnabledVoiceMode() !== "realtime" && !canEnableVoice(native.settings, native.speech.credentialConfigured);
  return <fieldset><legend>Voice</legend>
    <QuickSwitch label="Enabled" name="Voice enabled" checked={enabled} pending={pending}
      disabled={!native || needsSetup} hint={needsSetup ? "Set up speech in Voice settings." : undefined}
      onChange={next => store.setVoiceEnabled(next)} />
    {error ? <p role="alert">{error}</p> : !native && <p role="status">{loading ? "Connecting voice…" : voiceReadiness("disconnected")}</p>}
  </fieldset>;
}

export function QuickSettings({ store }: { store: NotificationSettingsStore }) {
  const { settings, pending, error } = useNotificationSettings(store);
  const voice = useNativeVoice();
  const titleId = useId();
  function save(change: Partial<Pick<NotificationSettings, "delivery" | "defaultReplyView">>) {
    if (!settings) throw new Error("Notification settings are still loading.");
    const { revision, silenced: _silenced, ...config } = settings;
    return store.save({ ...config, ...change, expectedRevision: revision });
  }
  return <Popover onOpenChange={open => { if (open) void store.refresh(); }}>
    <PopoverTrigger asChild>
      <Button variant="ghost" size="icon" className="quick-settings-trigger" aria-label="Quick settings" title="Quick settings">
        <SlidersVertical aria-hidden="true" /><ChevronDown className="quick-settings-chevron" aria-hidden="true" />
      </Button>
    </PopoverTrigger>
    <PopoverContent align="start" className="quick-settings-panel" aria-labelledby={titleId}>
      <PopoverTitle id={titleId}>Quick settings</PopoverTitle>
      {settings ? <>
        <fieldset><legend>Notifications</legend>
          <QuickSwitch label="Enabled" name="Notifications enabled" checked={settings.enabled && !settings.silenced}
            disabled={!settings.enabled} pending={pending}
            hint={!settings.enabled ? "Enable notifications in Settings first." : undefined}
            onChange={enabled => store.silence(!enabled)} />
          <QuickSwitch label="Send completed turns to thread" checked={settings.delivery["turn.completed"].sendToThread}
            pending={pending} disabled={!settings.recipientThreadId}
            hint={!settings.recipientThreadId ? "Choose a recipient in Notifications settings."
              : settings.delivery["turn.completed"].sendToThreadMainOnly ? "Main and ungrouped threads only" : undefined}
            onChange={sendToThread => save({ delivery: { ...settings.delivery, "turn.completed": { ...settings.delivery["turn.completed"], sendToThread } } })} />
        </fieldset>
        <fieldset><legend>Replies</legend>
          <QuickSwitch label="Show summaries by default" checked={settings.defaultReplyView === "summary"} pending={pending}
            onChange={enabled => save({ defaultReplyView: enabled ? "summary" : "full" })} />
        </fieldset>
      </> : !error && <p role="status">Loading notification settings…</p>}
      {error && <div role="alert">{error} <Button variant="ghost" size="sm" onClick={() => void store.refresh()}>Retry</Button></div>}
      {voice && <VoiceSection store={voice} />}
    </PopoverContent>
  </Popover>;
}
