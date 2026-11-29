import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { ThreadClientStore } from "../../stores/ThreadClientStore.js";

const noTurns: ReadonlySet<string> = new Set();

/** A live summary may arrive in the same stream batch as its turn settles. */
export function useVisibleTurns(store: ThreadClientStore, viewport: RefObject<HTMLElement | null>,
  turnIds: readonly string[], open: boolean): ReadonlySet<string> {
  const [visible, setVisible] = useState(noTurns);
  const syncRows = useRef<() => void>(undefined);
  const observing = open && turnIds.length > 0;
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element || !observing) {
      setVisible(noTurns);
      return;
    }
    const releases = new Map<string, () => void>();
    let disposed = false;
    let rows = new Set<HTMLElement>();

    function update(node: HTMLElement, entering: boolean): boolean {
      const id = node.dataset.turnId!;
      if (entering === releases.has(id)) return false;
      if (entering) releases.set(id, store.summaries.retainVisible(id));
      else {
        releases.get(id)!();
        releases.delete(id);
      }
      return true;
    }
    function measure() {
      const bounds = element!.getBoundingClientRect();
      let changed = false;
      for (const node of rows) {
        const row = node.getBoundingClientRect();
        if (update(node, row.bottom > bounds.top && row.top < bounds.bottom)) changed = true;
      }
      if (changed) setVisible(new Set(releases.keys()));
    }
    const observer = typeof IntersectionObserver === "undefined" ? undefined : new IntersectionObserver(entries => {
      if (disposed) return;
      let changed = false;
      for (const entry of entries) {
        const node = entry.target as HTMLElement;
        if (rows.has(node) && update(node, entry.isIntersecting)) changed = true;
      }
      if (changed) setVisible(new Set(releases.keys()));
    }, { root: element });
    if (!observer) {
      element.addEventListener("scroll", measure);
      window.addEventListener("resize", measure);
    }

    syncRows.current = () => {
      const previous = rows;
      rows = new Set(element.querySelectorAll<HTMLElement>("[data-turn-id]"));
      let removed = false;
      for (const node of previous) {
        if (rows.has(node)) continue;
        observer?.unobserve(node);
        if (update(node, false)) removed = true;
      }
      if (removed) setVisible(new Set(releases.keys()));
      if (observer) {
        for (const node of rows) if (!previous.has(node)) observer.observe(node);
      } else measure();
    };
    setVisible(noTurns);
    return () => {
      disposed = true;
      syncRows.current = undefined;
      observer?.disconnect();
      element.removeEventListener("scroll", measure);
      window.removeEventListener("resize", measure);
      for (const release of releases.values()) release();
    };
  }, [store, viewport, observing]);
  useLayoutEffect(() => { syncRows.current?.(); }, [store, viewport, observing, turnIds]);
  return visible;
}
