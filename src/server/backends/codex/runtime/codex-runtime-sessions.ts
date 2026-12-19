import { createHash } from "node:crypto";
import {
  defineCodexAppServerMethod, type OfficialCodexClientRequestResult,
  type OfficialCodexServerNotificationParams,
} from "../../../provider-protocol/bindings/codex-app-server/codex-app-server-binding.js";
import { codexThreadTurnsListMethod } from "../codex-c1-protocol.js";
import type { CodexSharedClientFacade } from "../codex-client-facade.js";
import { hasActiveCodexGoal } from "../codex-goal-activity.js";
import type { CodexRpcNotification, CodexRpcRequestOptions, CodexRpcRequestReceipt } from "../rpc/codex-rpc-client.js";
import { codexRuntimeMethod } from "./codex-runtime-protocol.js";

type Resume = OfficialCodexClientRequestResult<"thread/resume">;
type Metadata = Omit<Resume, "thread" | "initialTurnsPage" | "turnsBackwardsCursor" | "itemsBackwardsCursor" | "itemsRevision">;
type SettingsObservation = {
  sequence: number;
  settings: OfficialCodexServerNotificationParams<"thread/settings/updated">["threadSettings"] | null;
};
type TurnActivity = { active: boolean; activeTurn: { id: string; source: "started" | "snapshot" } | null };
type LoadedActivity = TurnActivity & { activeGoal: boolean };
type TurnLifecycle = { method: "turn/started" | "turn/completed"; turnId: string };
type PendingTurnActivity = TurnActivity & { sequence: number; known: boolean; completedTurnId?: string };
type ThreadStatus = OfficialCodexServerNotificationParams<"thread/status/changed">["status"]["type"];
type PendingResume = {
  generation: number;
  activity?: PendingTurnActivity;
  status?: { sequence: number; type: ThreadStatus };
  goal?: { sequence: number; active: boolean };
  settings?: SettingsObservation;
  closedSequence?: number;
};
type Session = LoadedActivity & { generation: number; metadata: Metadata; settingsSequence: number; settingsKnown: boolean; known: boolean };
const readMethod = defineCodexAppServerMethod({ method: "thread/read", refineParams: value => value, refineResult: value => value });
const itemsMethod = defineCodexAppServerMethod({ method: "thread/items/list", refineParams: value => value, refineResult: value => value });

function observeTurnActivity(event: TurnLifecycle, current: TurnActivity | undefined): TurnActivity | undefined {
  if (event.method === "turn/started") return { active: true, activeTurn: { id: event.turnId, source: "started" } };
  // A terminal event can race the next turn's start on the same thread.
  if (current?.activeTurn && current.activeTurn.id !== event.turnId) return undefined;
  return { active: false, activeTurn: null };
}

function observeThreadActivity(
  status: ThreadStatus,
  current: TurnActivity | undefined,
): TurnActivity | undefined {
  // Idle can precede the exact turn's terminal event. Do not let an unscoped
  // hint retire known work before its completion arrives.
  if (status === "idle" && current?.activeTurn) return undefined;
  return status === "active"
    ? { active: true, activeTurn: current?.activeTurn ?? null }
    : { active: false, activeTurn: null };
}

/** Retains live session configuration, never a transcript. Reattachment reads
 * provider history and uses the original subscribed session's metadata rather
 * than executing thread/resume with new CLI credentials/settings. */
export class CodexRuntimeSessions {
  readonly #sessions = new Map<string, Session>();
  readonly #pendingResumes = new Map<string, PendingResume>();
  #inventory: ReadonlyMap<string, LoadedActivity> = new Map();
  readonly #evicted = new Set<string>();
  #inventoryKnown = false;
  #inventoryActivityRevision = 0;
  #trackingFailed = false;
  constructor(readonly client: CodexSharedClientFacade) {}

  /** Retain newer activity and settings while a resume result is awaiting its
   * continuation. Its older receipt must not rewind either native fact. */
  trackResume(threadId: string, generation: number): { apply(receipt: CodexRpcRequestReceipt<unknown>): void; close(): void } {
    if (this.#pendingResumes.has(threadId)) throw new Error("codex_runtime_resume_already_pending");
    const pending: PendingResume = { generation };
    this.#pendingResumes.set(threadId, pending);
    return {
      apply: receipt => {
        if (this.#pendingResumes.get(threadId) !== pending || receipt.generation !== generation || this.client.lifecycleSnapshot().generation !== generation) return;
        if ((receipt.result as Resume).thread.id !== threadId) throw new Error("codex_runtime_session_identity_mismatch");
        const priorSession = this.#sessions.get(threadId);
        this.observeResult("thread/resume", receipt.result, generation);
        const session = this.#sessions.get(threadId);
        if (!session || session.generation !== generation) throw new Error("codex_runtime_session_identity_mismatch");
        session.settingsSequence = receipt.inboundSequence;
        if (pending.settings) this.#applySettings(session, pending.settings);
        const activity = pending.activity;
        const observed = activity ?? (priorSession?.generation === generation ? priorSession : undefined);
        // The receipt can identify an active turn that the pending observer
        // did not see start. Apply only a matching completion to that turn.
        const unrelatedCompletion = session.activeTurn !== null && activity?.completedTurnId !== undefined &&
          activity.completedTurnId !== session.activeTurn.id;
        let appliedSequence = receipt.inboundSequence;
        if (activity && activity.sequence > appliedSequence && !unrelatedCompletion) {
          session.active = activity.active;
          session.activeTurn = activity.activeTurn;
          session.known = activity.known;
          appliedSequence = activity.sequence;
        } else if (session.active && observed?.known && observed.activeTurn &&
            (session.activeTurn === null || observed.activeTurn.id === session.activeTurn.id)) {
          session.activeTurn = observed.activeTurn;
        }
        const status = pending.status;
        if (status && status.sequence > appliedSequence) {
          const hintedActivity = observeThreadActivity(status.type, session.known ? session : undefined);
          if (hintedActivity) {
            Object.assign(session, hintedActivity, { known: status.type === "active" || status.type === "idle" });
            appliedSequence = status.sequence;
          }
        }
        const goal = pending.goal;
        if (goal && goal.sequence > receipt.inboundSequence) session.activeGoal = goal.active;
        if (pending.closedSequence !== undefined &&
            pending.closedSequence > Math.max(appliedSequence, activity?.sequence ?? -1, goal?.sequence ?? -1)) {
          this.#sessions.delete(threadId);
          this.#evicted.delete(threadId);
        }
      },
      close: () => { if (this.#pendingResumes.get(threadId) === pending) this.#pendingResumes.delete(threadId); },
    };
  }

  observeResult(method: string, result: unknown, generation: number): void {
    if (method !== "thread/start" && method !== "thread/resume" && method !== "thread/fork") return;
    const value = result as Resume;
    // The revision belongs to this history snapshot. A later reattach
    // reads new pages, so discard it along with the original cursors.
    const {
      thread, initialTurnsPage, turnsBackwardsCursor: _turns, itemsBackwardsCursor: _items,
      itemsRevision: _revision, ...metadata
    } = value;
    if (!this.#sessions.has(thread.id) && this.#sessions.size >= 4096) throw new Error("codex_runtime_session_capacity_exceeded");
    this.#evicted.delete(thread.id);
    const active = thread.status.type === "active";
    const head = thread.historyMode === "paginated" ? initialTurnsPage?.data[0] : thread.turns.at(-1);
    // A snapshot identifies a turn for residency without granting live Stop authority.
    this.#sessions.set(thread.id, { generation, metadata, settingsSequence: 0, settingsKnown: true,
      active, activeTurn: active && head?.status === "inProgress" ? { id: head.id, source: "snapshot" } : null,
      activeGoal: false, known: true });
  }
  observeNotification(notification: CodexRpcNotification): void {
    if (notification.generation !== this.client.lifecycleSnapshot().generation) return;
    if (notification.kind !== "decoded_notification") {
      this.#inventoryKnown = false;
      this.#inventoryActivityRevision++;
      if (notification.method === "thread/settings/updated") {
        const observation = { sequence: notification.sequence, settings: null };
        for (const [threadId, pending] of this.#pendingResumes) {
          if (pending.generation === notification.generation &&
              (!notification.nativeThreadId || notification.nativeThreadId === threadId) &&
              (pending.settings?.sequence ?? -1) < notification.sequence) pending.settings = observation;
        }
        for (const [threadId, session] of this.#sessions) {
          if (session.generation === notification.generation &&
              (!notification.nativeThreadId || notification.nativeThreadId === threadId)) this.#applySettings(session, observation);
        }
      }
      for (const pending of this.#pendingResumes.values()) if (pending.generation === notification.generation) {
        pending.activity = { sequence: notification.sequence, active: true, activeTurn: null, known: false };
      }
      for (const session of this.#sessions.values()) session.known = false;
      return;
    }
    const params = notification.params as { threadId?: string };
    const method = notification.method;
    const lifecycle: TurnLifecycle | undefined = method === "turn/started" || method === "turn/completed"
      ? { method, turnId: (notification.params as { turn: { id: string } }).turn.id }
      : undefined;
    const status = method === "thread/status/changed"
      ? (notification.params as OfficialCodexServerNotificationParams<"thread/status/changed">).status.type
      : undefined;
    if (lifecycle || status || method === "thread/goal/updated" || method === "thread/goal/cleared" ||
        method === "thread/started" || method === "thread/closed" || method === "thread/deleted" ||
        method === "thread/archived" || method === "thread/unarchived") this.#inventoryActivityRevision++;
    if (notification.method === "thread/started") this.#inventoryKnown = false;
    if (!params.threadId) return;
    const inventoried = this.#inventory.get(params.threadId);
    const retained = this.#sessions.get(params.threadId);
    const session = retained?.generation === notification.generation ? retained : undefined;
    const pending = this.#pendingResumes.get(params.threadId);
    if (pending?.generation === notification.generation) {
      const prior = pending.activity ?? session;
      if (lifecycle) {
        const activity = observeTurnActivity(lifecycle, prior);
        if (activity && (pending.activity?.sequence ?? -1) < notification.sequence) {
          pending.activity = { ...activity, sequence: notification.sequence, known: true,
            ...(lifecycle.method === "turn/completed" ? { completedTurnId: lifecycle.turnId } : {}) };
        }
      } else if (status) {
        // Status has no turn ID. Keep it separate from exact lifecycle evidence
        // so the resume receipt can resolve each against its own active turn.
        if ((pending.status?.sequence ?? -1) < notification.sequence) {
          pending.status = { sequence: notification.sequence, type: status };
        }
      } else if (notification.method === "thread/goal/updated" || notification.method === "thread/goal/cleared") {
        if ((pending.goal?.sequence ?? -1) < notification.sequence) pending.goal = { sequence: notification.sequence,
          active: notification.method === "thread/goal/updated" && (notification.params as { goal: { status: string } }).goal.status === "active" };
      } else if (notification.method === "thread/settings/updated") {
        if ((pending.settings?.sequence ?? -1) < notification.sequence) pending.settings = {
          sequence: notification.sequence,
          settings: (notification.params as OfficialCodexServerNotificationParams<"thread/settings/updated">).threadSettings,
        };
      } else if (notification.method === "thread/closed" || notification.method === "thread/deleted" ||
          notification.method === "thread/archived" || notification.method === "thread/unarchived") {
        pending.closedSequence = Math.max(pending.closedSequence ?? -1, notification.sequence);
      }
    }
    if (notification.method === "thread/archived" || notification.method === "thread/unarchived") {
      this.#inventoryKnown = false;
      this.#evicted.delete(params.threadId);
    }
    if (inventoried) {
      if (lifecycle) Object.assign(inventoried, observeTurnActivity(lifecycle, inventoried));
      if (notification.method === "thread/goal/updated") inventoried.activeGoal = (notification.params as { goal: { status: string } }).goal.status === "active";
      if (notification.method === "thread/goal/cleared") inventoried.activeGoal = false;
      if (status) {
        Object.assign(inventoried, observeThreadActivity(status, inventoried));
        if (status !== "idle" && status !== "active") this.#inventoryKnown = false;
      }
    }
    if (!session) return;
    if (lifecycle) {
      Object.assign(session, observeTurnActivity(lifecycle, session));
      return;
    }
    if (status) {
      Object.assign(session, observeThreadActivity(status, session.known ? session : undefined), { known: true });
      return;
    }
    switch (notification.method) {
      case "thread/settings/updated": {
        const { threadSettings: settings } = notification.params as OfficialCodexServerNotificationParams<"thread/settings/updated">;
        this.#applySettings(session, { sequence: notification.sequence, settings });
        return;
      }
      case "thread/goal/updated": session.activeGoal = (notification.params as { goal: { status: string } }).goal.status === "active"; return;
      case "thread/goal/cleared": session.activeGoal = false; return;
      case "thread/closed":
      case "thread/deleted":
      case "thread/archived":
      case "thread/unarchived": this.#sessions.delete(params.threadId); return;
    }
  }

  #applySettings(session: Session, observation: SettingsObservation): void {
    if (observation.sequence <= session.settingsSequence) return;
    session.settingsSequence = observation.sequence;
    session.settingsKnown = observation.settings !== null;
    const settings = observation.settings;
    if (!settings) return;
    session.metadata = { ...session.metadata, cwd: settings.cwd, approvalPolicy: settings.approvalPolicy, approvalsReviewer: settings.approvalsReviewer, sandbox: settings.sandboxPolicy, activePermissionProfile: settings.activePermissionProfile, model: settings.model, modelProvider: settings.modelProvider, serviceTier: settings.serviceTier, reasoningEffort: settings.effort, multiAgentMode: settings.multiAgentMode };
  }

  revision(): string { return createHash("sha256").update(JSON.stringify([this.#inventoryKnown, this.#trackingFailed, [...this.#inventory].sort(), [...this.#sessions.entries()].map(([id, value]) => [id, value.generation, value.known, value.active, value.activeTurn, value.activeGoal]).sort((left, right) => String(left[0]).localeCompare(String(right[0])))] )).digest("hex"); }
  evict(threadId: string, generation: number): void {
    const session = this.#sessions.get(threadId);
    if (session?.generation === generation) this.#evicted.add(threadId);
  }
  /** A native unsubscribe invalidates the configuration snapshot even when
   * another native client keeps the thread loaded. The next owner must resume
   * with its current configuration instead of reusing our former subscription. */
  unsubscribe(threadId: string, generation: number): void {
    if (this.#sessions.get(threadId)?.generation !== generation) return;
    this.#sessions.delete(threadId);
    this.#evicted.delete(threadId);
    this.#inventoryKnown = false;
  }
  /** Archive effects can race an earlier resume continuation. Its metadata
   * must never reinstall a session after a completed archive or restore. */
  invalidateArchivedThread(threadId: string, generation: number): void {
    if (this.#sessions.get(threadId)?.generation === generation) this.#sessions.delete(threadId);
    if (this.#pendingResumes.get(threadId)?.generation === generation) this.#pendingResumes.delete(threadId);
    this.#evicted.delete(threadId);
    this.#inventoryKnown = false;
  }
  canIdle(): boolean {
    return !this.#trackingFailed && [...this.#sessions].every(([id, session]) =>
      this.#evicted.has(id) && session.known && !session.active && !session.activeGoal);
  }
  invalidate(): void { this.#pendingResumes.clear(); this.#evicted.clear(); this.#sessions.clear(); this.#trackingFailed = false; this.#inventoryKnown = false; this.#inventory = new Map(); this.#inventoryActivityRevision++; }
  markUnknown(): void { this.#trackingFailed = true; }
  activity(): "active" | "idle" | "unknown" {
    if (this.#trackingFailed || !this.#inventoryKnown) return "unknown";
    if ([...this.#sessions.values()].some(session => !session.known)) return "unknown";
    return [...this.#sessions.values(), ...this.#inventory.values()].some(session => session.active || session.activeGoal) ? "active" : "idle";
  }

  /** Owned-server Stop only: interrupt exact observed turns, never discover or
   * replay work during shutdown. EOF/process cleanup follows regardless. */
  async interruptKnownActiveTurns(): Promise<void> {
    const lifecycle = this.client.lifecycleSnapshot();
    if (lifecycle.state !== "ready" || this.#trackingFailed) return;
    const turns = [...this.#sessions].flatMap(([threadId, session]) => session.generation === lifecycle.generation && session.known && session.active && session.activeTurn?.source === "started"
      ? [{ threadId, session, turnId: session.activeTurn.id }] : []);
    if (turns.length === 0) return;
    const controller = new AbortController();
    const deadline = Date.now() + 1_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        (async () => {
          for (const { threadId, session, turnId } of turns) {
            const current = this.client.lifecycleSnapshot();
            if (controller.signal.aborted || current.state !== "ready" || current.generation !== lifecycle.generation) return;
            if (!session.known || !session.active || session.activeTurn?.id !== turnId ||
                session.activeTurn.source !== "started" || this.#sessions.get(threadId) !== session) continue;
            try {
              await this.client.requestWithReceipt(codexRuntimeMethod("turn/interrupt"), { threadId, turnId },
                { timeoutMilliseconds: Math.max(1, deadline - Date.now()), signal: controller.signal });
            } catch { /* Continue only while the common shutdown budget remains. */ }
          }
        })(),
        new Promise<void>(resolve => { timer = setTimeout(() => { controller.abort(); resolve(); }, 1_000); }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      controller.abort();
    }
  }

  hasCurrent(threadId: string): boolean {
    return this.#sessions.get(threadId)?.generation === this.client.lifecycleSnapshot().generation;
  }

  async reattach(threadId: string, options: CodexRpcRequestOptions): Promise<CodexRpcRequestReceipt<Resume> | undefined> {
    const deadline = Date.now() + options.timeoutMilliseconds;
    const boundedOptions = () => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("codex_runtime_session_snapshot_timeout");
      return { ...options, timeoutMilliseconds: remaining };
    };
    for (let attempt = 0; ; attempt++) {
      try { return await this.#reattach(threadId, boundedOptions); }
      catch (error) {
        if (!(error instanceof Error) || error.message !== "codex_runtime_session_snapshot_changed" || attempt >= 2) throw error;
      }
    }
  }

  async #reattach(threadId: string, options: () => CodexRpcRequestOptions): Promise<CodexRpcRequestReceipt<Resume> | undefined> {
    const session = this.#sessions.get(threadId);
    if (!session || session.generation !== this.client.lifecycleSnapshot().generation) return undefined;
    // Keep subscription/activity ownership, but require a native resume to
    // recover authoritative settings instead of returning stale metadata.
    if (!session.settingsKnown) return undefined;
    this.#evicted.delete(threadId);
    const metadata = await this.client.requestWithReceipt(readMethod, { threadId, includeTurns: false }, options());
    this.#assertCurrent(session, metadata.generation);
    if (metadata.result.thread.id !== threadId) throw new Error("codex_runtime_session_identity_mismatch");
    let result: Resume;
    if (metadata.result.thread.historyMode === "paginated") {
      const turns = await this.client.requestWithReceipt(codexThreadTurnsListMethod, { threadId, limit: 10, sortDirection: "desc", itemsView: "notLoaded" }, options());
      this.#assertCurrent(session, turns.generation);
      const items = await this.client.requestWithReceipt(itemsMethod, { threadId, limit: 1, sortDirection: "desc" }, options());
      this.#assertCurrent(session, items.generation);
      // The snapshot spans several reads. Keep the earliest notification fence
      // so completion/settings events between those reads are replayed. The
      // final metadata read only detects a changed history/status boundary.
      const final = await this.client.requestWithReceipt(readMethod, { threadId, includeTurns: false }, options());
      this.#assertCurrent(session, final.generation);
      if (final.result.thread.id !== threadId) throw new Error("codex_runtime_session_identity_mismatch");
      if (final.result.thread.historyMode !== metadata.result.thread.historyMode ||
        final.result.thread.status.type !== metadata.result.thread.status.type) {
        throw new Error("codex_runtime_session_snapshot_changed");
      }
      if (!session.settingsKnown) return undefined;
      result = {
        ...session.metadata,
        thread: metadata.result.thread,
        initialTurnsPage: { ...turns.result, data: [...turns.result.data] },
        turnsBackwardsCursor: turns.result.backwardsCursor,
        itemsBackwardsCursor: items.result.backwardsCursor,
      };
      codexRuntimeMethod("thread/resume").decodeResult(result);
      return { ...metadata, result };
    }
    const history = await this.client.requestWithReceipt(readMethod, { threadId, includeTurns: true }, options());
    this.#assertCurrent(session, history.generation);
    if (history.result.thread.id !== threadId) throw new Error("codex_runtime_session_identity_mismatch");
    if (!session.settingsKnown) return undefined;
    result = { ...session.metadata, thread: history.result.thread, initialTurnsPage: null, turnsBackwardsCursor: null, itemsBackwardsCursor: null };
    codexRuntimeMethod("thread/resume").decodeResult(result);
    return { ...history, result };
  }

  /** Registry calls under its admission fence before allowing idle upgrades. */
  async refreshActivity(): Promise<void> {
    this.#inventoryKnown = false;
    const generation = this.client.lifecycleSnapshot().generation;
    const activityRevision = this.#inventoryActivityRevision;
    const deadline = Date.now() + 10_000;
    const options = () => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("codex_runtime_inventory_timeout");
      return { timeoutMilliseconds: remaining };
    };
    const list = async () => {
      const ids = new Set<string>();
      const cursors = new Set<string>();
      let cursor: string | null = null;
      for (let page = 0; page < 64; page++) {
        const receipt = await this.client.requestWithReceipt(codexRuntimeMethod("thread/loaded/list"), { cursor, limit: 100 }, options());
        this.#assertCurrent({ generation }, receipt.generation);
        const value = receipt.result as OfficialCodexClientRequestResult<"thread/loaded/list">;
        for (const id of value.data) {
          if (!id || ids.has(id) || ids.size >= 4096) throw new Error("codex_runtime_inventory_incomplete");
          ids.add(id);
        }
        if (value.nextCursor === null) return ids;
        if (cursors.has(value.nextCursor)) throw new Error("codex_runtime_inventory_incomplete");
        cursors.add(value.nextCursor);
        cursor = value.nextCursor;
      }
      throw new Error("codex_runtime_inventory_incomplete");
    };
    const ids = await list();
    const inventory = new Map<string, LoadedActivity>();
    for (const threadId of ids) {
      const receipt = await this.client.requestWithReceipt(readMethod, { threadId, includeTurns: false }, options());
      this.#assertCurrent({ generation }, receipt.generation);
      if (receipt.result.thread.id !== threadId) throw new Error("codex_runtime_inventory_identity_mismatch");
      if (receipt.result.thread.status.type !== "idle" && receipt.result.thread.status.type !== "active") throw new Error("codex_runtime_inventory_thread_unavailable");
      const activeGoal = await hasActiveCodexGoal(this.client, threadId, options(),
        received => this.#assertCurrent({ generation }, received));
      const session = this.#sessions.get(threadId);
      const prior = session?.generation === generation && session.known ? session : this.#inventory.get(threadId);
      const active = receipt.result.thread.status.type === "active";
      inventory.set(threadId, {
        active,
        activeTurn: active ? prior?.activeTurn ?? null : null,
        activeGoal,
      });
    }
    // External clients can change the loaded set during inspection. Refuse an
    // incomplete snapshot instead of treating omitted sessions as idle.
    const finalIds = await list();
    if (activityRevision !== this.#inventoryActivityRevision ||
        finalIds.size !== ids.size || [...finalIds].some(id => !ids.has(id))) throw new Error("codex_runtime_inventory_changed");
    for (const [threadId, session] of this.#sessions) {
      const current = inventory.get(threadId);
      if (current) Object.assign(session, { active: current.active, activeGoal: current.activeGoal,
        activeTurn: current.active && session.known ? session.activeTurn : null, known: true });
      else this.#sessions.delete(threadId);
    }
    this.#inventory = inventory;
    this.#inventoryKnown = true;
  }
  #assertCurrent(session: Pick<Session, "generation">, generation: number): void {
    if (generation !== session.generation || this.client.lifecycleSnapshot().generation !== generation || this.client.lifecycleSnapshot().state !== "ready") throw new Error("codex_runtime_session_generation_changed");
  }
}
