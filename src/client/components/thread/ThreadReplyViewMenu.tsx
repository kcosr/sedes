import { useCallback, useEffect, useId, useState } from "react";
import { ChevronDown, MessageSquareText } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@client/components/ui/dropdown-menu";
import {
  initialThreadReplyViewPreference,
  type ThreadReplyViewPreference,
} from "../../../shared/protocol/conversation.js";
import { ApiError } from "../../api/ApiClient.js";
import type { ApplicationClientStore } from "../../stores/ApplicationClientStore.js";
import { dropdownMenuParts, type MenuParts } from "./menu-parts.js";
import { useTurnPresentationSettings } from "./turn-presentation-settings.js";

type ReplyView = ThreadReplyViewPreference["view"];

const labels = {
  default: "Use default",
  full: "Full",
  summary: "Summary",
} satisfies Record<ReplyView, string>;

interface ReplyViewProps {
  threadId: string;
  preference?: ThreadReplyViewPreference;
  store: Pick<ApplicationClientStore, "api">;
}

function useReplyViewPreference({
  threadId,
  preference = initialThreadReplyViewPreference,
  store,
}: ReplyViewProps, refreshOnMount = false) {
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

  async function save(view: ReplyView) {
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

  const retry = () => {
    setLoadError(undefined);
    setLoadAttempt(attempt => attempt + 1);
  };
  return { current, needsRead, loadError, pending, error, save, retry };
}

function ReplyViewChoices({ menu, view, pending, save }: {
  menu: MenuParts;
  view: ReplyView;
  pending: boolean;
  save: (view: ReplyView) => Promise<void>;
}) {
  const { ItemDescription, RadioGroup, RadioItem } = menu;
  const descriptionId = useId();
  const accountView = useTurnPresentationSettings()?.defaultReplyView;
  return <RadioGroup aria-label="Reply view" value={view}>
    {(["default", "full", "summary"] as const).map(option => <RadioItem key={option} value={option} aria-disabled={pending || undefined}
      aria-label={labels[option]} aria-describedby={option === "default" && accountView ? descriptionId : undefined}
      onSelect={event => {
        event.preventDefault();
        if (!pending) void save(option);
      }}>
      <span className="min-w-0 flex-1">
        {labels[option]}
        {option === "default" && accountView && <ItemDescription id={descriptionId}>{labels[accountView]}</ItemDescription>}
      </span>
    </RadioItem>)}
  </RadioGroup>;
}

export function ThreadReplyViewMenu({ menu, refreshOnMount, ...props }: ReplyViewProps & {
  menu: MenuParts;
  /** A separately paged sidebar row may be outside the live inventory. */
  refreshOnMount?: boolean;
}) {
  const { Sub, SubTrigger, SubContent, Item, ItemDescription, Empty } = menu;
  const descriptionId = useId();
  const { current, needsRead, loadError, pending, error, save, retry } = useReplyViewPreference(props, refreshOnMount);

  return <Sub>
    <SubTrigger aria-label="Reply view" aria-describedby={needsRead ? undefined : descriptionId} textValue="Reply view">
      <MessageSquareText aria-hidden="true" />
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
          retry();
        }}>Retry</Item>
      </> : <Empty loading>Loading reply view…</Empty> : <ReplyViewChoices menu={menu} view={current.view} pending={pending} save={save} />}
      {error && <Empty role="alert" className="text-destructive">{error}</Empty>}
    </SubContent>
  </Sub>;
}

export function ComposerReplyViewControl({ disabled = false, ...props }: ReplyViewProps & { disabled?: boolean }) {
  const descriptionId = useId();
  const { current, pending, error, save } = useReplyViewPreference(props);
  const label = current.view === "default" ? "Default" : labels[current.view];
  const { Empty } = dropdownMenuParts;

  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <button type="button" className="composer-reply-view" aria-label="Reply view" aria-describedby={descriptionId}
        title="Reply view" disabled={disabled}>
        <span id={descriptionId}>{label}</span>
        <ChevronDown size={12} aria-hidden="true" />
      </button>
    </DropdownMenuTrigger>
    <DropdownMenuContent aria-label="Reply view" side="top" align="end">
      <ReplyViewChoices menu={dropdownMenuParts} view={current.view} pending={pending || disabled} save={save} />
      {error && <Empty role="alert" className="text-destructive">{error}</Empty>}
    </DropdownMenuContent>
  </DropdownMenu>;
}
