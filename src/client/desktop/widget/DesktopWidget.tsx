import { CloudOff, GripVertical, Pin, PinOff } from "lucide-react";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import glyph from "../../../../assets/branding/sedes-glyph.svg";
import type {
  DesktopData, DesktopSize, DesktopStatus, DesktopVoiceAction, DesktopWidgetBridge,
} from "../../../../electron/desktop-contract.js";
import { Drawer, groups, Indicator, titles, type Panel } from "./Drawer.js";
import { canChoose, VoiceControls, VoiceToggle } from "./VoiceControls.js";

interface Snapshot {
  status: DesktopStatus;
  data: DesktopData | null;
  panel: Panel | null;
}

// Never cache rows in navigation state. Labels and actions always come
// from the current, possibly redacted snapshot.
function update(previous: Snapshot | null, status: DesktopStatus, data: DesktopData | null): Snapshot {
  let panel = previous?.panel ?? null;
  if (status.reveal > (previous?.status.reveal ?? 0)) {
    panel = { view: "attention" };
  } else if (previous?.data?.scope !== data?.scope ||
    previous?.status.preferences.hideTitles !== status.preferences.hideTitles) {
    panel = panel?.view === "attention" ? { view: "attention" } : null;
  } else if (panel?.view === "targets" && (!status.preferences.voiceExpanded || !canChoose(data?.voice))) {
    panel = null;
  } else if (panel?.threadId && !data?.activity?.rows.some(row =>
    row.id === panel?.threadId && (panel?.view === "attention" ? row.group !== "running" : row.group === panel?.view))) {
    panel = { view: panel.view };
  }
  return { status, data, panel };
}

function useWidgetSize(bridge: DesktopWidgetBridge) {
  const container = useRef<HTMLElement>(null);
  const base = useRef<HTMLDivElement>(null);
  const previous = useRef<DesktopSize | null>(null);
  // Only React changes content. Measure it after each commit, before paint.
  // Using scrollHeight keeps a growing panel measurable while the current
  // native window is still only as tall as the rail.
  useLayoutEffect(() => {
    const widget = container.current!;
    const bar = base.current!;
    const drawer = widget.querySelector<HTMLElement>(".drawer");
    const width = widget.offsetWidth;
    const baseHeight = bar.offsetHeight;
    const drawerHeight = drawer ? Math.min(370, drawer.scrollHeight + 10) : 0; // 8px gap + borders
    const last = previous.current;
    if (width === 0 || baseHeight === 0 ||
      (last?.width === width && last.baseHeight === baseHeight && last.drawerHeight === drawerHeight)) return;
    previous.current = { width, baseHeight, drawerHeight };
    bridge.resize(previous.current);
  });
  return { container, base };
}

export function DesktopWidget({ bridge }: { bridge: DesktopWidgetBridge }) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  useEffect(() => bridge.subscribe((status, data) => {
    setSnapshot(previous => update(previous, status, data));
  }), [bridge]);

  if (!snapshot) return null;
  return (
    <WidgetView {...snapshot} bridge={bridge}
      setPanel={panel => setSnapshot(previous => previous && { ...previous, panel })} />
  );
}

function WidgetView({ status, data, panel, bridge, setPanel }: Snapshot & {
  bridge: DesktopWidgetBridge;
  setPanel: (panel: Panel | null) => void;
}) {
  const { pinned, voiceExpanded } = status.preferences;
  const activity = data?.activity ?? null;
  const voice = data?.voice ?? null;
  const expanded = !!voice && voiceExpanded;
  const { container, base } = useWidgetSize(bridge);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const pinLabel = pinned ? "Unpin widget" : "Pin widget";
  const toggle = (view: Panel["view"]) => {
    if (document.activeElement instanceof HTMLButtonElement) trigger.current = document.activeElement;
    setPanel(panel?.view === view ? null : { view });
  };
  const navigate = (next: Panel | null) => {
    setPanel(next);
    if (!next) trigger.current?.focus();
  };
  const command = (action: DesktopVoiceAction, targetId?: string) => {
    if (!data || !voice || !voice.actions.includes(action)) return;
    bridge.command(data.scope, { kind: "voice", action, token: voice.token, ...(targetId ? { targetId } : {}) });
  };
  const select = (id: string) => {
    command("target", id);
    if (!expanded) bridge.configure({ voiceExpanded: true });
    navigate(null);
  };

  const key = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.repeat) return;
    if (panel) navigate(null);
    else if (!pinned) bridge.dismiss();
  });
  const blur = useEffectEvent(() => { if (panel) setPanel(null); });
  useEffect(() => {
    window.addEventListener("keydown", key);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("keydown", key);
      window.removeEventListener("blur", blur);
    };
  }, []);

  return (
    <main ref={container} className={status.above ? "above" : undefined} aria-label={voice ? "Activity and voice" : "Activity"}>
      <div ref={base} className="base" data-phase={voice?.phase ?? "off"} data-expanded={expanded}>
        <div className="rail">
          <span className="grip" title="Drag to move"><GripVertical size={15} /></span>
          <button type="button" className="logo" aria-expanded={panel?.view === "attention"}
            aria-label={activity?.partial ? "Needs attention · Partial activity" : "Needs attention"}
            title={activity?.partial ? "Needs attention · Some older forks are unavailable" : "Needs attention"}
            onClick={() => toggle("attention")}>
            <img width={27} height={27} draggable={false} src={glyph} alt="" />
            {activity?.partial && <span>!</span>}
          </button>
          <span className="separator" />
          {activity ? groups.map(group => {
            const count = activity.counts[group];
            const label = `${titles[group]} · ${count}`;
            return (
              <button key={group} type="button" className="count" title={label} aria-label={label}
                data-empty={!count} data-wide={count > 99} aria-expanded={panel?.view === group} onClick={() => toggle(group)}>
                <Indicator group={group} />{count > 99 ? "99+" : count}
              </button>
            );
          }) : (
            <button type="button" className="offline" title="Open Sedes" onClick={() => bridge.openMain()}>
              <CloudOff size={16} /> Reconnecting…
            </button>
          )}
          <span className="separator" />
          <button type="button" className="pin" aria-pressed={pinned} aria-label={pinLabel} title={pinLabel}
            onClick={() => bridge.configure({ pinned: !pinned })}>
            {pinned ? <Pin size={16} /> : <PinOff size={16} />}
          </button>
          {voice && (
            <VoiceToggle voice={voice} expanded={expanded} onToggle={() => {
              if (panel?.view === "targets") setPanel(null);
              bridge.configure({ voiceExpanded: !expanded });
            }} />
          )}
        </div>
        {voice && expanded && (
          <VoiceControls voice={voice} picking={panel?.view === "targets"} onPicker={() => toggle("targets")}
            onTarget={select} onAction={command} />
        )}
      </div>
      {panel && (
        <Drawer panel={panel} activity={activity} voice={voice} onPanel={navigate} onTarget={select}
          onOpen={threadId => {
            if (data) bridge.command(data.scope, { kind: "open", threadId });
            setPanel(null);
          }}
          onMain={() => {
            bridge.openMain();
            setPanel(null);
          }} />
      )}
    </main>
  );
}
