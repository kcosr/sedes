import { useMemo, useState } from "react";
import type { NormalizedApplicationThreadSummary } from "../../shared/protocol/application.js";
import { useDefaultThread, useMissingThreadSummary } from "../app/default-thread.js";
import { loadedDescendantThreads } from "../automation/loaded-threads.js";
import type { ApplicationClientStore } from "../stores/ApplicationClientStore.js";

interface VoiceDestinationContext {
  readonly applicationStore?: ApplicationClientStore;
  readonly authoritative?: boolean;
  readonly viewedId: string | null;
  readonly nextId?: string | null;
}

/** Keep the card and picker on the same live destinations, including threads outside the bounded snapshot. */
export function useVoiceDestinationThreads(
  inventory: readonly NormalizedApplicationThreadSummary[],
  { applicationStore, authoritative = false, viewedId, nextId }: VoiceDestinationContext,
): readonly NormalizedApplicationThreadSummary[] {
  const savedId = useDefaultThread()?.threadId;
  const application = applicationStore?.getSnapshot();
  const descendants = useMemo(() => application ? loadedDescendantThreads(application) : [], [application]);
  const missing = (id: string | null | undefined) =>
    applicationStore && id && id !== savedId && !inventory.some(thread => thread.id === id) ? id : null;
  const next = missing(nextId);
  const viewed = missing(viewedId);
  const preferred = next ?? viewed;
  const additional = viewed !== preferred ? viewed : null;
  // A lookup owns its live subscription and last confirmed summary. Leave each
  // surviving ID on the same hook, even if its viewed/explicit role changes.
  const [prior, setPrior] = useState<readonly [string | null, string | null]>([preferred, additional]);
  const swap = (preferred !== null && preferred === prior[1]) || (additional !== null && additional === prior[0]);
  const firstId = swap ? additional : preferred;
  const otherId = swap ? preferred : additional;
  if (firstId !== prior[0] || otherId !== prior[1]) setPrior([firstId, otherId]);
  const first = useMissingThreadSummary(applicationStore, firstId, authoritative, descendants.find(thread => thread.id === firstId));
  const other = useMissingThreadSummary(applicationStore, otherId, authoritative, descendants.find(thread => thread.id === otherId));
  if (!descendants.length && !first.thread && !other.thread) return inventory;
  // The scoped default, viewed and explicit resolvers own these rows. A stale
  // descendant page must not reintroduce a thread that their latest read denied.
  const recent = descendants.filter(thread => thread.id !== savedId && thread.id !== firstId && thread.id !== otherId);
  return [...inventory, ...recent, ...(first.thread ? [first.thread] : []), ...(other.thread ? [other.thread] : [])];
}
