import {
  AlarmClockOff, ArrowLeft, ArrowUpRight, Check, CheckCheck, ChevronRight, CircleHelp, CircleX,
  CloudOff, FileText, House, Info, LoaderCircle, Lock, MailOpen, MessageSquare, Mic, ShieldQuestion, X,
} from "lucide-react";
import { useCallback, useLayoutEffect, useRef, type RefCallback } from "react";
import type {
  DesktopActivity, DesktopCommand, DesktopGroup, DesktopRow, DesktopVoice,
} from "../../../../electron/desktop-contract.js";
import { formatDateTime, formatNumber, formatRelative, useNow } from "../../workbench/lib/time.js";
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
type ActivityCommand = Exclude<DesktopCommand, { kind: "voice" }>;
type Actions = {
  busy: boolean;
  onCommand: (command: ActivityCommand) => void;
  observeFocus: RefCallback<HTMLButtonElement>;
};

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

function QuickAction({ row, busy, onCommand, onPeek, observeFocus }: Actions & {
  row: DesktopRow;
  onPeek?: (id: string) => void;
}) {
  const { ack } = row;
  if (!ack) return null;
  const review = ack.kind === "wake-note" && onPeek;
  const label = review ? "Review reminder" : ack.kind === "read" ? "Mark as read" : "Dismiss reminder";
  const Icon = review ? FileText : ack.kind === "read" ? MailOpen : AlarmClockOff;
  return (
    <button ref={observeFocus} type="button" className="quick" title={label} aria-label={label}
      aria-description={row.title} aria-disabled={busy || undefined}
      aria-describedby={!onPeek && ack.kind === "wake-note" ? "reminder-warning" : undefined}
      onClick={() => {
        if (busy) return;
        if (review) review(row.id);
        else onCommand({ kind: "ack", threadId: row.id, token: ack.token });
      }}>
      <Icon size={16} />{!onPeek && label}
    </button>
  );
}

function ThreadList({ rows, onPeek, ...actions }: Actions & { rows: DesktopRow[]; onPeek: (id: string) => void }) {
  const now = useNow();
  return rows.length === 0 ? (
    <p className="empty"><Check size={16} /> Nothing here right now</p>
  ) : (
    <div className="rows">
      {rows.map(row => (
        <div key={row.id} className="thread-row">
          <button type="button" className="row" title={row.title} onClick={() => onPeek(row.id)}>
            <Indicator group={row.group} reason={row.reason} />
            <span className="stack">
              <strong>{row.title}</strong>
              <small>{row.project && `${row.project} · `}{row.reason}</small>
            </span>
            <time dateTime={row.updatedAt} title={formatDateTime(row.updatedAt)}>{formatRelative(row.updatedAt, now)}</time>
            <ChevronRight size={14} />
          </button>
          <QuickAction row={row} onPeek={onPeek} {...actions} />
        </div>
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

function Peek({ row, voice, onTarget, ...actions }: Actions & {
  row: DesktopRow;
  voice: DesktopVoice | null;
  onTarget: (id: string) => void;
}) {
  const canReply = canChoose(voice) && voice?.targets.some(target => target.id === row.id);
  return (
    <article className="peek">
      <h2>{row.title}</h2>
      <small>{row.project && `${row.project} · `}<time dateTime={row.updatedAt}>{formatDateTime(row.updatedAt)}</time></small>
      {row.ack?.kind === "wake-note" && (
        <p id="reminder-warning" className="notice">
          <Info size={16} /> Dismissing this reminder removes its saved note. Open the thread in Sedes to read it first.
        </p>
      )}
      <div className="reason">
        <p><Indicator group={row.group} reason={row.reason} /> {row.reason}</p>
        <QuickAction row={row} {...actions} />
      </div>
      <div className="actions">
        {canReply && (
          <button type="button" className="primary" onClick={() => onTarget(row.id)}>
            <Mic size={15} /> Reply by voice
          </button>
        )}
        <button type="button" onClick={() => actions.onCommand({ kind: "open", threadId: row.id })}>
          Open in Sedes <ArrowUpRight size={15} />
        </button>
      </div>
      {voice?.phase === "recording"
        ? <small className="note"><Lock size={13} /> Recording stays with {voice.title}.</small>
        : row.group === "unread" && <small className="note"><span className="dot" /> This preview keeps the reply unread.</small>}
    </article>
  );
}

function MarkAllRead({ activity, onCommand }: { activity: DesktopActivity; onCommand: Actions["onCommand"] }) {
  const { counts: { unread }, unreadToken, partial, ackState } = activity;
  const available = unreadToken && unread > 0 && !partial && ackState !== "busy";
  const scope = unread === 1 ? "Mark the unread reply on this server as read"
    : `Mark all ${formatNumber(unread)} unread replies on this server as read`;
  return (
    <button type="button" className="mark-all" aria-description={scope} title={scope}
      aria-disabled={!available || undefined}
      onClick={() => { if (available) onCommand({ kind: "read-all", token: unreadToken }); }}>
      <CheckCheck size={16} /> Mark all read
    </button>
  );
}

export function Drawer({ panel, activity, voice, onPanel, onTarget, onCommand, onMain }: {
  panel: Panel;
  activity: DesktopActivity | null;
  voice: DesktopVoice | null;
  onPanel: (panel: Panel | null) => void;
  onTarget: (id: string) => void;
  onCommand: Actions["onCommand"];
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
  const bulk = view === "unread" && !row && activity;
  const previousView = useRef<Panel["view"] | null>(null);
  const removedAction = useRef<number | null>(null);
  // The ref cleanup runs while the outgoing button is still in the document.
  // Restore only if that button still held focus when the update arrived.
  const observeFocus = useCallback((button: HTMLButtonElement | null) => {
    if (button) return () => {
      if (document.activeElement === button && drawer.current) {
        removedAction.current = [...drawer.current.querySelectorAll(".quick")].indexOf(button);
      }
    };
  }, []);
  const actions = { busy: activity?.ackState === "busy", onCommand, observeFocus };
  useLayoutEffect(() => {
    if (previousView.current !== view || threadId || document.activeElement === document.body) {
      (search.current ?? heading.current)?.focus({ preventScroll: true });
    }
    previousView.current = view;
  }, [view, threadId]);
  useLayoutEffect(() => { drawer.current!.scrollTop = 0; }, [view, threadId, query]);
  useLayoutEffect(() => {
    const index = removedAction.current;
    removedAction.current = null;
    if (index === null || document.activeElement !== document.body) return;
    const remaining = drawer.current!.querySelectorAll<HTMLButtonElement>(".quick");
    (remaining[Math.min(index, remaining.length - 1)] ?? heading.current)?.focus();
  });

  return (
    <section ref={drawer} className="drawer" aria-labelledby="drawer-heading">
      <header>
        {row && (
          <button type="button" aria-label={`Back to ${title}`} onClick={() => onPanel({ view })}>
            <ArrowLeft size={16} />
          </button>
        )}
        <h1 id="drawer-heading" tabIndex={-1} ref={heading}>{title}</h1>
        {!row && count != null && <small>{formatNumber(count)}</small>}
        {bulk && <MarkAllRead activity={bulk} onCommand={onCommand} />}
        <button type="button" className="close" aria-label="Close panel" title="Close panel" onClick={() => onPanel(null)}>
          <X size={16} />
        </button>
        {view !== "targets" && actions.busy && (
          <p className="result" role="status"><LoaderCircle size={14} className="spin" /> Updating activity…</p>
        )}
        {view !== "targets" && activity?.ackState === "error" && (
          <p className="result" role="alert">Some changes couldn’t be saved. Review the remaining items and try again.</p>
        )}
        {view === "targets" && voice && (voice.targets.length > 7 || query) && (
          <input type="search" aria-label="Search destinations" placeholder="Search threads" ref={search}
            autoComplete="off" spellCheck={false} value={query}
            onChange={event => onPanel({ view, query: event.target.value })} />
        )}
      </header>
      {view === "targets" && voice ? <Destinations targets={targets} selected={voice.targetId} onTarget={onTarget} />
        : !activity ? <p className="empty"><CloudOff size={16} /> Activity unavailable while reconnecting</p>
        : row ? <Peek row={row} voice={voice} onTarget={onTarget} {...actions} />
        : <>
          {activity.partial && <p className="notice"><Info size={14} /> Some older forks are unavailable.</p>}
          {bulk && !bulk.partial && bulk.counts.unread > rows.length && (
            <p className="scope">Includes all {formatNumber(bulk.counts.unread)} unread replies on this server.</p>
          )}
          <ThreadList rows={rows} onPeek={id => onPanel({ view, threadId: id })} {...actions} />
          {count != null && count > rows.length && (
            <button type="button" className="more" onClick={onMain}>
              Showing {rows.length} of {formatNumber(count)} · Open Sedes <ArrowUpRight size={14} />
            </button>
          )}
        </>}
    </section>
  );
}
