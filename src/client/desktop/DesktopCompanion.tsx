import { useEffectEvent, useLayoutEffect, useMemo, useRef } from "react";
import type { DesktopCommand, DesktopData, DesktopHostBridge } from "../../../electron/desktop-contract.js";
import { allowedCommand } from "../../../electron/desktop-policy.js";
import { useRoute } from "../app/router.js";
import type { ApplicationClientState, ApplicationClientStore } from "../stores/ApplicationClientStore.js";
import { openThreadRoute } from "../workspace-panels/thread-panel-navigation.js";
import { useDesktopActivity } from "./activity.js";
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

// Mounted inside the authenticated connection. Switching profiles or signing out
// disposes it, even when the next server uses the same thread IDs.
function Publisher({ store, state, host }: Props & { host: DesktopHostBridge }) {
  const route = useRoute();
  const connected = isConnected(state);
  const scope = useMemo(() => crypto.randomUUID(), [store, connected]);
  const { activity, threads } = useDesktopActivity(store, state, connected);
  const { voice, execute } = useDesktopVoice(threads, route.name === "thread" ? route.threadId : null, connected);
  const previous = useRef<string | undefined>(undefined);

  const data: DesktopData = { scope, activity, voice };
  const handle = useEffectEvent((epoch: string, command: DesktopCommand) => {
    if (!allowedCommand(data, epoch, command) || isConnected(store.getSnapshot()) !== connected) return;
    if (command.kind === "open") {
      // Route before restoring focus. A dirty editor can still ask for confirmation.
      openThreadRoute(command.threadId);
      host.openMain();
    } else {
      const key = previous.current;
      void execute(command).catch(() => {
        // Report voice errors in the main app. Never forward raw exceptions.
        if (key && previous.current === key) host.openMain();
      });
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
