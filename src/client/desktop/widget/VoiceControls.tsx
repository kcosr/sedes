import {
  ArrowUp, AudioLines, ChevronDown, ChevronUp, House, Infinity, LoaderCircle, Mic, MicOff,
  Phone, PhoneOff, SkipForward, Square, Volume2, X, type LucideIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import type { DesktopVoice, DesktopVoiceAction } from "../../../../electron/desktop-contract.js";

export function canChoose(voice: DesktopVoice | null | undefined): boolean {
  return voice?.phase === "idle" && voice.actions.includes("target") && voice.targets.length > 0;
}

function Elapsed({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  return <span role="timer">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}</span>;
}

export function VoiceToggle({ voice, expanded, onToggle }: {
  voice: DesktopVoice;
  expanded: boolean;
  onToggle: () => void;
}) {
  const Icon = expanded ? ChevronUp : {
    idle: Mic, recording: Mic, speaking: Volume2, call: voice.muted ? MicOff : Phone, busy: LoaderCircle,
  }[voice.phase];
  const title = expanded ? "Collapse voice controls" : "Show voice controls";
  return (
    <button type="button" className="voice-toggle" onClick={onToggle} aria-expanded={expanded}
      title={title} aria-label={expanded || voice.phase === "idle" ? title : `${title} · ${voice.status}`}>
      <Icon size={17} className={!expanded && voice.phase === "busy" ? "spin" : undefined} />
      {!expanded && voice.startedAt !== null && <Elapsed startedAt={voice.startedAt} />}
    </button>
  );
}

export function VoiceControls({ voice, picking, onPicker, onTarget, onAction }: {
  voice: DesktopVoice;
  picking: boolean;
  onPicker: () => void;
  onTarget: (id: string) => void;
  onAction: (action: DesktopVoiceAction) => void;
}) {
  const selectable = canChoose(voice);
  const home = selectable && voice.targets.find(t => t.isDefault);
  const destination = (
    <>
      <strong><span>{voice.title}</span>{selectable && <ChevronDown size={14} />}</strong>
      <small>
        <span role="status">{voice.status}</span>
        {voice.startedAt !== null && <> · <Elapsed startedAt={voice.startedAt} /></>}
      </small>
    </>
  );
  const controls: { action: DesktopVoiceAction; Icon: LucideIcon; label: string; pressed?: boolean; style?: string }[] = [
    { action: "keep", Icon: Infinity, label: voice.keepListening ? "Release hold" : "Keep listening through pauses", pressed: voice.keepListening },
    { action: "cancel", Icon: X, label: "Cancel recording" },
    { action: "stop", Icon: Square, label: "Stop playback" },
    { action: "skip", Icon: SkipForward, label: "Skip" },
    { action: "mute", Icon: voice.muted ? MicOff : Mic, label: voice.muted ? "Unmute" : "Mute", pressed: voice.muted },
    { action: "end", Icon: PhoneOff, label: "End call", style: "end" },
    { action: "record", Icon: Mic, label: `Record to ${voice.title}`, style: "primary" },
    { action: "interrupt", Icon: Mic, label: `Record reply to ${voice.title}`, style: "primary" },
    { action: "send", Icon: ArrowUp, label: "Send speech", style: "primary" },
  ];
  return (
    <section className="voice" aria-label="Voice controls">
      {home && (
        <button type="button" className="home" title={`Use default thread · ${home.title}`}
          aria-label="Use the default thread" onClick={() => onTarget(home.id)}>
          <House size={18} />
        </button>
      )}
      {selectable ? (
        <button type="button" className="destination" onClick={onPicker} aria-expanded={picking}
          title={voice.title} aria-label={`Choose voice destination · ${voice.title}`}>
          {destination}
        </button>
      ) : <div className="destination" title={voice.title}>{destination}</div>}
      {voice.phase === "busy" && <LoaderCircle size={18} className="spin" />}
      {(voice.phase === "recording" || voice.phase === "speaking" || (voice.phase === "call" && !voice.muted)) &&
        <AudioLines className="audio" size={23} />}
      {controls.map(control => voice.actions.includes(control.action) && (
        <button key={control.action} type="button" title={control.label} aria-label={control.label}
          aria-pressed={control.pressed}
          className={control.style ?? "secondary"}
          onClick={() => onAction(control.action)}>
          <control.Icon size={control.style ? 21 : 18} />
        </button>
      ))}
    </section>
  );
}
