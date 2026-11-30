import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { SettingDescriptor } from "../../../shared/index.js";

const layouts = ["full", "model-reasoning", "bars", "model", "actions"] as const;

function holdsPicker(trigger: HTMLButtonElement | null, incomingFocus: EventTarget | null): boolean {
  return Boolean(trigger && (
    trigger === document.activeElement ||
    trigger === incomingFocus ||
    trigger.getAttribute("aria-expanded") === "true" ||
    trigger.dataset.state === "open"
  ));
}

/** Fit the model and reasoning controls around the current composer actions. */
export function useComposerSettingsFit() {
  const [footer, setFooter] = useState<HTMLDivElement | null>(null);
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
    if (!tools || !actions) return;
    let disposed = false;
    let incomingFocus: EventTarget | null = null;
    let pressedPointer: number | undefined;
    let pointerReleased = false;
    let interactionFrame: number | undefined;

    const measure = () => {
      if (disposed || pressedPointer !== undefined) return;
      const { width, height } = footer.getBoundingClientRect();
      if (width === 0) return;
      const reasoning = tools.querySelector<HTMLButtonElement>('[data-setting-id="thinking_level"] > button');
      const model = tools.querySelector<HTMLButtonElement>('[data-setting-id="model"] > button');
      const toolAccess = tools.querySelector<HTMLButtonElement>('[data-setting-id="tool_access"] > button');
      const keepReasoning = openPickers.current.has("thinking_level") || holdsPicker(reasoning, incomingFocus);
      const keepModel = openPickers.current.has("model") || holdsPicker(model, incomingFocus);
      const keepToolAccess = openPickers.current.has("tool_access") || holdsPicker(toolAccess, incomingFocus);
      const smallestLayout = keepToolAccess ? "full" : keepReasoning ? "bars" : keepModel ? "model" : "actions";

      // Measure in one row without shortening the footer. A transiently
      // taller transcript can clamp its scroll position even before paint.
      const previousBlockSize = footer.style.blockSize;
      footer.style.blockSize = `${height}px`;
      footer.setAttribute("data-settings-measuring", "");
      let fits = false;
      try {
        for (const layout of layouts) {
          // Skip this tier if Tool access did not take space in the full row.
          if (layout === "model-reasoning" && !toolAccess?.offsetWidth) continue;
          footer.dataset.settingsLayout = layout;
          fits = tools.scrollWidth <= tools.clientWidth + 1;
          if (fits || layout === smallestLayout) break;
        }
        footer.toggleAttribute("data-settings-overflow", !fits);
      } finally {
        footer.removeAttribute("data-settings-measuring");
        footer.style.blockSize = previousBlockSize;
      }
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
      attributeFilter: ["class", "hidden", "data-state", "aria-expanded"],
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
      if (!event.target.closest(".thread-setting-pill > button")) return;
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
    window.addEventListener("resize", measure);
    void document.fonts?.ready.then(measure);
    document.fonts?.addEventListener("loadingdone", measure);
    measureRef.current = measure;
    measure();
    return () => {
      disposed = true;
      measureRef.current = undefined;
      resize.disconnect();
      mutations.disconnect();
      if (interactionFrame !== undefined) cancelAnimationFrame(interactionFrame);
      footer.removeEventListener("focusout", refitAfterFocus);
      footer.removeEventListener("pointerdown", holdDuringPress, true);
      window.removeEventListener("pointerup", releasePointer, true);
      window.removeEventListener("pointercancel", releasePointer, true);
      window.removeEventListener("blur", releasePress);
      window.removeEventListener("resize", measure);
      document.fonts?.removeEventListener("loadingdone", measure);
      footer.removeAttribute("data-settings-measuring");
      footer.removeAttribute("data-settings-layout");
      footer.removeAttribute("data-settings-overflow");
    };
  }, [footer]);

  return {
    footerRef: setFooter,
    onPickerOpenChange,
  };
}
