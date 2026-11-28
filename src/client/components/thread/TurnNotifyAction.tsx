import { Send } from "lucide-react";
import { useRef, useState } from "react";
import type { ThreadClientStore } from "../../stores/ThreadClientStore.js";

export function TurnNotifyAction({ store, turnId, recipientId, recipientTitle, disabled }: {
  store: ThreadClientStore; turnId: string; recipientId: string; recipientTitle: string; disabled: boolean;
}) {
  const pending = useRef(false);
  const [state, setState] = useState<{ busy?: boolean; message?: string; failed?: boolean }>({});
  const send = async () => {
    if (pending.current) return;
    pending.current = true;
    setState({ busy: true });
    try {
      const result = await store.notifyTurn(turnId, recipientId, crypto.randomUUID());
      setState({ message: result.deliveryMode === "queue" ? "Notification queued" : "Notification admitted" });
    } catch (error) {
      setState({ failed: true, message: error instanceof Error ? error.message : "Could not notify the recipient." });
    } finally { pending.current = false; }
  };
  const label = `Notify ${recipientTitle}`;
  return <>
    <button type="button" className="turn-fork-action" disabled={disabled || state.busy}
      aria-busy={state.busy || undefined} aria-label={label} title={label} onClick={() => void send()}>
      <Send size={16} aria-hidden="true" />
    </button>
    {state.message && <span className="turn-notify-feedback" role={state.failed ? "alert" : "status"}>{state.message}</span>}
  </>;
}
