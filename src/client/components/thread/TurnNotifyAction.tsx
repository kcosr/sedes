import { Check, Send, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ThreadClientStore } from "../../stores/ThreadClientStore.js";

type Feedback = { kind: "idle" | "pending" } | { kind: "sent" | "failed"; message: string };

export function TurnNotifyAction({ store, turnId, recipientId, recipientTitle, disabled }: {
  store: ThreadClientStore; turnId: string; recipientId: string; recipientTitle: string; disabled: boolean;
}) {
  const pending = useRef(false);
  const [state, setState] = useState<Feedback>({ kind: "idle" });
  useEffect(() => {
    if (state.kind !== "sent") return;
    const timer = window.setTimeout(() => setState({ kind: "idle" }), 1800);
    return () => window.clearTimeout(timer);
  }, [state]);
  const send = async () => {
    if (pending.current) return;
    pending.current = true;
    setState({ kind: "pending" });
    try {
      const result = await store.notifyTurn(turnId, recipientId, crypto.randomUUID());
      setState({ kind: "sent", message: result.deliveryMode === "queue" ? "Notification queued" : "Notification admitted" });
    } catch (error) {
      setState({ kind: "failed", message: error instanceof Error ? error.message : "Could not notify the recipient." });
    } finally { pending.current = false; }
  };
  const label = `Notify ${recipientTitle}`;
  const busy = state.kind === "pending";
  const Icon = state.kind === "sent" ? Check : state.kind === "failed" ? X : Send;
  return <>
    <button type="button" className="turn-fork-action" disabled={disabled || busy}
      aria-busy={busy || undefined} aria-label={label} title={state.kind === "failed" ? state.message : label} onClick={() => void send()}>
      <Icon size={16} aria-hidden="true" />
    </button>
    <span className="sr-only" role="status">{state.kind === "sent" ? state.message : ""}</span>
    {state.kind === "failed" && <span className="sr-only" role="alert">{state.message}</span>}
  </>;
}
