import { Send } from "lucide-react";
import { useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { PageRenderAdmission } from "../../api/ApiClient.js";
import type { PageRevision, PageViewport } from "../../../shared/protocol/pages.js";
import { PageResponseBridge } from "../../lib/page-response-bridge.js";
import type { PageResponseServices } from "./page-response-services.js";
import type { PageResponseSubmission } from "./page-response-submission.js";
import type { PageFrameServices } from "../../lib/page-services.js";
import { MediaZoomControls } from "../../workbench/components/MediaZoomControls.js";
import { Button } from "../ui/button.js";
import { pageFrameLayout, pageFrameMessage } from "./page-frame-layout.js";
import { PageFrameLoadGuard, usePageFrameAdmission } from "./page-frame-lifecycle.js";
import { hasOpenPanelOverlay } from "../../workspace-panels/panel-dom.js";
import { supportsSafePageFrames } from "../../app/page-safety.js";
import { useConnectionScope } from "../../app/connection-scope.js";
import { useInlinePageGestures } from "../preview/useInlinePageGestures.js";
import { PageFrameRecoveryAttempt, pageFrameNeedsActivation, pageFrameRecoveryKey } from "./page-frame-recovery.js";
import "../../workbench/styles/media-frame.css";
import "./page-preview.css";

interface FrameChrome {
  readonly zoomActions?: ReactNode;
  readonly inlineActions?: ReactNode;
  readonly onReadyChange?: (ready: boolean) => void;
  readonly onEscape?: () => void;
  readonly autoFocusTarget?: boolean;
}

/** Only a published Page can register and submit a response. */
export function PageFrame({
  page,
  createAdmission,
  responseServices,
  response,
  enabled,
  interactive,
  onDeactivate,
  onActivate,
  refreshVersion,
  documentView = false,
  ...chrome
}: FrameChrome & {
  readonly page: PageRevision;
  readonly createAdmission: PageFrameServices["createPageRenderAdmission"];
  readonly responseServices?: PageResponseServices;
  readonly response: PageResponseSubmission;
  readonly enabled: boolean;
  readonly interactive: boolean;
  readonly onDeactivate: () => void;
  readonly onActivate: () => void;
  readonly refreshVersion: number;
  readonly documentView?: boolean;
}): React.JSX.Element {
  const connection = useConnectionScope();
  const recoveryKey = pageFrameRecoveryKey(connection, page);
  const responseBridge = useRef<PageResponseBridge | undefined>(undefined);
  const [responseReady, setResponseReady] = useState(false);
  const connect = useCallback((channel: string, getSource: () => Window | null) => {
    const bridge = new PageResponseBridge({ getSource, channel, onReady: setResponseReady });
    responseBridge.current = bridge;
    return {
      handleMessage: (event: MessageEvent) => bridge.handleMessage(event),
      dispose: () => {
        bridge.dispose();
        responseBridge.current = undefined;
      },
    };
  }, []);
  const admit = useCallback(async (signal: AbortSignal) => {
    try {
      if (createAdmission) return await createAdmission(page.pageId, page.revision, signal);
    } catch {
      // Keep transport details out of the document viewer.
    }
    throw new Error("Page preview unavailable.");
  }, [createAdmission, page.pageId, page.revision]);
  return (
    <HtmlPreviewFrame
      {...chrome}
      title={page.title}
      frameTitle={`${page.title} · Revision ${page.revision}`}
      viewport={page.viewport}
      recoveryKey={recoveryKey}
      createAdmission={admit}
      connect={connect}
      enabled={enabled}
      interactive={interactive}
      onDeactivate={onDeactivate}
      onActivate={onActivate}
      refreshVersion={refreshVersion}
      documentView={documentView}
    >
      {enabled && responseServices?.threadId === page.threadId &&
        (responseReady || response.phase !== "idle" || response.status || response.error) ? (
        <div className="page-response-controls">
          <span className="page-response-status" role={response.error ? "alert" : "status"}>
            {response.error || response.status || responseServices.unavailableReason}
          </span>
          <Button
            size="sm"
            variant="outline"
            aria-label={response.phase === "retry" ? "Retry page response" : "Send page response"}
            disabled={response.phase === "sending" || (response.phase !== "retry" && (!responseReady || Boolean(responseServices.unavailableReason)))}
            title={responseServices.unavailableReason ?? "Send this page response to the conversation"}
            onClick={(event) => {
              if (!documentView) {
                onDeactivate();
                // Touch browsers need an explicit focus transfer out of the
                // frame so the chat regains its normal scrolling behavior.
                event.currentTarget.focus({ preventScroll: true });
              }
              void response.send(responseBridge.current);
            }}
          >
            <Send aria-hidden="true" />
            {response.phase === "retry" ? "Retry" : response.phase === "sending" ? "Sending…" : "Send"}
          </Button>
        </div>
      ) : null}
    </HtmlPreviewFrame>
  );
}

const noop = () => undefined;
const responsive: PageViewport = {};

interface PreviewBridge {
  handleMessage(event: MessageEvent): void;
  dispose(): void;
}

/** The saved file must change or be refreshed before another attempt can help. */
export class PreviewUnavailable extends Error {}

/** A file and a published revision share the frame, never the authority to obtain its URL. */
export function HtmlPreviewFrame({
  title,
  frameTitle = title,
  viewport = responsive,
  recoveryKey,
  createAdmission,
  enabled,
  interactive = true,
  onDeactivate = noop,
  onActivate = noop,
  refreshVersion = 0,
  documentView = true,
  zoomActions,
  inlineActions,
  autoFocusTarget,
  onReadyChange,
  onEscape,
  connect,
  children,
}: FrameChrome & {
  readonly title: string;
  readonly frameTitle?: string;
  readonly viewport?: PageViewport;
  readonly recoveryKey: string;
  readonly createAdmission: (signal: AbortSignal) => Promise<PageRenderAdmission>;
  readonly enabled: boolean;
  readonly interactive?: boolean;
  readonly onDeactivate?: () => void;
  readonly onActivate?: () => void;
  readonly refreshVersion?: number;
  readonly documentView?: boolean;
  readonly connect?: (channel: string, source: () => Window | null) => PreviewBridge;
  readonly children?: ReactNode;
}): React.JSX.Element {
  const host = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const instructions = useId();
  const [width, setWidth] = useState(viewport.width ?? 640);
  const [height, setHeight] = useState(viewport.height ?? 240);
  const [zoom, setZoom] = useState<number>();
  const [attempt, setAttempt] = useState(0);
  const [needsActivation, setNeedsActivation] = useState(false);
  const manualActivation = useRef(false);
  const activeRecoveryKey = useRef<string | undefined>(undefined);
  const [state, setState] = useState<
    | { status: "waiting" | "loading" }
    | { status: "error"; message?: string; permanent?: boolean }
    | {
        status: "ready";
        url: string;
        channel: string;
        recoveryKey: string;
        recovery: PageFrameRecoveryAttempt;
      }
  >({ status: "waiting" });
  const { admitted, request, visible } = usePageFrameAdmission(
    host,
    enabled,
    documentView,
    !needsActivation,
  );
  const fitted = pageFrameLayout(viewport, width, height);
  const fitScale = fitted.scale;
  const scale = zoom ?? fitScale;
  const layout = pageFrameLayout(
    viewport,
    width,
    height,
    scale / fitted.scale,
  );
  useEffect(() => {
    if (!visible || !enabled) manualActivation.current = false;
  }, [visible, enabled]);
  const previousRefresh = useRef(refreshVersion);
  useEffect(() => {
    if (previousRefresh.current === refreshVersion) return;
    previousRefresh.current = refreshVersion;
    manualActivation.current = true;
    setNeedsActivation(false);
    request();
    setAttempt((value) => value + 1);
  }, [refreshVersion, request]);
  useEffect(() => {
    if (!admitted || !visible) onDeactivate();
  }, [admitted, onDeactivate, visible]);
  const ready =
    enabled && admitted && state.status === "ready" && state.recoveryKey === recoveryKey ? state : undefined;
  const { handlers, reportHeight } = useInlinePageGestures({
    viewportRef: host, inline: !documentView, ready: Boolean(ready), visible,
    interactive, fitScale, zoom, setZoom, setHeight, onActivate,
  });
  const wasInteractive = useRef(interactive);
  useLayoutEffect(() => {
    if (interactive && !wasInteractive.current && !documentView) {
      frame.current?.focus({ preventScroll: true });
    }
    wasInteractive.current = interactive;
  }, [interactive, documentView]);
  const mounted = Boolean(ready);
  useLayoutEffect(() => {
    if (!mounted || !onReadyChange) return;
    onReadyChange(true);
    return () => onReadyChange(false);
  }, [mounted, onReadyChange]);
  const loadGuard = useRef(new PageFrameLoadGuard());
  const frameLoadHandlers = useRef<{ loaded: () => void; fail: () => void } | undefined>(undefined);

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const measure = () => {
      const measured = documentView ? element.clientWidth : element.offsetWidth;
      if (measured > 0) setWidth(measured);
    };
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(element, { box: documentView ? "content-box" : "border-box" });
    return () => observer.disconnect();
  }, [documentView]);

  useEffect(() => {
    if (!admitted || !enabled) {
      if (
        activeRecoveryKey.current &&
        pageFrameNeedsActivation(activeRecoveryKey.current)
      )
        setNeedsActivation(true);
      setState((current) =>
        current.status === "error" ? current : { status: "waiting" },
      );
      return;
    }
    const controller = new AbortController();
    let recovery: PageFrameRecoveryAttempt | undefined;
    setState({ status: "loading" });
    void (async () => {
      if (!(await supportsSafePageFrames())) throw new Error("Page preview unavailable.");
      if (controller.signal.aborted) return;
      activeRecoveryKey.current = recoveryKey;
      if (!manualActivation.current && pageFrameNeedsActivation(recoveryKey)) {
        setNeedsActivation(true);
        setState({ status: "waiting" });
        return;
      }
      // Leave any first-read snapshot untouched until the user allows a retry.
      const admission = await createAdmission(controller.signal);
      if (controller.signal.aborted) return;
      recovery = new PageFrameRecoveryAttempt(recoveryKey);
      if (!recovery.recorded && !manualActivation.current) {
        setNeedsActivation(true);
        setState({ status: "waiting" });
        return;
      }
      const channel = crypto.randomUUID();
      const url = `${admission.url}#${new URLSearchParams({ channel })}`;
      loadGuard.current.reset();
      setState({ status: "ready", url, channel, recovery, recoveryKey });
    })().catch((error: unknown) => {
      if (!controller.signal.aborted) {
        setNeedsActivation(true);
        setState({
          status: "error",
          message: error instanceof Error ? error.message : undefined,
          permanent: error instanceof PreviewUnavailable,
        });
      }
    });
    return () => {
      controller.abort();
      recovery?.cancel();
    };
  }, [
    admitted,
    attempt,
    createAdmission,
    enabled,
    recoveryKey,
  ]);

  // Focus, visibility, and the exit action can change without replacing the
  // live document. Read them on receipt without restarting the handshake.
  const escapePreview = useEffectEvent(() => {
    const target = frame.current;
    if (
      !ready || !interactive || !visible || !target?.isConnected ||
      document.visibilityState === "hidden" || !document.hasFocus() ||
      document.activeElement !== target ||
      target.closest('[hidden], [inert], [data-visible="false"]') ||
      hasOpenPanelOverlay()
    ) return;
    onEscape?.();
  });

  useLayoutEffect(() => {
    if (!ready) return;
    const bridge = connect?.(ready.channel, () => frame.current?.contentWindow ?? null);
    let failed = false;
    let loaded = false;
    let measured = false;
    let wrapperSource: MessageEventSource | null = null;
    let handshakeTimeout: number | undefined;
    const fail = () => {
      if (failed) return;
      failed = true;
      window.clearTimeout(handshakeTimeout);
      bridge?.dispose();
      ready.recovery.fail();
      setNeedsActivation(true);
      setState({ status: "error" });
    };
    const finishHandshake = () => {
      if (!failed && (measured || (loaded && wrapperSource))) {
        window.clearTimeout(handshakeTimeout);
        handshakeTimeout = undefined;
      }
    };
    frameLoadHandlers.current = {
      loaded: () => { loaded = true; finishHandshake(); },
      fail,
    };
    // Transport can take longer than bootstrap execution for a large document.
    handshakeTimeout = window.setTimeout(fail, 60_000);
    const receive = (event: MessageEvent) => {
      if (failed) return;
      bridge?.handleMessage(event);
      const message = pageFrameMessage(
        event,
        frame.current?.contentWindow ?? null,
        ready.channel,
      );
      if (message === undefined) return;
      if (message.kind === "escape") {
        // A reparented panel can have a new WindowProxy while awaiting
        // fresh admission. Only the acknowledged document may request exit.
        if (event.source === wrapperSource) escapePreview();
        return;
      }
      if (message.kind === "wrapper-ready") {
        if (!wrapperSource) {
          wrapperSource = event.source;
          window.clearTimeout(handshakeTimeout);
          handshakeTimeout = window.setTimeout(fail, 10_000);
        }
        // The trusted wrapper and its srcdoc child finish loading without
        // requiring animation frames, which offscreen WebViews can suppress.
        finishHandshake();
        return;
      }
      if (message.kind === "error") {
        fail();
        return;
      }
      // Keep interrupted-render recovery pending until the first measured
      // animation frame, even after the independent load handshake completes.
      wrapperSource ??= event.source;
      measured = true;
      finishHandshake();
      ready.recovery.complete();
      setNeedsActivation(false);
      if (viewport.height === undefined) reportHeight(message.height);
    };
    window.addEventListener("message", receive);
    return () => {
      bridge?.dispose();
      frameLoadHandlers.current = undefined;
      window.clearTimeout(handshakeTimeout);
      window.removeEventListener("message", receive);
    };
  }, [viewport.height, ready, connect, reportHeight]);

  return (
    <div
      className={`page-frame-shell${documentView ? " page-frame-document-view" : ""}`}
    >
      {children}
      <div className="page-frame-stage">
        {inlineActions}
        {documentView ? (
          <MediaZoomControls
            label="Page zoom controls"
            trailingActions={zoomActions}
            zoomPercent={Math.round(scale * 100)}
            canZoomOut={scale > 0.1}
            canZoomIn={scale < 4}
            onZoomOut={() => setZoom(Math.max(0.1, scale - 0.25))}
            onZoomIn={() => setZoom(Math.min(4, scale + 0.25))}
            onFit={() => setZoom(undefined)}
            onActualSize={() => setZoom(1)}
            onZoomToPercent={(percent) =>
              setZoom(Math.max(0.1, Math.min(4, percent / 100)))
            }
          />
        ) : null}
        <div
          className="page-frame-viewport"
          data-interactive={interactive ? "true" : "false"}
          ref={host}
          role="region"
          aria-label={`Page preview: ${title}`}
          tabIndex={!interactive || documentView ? 0 : undefined}
          data-panel-autofocus={autoFocusTarget || undefined}
          data-fit={zoom === undefined || undefined}
          aria-describedby={!interactive ? instructions : undefined}
          style={documentView ? undefined : {
            height: ready ? fitted.displayHeight : Math.max(96, fitted.displayHeight),
          }}
          {...handlers}
        >
          <div
            className="page-frame-canvas"
            style={ready
              ? { width: layout.displayWidth, height: layout.displayHeight }
              : !documentView ? { height: fitted.displayHeight } : undefined}
          >
            {ready ? (
              <iframe
                className="page-frame-document"
                ref={frame}
                title={frameTitle}
                src={ready.url}
                sandbox="allow-scripts"
                inert={!interactive}
                tabIndex={interactive ? 0 : -1}
                allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'"
                referrerPolicy="no-referrer"
                style={{
                  width: layout.width,
                  height: layout.height,
                  transform: `scale(${layout.scale})`,
                }}
                onLoad={(event) => {
                  const context = event.currentTarget.contentWindow;
                  // A retained workspace panel moves between hosts when the
                  // responsive layout changes. The browser recreates its frame
                  // context in that case; navigation inside one context keeps
                  // its WindowProxy and remains disallowed.
                  const admission = loadGuard.current.accept(context);
                  if (admission === "rejected") {
                    frameLoadHandlers.current?.fail();
                  } else if (admission === "replacement") {
                    // Reparenting can reload a token long after it expired.
                    // Renew exact document authority for the new context.
                    setAttempt((value) => value + 1);
                  } else frameLoadHandlers.current?.loaded();
                }}
              />
            ) : (
              <div
                className="page-frame-placeholder"
                style={{ minHeight: Math.max(96, Math.min(fitted.displayHeight, 360)) }}
              >
                {state.status === "loading" ? (
                  <span role="status">Loading preview…</span>
                ) : state.status === "error" ? (
                  <>
                    <span role="alert">{state.message || "Page preview unavailable."}</span>
                    {!state.permanent && <Button
                      size="xs"
                      variant="outline"
                      onClick={() => {
                        manualActivation.current = true;
                        request();
                        setAttempt((value) => value + 1);
                      }}
                    >
                      Retry preview
                    </Button>}
                  </>
                ) : needsActivation ? (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={!enabled}
                    onClick={() => {
                      manualActivation.current = true;
                      request();
                      setAttempt((value) => value + 1);
                    }}
                  >
                    Retry preview
                  </Button>
                ) : (
                  <span role="status">Loading preview…</span>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
      {!interactive && (
        <p id={instructions} className="sr-only">
          Pinch or use + and − to zoom. Drag or use arrows to pan. Press 0 to fit.
          Press Enter or Space to interact and Escape to stop. Open in Pages for zoom buttons.
        </p>
      )}
    </div>
  );
}
