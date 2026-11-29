import { navigate, threadPath, threadTurnPath } from "../app/router.js";

const THREAD_PANEL_OPEN_REQUEST_EVENT = "sedes-thread-panel-open-request";

export interface ThreadPanelOpenRequest {
  readonly threadId: string;
}

/** Shows the thread's Chat wherever its panel lives. */
export function requestThreadChatPanel(threadId: string): void {
  window.dispatchEvent(
    new CustomEvent<ThreadPanelOpenRequest>(THREAD_PANEL_OPEN_REQUEST_EVENT, {
      detail: { threadId },
    }),
  );
}

/** Activate the destination's Chat before the new route renders. */
export function openThreadRoute(threadId: string, turnId?: string, onCommit?: () => void): void {
  requestThreadChatPanel(threadId);
  navigate(turnId ? threadTurnPath(threadId, turnId) : threadPath(threadId), { onCommit });
}

export function installThreadPanelOpenRequestListener(
  target: Pick<Window, "addEventListener" | "removeEventListener">,
  onRequest: (request: ThreadPanelOpenRequest) => void,
): () => void {
  const listener = (event: Event) => {
    const request = (event as CustomEvent<ThreadPanelOpenRequest>).detail;
    if (!request?.threadId) return;
    onRequest(request);
  };
  target.addEventListener(THREAD_PANEL_OPEN_REQUEST_EVENT, listener);
  return () =>
    target.removeEventListener(THREAD_PANEL_OPEN_REQUEST_EVENT, listener);
}
