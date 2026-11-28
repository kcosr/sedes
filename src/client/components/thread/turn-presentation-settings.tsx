import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { NormalizedApplicationSnapshot, NormalizedApplicationThreadSummary } from "../../../shared/protocol/application.js";
import type { NotificationSettings } from "../../../shared/protocol/notification.js";
import { useNotificationSettings, type NotificationSettingsStore } from "../../stores/NotificationSettingsStore.js";

type PresentationSettings = {
  readonly pending: boolean;
  readonly defaultReplyView: NotificationSettings["defaultReplyView"];
  readonly recipientThreadId: string | null;
  readonly recipient?: NormalizedApplicationThreadSummary;
};
const Context = createContext<PresentationSettings | null>(null);
export const useTurnPresentationSettings = () => useContext(Context);

export function TurnPresentationSettingsProvider({ store, snapshot, children }: {
  store: NotificationSettingsStore; snapshot?: NormalizedApplicationSnapshot; children: ReactNode;
}) {
  const { settings, error } = useNotificationSettings(store);
  const pending = !settings && !error;
  const recipientThreadId = settings?.recipientThreadId ?? null;
  const inventoryThread = snapshot?.threads.find(thread => thread.id === recipientThreadId);
  const [resolved, setResolved] = useState<{ store: NotificationSettingsStore; thread: NormalizedApplicationThreadSummary }>();
  useEffect(() => {
    if (!recipientThreadId || inventoryThread) return;
    const controller = new AbortController();
    void store.api.readThreadSummary(recipientThreadId, controller.signal)
      .then(thread => { if (!controller.signal.aborted) setResolved({ store, thread }); })
      .catch(() => { if (!controller.signal.aborted) setResolved(undefined); });
    return () => controller.abort();
  }, [store, recipientThreadId, inventoryThread]);
  const recipient = inventoryThread ?? (resolved?.store === store && resolved.thread.id === recipientThreadId ? resolved.thread : undefined);
  const defaultReplyView = settings?.defaultReplyView ?? "full";
  const value = useMemo(() => ({ pending, defaultReplyView, recipientThreadId, recipient }),
    [pending, defaultReplyView, recipientThreadId, recipient]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
