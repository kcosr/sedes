import {
  ArrowLeft, ArrowUpRight, Check, ChevronRight, CircleHelp, CircleX, CloudOff, House, Info,
  LoaderCircle, Lock, MessageSquare, Mic, ShieldQuestion, X,
} from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import type {
  DesktopActivity, DesktopGroup, DesktopRow, DesktopVoice,
} from "../../../../electron/desktop-contract.js";
import { formatDateTime, formatRelative, useNow } from "../../workbench/lib/time.js";
import { canChoose } from "./VoiceControls.js";

export const groups: DesktopGroup[] = ["waiting", "failed", "unread", "running"];
export const titles = {
  attention: "Needs attention",
  waiting: "Waiting on you",
  failed: "Failed",
  unread: "Unread replies",
  running: "Running",
  targets: "Voice destination",
};

export type Panel = { view: keyof typeof titles; threadId?: string; query?: string };

export function Indicator({ group, reason }: { group: DesktopGroup; reason?: string }) {
  const Icon = reason === "Waiting for approval" ? ShieldQuestion : CircleHelp;
  return (
    <span className={`indicator ${group}`} aria-hidden="true">
      {group === "waiting" && <Icon size={17} />}
      {group === "failed" && <CircleX size={17} />}
      {group === "unread" && <span className="dot" />}
      {group === "running" && <LoaderCircle size={16} strokeWidth={2.5} className="spin" />}
    </span>
  );
}

function ThreadList({ rows, onPeek }: { rows: DesktopRow[]; onPeek: (id: string) => void }) {
  const now = useNow();
  return rows.length === 0 ? (
    <p className="empty"><Check size={16} /> Nothing here right now</p>
  ) : (
    <div className="rows">
      {rows.map(row => (
        <button type="button" className="row" key={row.id} onClick={() => onPeek(row.id)}>
          <Indicator group={row.group} reason={row.reason} />
          <span className="stack">
            <strong>{row.title}</strong>
            <small>{row.project && `${row.project} · `}{row.reason}</small>
          </span>
          <time dateTime={row.updatedAt} title={formatDateTime(row.updatedAt)}>{formatRelative(row.updatedAt, now)}</time>
          <ChevronRight size={14} />
        </button>
      ))}
    </div>
  );
}

function Destinations({ targets, selected, onTarget }: {
  targets: DesktopVoice["targets"];
  selected: string | null;
  onTarget: (id: string) => void;
}) {
  if (!targets.length) return <p className="empty">No matching threads</p>;
  return (
    <div className="rows">
      {targets.map(target => (
        <button key={target.id} type="button" className="row" aria-pressed={target.id === selected}
          aria-label={target.isDefault ? `${target.title} · Default thread` : target.title}
          title={target.title} onClick={() => onTarget(target.id)}>
          {target.isDefault ? <House size={17} /> : <MessageSquare size={17} />}
          <span className="stack">
            <strong>{target.title}</strong>
            {target.isDefault && <small>Default thread</small>}
          </span>
          {target.id === selected && <Check size={17} />}
        </button>
      ))}
    </div>
  );
}

function Peek({ row, voice, onOpen, onTarget }: {
  row: DesktopRow;
  voice: DesktopVoice | null;
  onOpen: (id: string) => void;
  onTarget: (id: string) => void;
}) {
  const canReply = canChoose(voice) && voice?.targets.some(target => target.id === row.id);
  return (
    <article className="peek">
      <h2>{row.title}</h2>
      <small>{row.project && `${row.project} · `}<time dateTime={row.updatedAt}>{formatDateTime(row.updatedAt)}</time></small>
      <p><Indicator group={row.group} reason={row.reason} /> {row.reason}</p>
      <div className="actions">
        {canReply && (
          <button type="button" className="primary" onClick={() => onTarget(row.id)}>
            <Mic size={15} /> Reply by voice
          </button>
        )}
        <button type="button" onClick={() => onOpen(row.id)}>Open in Sedes <ArrowUpRight size={15} /></button>
      </div>
      {voice?.phase === "recording"
        ? <small className="note"><Lock size={13} /> Recording stays with {voice.title}.</small>
        : row.group === "unread" && <small className="note"><span className="dot" /> This preview keeps the reply unread.</small>}
    </article>
  );
}

export function Drawer({ panel, activity, voice, onPanel, onTarget, onOpen, onMain }: {
  panel: Panel;
  activity: DesktopActivity | null;
  voice: DesktopVoice | null;
  onPanel: (panel: Panel | null) => void;
  onTarget: (id: string) => void;
  onOpen: (id: string) => void;
  onMain: () => void;
}) {
  const { view, threadId, query = "" } = panel;
  const drawer = useRef<HTMLElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const needle = query.trim().toLocaleLowerCase();
  const targets = view === "targets" && voice
    ? voice.targets.filter(target => target.title.toLocaleLowerCase().includes(needle)) : [];

  const heading = useRef<HTMLHeadingElement>(null);
  const selected = groups.filter(group => view === "attention" ? group !== "running" : group === view);
  const rows = selected.flatMap(group => activity?.rows.filter(row => row.group === group) ?? []);
  const count = view === "targets" ? targets.length : activity &&
    selected.reduce((sum, group) => sum + activity.counts[group], 0);
  const row = threadId ? rows.find(item => item.id === threadId) : null;
  const title = titles[view];
  useLayoutEffect(() => {
    (search.current ?? heading.current)?.focus({ preventScroll: true });
  }, [view, threadId]);
  useLayoutEffect(() => { drawer.current!.scrollTop = 0; }, [view, threadId, query]);

  return (
    <section ref={drawer} className="drawer" aria-labelledby="drawer-heading">
      <header>
        {row && (
          <button type="button" aria-label={`Back to ${title}`} onClick={() => onPanel({ view })}>
            <ArrowLeft size={16} />
          </button>
        )}
        <h1 id="drawer-heading" tabIndex={-1} ref={heading}>{title}</h1>
        {!row && count != null && <small>{count}</small>}
        <button type="button" className="open-main" aria-label="Open Sedes" title="Open Sedes" onClick={onMain}>
          <ArrowUpRight size={17} />
        </button>
        <button type="button" aria-label="Close panel" title="Close panel" onClick={() => onPanel(null)}>
          <X size={16} />
        </button>
        {view === "targets" && voice && (voice.targets.length > 7 || query) && (
          <input type="search" aria-label="Search destinations" placeholder="Search threads" ref={search}
            autoComplete="off" spellCheck={false} value={query}
            onChange={event => onPanel({ view, query: event.target.value })} />
        )}
      </header>
      {view === "targets" && voice ? <Destinations targets={targets} selected={voice.targetId} onTarget={onTarget} />
        : !activity ? <p className="empty"><CloudOff size={16} /> Activity unavailable while reconnecting</p>
        : row ? <Peek row={row} voice={voice} onOpen={onOpen} onTarget={onTarget} />
        : <>
          {activity.partial && <p className="notice"><Info size={14} /> Some older forks are unavailable.</p>}
          <ThreadList rows={rows} onPeek={id => onPanel({ view, threadId: id })} />
          {count != null && count > rows.length && (
            <button type="button" className="more" onClick={onMain}>
              Showing {rows.length} of {count} · Open Sedes <ArrowUpRight size={14} />
            </button>
          )}
        </>}
    </section>
  );
}
