import { useId, useState, useSyncExternalStore } from "react";
import { Volume2 } from "lucide-react";
import type { MenuParts } from "../components/thread/menu-parts.js";
import { useMenuSheet } from "../components/ui/menu-sheet.js";
import type { ThreadPlaybackOverride } from "../../shared/protocol/thread-playback.js";
import { useThreadPlayback, type ThreadPlaybackStore } from "../stores/ThreadPlaybackStore.js";
import { useNativeVoice } from "./VoiceProvider.js";

const playbackLabel = "Voice playback";
const labels = { none: "None", messages: "Full replies", summaries: "Summaries" } as const;
const subscribeNone = () => () => {};
const newOverride: ThreadPlaybackOverride = { readAloud: "messages", announceEvents: false };
const keepMenuOpen = (event: Event) => event.preventDefault();

type Props = { menu: MenuParts; store: ThreadPlaybackStore; threadId: string };

export function ThreadPlaybackMenu(props: Props) {
  const { Sub, SubContent, Empty } = props.menu;
  const sheet = useMenuSheet();
  const voice = useNativeVoice();
  const enabled = useSyncExternalStore(voice?.subscribe ?? subscribeNone, () => {
    const mode = voice?.getSnapshot().native?.settings.audioMode;
    return mode === "input" || mode === "speak";
  });
  if (!enabled && !sheet) return null;
  // An open sheet pane still needs its Back row if device voice disappears.
  return <Sub>
    {enabled
      ? <PlaybackSettingsMenu {...props} />
      : <SubContent><Empty>Voice playback is unavailable.</Empty></SubContent>}
  </Sub>;
}

function PlaybackSettingsMenu({ menu: Menu, store, threadId }: Props) {
  const valueId = useId();
  const readAloudLabelId = useId();
  const { data, loadingError } = useThreadPlayback(store);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const override = data?.overrides[threadId];
  const mode = override ? "override" : "default";
  const status = data && !loadingError
    ? !override ? "Use default"
      : override.readAloud === "none" ? override.announceEvents ? "Announcements" : "Off"
        : labels[override.readAloud]
    : undefined;

  async function set(value: ThreadPlaybackOverride | null) {
    if (pending || !data || loadingError) return;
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

  return <>
    <Menu.SubTrigger aria-label={playbackLabel} textValue={playbackLabel} aria-describedby={status ? valueId : undefined}>
      <Volume2 aria-hidden="true" />
      <span className="min-w-0 flex-1">
        {playbackLabel}
        {status && <Menu.ItemDescription id={valueId}>{status}</Menu.ItemDescription>}
      </span>
    </Menu.SubTrigger>
    <Menu.SubContent>
      {loadingError ? <>
        <Menu.Empty role="alert" className="text-destructive">{loadingError}</Menu.Empty>
        <Menu.Item onSelect={event => {
          keepMenuOpen(event);
          void store.refresh();
        }}>Retry</Menu.Item>
      </> : !data ? <Menu.Empty loading>Loading voice playback…</Menu.Empty> : <>
        <Menu.RadioGroup aria-label="Playback setting" value={mode} onValueChange={next => {
          if (next !== mode) void set(next === "default" ? null : newOverride);
        }}>
          <Menu.RadioItem value="default" onSelect={keepMenuOpen} aria-disabled={pending || undefined}>Use default</Menu.RadioItem>
          <Menu.RadioItem value="override" onSelect={keepMenuOpen} aria-disabled={pending || undefined}>Override for thread</Menu.RadioItem>
        </Menu.RadioGroup>
        {override && <>
          <Menu.Separator />
          <Menu.Label id={readAloudLabelId}>Read aloud</Menu.Label>
          <Menu.RadioGroup aria-labelledby={readAloudLabelId} value={override.readAloud} onValueChange={readAloud => {
            if (readAloud !== override.readAloud) void set({ ...override, readAloud: readAloud as ThreadPlaybackOverride["readAloud"] });
          }}>
            {Object.entries(labels).map(([value, label]) =>
              <Menu.RadioItem key={value} value={value} onSelect={keepMenuOpen} aria-disabled={pending || undefined}>{label}</Menu.RadioItem>
            )}
          </Menu.RadioGroup>
          <Menu.Separator />
          <Menu.CheckboxItem aria-disabled={pending || undefined} checked={override.announceEvents} onSelect={keepMenuOpen}
            onCheckedChange={announceEvents => void set({ ...override, announceEvents })}>
            Announce events
          </Menu.CheckboxItem>
        </>}
        {error && <Menu.Empty role="alert" className="text-destructive">{error}</Menu.Empty>}
      </>}
    </Menu.SubContent>
  </>;
}
