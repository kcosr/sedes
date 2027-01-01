import type { DesktopCommand, DesktopData, DesktopPreferences, DesktopSize, DesktopVoiceAction } from "./desktop-contract";

const groups = ["waiting", "failed", "unread", "running"];
const voiceActions: DesktopVoiceAction[] = [
  "target", "record", "interrupt", "keep", "send", "cancel", "stop", "skip", "mute", "end",
  "start-thread", "start-gpt",
];

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return record(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

const label = (value: unknown): value is string => typeof value === "string" && value.length <= 160;
const id = (value: unknown) => label(value) && value.length > 0;
const integer = (value: unknown, min: number, max = Number.MAX_SAFE_INTEGER) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;

// Reject extra fields at the renderer boundary, including raw voice state and credentials.
export function isDesktopData(value: unknown): value is DesktopData {
  if (!exact(value, ["scope", "activity", "voice"]) || !id(value.scope)) return false;
  const { activity, voice } = value;
  if (activity !== null) {
    if (!exact(activity, ["counts", "rows", "partial", "unreadToken", "ackState"]) || typeof activity.partial !== "boolean" ||
        !(activity.unreadToken === null || id(activity.unreadToken)) ||
        !["idle", "busy", "error"].some(state => state === activity.ackState)) return false;
    const { counts, rows } = activity;
    if (!exact(counts, groups) || !groups.every(key => integer(counts[key], 0)) ||
        !Array.isArray(rows) || rows.length > 200 || !rows.every(row =>
          exact(row, ["id", "title", "project", "reason", "group", "updatedAt", "ack"]) && id(row.id) &&
          (row.ack === null || (exact(row.ack, ["kind", "token"]) && id(row.ack.token) &&
            ((row.group === "unread" && row.ack.kind === "read") ||
             (row.group === "waiting" && (row.ack.kind === "wake" || row.ack.kind === "wake-note"))))) &&
          label(row.title) && label(row.project) && label(row.reason) && label(row.updatedAt) &&
          typeof row.group === "string" && groups.includes(row.group))) return false;
  }
  if (voice === null) return true;
  return exact(voice, ["token", "phase", "title", "status", "targetId", "targets", "actions", "keepListening", "muted", "startedAt"]) &&
    id(voice.token) && label(voice.title) && label(voice.status) && (voice.targetId === null || id(voice.targetId)) &&
    typeof voice.phase === "string" && ["idle", "recording", "speaking", "call", "busy"].includes(voice.phase) &&
    typeof voice.keepListening === "boolean" && typeof voice.muted === "boolean" &&
    (voice.startedAt === null || integer(voice.startedAt, 0)) &&
    Array.isArray(voice.targets) && voice.targets.length <= 250 && voice.targets.every(target =>
      exact(target, ["id", "title", "isDefault"]) && id(target.id) && label(target.title) && typeof target.isDefault === "boolean") &&
    Array.isArray(voice.actions) && voice.actions.length <= voiceActions.length &&
    voice.actions.every(action => voiceActions.includes(action));
}

export function allowedCommand(data: DesktopData | null, scope: unknown, command: unknown): command is DesktopCommand {
  if (!data || scope !== data.scope || !record(command)) return false;
  if (command.kind === "open") {
    return exact(command, ["kind", "threadId"]) && Boolean(data.activity?.rows.some(row => row.id === command.threadId));
  }
  if (command.kind === "ack" || command.kind === "read-all") {
    const activity = data.activity;
    if (!activity || activity.ackState === "busy" || !id(command.token)) return false;
    if (command.kind === "read-all") {
      return exact(command, ["kind", "token"]) && !activity.partial && activity.counts.unread > 0 &&
        command.token === activity.unreadToken;
    }
    return exact(command, ["kind", "threadId", "token"]) &&
      activity.rows.some(row => row.id === command.threadId && row.ack?.token === command.token);
  }
  const voice = data.voice;
  if (command.kind !== "voice" || !voice || command.token !== voice.token ||
      !voice.actions.some(action => action === command.action)) return false;
  if (!data.activity && !["cancel", "stop", "mute", "end"].includes(String(command.action))) return false;
  return command.action === "target"
    ? exact(command, ["kind", "action", "token", "targetId"]) && voice.targets.some(target => command.targetId === target.id)
    : exact(command, ["kind", "action", "token"]);
}

export function validPreferences(value: unknown, fromWidget: boolean): value is Partial<DesktopPreferences> {
  const keys = fromWidget ? ["pinned", "voiceExpanded"] :
    ["enabled", "pinned", "hideWhenFocused", "hideTitles", "voiceExpanded"];
  return record(value) && Object.keys(value).length > 0 &&
    Object.entries(value).every(([key, setting]) => keys.includes(key) && typeof setting === "boolean");
}

export function validSize(value: unknown): value is DesktopSize {
  return exact(value, ["width", "baseHeight", "drawerHeight"]) &&
    integer(value.width, 200, 480) && integer(value.baseHeight, 32, 220) && integer(value.drawerHeight, 0, 520);
}

export function widgetData(
  data: DesktopData | null, hideTitles: boolean, names: Map<string, string>,
): DesktopData | null {
  if (!data || !hideTitles) return data;
  function name(threadId: string): string {
    if (!names.has(threadId)) names.set(threadId, "Thread " + (names.size + 1));
    return names.get(threadId)!;
  }
  const { activity, voice } = data;
  return {
    scope: data.scope,
    activity: activity && {
      ...activity, rows: activity.rows.map(row => ({ ...row, title: name(row.id), project: "" })),
    },
    voice: voice && {
      ...voice, title: voice.targetId ? name(voice.targetId) : "Voice",
      targets: voice.targets.map(target => ({ ...target, title: name(target.id) })),
    },
  };
}
