import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { ThreadClientStore } from "../../stores/ThreadClientStore.js";
import type { TurnSummaryDescriptor } from "../../../shared/protocol/turn-summaries.js";

type SummaryText = { text: string; revision: number };
type ReplyPresentation = {
  store: ThreadClientStore;
  summary: TurnSummaryDescriptor | undefined;
  keepFull: boolean;
  animate: boolean;
};

const fadeTargets = ':scope > [data-item-kind="assistant_message"]:not([data-question-disclosure]), .turn-summary-copy, .turn-summary-toggle';

function fade(section: HTMLElement | null, outgoing: boolean): Animation[] {
  if (!section || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return [];
  return [...section.querySelectorAll<HTMLElement>(fadeTargets)]
    .filter(node => typeof node.animate === "function")
    .map(node => node.animate(outgoing ? [{ opacity: 1 }, { opacity: 0 }] : [{ opacity: 0 }, { opacity: 1 }],
      { duration: outgoing ? 85 : 100, easing: "ease-out", fill: outgoing ? "both" : "none" }));
}

/** The footer captures the same exact revision that is displayed. */
export function useTurnReplyView(store: ThreadClientStore, turnId: string, descriptor: TurnSummaryDescriptor | undefined,
  live: boolean, visible: boolean, open: boolean, preferSummary: boolean, section: RefObject<HTMLElement | null>,
  streaming: boolean, ready: boolean, settingsPending: boolean, unavailable: boolean, canAnchorReplyFooter: () => boolean) {
  const [choice, setChoice] = useState<"full" | "summary">();
  const [shown, setShown] = useState<SummaryText>();
  const [loadingError, setLoadingError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const presenting = open && !streaming;
  const [presentation, setPresentation] = useState<ReplyPresentation | undefined>(() =>
    presenting && ready && !settingsPending ? { store, summary: descriptor, keepFull: false, animate: false } : undefined);
  const summary = presentation?.summary;
  const shouldShow = Boolean(summary?.available && (choice === "summary" || (!choice && preferSummary && !presentation?.keepFull)));
  const opening = useRef<"initial" | "awaiting_confirmation" | "presented">("initial");
  const cached = ready && summary?.available ? store.summaries.getBody(turnId, summary.revision) : undefined;
  if (presentation && (!presenting || presentation.store !== store)) {
    setPresentation(undefined);
    setChoice(undefined);
    setShown(undefined);
    setLoadingError(undefined);
  } else if (presenting && ready && !settingsPending &&
    (!presentation || presentation.summary?.revision !== descriptor?.revision)) {
    // A manual replacement preserves the selected view even when its previous
    // summary was waiting for a body or for the row to enter the viewport.
    setPresentation({ store, summary: descriptor,
      keepFull: Boolean(presentation && preferSummary && descriptor?.origin === "manual" && !shouldShow),
      animate: Boolean(presentation && visible && live && descriptor?.origin === "automatic"),
    });
    if (!descriptor?.available && choice === "summary") setChoice(undefined);
    setLoadingError(undefined);
  } else if (presentation?.keepFull && !preferSummary) {
    // A later switch back to the Summary default should apply to this row.
    setPresentation({ ...presentation, keepFull: false });
  } else if (presenting && opening.current !== "presented" && !settingsPending && shouldShow && summary &&
    cached !== undefined && shown?.revision !== summary.revision) {
    // Commit a confirmed cache hit together with the row and footer, before effects.
    setShown({ revision: summary.revision, text: cached });
  }
  // A ready replacement can crossfade directly from the old row. An absent
  // replacement releases obsolete text while the new revision is requested.
  const displayed = summary?.available && (!ready || shown?.revision === summary.revision ||
    (shouldShow && cached !== undefined)) ? shown : undefined;
  const manualToggle = useRef(false);
  // Once a known summary is reserved, intermediate replay revisions cannot flash Full.
  const reserveBeforeHandshake = !unavailable && (settingsPending || preferSummary) &&
    (descriptor?.available || opening.current === "awaiting_confirmation");
  const hydrating = opening.current !== "presented" && presenting && !loadingError && !displayed &&
    (ready ? Boolean(descriptor?.available && (settingsPending || shouldShow)) : Boolean(reserveBeforeHandshake));
  const summarySelected = Boolean(displayed || (hydrating && shouldShow));
  useLayoutEffect(() => {
    if (!presenting) opening.current = "initial";
    else if (!ready && hydrating) opening.current = "awaiting_confirmation";
    else if (!hydrating) opening.current = "presented";
  }, [presenting, ready, hydrating]);
  useLayoutEffect(() => {
    if (displayed) return store.summaries.retainBody(turnId, displayed.revision, displayed.text);
  }, [store, turnId, displayed]);
  const anchor = useRef<{ el: HTMLElement; top: number; viewport: HTMLElement; scrollTop: number } | undefined>(undefined);
  const restoreFocus = useRef(false);
  const outgoing = useRef<Animation[]>([]);
  const handledTransition = useRef<ReplyPresentation>(undefined);
  const active = useRef(shown);
  active.current = shown;
  useEffect(() => {
    if (!presenting) {
      manualToggle.current = false;
      return;
    }
    if (!ready) return;
    const controller = new AbortController();
    const el = section.current;
    let animations: Animation[] = [];
    async function switchTo(next?: SummaryText) {
      const animateUpdate = presentation?.animate && handledTransition.current !== presentation;
      if (visible && opening.current === "presented" && (manualToggle.current || animateUpdate)) {
        animations = fade(el, true);
        await Promise.allSettled(animations.map(animation => animation.finished));
      }
      if (controller.signal.aborted) return;
      const focused = el?.ownerDocument.activeElement;
      restoreFocus.current = Boolean(focused && el?.contains(focused) &&
        focused.closest('[data-item-kind="assistant_message"], .turn-summary-copy'));
      anchor.current = undefined;
      if (canAnchorReplyFooter()) {
        const footer = el?.querySelector<HTMLElement>(".turn-fork-footer");
        const viewport = el?.closest<HTMLElement>(".message-viewport");
        if (footer && viewport) {
          const top = footer.getBoundingClientRect().top;
          const bounds = viewport.getBoundingClientRect();
          if (top >= bounds.top && top <= bounds.bottom)
            anchor.current = { el: footer, viewport, top, scrollTop: viewport.scrollTop };
        }
      }
      // Hold the old nodes at zero opacity until the React commit changes the footer and body together.
      outgoing.current = animations;
      handledTransition.current = presentation;
      setShown(next);
    }
    if (!summary?.available) {
      setShown(undefined); setLoadingError(undefined);
    } else if (!shouldShow) {
      setLoadingError(undefined);
      if (active.current) void switchTo();
      else handledTransition.current = presentation;
    } else if (active.current?.revision !== summary.revision) {
      if (cached !== undefined && (visible || active.current)) {
        void switchTo({ text: cached, revision: summary.revision });
      } else {
        if (active.current) setShown(undefined);
        if (!visible) return;
        setLoadingError(undefined);
        void store.summaries.readBody(turnId, summary.revision, controller.signal).then(text => {
          if (!controller.signal.aborted) return switchTo({ text, revision: summary.revision });
        }).catch(error => {
          if (controller.signal.aborted || (error instanceof DOMException && error.name === "AbortError")) return;
          setLoadingError(error instanceof Error ? error.message : "Could not load summary.");
        });
      }
    }
    return () => { controller.abort(); for (const animation of animations) animation.cancel(); };
  }, [store, turnId, presenting, ready, presentation, summary, shouldShow, cached, visible, section, attempt, canAnchorReplyFooter]);
  const previousShown = useRef(shown);
  useLayoutEffect(() => {
    if (shown === previousShown.current) return;
    previousShown.current = shown;
    manualToggle.current = false;
    if (restoreFocus.current && section.current?.ownerDocument.activeElement === section.current?.ownerDocument.body)
      section.current?.querySelector<HTMLElement>(".turn-summary-toggle")?.focus({ preventScroll: true });
    restoreFocus.current = false;
    const saved = anchor.current;
    anchor.current = undefined;
    if (saved && canAnchorReplyFooter() && saved.viewport.scrollTop === saved.scrollTop)
      saved.viewport.scrollTop += saved.el.getBoundingClientRect().top - saved.top;
    if (!outgoing.current.length) return;
    for (const animation of outgoing.current) animation.cancel();
    outgoing.current = [];
    const incoming = fade(section.current, false);
    return () => { for (const animation of incoming) animation.cancel(); };
  }, [shown, section, canAnchorReplyFooter]);
  return {
    shown: displayed, available: Boolean(summary?.available), hydrating, summarySelected, error: loadingError,
    toggle: () => {
      if (!ready) return;
      manualToggle.current = true;
      if (loadingError && !displayed) setAttempt(value => value + 1);
      setChoice(summarySelected ? "full" : "summary");
    },
  };
}
