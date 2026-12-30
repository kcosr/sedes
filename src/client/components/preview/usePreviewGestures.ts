import {
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type RefObject,
} from "react";
import {
  scrollPreviewAncestors,
  startPreviewScrollMomentum,
  stoppedPreviewScrollMomentum,
} from "./inline-touch-scroll.js";

export interface PreviewPoint {
  readonly x: number;
  readonly y: number;
}

interface Pinch {
  first: number;
  second: number;
  distance: number;
  zoom: number;
  center: PreviewPoint;
}

interface Drag extends PreviewPoint {
  id: number;
  mode: "scroll" | "pan";
  time: number;
  velocity: number;
  moved: boolean;
}

const TAP_DISTANCE = 10;

function distance(a: PreviewPoint, b: PreviewPoint) {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

function midpoint(a: PreviewPoint, b: PreviewPoint) {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

export function viewportCanPan(viewport: HTMLDivElement): boolean {
  return (
    viewport.scrollWidth > viewport.clientWidth + 0.5 ||
    viewport.scrollHeight > viewport.clientHeight + 0.5
  );
}

export function panPreviewWithArrow(
  event: KeyboardEvent<HTMLDivElement>,
): boolean {
  const viewport = event.currentTarget;
  if (!viewportCanPan(viewport)) return false;
  const step = 40;
  switch (event.key) {
    case "ArrowLeft":
      viewport.scrollLeft -= step;
      break;
    case "ArrowRight":
      viewport.scrollLeft += step;
      break;
    case "ArrowUp":
      viewport.scrollTop -= step;
      break;
    case "ArrowDown":
      viewport.scrollTop += step;
      break;
    default:
      return false;
  }
  event.preventDefault();
  return true;
}

/** Share the pointer sequence across previews. Each viewer owns its fit scale,
 * content geometry, and response to an intentional click. */
export function usePreviewGestures({
  viewportRef,
  enabled,
  touchZoom,
  inline,
  zoomRef,
  fit,
  updateZoom,
  onGestureStart,
  onPinchEnd,
  onPan,
  onViewStateChange,
  onRelease,
  onTap,
}: {
  viewportRef: RefObject<HTMLDivElement | null>;
  enabled: boolean;
  touchZoom: boolean;
  inline: boolean;
  zoomRef: RefObject<number>;
  fit: number;
  updateZoom: (zoom: number, point: PreviewPoint, from?: PreviewPoint) => void;
  onGestureStart?: (gesture: "scroll" | "pan" | "pinch") => void;
  onPinchEnd?: (center: PreviewPoint) => void;
  onPan?: (from: PreviewPoint, to: PreviewPoint) => void;
  onViewStateChange?: () => void;
  onRelease?: () => void;
  onTap?: () => void;
}) {
  const pointers = useRef(new Map<number, PreviewPoint>());
  const pinch = useRef<Pinch | undefined>(undefined);
  const drag = useRef<Drag | undefined>(undefined);
  const momentum = useRef<(() => void) | undefined>(undefined);
  const tap = useRef<(PreviewPoint & { id: number; time: number }) | undefined>(
    undefined,
  );
  const clickReady = useRef(false);
  const suppressClick = useRef(false);
  const [dragging, setDragging] = useState(false);
  const atFit = () => zoomRef.current <= fit * 1.001;
  // A viewer with a custom pan handler can have a queued zoom before the
  // viewport's scroll dimensions catch up, especially as one finger lifts.
  const canPan = (viewport: HTMLDivElement) =>
    onPan !== undefined || viewportCanPan(viewport);

  function clearTap() {
    tap.current = undefined;
    clickReady.current = false;
  }

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!enabled || !viewport) return;
    const active = pointers.current;
    return () => {
      momentum.current?.();
      momentum.current = undefined;
      clearTap();
      suppressClick.current = false;
      drag.current = pinch.current = undefined;
      setDragging(false);
      for (const id of active.keys()) {
        if (viewport.hasPointerCapture?.(id))
          viewport.releasePointerCapture(id);
      }
      active.clear();
    };
  }, [enabled, viewportRef]);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!enabled || !viewport || !touchZoom) return;
    const handleWheel = (event: WheelEvent) => {
      clearTap();
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      // Keep the modified wheel out of Chat's ordinary scroll handling,
      // including Command-wheel at a zoom limit.
      event.stopPropagation();
      const deltaPixels =
        event.deltaY *
        (event.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? 16
          : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
            ? Math.max(1, viewport.clientHeight)
            : 1);
      const exponent = Math.min(0.5, Math.max(-0.5, -deltaPixels * 0.0025));
      updateZoom(zoomRef.current * Math.exp(exponent), {
        x: event.clientX,
        y: event.clientY,
      });
    };
    viewport.addEventListener("wheel", handleWheel, { passive: false });
    return () => viewport.removeEventListener("wheel", handleWheel);
  }, [enabled, touchZoom, viewportRef, zoomRef, updateZoom]);

  // Rebase from the surviving pointers after a finger lifts or is cancelled.
  // A pinch returning to Fit cannot turn into a Chat swipe until a fresh touch.
  function rebuild(viewport: HTMLDivElement, allowScroll: boolean) {
    const [a, b] = pointers.current;
    drag.current = undefined;
    if (a && b) {
      if (!pinch.current) onGestureStart?.("pinch");
      pinch.current = {
        first: a[0],
        second: b[0],
        distance: distance(a[1], b[1]),
        center: midpoint(a[1], b[1]),
        zoom: zoomRef.current,
      };
      suppressClick.current = true;
      clearTap();
    } else {
      if (pinch.current) onPinchEnd?.(pinch.current.center);
      pinch.current = undefined;
      const scroll = inline && atFit();
      if (a && (scroll ? allowScroll : canPan(viewport))) {
        drag.current = {
          id: a[0],
          ...a[1],
          mode: scroll ? "scroll" : "pan",
          time: performance.now(),
          velocity: 0,
          // An existing pinch already disqualified the tap. Pan immediately.
          moved: suppressClick.current,
        };
      }
    }
    setDragging(drag.current?.mode === "pan");
  }

  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    const touch = event.pointerType === "touch";
    const viewport = event.currentTarget;
    const first = pointers.current.size === 0;
    clearTap();
    if (first) suppressClick.current = false;
    if (
      (touch && !touchZoom) ||
      event.button !== 0 ||
      (event.target as Element).closest("button")
    )
      return;
    const point = { x: event.clientX, y: event.clientY };
    if (
      onTap &&
      first &&
      event.isPrimary &&
      !stoppedPreviewScrollMomentum(event.nativeEvent)
    ) {
      tap.current = { ...point, id: event.pointerId, time: event.timeStamp };
    }
    if (!touch && ((inline && atFit()) || !canPan(viewport))) return;
    momentum.current?.();
    event.preventDefault();
    viewport.setPointerCapture?.(event.pointerId);
    pointers.current.set(event.pointerId, point);
    rebuild(viewport, first && touch);
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    const point = { x: event.clientX, y: event.clientY };
    if (tap.current && distance(tap.current, point) > TAP_DISTANCE) clearTap();
    if (!pointers.current.has(event.pointerId)) return;
    pointers.current.set(event.pointerId, point);
    const pair = pinch.current;
    if (pair) {
      const a = pointers.current.get(pair.first)!;
      const b = pointers.current.get(pair.second)!;
      if (pair.distance === 0) {
        rebuild(event.currentTarget, false);
        return;
      }
      const center = midpoint(a, b);
      event.preventDefault();
      updateZoom(
        (pair.zoom * distance(a, b)) / pair.distance,
        center,
        pair.center,
      );
      pair.center = center;
      return;
    }
    const motion = drag.current;
    if (!motion || motion.id !== event.pointerId) return;
    const dy = motion.y - point.y;
    if (!motion.moved) {
      if (onTap && distance(motion, point) <= TAP_DISTANCE) return;
      if (!onTap && motion.mode === "scroll" && Math.abs(dy) < 2) return;
      onGestureStart?.(motion.mode);
    }
    event.preventDefault();
    suppressClick.current = true;
    const now = performance.now();
    let velocity = 0;
    if (motion.mode === "scroll") {
      const moved = scrollPreviewAncestors(event.currentTarget, dy);
      velocity = moved / Math.max(8, now - motion.time);
    } else if (onPan) {
      onPan(motion, point);
    } else {
      event.currentTarget.scrollLeft += motion.x - point.x;
      event.currentTarget.scrollTop += dy;
      onViewStateChange?.();
    }
    drag.current = { ...motion, ...point, moved: true, time: now, velocity };
  }

  function finish(event: PointerEvent<HTMLDivElement>) {
    const up = event.type === "pointerup";
    const tracked = pointers.current.delete(event.pointerId);
    // A normal release generates lostpointercapture after pointerup.
    if (!tracked && event.type === "lostpointercapture") return;
    const start = tap.current;
    clearTap();
    clickReady.current = Boolean(
      up &&
      start &&
      start.id === event.pointerId &&
      event.timeStamp - start.time < 500 &&
      distance(start, { x: event.clientX, y: event.clientY }) <= TAP_DISTANCE,
    );
    if (!tracked) return;
    const viewport = event.currentTarget;
    const motion = drag.current;
    if (
      up &&
      motion?.mode === "scroll" &&
      motion.moved &&
      performance.now() - motion.time <= 100
    ) {
      momentum.current = startPreviewScrollMomentum(viewport, motion.velocity);
    }
    if (viewport.hasPointerCapture?.(event.pointerId))
      viewport.releasePointerCapture(event.pointerId);
    rebuild(viewport, false);
    onViewStateChange?.();
    if (!pointers.current.size) onRelease?.();
  }

  return {
    pointers,
    handlers: enabled
      ? {
          "data-dragging": dragging ? "true" : undefined,
          "data-gesture-zoom": touchZoom ? "true" : undefined,
          onPointerDown,
          onPointerMove,
          onPointerUp: finish,
          onPointerCancel: finish,
          onLostPointerCapture: finish,
          onKeyDownCapture: clearTap,
          onClickCapture(event: MouseEvent<HTMLDivElement>) {
            const activate = clickReady.current && event.detail !== 0;
            clearTap();
            if (suppressClick.current || activate) {
              suppressClick.current = false;
              event.preventDefault();
              event.stopPropagation();
              if (activate) onTap?.();
            }
          },
        }
      : {},
  };
}
