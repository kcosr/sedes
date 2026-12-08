import { isAvailableThreadDestination } from "../app/thread-destination.js";
import type { NormalizedApplicationThreadSummary } from "../../shared/protocol/application.js";
import type { ThreadReferenceLocation } from "../app/thread-picker-locations.js";
import { createThreadSearchMatcher, normalizeThreadSearchQuery, type SearchCatalog } from "../lineage/sidebar-search.js";

interface VoiceDestinationQuery {
  readonly search: string;
  readonly viewedThreadId: string | null;
  readonly defaultThreadId: string | null;
  readonly catalog?: SearchCatalog;
  readonly locations?: ReadonlyMap<string, ThreadReferenceLocation>;
}

interface VoiceDestinationChoice {
  readonly thread: NormalizedApplicationThreadSummary;
  readonly isDefault: boolean;
  readonly isViewed: boolean;
}

/** List priority controls presentation only, independently of native recording target precedence. */
export function voiceDestinationChoices(
  threads: readonly NormalizedApplicationThreadSummary[],
  { search, defaultThreadId, viewedThreadId, catalog, locations }: VoiceDestinationQuery,
): VoiceDestinationChoice[] {
  const query = normalizeThreadSearchQuery(search);
  const matchesInventory = createThreadSearchMatcher(query, catalog);
  const matching = threads.filter(thread => {
    if (!isAvailableThreadDestination(thread)) return false;
    if (matchesInventory(thread)) return true;
    const location = locations?.get(thread.workspaceId);
    return [thread.title.text.trim() ? undefined : "Untitled thread", thread.backend.brand, location?.project, location?.environment]
      .some(value => value?.toLocaleLowerCase().includes(query));
  });
  return matching.map(thread => ({
    thread, isDefault: thread.id === defaultThreadId, isViewed: thread.id === viewedThreadId,
  })).sort((a, b) =>
    Number(b.isDefault) - Number(a.isDefault) || Number(b.isViewed) - Number(a.isViewed) ||
    Date.parse(b.thread.lastActivityAt) - Date.parse(a.thread.lastActivityAt) || a.thread.id.localeCompare(b.thread.id));
}
