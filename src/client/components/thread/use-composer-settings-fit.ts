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
    let focusFrame: number | undefined;

    const measure = () => {
      if (disposed) return;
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
    const refitAfterFocus = (event: FocusEvent) => {
      incomingFocus = event.relatedTarget;
      if (focusFrame !== undefined) return;
      // The active element can still be body during focusout. Let the browser
      // finish transferring focus before deciding which controls can yield.
      focusFrame = requestAnimationFrame(() => {
        focusFrame = undefined;
        incomingFocus = null;
        measure();
      });
    };
    footer.addEventListener("focusout", refitAfterFocus);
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
      if (focusFrame !== undefined) cancelAnimationFrame(focusFrame);
      footer.removeEventListener("focusout", refitAfterFocus);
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
