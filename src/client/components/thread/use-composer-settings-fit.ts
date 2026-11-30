import { useLayoutEffect, useRef, useState } from "react";

const layouts = ["full", "bars", "model", "actions"] as const;

function holdsPicker(trigger: HTMLButtonElement | null): boolean {
  return Boolean(trigger && (
    trigger === document.activeElement ||
    trigger.getAttribute("aria-expanded") === "true" ||
    trigger.dataset.state === "open"
  ));
}

/** Fit the model and reasoning controls around the current composer actions. */
export function useComposerSettingsFit() {
  const [footer, setFooter] = useState<HTMLDivElement | null>(null);
  const [reasoningPickerOpen, setReasoningPickerOpen] = useState(false);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const measureRef = useRef<(() => void) | undefined>(undefined);

  // Refit in the same commit as changes such as the appearance of Stop.
  useLayoutEffect(() => { measureRef.current?.(); });

  useLayoutEffect(() => {
    if (!footer) return;
    const tools = footer.querySelector<HTMLElement>(".composer-tools");
    const actions = footer.querySelector<HTMLElement>(".send-group");
    if (!tools || !actions) return;
    let disposed = false;

    const measure = () => {
      if (disposed || footer.getBoundingClientRect().width === 0) return;
      const reasoning = tools.querySelector<HTMLButtonElement>('[data-setting-id="thinking_level"] > button');
      const model = tools.querySelector<HTMLButtonElement>('[data-setting-id="model"] > button');
      const keepReasoning = reasoningPickerOpen || holdsPicker(reasoning);
      const keepModel = modelPickerOpen || holdsPicker(model);
      const smallestLayout = keepReasoning ? "bars" : keepModel ? "model" : "actions";

      // Measure the real controls in one row before paint. Test the widest
      // layout first, regardless of which controls were previously visible.
      footer.setAttribute("data-settings-measuring", "");
      let fits = false;
      try {
        for (const layout of layouts) {
          footer.dataset.settingsLayout = layout;
          fits = tools.scrollWidth <= tools.clientWidth + 1;
          if (fits || layout === smallestLayout) break;
        }
      } finally {
        footer.removeAttribute("data-settings-measuring");
      }
      footer.toggleAttribute("data-settings-overflow", !fits);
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
    const refitAfterFocus = () => queueMicrotask(measure);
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
      footer.removeEventListener("focusout", refitAfterFocus);
      window.removeEventListener("resize", measure);
      document.fonts?.removeEventListener("loadingdone", measure);
      footer.removeAttribute("data-settings-measuring");
      footer.removeAttribute("data-settings-layout");
      footer.removeAttribute("data-settings-overflow");
    };
  }, [footer, modelPickerOpen, reasoningPickerOpen]);

  return {
    footerRef: setFooter,
    onModelPickerOpenChange: setModelPickerOpen,
    onReasoningPickerOpenChange: setReasoningPickerOpen,
  };
}
