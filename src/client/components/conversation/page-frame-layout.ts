import type { PageViewport } from "../../../shared/protocol/pages.js";

export type PageContentHeight = number | "viewport";

/** Size the document at Fit. User zoom only changes how it is displayed. */
export function pageFrameLayout(
  viewport: PageViewport,
  area: { width: number; height: number },
  { documentView, contentHeight = "viewport", zoom }: {
    documentView: boolean;
    contentHeight?: PageContentHeight;
    zoom?: number;
  },
) {
  const width = viewport.width ?? Math.max(100, area.width);
  const fitScale = Math.min(1, Math.max(100, area.width) / width);
  // Start at the available height so viewport-sized apps can lay themselves
  // out. Compact content can shrink a Chat card; panel documents fill the view.
  const available = Math.floor(area.height / fitScale);
  const natural = contentHeight === "viewport" ? available || 240 : contentHeight;
  const height = viewport.height ?? Math.min(8192, Math.max(1, natural, documentView ? available : 0));
  const scale = zoom ?? fitScale;
  return {
    width,
    height,
    fitScale,
    fittedHeight: height * fitScale,
    scale,
    displayWidth: width * scale,
    displayHeight: height * scale,
  };
}

export type PageFrameMessage =
  | { readonly kind: "size"; readonly height: PageContentHeight; readonly viewportHeight: number }
  | { readonly kind: "wrapper-ready" }
  | { readonly kind: "escape" }
  | { readonly kind: "error" };

export function pageFrameMessage(
  event: Pick<MessageEvent, "source" | "data">,
  source: Window | null,
  channel: string,
): PageFrameMessage | undefined {
  if (
    !source ||
    event.source !== source ||
    typeof event.data !== "object" ||
    event.data === null
  )
    return;
  const data = event.data as Record<string, unknown>;
  if (data.channel !== channel) return;
  if (data.type === "sedes:page-wrapper-ready") return { kind: "wrapper-ready" };
  if (data.type === "sedes:page-error") return { kind: "error" };
  if (data.type === "sedes:page-escape") return { kind: "escape" };
  if (
    data.type !== "sedes:page-size" ||
    typeof data.viewportHeight !== "number" ||
    !Number.isInteger(data.viewportHeight) || data.viewportHeight < 1 || data.viewportHeight > 8192 ||
    (data.height !== "viewport" && (typeof data.height !== "number" || !Number.isFinite(data.height)))
  )
    return;
  return {
    kind: "size",
    viewportHeight: data.viewportHeight,
    height: data.height === "viewport" ? data.height : Math.max(1, Math.min(8192, Math.ceil(data.height))),
  };
}
