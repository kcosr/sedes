import { useEffect, useState, type RefObject } from "react";
import type { TurnSummaryState } from "../../../shared/protocol/turn-summaries.js";
import type { ThreadClientStore } from "../../stores/ThreadClientStore.js";

export type PresentedTurnSummary = TurnSummaryState & { readonly keepFull: boolean; readonly live: boolean };

/** A first hydration honors the saved default. A manual publication while this turn is open preserves its current view. */
export function mergeSummary(current: PresentedTurnSummary | undefined, update: TurnSummaryState, live: boolean): PresentedTurnSummary {
  if (current && current.revision >= update.revision) return current;
  const newManual = update.available && update.origin === "manual" && (live || current !== undefined);
  return { ...update, live, keepFull: newManual && (!current?.available || current.keepFull) };
}

const noSummaries = new Map<string, PresentedTurnSummary>();
const noTurns = new Set<string>();
export function useVisibleTurnSummaries(store: ThreadClientStore, viewport: RefObject<HTMLElement | null>,
  endedTurnKey: string, open: boolean, connected: boolean) {
  const [loaded, setLoaded] = useState<{ store: ThreadClientStore; entries: Map<string, PresentedTurnSummary> }>();
  const [visible, setVisible] = useState<ReadonlySet<string>>(noTurns);
  useEffect(() => {
    if (!open) setLoaded(undefined);
  }, [open]);
  useEffect(() => {
    const element = viewport.current;
    if (!open || !element || !connected) { setVisible(noTurns); return; }
    const ended = new Set<string>(JSON.parse(endedTurnKey));
    const active = new Set<string>();
    const pending = new Set<string>();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    function accept(updates: TurnSummaryState[], live: boolean) {
      if (controller.signal.aborted) return;
      setLoaded(previous => {
        const old = previous?.store === store ? previous.entries : noSummaries;
        const entries = new Map(old);
        let changed = false;
        for (const update of updates) {
          // A live publication can share a batch with settlement, before the
          // viewport has registered the newly ended row.
          if (!live && !ended.has(update.turnId)) continue;
          const current = old.get(update.turnId);
          const next = mergeSummary(current, update, live);
          if (current !== next) { entries.set(update.turnId, next); changed = true; }
        }
        return changed ? { store, entries } : previous;
      });
    }
    function flush() {
      timer = undefined;
      const ids = [...pending].filter(id => active.has(id));
      pending.clear();
      for (let offset = 0; offset < ids.length; offset += 32) {
        const batch = ids.slice(offset, offset + 32);
        void store.getTurnSummaries(batch, controller.signal)
          .then(result => accept(result.summaries, false))
          // Release initial presentation on a read failure. A later viewport entry or snapshot retries.
          .catch(() => accept(batch.map(turnId => ({ turnId, available: false, revision: 0, origin: null })), false));
      }
    }
    function schedule(ids: Iterable<string>) {
      for (const id of ids) pending.add(id);
      if (pending.size && timer === undefined) timer = setTimeout(flush, 0);
    }
    const cancel = store.subscribeTurnSummaries(update => {
      if (update) accept([update], true);
      else schedule(active);
    });
    const nodes = [...element.querySelectorAll<HTMLElement>("[data-turn-id]")].filter(node => ended.has(node.dataset.turnId!));
    function updateVisible(id: string, entering: boolean) {
      if (entering && !active.has(id)) { active.add(id); schedule([id]); }
      else if (!entering) active.delete(id);
    }
    const observer = typeof IntersectionObserver === "undefined" ? undefined : new IntersectionObserver(entries => {
      if (controller.signal.aborted) return;
      for (const entry of entries) updateVisible((entry.target as HTMLElement).dataset.turnId!, entry.isIntersecting);
      setVisible(new Set(active));
    }, { root: element });
    const measure = () => {
      const bounds = element.getBoundingClientRect();
      for (const node of nodes) {
        const row = node.getBoundingClientRect();
        updateVisible(node.dataset.turnId!, row.bottom > bounds.top && row.top < bounds.bottom);
      }
      setVisible(new Set(active));
    };
    if (observer) nodes.forEach(node => observer.observe(node));
    else { measure(); element.addEventListener("scroll", measure); window.addEventListener("resize", measure); }
    return () => {
      controller.abort(); clearTimeout(timer); observer?.disconnect(); cancel();
      element.removeEventListener("scroll", measure); window.removeEventListener("resize", measure);
    };
  }, [store, viewport, endedTurnKey, open, connected]);
  return { summaries: loaded?.store === store && open ? loaded.entries : noSummaries, visible };
}
