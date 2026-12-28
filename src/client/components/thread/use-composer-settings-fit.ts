import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { SettingDescriptor } from "../../../shared/index.js";

const layouts = ["full", "model-reasoning", "bars", "model", "actions"] as const;
type OptionsLayout = "inline" | "compact" | "compact-revealed";

function holdsPicker(trigger: HTMLButtonElement | null, incomingFocus: EventTarget | null): boolean {
  return Boolean(trigger && (
    trigger === document.activeElement ||
    trigger === incomingFocus ||
    trigger.getAttribute("aria-expanded") === "true" ||
    trigger.dataset.state === "open"
  ));
}

/** Fit the composer controls and give Model and Reasoning room in compact mode. */
export function useComposerSettingsFit() {
  const [footer, setFooter] = useState<HTMLDivElement | null>(null);
  const [optionsLayout, setOptionsLayout] = useState<OptionsLayout>("compact");
  const focusAfterLayout = useRef<{ element: HTMLElement; inline: boolean; fromDisclosure: boolean } | null>(null);
  const openPickers = useRef(new Set<SettingDescriptor["id"]>());
  const measureRef = useRef<(() => void) | undefined>(undefined);
  const onPickerOpenChange = useCallback((id: SettingDescriptor["id"], open: boolean) => {
    if (open) openPickers.current.add(id);
    else openPickers.current.delete(id);
    measureRef.current?.();
  }, []);

  useLayoutEffect(() => {
    if (!footer) return;
    const tools = footer.querySelector<HTMLElement>(".composer-tools");
    const actions = footer.querySelector<HTMLElement>(".send-group");
    const optionActions = footer.querySelector<HTMLElement>(".composer-options-actions");
    const optionSettings = footer.querySelector<HTMLElement>(".composer-options-settings");
    if (!tools || !actions || !optionActions || !optionSettings) return;
    let disposed = false;
    let incomingFocus: EventTarget | null = null;
    let pressedPointer: number | undefined;
    let pointerReleased = false;
    let interactionFrame: number | undefined;

    const measure = () => {
      if (disposed || pressedPointer !== undefined) return;
      const { width, height } = footer.getBoundingClientRect();
      if (width === 0) return;
      const focused = document.activeElement;
      const reasoning = tools.querySelector<HTMLButtonElement>('[data-setting-id="thinking_level"] > button');
      const model = tools.querySelector<HTMLButtonElement>('[data-setting-id="model"] > button');
      const toolAccess = tools.querySelector<HTMLButtonElement>('[data-setting-id="tool_access"] > button');
      const keepReasoning = openPickers.current.has("thinking_level") || holdsPicker(reasoning, incomingFocus);
      const keepModel = openPickers.current.has("model") || holdsPicker(model, incomingFocus);
      const keepToolAccess = openPickers.current.has("tool_access") || holdsPicker(toolAccess, incomingFocus);
      const smallestLayout = keepToolAccess ? "full" : keepReasoning ? "bars" : keepModel ? "model" : "actions";
      const keepOptions = [optionActions, optionSettings].some(group =>
        group.contains(document.activeElement) ||
        (incomingFocus instanceof Node && group.contains(incomingFocus)) ||
        group.querySelector('[aria-expanded="true"], [data-state="open"]') !== null,
      );

      // Measure in one row without shortening the footer. A transiently
      // taller transcript can clamp its scroll position even before paint.
      const previousBlockSize = footer.style.blockSize;
      const previousOptionsLayout = footer.dataset.optionsLayout ?? "compact";
      footer.style.blockSize = `${height}px`;
      footer.setAttribute("data-settings-measuring", "");
      try {
        footer.dataset.settingsLayout = "full";
        footer.dataset.optionsLayout = "inline";
        const inline = footer.scrollWidth <= footer.clientWidth + 1;
        focusAfterLayout.current = null;
        if (inline !== (previousOptionsLayout === "inline") && focused instanceof HTMLElement) {
          const fromDisclosure = inline && focused.getAttribute("aria-controls")?.split(" ").includes(optionActions.id) === true;
          if (fromDisclosure || footer.contains(focused)) {
            focusAfterLayout.current = { element: focused, inline, fromDisclosure };
          }
        }
        setOptionsLayout(current => {
          if (inline) return "inline";
          // Keep options revealed after a resize so a closing overlay can
          // restore focus even after its trigger reports that it is closed.
          if (current === "compact-revealed" || (current === "inline" && keepOptions)) {
            return "compact-revealed";
          }
          return "compact";
        });
        if (inline) {
          footer.removeAttribute("data-settings-overflow");
          return;
        }

        footer.dataset.optionsLayout = "compact";
        let fits = false;
        for (const layout of layouts) {
          // Skip this tier if Tool access did not take space in the full row.
          if (layout === "model-reasoning" && !toolAccess?.offsetWidth) continue;
          footer.dataset.settingsLayout = layout;
          fits = tools.scrollWidth <= tools.clientWidth + 1 && footer.scrollWidth <= footer.clientWidth + 1;
          if (fits || layout === smallestLayout) break;
        }
        footer.toggleAttribute("data-settings-overflow", !fits);
      } finally {
        footer.dataset.optionsLayout = previousOptionsLayout;
        footer.removeAttribute("data-settings-measuring");
        footer.style.blockSize = previousBlockSize;
      }
    };

    // Skip keyboard height changes. Viewport width can still cross a CSS
    // breakpoint while the footer is capped at its maximum width.
    let viewportWidth = window.innerWidth;
    const onWindowResize = () => {
      const width = window.innerWidth;
      if (width === viewportWidth) return;
      viewportWidth = width;
      measure();
    };
    const resize = new ResizeObserver(measure);
    resize.observe(footer);
    resize.observe(tools);
    resize.observe(actions);
    const mutations = new MutationObserver(measure);
    mutations.observe(footer, {
      subtree: true,
      childList: true,
      characterData: true,
      attributeFilter: ["class", "hidden", "data-options-expanded", "data-reserve-send", "data-state", "aria-expanded"],
    });
    const refitAfterInteraction = () => {
      if (interactionFrame !== undefined) return;
      interactionFrame = requestAnimationFrame(() => {
        interactionFrame = undefined;
        incomingFocus = null;
        if (pointerReleased) {
          pressedPointer = undefined;
          pointerReleased = false;
        }
        measure();
      });
    };
    const refitAfterFocus = (event: FocusEvent) => {
      // The active element can still be body during focusout.
      incomingFocus = event.relatedTarget;
      refitAfterInteraction();
    };
    const holdDuringPress = (event: PointerEvent) => {
      if (event.button !== 0 || !event.isPrimary || !(event.target instanceof Element)) return;
      if (!event.target.closest(".thread-setting-pill > button, .composer-options-actions button, .composer-options-settings button")) return;
      // Some browsers blur the old control without focusing a clicked button.
      // Keep the layout in place until that button can receive the click.
      pressedPointer = event.pointerId;
      pointerReleased = false;
    };
    const releasePress = () => {
      if (pressedPointer === undefined) return;
      pointerReleased = true;
      refitAfterInteraction();
    };
    const releasePointer = (event: PointerEvent) => {
      if (event.pointerId === pressedPointer) releasePress();
    };
    footer.addEventListener("focusout", refitAfterFocus);
    footer.addEventListener("pointerdown", holdDuringPress, true);
    window.addEventListener("pointerup", releasePointer, true);
    window.addEventListener("pointercancel", releasePointer, true);
    window.addEventListener("blur", releasePress);
    window.addEventListener("resize", onWindowResize);
    void document.fonts?.ready.then(measure);
    document.fonts?.addEventListener("loadingdone", measure);
    measureRef.current = measure;
    measure();
    return () => {
      disposed = true;
      measureRef.current = undefined;
      focusAfterLayout.current = null;
      resize.disconnect();
      mutations.disconnect();
      if (interactionFrame !== undefined) cancelAnimationFrame(interactionFrame);
      footer.removeEventListener("focusout", refitAfterFocus);
      footer.removeEventListener("pointerdown", holdDuringPress, true);
      window.removeEventListener("pointerup", releasePointer, true);
      window.removeEventListener("pointercancel", releasePointer, true);
      window.removeEventListener("blur", releasePress);
      window.removeEventListener("resize", onWindowResize);
      document.fonts?.removeEventListener("loadingdone", measure);
      footer.removeAttribute("data-settings-measuring");
      footer.removeAttribute("data-settings-layout");
      footer.removeAttribute("data-settings-overflow");
    };
  }, [footer]);

  useLayoutEffect(() => {
    const handoff = focusAfterLayout.current;
    if (!footer || !handoff || handoff.inline !== (optionsLayout === "inline")) return;
    focusAfterLayout.current = null;
    const focused = document.activeElement;
    if (focused !== document.body && focused !== handoff.element) return;

    // Wait for React to move the controls and for CSS to reveal them before
    // handing off from the disclosure or restoring a moved button's focus.
    if (focused === handoff.element && !handoff.fromDisclosure) return;
    const preferred = handoff.fromDisclosure
      ? footer.querySelector<HTMLElement>(".skill-button")
      : handoff.element;
    if (preferred && footer.contains(preferred) && !preferred.matches(":disabled") && preferred.getClientRects().length > 0) {
      preferred.focus({ preventScroll: true });
      return;
    }
    const next = Array.from(footer.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"))
      .find(button => button.getClientRects().length > 0) ??
      footer.closest(".composer")?.querySelector<HTMLElement>(".composer-editor");
    next?.focus({ preventScroll: true });
  }, [footer, optionsLayout]);

  return {
    footerRef: setFooter,
    optionsLayout,
    dismissRevealedOptions: () => setOptionsLayout(current => current === "compact-revealed" ? "compact" : current),
    onPickerOpenChange,
  };
}
