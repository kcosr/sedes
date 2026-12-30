import {
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  panPreviewWithArrow,
  usePreviewGestures,
  viewportCanPan,
} from "./usePreviewGestures.js";
import { MediaZoomControls } from "../../workbench/components/MediaZoomControls.js";
import "../../workbench/styles/media-frame.css";
import "./zoomable-preview.css";

const BASE_ZOOM = 1;
const FIT_ZOOM_TOLERANCE = 0.001;
const STANDARD_MINIMUM_ZOOM = BASE_ZOOM;
const POPUP_MINIMUM_ZOOM = 0.25;
const MAXIMUM_ZOOM = 4;
const ZOOM_STEP = 0.25;

export interface ZoomableViewState {
  readonly zoom: number;
  readonly horizontalCenter: number;
  readonly verticalCenter: number;
}

interface ZoomAnchor {
  readonly contentHorizontal: number;
  readonly contentVertical: number;
  readonly viewportHorizontal: number;
  readonly viewportVertical: number;
}

export type ZoomablePreviewInteractionMode = "standard" | "popup" | "inline";

const DEFAULT_VIEW_STATE: ZoomableViewState = {
  zoom: BASE_ZOOM,
  horizontalCenter: 0.5,
  verticalCenter: 0.5,
};

function boundedZoom(zoom: number, minimumZoom: number): number {
  // Saved views are relative to fit; a large image can need more than 4x fit
  // to show natural pixels. Its actual-scale ceiling is applied after measuring.
  return Math.max(minimumZoom, Number.isFinite(zoom) ? zoom : BASE_ZOOM);
}

function zoomAnchor(
  viewport: HTMLDivElement,
  clientPoint?: { readonly x: number; readonly y: number },
): ZoomAnchor {
  const bounds = viewport.getBoundingClientRect();
  const localX = clientPoint
    ? Math.min(viewport.clientWidth, Math.max(0, clientPoint.x - bounds.left))
    : viewport.clientWidth / 2;
  const localY = clientPoint
    ? Math.min(viewport.clientHeight, Math.max(0, clientPoint.y - bounds.top))
    : viewport.clientHeight / 2;
  return {
    contentHorizontal:
      viewport.scrollWidth > 0
        ? (viewport.scrollLeft + localX) / viewport.scrollWidth
        : 0.5,
    contentVertical:
      viewport.scrollHeight > 0
        ? (viewport.scrollTop + localY) / viewport.scrollHeight
        : 0.5,
    viewportHorizontal:
      viewport.clientWidth > 0 ? localX / viewport.clientWidth : 0.5,
    viewportVertical:
      viewport.clientHeight > 0 ? localY / viewport.clientHeight : 0.5,
  };
}

function currentViewState(
  viewport: HTMLDivElement,
  zoom: number,
): ZoomableViewState {
  return {
    zoom,
    horizontalCenter:
      viewport.scrollWidth > 0
        ? (viewport.scrollLeft + viewport.clientWidth / 2) /
          viewport.scrollWidth
        : 0.5,
    verticalCenter:
      viewport.scrollHeight > 0
        ? (viewport.scrollTop + viewport.clientHeight / 2) /
          viewport.scrollHeight
        : 0.5,
  };
}

export function ZoomablePreview({
  children,
  autoFocusTarget,
  controlsLabel,
  initialViewState = DEFAULT_VIEW_STATE,
  interactionMode = "standard",
  onViewStateChange,
  onGestureStart,
  resetLabel,
  toolbarActions,
  zoomActions,
  title,
  viewportLabel,
}: {
  readonly children: ReactNode;
  readonly autoFocusTarget?: boolean;
  readonly controlsLabel: string;
  readonly initialViewState?: ZoomableViewState;
  readonly interactionMode?: ZoomablePreviewInteractionMode;
  readonly onViewStateChange?: (state: ZoomableViewState) => void;
  readonly onGestureStart?: () => void;
  readonly resetLabel: string;
  readonly toolbarActions?: ReactNode;
  readonly zoomActions?: ReactNode;
  readonly title: string;
  readonly viewportLabel: string;
}): React.JSX.Element {
  const popupInteractions = interactionMode !== "standard";
  const inline = interactionMode === "inline";
  const minimumZoom = popupInteractions
    ? POPUP_MINIMUM_ZOOM
    : STANDARD_MINIMUM_ZOOM;
  const instructionsId = useId();
  const viewportRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [dimensions, setDimensions] = useState({
    width: 0,
    height: 0,
    naturalWidth: 0,
    naturalHeight: 0,
  });
  const anchorRef = useRef<ZoomAnchor>({
    contentHorizontal: initialViewState.horizontalCenter,
    contentVertical: initialViewState.verticalCenter,
    viewportHorizontal: 0.5,
    viewportVertical: 0.5,
  });
  const [overflowing, setOverflowing] = useState(false);
  const [panned, setPanned] = useState(false);
  const fitScale =
    dimensions.naturalWidth > 0 && dimensions.naturalHeight > 0
      ? Math.min(
          1,
          dimensions.width / dimensions.naturalWidth,
          dimensions.height / dimensions.naturalHeight,
        ) || 1
      : 1;
  // A Files header toggle changes the available height. Keep a chosen
  // percentage in natural pixels while Fit continues to follow the viewport.
  const [choice, setChoice] = useState(() => ({
    relative: true,
    value: boundedZoom(initialViewState.zoom, minimumZoom),
  }));
  const zoom = choice.relative ? choice.value : choice.value / fitScale;
  const zoomRef = useRef(zoom);
  const inlineFit = inline && zoom <= BASE_ZOOM + FIT_ZOOM_TOLERANCE;
  const maximumZoom = Math.max(MAXIMUM_ZOOM, MAXIMUM_ZOOM / fitScale);
  const actualScale = fitScale * zoom;

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!viewport || !content) return;
    const measure = () => {
      const image = content.querySelector("img");
      const svg = content.querySelector("svg");
      // Mermaid supplies a natural-size inline cap. The preview owns the SVG's
      // scaled geometry; retaining that cap stops magnification at actual size.
      svg?.style.removeProperty("max-width");
      svg?.style.removeProperty("max-height");
      const viewBox = svg
        ?.getAttribute("viewBox")
        ?.trim()
        .split(/[ ,]+/)
        .map(Number);
      const naturalWidth =
        image?.naturalWidth || (viewBox?.length === 4 ? viewBox[2] : 0) || 0;
      const naturalHeight =
        image?.naturalHeight || (viewBox?.length === 4 ? viewBox[3] : 0) || 0;
      const next = {
        // An inline preview also sizes its shell from this width. Scrollbars
        // must not change that height or the scale that zoom is relative to.
        width: inline ? viewport.offsetWidth : viewport.clientWidth,
        height: inline ? viewport.offsetHeight : viewport.clientHeight,
        naturalWidth,
        naturalHeight,
      };
      setDimensions((previous) =>
        Object.keys(next).every(
          (key) =>
            previous[key as keyof typeof next] ===
            next[key as keyof typeof next],
        )
          ? previous
          : next,
      );
    };
    measure();
    content.addEventListener("load", measure, true);
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(measure);
    observer?.observe(viewport, { box: inline ? "border-box" : "content-box" });
    window.addEventListener("resize", measure);
    return () => {
      content.removeEventListener("load", measure, true);
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [children, inline]);

  const rememberViewState = useCallback((): void => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const state = currentViewState(viewport, zoomRef.current);
    anchorRef.current = {
      contentHorizontal: state.horizontalCenter,
      contentVertical: state.verticalCenter,
      viewportHorizontal: 0.5,
      viewportVertical: 0.5,
    };
    setOverflowing(viewportCanPan(viewport));
    setPanned(
      Math.abs(viewport.scrollLeft) > 0.5 || Math.abs(viewport.scrollTop) > 0.5,
    );
    onViewStateChange?.(state);
  }, [onViewStateChange]);

  const updateZoom = useCallback(
    (
      requestedZoom: number,
      clientPoint?: { readonly x: number; readonly y: number },
    ): void => {
      const nextZoom = Math.min(
        maximumZoom,
        Math.max(minimumZoom, requestedZoom),
      );
      // Selecting a percentage equal to Fit still chooses that percentage.
      const relative = popupInteractions || requestedZoom < minimumZoom;
      if (relative && Math.abs(nextZoom - zoomRef.current) < 0.0001) return;
      const viewport = viewportRef.current;
      if (viewport) anchorRef.current = zoomAnchor(viewport, clientPoint);
      zoomRef.current = nextZoom;
      setChoice({ relative, value: relative ? nextZoom : nextZoom * fitScale });
    },
    [fitScale, maximumZoom, minimumZoom, popupInteractions],
  );

  const reset = (): void => {
    anchorRef.current = {
      contentHorizontal: 0.5,
      contentVertical: 0.5,
      viewportHorizontal: 0.5,
      viewportVertical: 0.5,
    };
    setPanned(false);
    zoomRef.current = BASE_ZOOM;
    setChoice({ relative: true, value: BASE_ZOOM });
    const viewport = viewportRef.current;
    if (viewport) {
      viewport.scrollLeft = 0;
      viewport.scrollTop = 0;
    }
    onViewStateChange?.(DEFAULT_VIEW_STATE);
  };

  const { handlers } = usePreviewGestures({
    viewportRef,
    enabled: true,
    touchZoom: popupInteractions,
    inline,
    zoomRef,
    fit: BASE_ZOOM,
    updateZoom,
    onGestureStart,
    onViewStateChange: rememberViewState,
  });

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    zoomRef.current = zoom;
    viewport.scrollLeft =
      anchorRef.current.contentHorizontal * viewport.scrollWidth -
      anchorRef.current.viewportHorizontal * viewport.clientWidth;
    viewport.scrollTop =
      anchorRef.current.contentVertical * viewport.scrollHeight -
      anchorRef.current.viewportVertical * viewport.clientHeight;
    rememberViewState();
  }, [actualScale, dimensions, rememberViewState, zoom]);

  const canZoomOut = zoom > minimumZoom;
  const resettable =
    !choice.relative ||
    Math.abs(zoom - BASE_ZOOM) > FIT_ZOOM_TOLERANCE ||
    panned;
  const zoomPercent = Math.round(zoom * 100);

  return (
    <div
      className="zoomable-preview-shell"
      data-mode={interactionMode}
      aria-label={title}
      style={
        inline
          ? {
              height:
                dimensions.naturalHeight > 0
                  ? dimensions.naturalHeight *
                    Math.min(
                      1,
                      (dimensions.width || dimensions.naturalWidth) /
                        dimensions.naturalWidth,
                    )
                  : 240,
            }
          : undefined
      }
    >
      {toolbarActions ? (
        <div className="zoomable-preview-actions">{toolbarActions}</div>
      ) : null}
      {!inline ? (
        <MediaZoomControls
          label={controlsLabel}
          trailingActions={zoomActions}
          zoomPercent={Math.round(actualScale * 100)}
          canZoomOut={canZoomOut}
          canZoomIn={zoom < maximumZoom}
          onZoomOut={() => updateZoom(zoom - ZOOM_STEP / fitScale)}
          onZoomIn={() => updateZoom(zoom + ZOOM_STEP / fitScale)}
          onFit={reset}
          onActualSize={() => updateZoom(1 / fitScale)}
          onZoomToPercent={(percent) => updateZoom(percent / 100 / fitScale)}
        />
      ) : null}
      <p className="sr-only" id={instructionsId}>
        {inline
          ? "Pinch or Control- or Command-scroll to zoom. Drag to pan zoomed content. Expand for zoom controls. Press 0 to reset the view."
          : popupInteractions
            ? "Use the zoom controls, pinch, or Control- or Command-scroll to zoom. Drag, scroll, or use the arrow keys to pan overflowing content. Press 0 to reset the view."
            : "Use the zoom controls to zoom. Drag, scroll, or use the arrow keys to pan overflowing content. Press 0 to reset the view."}
        <span>{resetLabel} returns to fit size.</span>
      </p>
      <div
        aria-describedby={instructionsId}
        aria-keyshortcuts="+ - 0"
        aria-label={viewportLabel}
        className="zoomable-preview-viewport"
        {...handlers}
        data-panel-autofocus={autoFocusTarget || undefined}
        data-inline-fit={inlineFit ? "true" : undefined}
        data-pannable={overflowing ? "true" : undefined}
        onKeyDown={(event) => {
          if (event.ctrlKey || event.metaKey || event.altKey) return;
          if ((event.key === "+" || event.key === "=") && zoom < maximumZoom) {
            event.preventDefault();
            updateZoom(zoom + ZOOM_STEP / fitScale);
            return;
          }
          if (event.key === "-" && canZoomOut) {
            event.preventDefault();
            updateZoom(zoom - ZOOM_STEP / fitScale);
            return;
          }
          if (event.key === "0" && resettable) {
            event.preventDefault();
            reset();
            return;
          }
          if (panPreviewWithArrow(event)) rememberViewState();
        }}
        onScroll={rememberViewState}
        ref={viewportRef}
        role="region"
        tabIndex={0}
      >
        <div
          className="zoomable-preview-canvas"
          data-reduced={zoom < BASE_ZOOM ? "true" : undefined}
          style={
            {
              "--zoomable-preview-content-padding": `${16 * zoom}px`,
              height:
                dimensions.naturalHeight > 0
                  ? `${Math.max(dimensions.height, dimensions.naturalHeight * actualScale)}px`
                  : `${zoomPercent}%`,
              width:
                dimensions.naturalWidth > 0
                  ? `${Math.max(dimensions.width, dimensions.naturalWidth * actualScale)}px`
                  : `${zoomPercent}%`,
            } as React.CSSProperties
          }
        >
          <div
            className="zoomable-preview-content"
            ref={contentRef}
            style={
              dimensions.naturalWidth > 0
                ? {
                    width: dimensions.naturalWidth * actualScale,
                    height: dimensions.naturalHeight * actualScale,
                  }
                : undefined
            }
          >
            {children}
          </div>
        </div>
      </div>
    </div>
  );
}
