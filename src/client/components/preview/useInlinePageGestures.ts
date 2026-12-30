import {
  useCallback,
  useLayoutEffect,
  useRef,
  type KeyboardEvent,
  type RefObject,
} from "react";
import type { PageContentHeight } from "../conversation/page-frame-layout.js";
import { INLINE_PREVIEW_INSPECT } from "./inline-touch-scroll.js";
import {
  panPreviewWithArrow,
  usePreviewGestures,
  type PreviewPoint,
} from "./usePreviewGestures.js";

const MAX_SCALE = 4;
const ZOOM_STEP = 0.25;

interface CanvasView extends PreviewPoint {
  width: number;
  height: number;
}

function inspect(viewport: HTMLDivElement) {
  viewport.dispatchEvent(new Event(INLINE_PREVIEW_INSPECT, { bubbles: true }));
}

/** Zoom the canvas inside a fixed Chat card. The live frame takes over all
 * input while interacting. Document viewers have their own zoom controls. */
export function useInlinePageGestures({
  viewportRef,
  inline,
  ready,
  visible,
  interactive,
  fitScale,
  zoom,
  setZoom,
  setHeight,
  onActivate,
}: {
  viewportRef: RefObject<HTMLDivElement | null>;
  inline: boolean;
  ready: boolean;
  visible: boolean;
  interactive: boolean;
  fitScale: number;
  zoom: number | undefined;
  setZoom: (zoom: number | undefined) => void;
  setHeight: (height: PageContentHeight) => void;
  onActivate: () => void;
}) {
  const enabled = inline && ready && visible && !interactive;
  const scale = zoom ?? fitScale;
  const zoomRef = useRef(scale);
  const displayedScale = useRef(scale);
  const pendingView = useRef<CanvasView | undefined>(undefined);
  const pendingHeight = useRef<PageContentHeight | undefined>(undefined);

  const reset = useCallback(() => {
    const viewport = viewportRef.current;
    if (viewport) {
      viewport.scrollLeft = 0;
      viewport.scrollTop = 0;
    }
    pendingView.current = undefined;
    zoomRef.current = fitScale;
    setZoom(undefined);
  }, [fitScale, setZoom, viewportRef]);

  const placeAnchor = useCallback(() => {
    const viewport = viewportRef.current;
    const offset = pendingView.current;
    if (!viewport || !offset) return;
    pendingView.current = undefined;
    viewport.scrollLeft = offset.x;
    viewport.scrollTop = offset.y;
  }, [viewportRef]);

  useLayoutEffect(() => {
    if (!inline) return;
    if (!ready || scale < fitScale) {
      reset();
      return;
    }
    displayedScale.current = scale;
    if (pendingView.current && scale !== zoomRef.current) return;
    zoomRef.current = scale;
    placeAnchor();
  }, [inline, ready, scale, fitScale, placeAnchor, reset]);

  const updateZoom = useCallback(
    (requested: number, point?: PreviewPoint, from?: PreviewPoint) => {
      const viewport = viewportRef.current;
      if (!viewport) return;
      const next = Math.min(MAX_SCALE, Math.max(fitScale, requested));
      const old = zoomRef.current;
      if (!from) {
        if (next === old) return;
        inspect(viewport);
      }
      // Several moves can arrive before React commits the scaled canvas.
      // Use the previous move's geometry, including the browser's scroll limits
      // and the horizontal margins around a narrow, centered page.
      const rect = viewport.getBoundingClientRect();
      const center = point ?? {
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
      };
      const previous = pendingView.current;
      const canvas =
        previous ?? viewport.firstElementChild?.getBoundingClientRect() ?? rect;
      const inset = Math.max(0, (rect.width - canvas.width) / 2);
      const ratio = next / old;
      const width = canvas.width * ratio;
      const height = canvas.height * ratio;
      const x =
        (previous?.x ?? viewport.scrollLeft) +
        (from ?? center).x -
        rect.left -
        inset;
      const y =
        (previous?.y ?? viewport.scrollTop) + (from ?? center).y - rect.top;
      pendingView.current = {
        width,
        height,
        x: Math.max(
          0,
          Math.min(width - rect.width, x * ratio - (center.x - rect.left)),
        ),
        y: Math.max(
          0,
          Math.min(height - rect.height, y * ratio - (center.y - rect.top)),
        ),
      };
      if (next !== old) {
        zoomRef.current = next;
        setZoom(next === fitScale ? undefined : next);
      }
      if (next === displayedScale.current) placeAnchor();
    },
    [viewportRef, fitScale, setZoom, placeAnchor],
  );

  const flushHeight = useCallback(() => {
    const height = pendingHeight.current;
    pendingHeight.current = undefined;
    if (height !== undefined) setHeight(height);
  }, [setHeight]);

  const { pointers, handlers } = usePreviewGestures({
    viewportRef,
    enabled,
    touchZoom: true,
    inline,
    zoomRef,
    fit: fitScale,
    updateZoom,
    onTap: onActivate,
    onGestureStart(gesture) {
      if (gesture !== "scroll" && viewportRef.current)
        inspect(viewportRef.current);
    },
    onPan(from, to) {
      updateZoom(zoomRef.current, to, from);
    },
    onPinchEnd(center) {
      if (zoomRef.current <= fitScale * 1.05)
        updateZoom(fitScale, center, center);
    },
    onRelease: flushHeight,
  });

  useLayoutEffect(() => {
    if (!ready) pendingHeight.current = undefined;
    else if (!enabled) flushHeight();
  }, [ready, enabled, flushHeight]);

  const reportHeight = useCallback(
    (height: PageContentHeight) => {
      if (pointers.current.size) pendingHeight.current = height;
      else setHeight(height);
    },
    [pointers, setHeight],
  );

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (
      event.target !== event.currentTarget ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey
    )
      return;
    switch (event.key) {
      case "Enter":
      case " ":
        onActivate();
        break;
      case "+":
      case "=":
        updateZoom(zoomRef.current + ZOOM_STEP);
        break;
      case "-":
        updateZoom(zoomRef.current - ZOOM_STEP);
        break;
      case "0":
        reset();
        break;
      default:
        if (scale > fitScale && panPreviewWithArrow(event))
          inspect(event.currentTarget);
        return;
    }
    event.preventDefault();
  }

  return {
    handlers: enabled
      ? {
          ...handlers,
          onKeyDown,
          "aria-keyshortcuts": "Enter Space + - 0",
          "data-pannable": scale > fitScale ? "true" : undefined,
        }
      : {},
    reportHeight,
  };
}
