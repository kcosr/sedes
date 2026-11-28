import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { ThreadClientStore } from "../../stores/ThreadClientStore.js";
import type { PresentedTurnSummary } from "./use-visible-turn-summaries.js";

type SummaryText = { text: string; revision: number };
const fadeTargets = ':scope > [data-item-kind="assistant_message"]:not([data-question-disclosure]), .turn-summary-copy, .turn-summary-toggle';

function fade(section: HTMLElement | null, outgoing: boolean): Animation[] {
  if (!section || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return [];
  return [...section.querySelectorAll<HTMLElement>(fadeTargets)]
    .filter(node => typeof node.animate === "function")
    .map(node => node.animate(outgoing ? [{ opacity: 1 }, { opacity: 0 }] : [{ opacity: 0 }, { opacity: 1 }],
      { duration: outgoing ? 85 : 100, easing: "ease-out", fill: outgoing ? "both" : "none" }));
}

/** The footer captures the same exact revision that is displayed. */
export function useTurnReplyView(store: ThreadClientStore, turnId: string, summary: PresentedTurnSummary | undefined,
  visible: boolean, open: boolean, preferSummary: boolean, section: RefObject<HTMLElement | null>,
  streaming: boolean, connected: boolean, settingsPending: boolean) {
  const [choice, setChoice] = useState<"full" | "summary">();
  const [shown, setShown] = useState<SummaryText>();
  const [loadingError, setLoadingError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const shouldShow = Boolean(summary?.available && (choice === "summary" || (!choice && preferSummary && !summary.keepFull)));
  const opening = useRef(true);
  const manualToggle = useRef(false);
  const hydrating = opening.current && open && connected && !streaming && !loadingError && !summary?.live &&
    (settingsPending || (preferSummary && (!summary || (shouldShow && !shown))));
  useLayoutEffect(() => {
    if (!open) opening.current = true;
    else if (streaming || (connected && !hydrating)) opening.current = false;
  }, [open, streaming, connected, hydrating]);
  const anchor = useRef<{ el: HTMLElement; top: number; viewport: HTMLElement; scrollTop: number } | undefined>(undefined);
  const restoreFocus = useRef(false);
  const outgoing = useRef<Animation[]>([]);
  const active = useRef(shown);
  active.current = shown;
  useEffect(() => {
    if (!open) {
      manualToggle.current = false;
      setChoice(undefined); setShown(undefined); setLoadingError(undefined);
      return;
    }
    const controller = new AbortController();
    const el = section.current;
    let animations: Animation[] = [];
    async function switchTo(next?: SummaryText) {
      if (visible && !opening.current && (manualToggle.current || (summary?.live && summary.origin === "automatic"))) {
        animations = fade(el, true);
        await Promise.allSettled(animations.map(animation => animation.finished));
      }
      if (controller.signal.aborted) return;
      const focused = el?.ownerDocument.activeElement;
      restoreFocus.current = Boolean(focused && el?.contains(focused) &&
        focused.closest('[data-item-kind="assistant_message"], .turn-summary-copy'));
      const footer = el?.querySelector<HTMLElement>(".turn-fork-footer");
      const viewport = el?.closest<HTMLElement>(".message-viewport");
      if (footer && viewport) {
        const top = footer.getBoundingClientRect().top;
        const bounds = viewport.getBoundingClientRect();
        if (top >= bounds.top && top <= bounds.bottom)
          anchor.current = { el: footer, viewport, top, scrollTop: viewport.scrollTop };
      }
      // Hold the old nodes at zero opacity until the React commit changes the footer and body together.
      outgoing.current = animations;
      setShown(next);
    }
    if (!summary?.available) {
      setShown(undefined); setLoadingError(undefined);
      setChoice(current => current === "summary" ? undefined : current);
    } else if (!shouldShow) {
      setLoadingError(undefined);
      if (active.current) void switchTo();
    } else if (visible && active.current?.revision !== summary.revision) {
      setLoadingError(undefined);
      void store.getTurnSummaryText(turnId, controller.signal).then(result => {
        if (controller.signal.aborted) return;
        if (result.turnId === turnId && result.available && result.revision === summary.revision && result.text !== null)
          return switchTo({ text: result.text, revision: result.revision });
        setLoadingError("The summary changed while loading.");
      }).catch(error => { if (!controller.signal.aborted) setLoadingError(error instanceof Error ? error.message : "Could not load summary."); });
    }
    return () => { controller.abort(); for (const animation of animations) animation.cancel(); };
  }, [store, turnId, open, summary, shouldShow, visible, section, attempt]);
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
    if (saved && saved.viewport.scrollTop === saved.scrollTop)
      saved.viewport.scrollTop += saved.el.getBoundingClientRect().top - saved.top;
    if (!outgoing.current.length) return;
    for (const animation of outgoing.current) animation.cancel();
    outgoing.current = [];
    const incoming = fade(section.current, false);
    return () => { for (const animation of incoming) animation.cancel(); };
  }, [shown, section]);
  const displayed = summary?.available ? shown : undefined;
  return {
    shown: displayed, hydrating, error: loadingError,
    toggle: () => {
      manualToggle.current = true;
      if (loadingError && !displayed) setAttempt(value => value + 1);
      setChoice(displayed ? "full" : "summary");
    },
  };
}
