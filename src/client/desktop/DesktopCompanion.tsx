import { useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { DesktopActivity, DesktopCommand, DesktopData, DesktopHostBridge } from "../../../electron/desktop-contract.js";
import { allowedCommand } from "../../../electron/desktop-policy.js";
import { useRoute } from "../app/router.js";
import type { ApplicationClientState, ApplicationClientStore } from "../stores/ApplicationClientStore.js";
import { openThreadRoute } from "../workspace-panels/thread-panel-navigation.js";
import { useDesktopActivity, type DesktopMarker } from "./activity.js";
import { useDesktopStatus } from "./desktop-status.js";
import { useDesktopVoice } from "./use-desktop-voice.js";

interface Props {
  store: ApplicationClientStore;
  state: ApplicationClientState;
}

export function DesktopCompanion(props: Props) {
  const status = useDesktopStatus();
  const host = window.sedesDesktop;
  return host && status?.preferences.enabled ? <Publisher {...props} host={host} /> : null;
}

function isConnected(state: ApplicationClientState) {
  return state.status === "ready" && state.connection === "connected" && state.authoritative && !!state.snapshot;
}

// Freeze the server markers from the clicked inventory. Updates arrive through
// the normal application stream, including when another client clears a row.
async function acknowledge(
  store: ApplicationClientStore, markers: ReadonlyMap<string, DesktopMarker>,
  command: Extract<DesktopCommand, { kind: "ack" | "read-all" }>, signal: AbortSignal,
) {
  const targets = [...markers].filter(([id, marker]) => command.kind === "ack"
    ? id === command.threadId : marker.kind === "unseen_completion");
  let failed = false;
  async function worker() {
    while (!signal.aborted && isConnected(store.getSnapshot())) {
      const next = targets.pop();
      if (!next) return;
      try {
        await store.api.dismissThreadAttention(next[0], next[1], crypto.randomUUID());
      } catch {
        failed = true;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, targets.length) }, worker));
  return !failed && !targets.length;
}

// Mounted inside the authenticated connection. Switching profiles or signing out
// disposes it, even when the next server uses the same thread IDs.
function Publisher({ store, state, host }: Props & { host: DesktopHostBridge }) {
  const route = useRoute();
  const connected = isConnected(state);
  const scope = useMemo(() => crypto.randomUUID(), [store, connected]);
  const { activity: inventory, threads, markers } = useDesktopActivity(store, state, connected);
  const pending = useRef<AbortController | null>(null);
  const [ackState, setAckState] = useState<DesktopActivity["ackState"]>("idle");
  const activity = useMemo(() => inventory && { ...inventory, ackState }, [inventory, ackState]);
  useLayoutEffect(() => {
    setAckState("idle");
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [scope]);
  const { voice, execute } = useDesktopVoice(threads, route.name === "thread" ? route.threadId : null, connected, scope);
  const previous = useRef<string | undefined>(undefined);

  const data: DesktopData = { scope, activity, voice };
  const handle = useEffectEvent((epoch: string, command: DesktopCommand) => {
    if (!allowedCommand(data, epoch, command) || isConnected(store.getSnapshot()) !== connected) return;
    if (command.kind === "open") {
      // Route before restoring focus. A dirty editor can still ask for confirmation.
      openThreadRoute(command.threadId);
      host.openMain();
    } else if (command.kind === "ack" || command.kind === "read-all") {
      if (pending.current) return;
      const request = new AbortController();
      pending.current = request;
      setAckState("busy");
      void acknowledge(store, markers, command, request.signal).then(success => {
        if (request.signal.aborted) return;
        pending.current = null;
        setAckState(success ? "idle" : "error");
      });
    } else {
      // The voice store reports failures. A stale action must never steal focus.
      void execute(command).catch(() => undefined);
    }
  });

  useLayoutEffect(() => {
    const unsubscribe = host.onCommand(handle);
    return () => {
      unsubscribe();
      previous.current = undefined;
      host.publish(null);
    };
  }, [host, store]);

  useLayoutEffect(() => {
    // Normalized inventory can change much more often than the small published projection.
    const key = JSON.stringify(data);
    if (previous.current !== key) {
      previous.current = key;
      host.publish(data);
    }
  }, [host, activity, scope, voice]);
  return null;
}
