/** Wire types shared by the native shell and its two isolated renderers. */
export interface DesktopPreferences {
  enabled: boolean;
  pinned: boolean;
  hideWhenFocused: boolean;
  hideTitles: boolean;
  voiceExpanded: boolean;
}

export interface DesktopStatus {
  preferences: DesktopPreferences;
  widgetVisible: boolean;
  tray: boolean;
  closeToTray: boolean;
  wayland: boolean;
  above: boolean;
  /** Increment to show the Needs attention drawer from the tray. */
  reveal: number;
}

export interface DesktopSize {
  width: number;
  baseHeight: number;
  drawerHeight: number;
}

export type DesktopGroup = "waiting" | "failed" | "unread" | "running";
export interface DesktopRow {
  id: string;
  title: string;
  project: string;
  reason: string;
  group: DesktopGroup;
  updatedAt: string;
  /** The renderer holds the actual server marker. Only the displayed occurrence can be cleared. */
  ack: { kind: "read" | "wake" | "wake-note"; token: string } | null;
}

export interface DesktopActivity {
  counts: Record<DesktopGroup, number>;
  rows: DesktopRow[];
  partial: boolean;
  unreadToken: string | null;
  ackState: "idle" | "busy" | "error";
}

export type DesktopVoiceAction =
  | "target" | "record" | "interrupt" | "keep" | "send" | "cancel"
  | "stop" | "skip" | "mute" | "end" | "start-gpt" | "start-thread";

export interface DesktopVoiceCommand {
  kind: "voice";
  action: DesktopVoiceAction;
  token: string;
  targetId?: string;
}

export interface DesktopVoice {
  /** Opaque handle bound to the displayed target, interaction and available actions. */
  token: string;
  phase: "idle" | "recording" | "speaking" | "call" | "busy";
  title: string;
  status: string;
  targetId: string | null;
  targets: { id: string; title: string; isDefault: boolean }[];
  actions: DesktopVoiceAction[];
  keepListening: boolean;
  muted: boolean;
  startedAt: number | null;
}

export interface DesktopData {
  /** Random per connection, never a user or server identifier. */
  scope: string;
  activity: DesktopActivity | null;
  voice: DesktopVoice | null;
}

export type DesktopCommand =
  | { kind: "open"; threadId: string }
  | { kind: "ack"; threadId: string; token: string }
  | { kind: "read-all"; token: string }
  | DesktopVoiceCommand;

export interface DesktopWidgetBridge {
  subscribe(listener: (status: DesktopStatus, data: DesktopData | null) => void): () => void;
  command(scope: string, command: DesktopCommand): void;
  configure(patch: Partial<Pick<DesktopPreferences, "pinned" | "voiceExpanded">>): void;
  resize(size: DesktopSize): void;
  openMain(): void;
  dismiss(): void;
}

export interface DesktopHostBridge {
  subscribe(listener: (status: DesktopStatus, focused: boolean) => void): () => void;
  onCommand(listener: (scope: string, command: DesktopCommand) => void): () => void;
  configure(patch: Partial<DesktopPreferences>): void;
  publish(data: DesktopData | null): void;
  canAcknowledge(): Promise<boolean>;
  canStartCall(scope: string, token: string, action: "start-thread" | "start-gpt"): Promise<boolean>;
  openMain(): void;
}

declare global {
  interface Window {
    sedesDesktop?: DesktopHostBridge;
    sedesWidget: DesktopWidgetBridge;
  }
}
