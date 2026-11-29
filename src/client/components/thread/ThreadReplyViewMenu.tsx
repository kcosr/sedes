import { useCallback, useEffect, useId, useState } from "react";
import { AlignLeft } from "lucide-react";
import {
  initialThreadReplyViewPreference,
  type ThreadReplyViewPreference,
} from "../../../shared/protocol/conversation.js";
import { ApiError } from "../../api/ApiClient.js";
import type { ApplicationClientStore } from "../../stores/ApplicationClientStore.js";
import type { MenuParts } from "./menu-parts.js";
import { useTurnPresentationSettings } from "./turn-presentation-settings.js";

const labels = {
  default: "Use default",
  full: "Full",
  summary: "Summary when available",
} satisfies Record<ThreadReplyViewPreference["view"], string>;

export function ThreadReplyViewMenu({ menu, threadId, preference = initialThreadReplyViewPreference, store, refreshOnMount = false }: {
  menu: MenuParts;
  threadId: string;
  preference?: ThreadReplyViewPreference;
  store: Pick<ApplicationClientStore, "api">;
  /** A separately paged sidebar row may be outside the live inventory. */
  refreshOnMount?: boolean;
}) {
  const { Sub, SubTrigger, SubContent, Item, ItemDescription, RadioGroup, RadioItem, Empty } = menu;
  const descriptionId = useId();
  const accountView = useTurnPresentationSettings()?.defaultReplyView;
  const [saved, setSaved] = useState<ThreadReplyViewPreference>();
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadError, setLoadError] = useState<string>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const current = saved && saved.revision > preference.revision ? saved : preference;
  const needsRead = refreshOnMount && saved === undefined;
  const remember = useCallback((next: ThreadReplyViewPreference) => {
    setSaved(previous => previous && previous.revision > next.revision ? previous : next);
  }, []);

  useEffect(() => {
    if (!refreshOnMount) return;
    const controller = new AbortController();
    void store.api.readThreadSummary(threadId, controller.signal).then(thread => {
      if (!controller.signal.aborted) remember(thread.replyViewPreference ?? initialThreadReplyViewPreference);
    }).catch(() => {
      if (!controller.signal.aborted) setLoadError("Could not load reply view.");
    });
    return () => controller.abort();
  }, [loadAttempt, refreshOnMount, remember, store.api, threadId]);

  async function save(view: ThreadReplyViewPreference["view"]) {
    if (view === current.view || pending) return;
    setPending(true);
    setError(undefined);
    try {
      remember(await store.api.setThreadReplyViewPreference(threadId, { view, expectedRevision: current.revision }));
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) {
        const thread = await store.api.readThreadSummary(threadId).catch(() => undefined);
        if (thread) remember(thread.replyViewPreference ?? initialThreadReplyViewPreference);
      }
      setError(cause instanceof Error ? cause.message : "Could not save reply view.");
    } finally {
      setPending(false);
    }
  }

  return <Sub>
    <SubTrigger aria-label="Reply view" aria-describedby={needsRead ? undefined : descriptionId} textValue="Reply view">
      <AlignLeft aria-hidden="true" />
      <span className="min-w-0 flex-1">
        Reply view
        {!needsRead && <ItemDescription id={descriptionId}>{labels[current.view]}</ItemDescription>}
      </span>
    </SubTrigger>
    <SubContent>
      {needsRead ? loadError ? <>
        <Empty role="alert" className="text-destructive">{loadError}</Empty>
        <Item onSelect={event => {
          event.preventDefault();
          setLoadError(undefined);
          setLoadAttempt(attempt => attempt + 1);
        }}>Retry</Item>
      </> : <Empty loading>Loading reply view…</Empty> : <RadioGroup aria-label="Reply view" value={current.view}>
        {(["default", "full", "summary"] as const).map(view => <RadioItem key={view} value={view} aria-disabled={pending || undefined}
          onSelect={event => { event.preventDefault(); void save(view); }}>
          <span className="min-w-0 flex-1">
            {labels[view]}
            {view === "default" && accountView && <ItemDescription>Currently {labels[accountView]}</ItemDescription>}
          </span>
        </RadioItem>)}
      </RadioGroup>}
      {error && <Empty role="alert" className="text-destructive">{error}</Empty>}
    </SubContent>
  </Sub>;
}
