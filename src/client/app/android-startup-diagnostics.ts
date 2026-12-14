import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import { z } from "zod";
import { isAndroidClient } from "./client-platform.js";
import {
  flushResumeTiming, installResumeProbe, markResumeFrame, resumeReportSchema, stopResumeTiming,
} from "./android-resume-timing.js";

const milliseconds = z.number().int().nonnegative();
const startupLog = z.object({
  enabled: z.boolean(),
  maximumEntries: z.literal(20),
  entries: z.array(z.object({
    kind: z.enum(["create", "recreate", "restart", "resume"]),
    wallTimeMilliseconds: milliseconds,
    processAgeMilliseconds: milliseconds,
    sincePauseMilliseconds: milliseconds.optional(),
    webWork: resumeReportSchema.optional(),
    milestonesMilliseconds: z.partialRecord(z.enum([
      "bridgeStart", "bridgeReady", "activityStarted", "resumeStart", "resumeEnd", "windowFocus",
      "probeSent", "probeReturned", "foregroundSent", "resumeVisualReady",
      "frameSubmitted", "pageStarted", "pageCommitVisible", "pageLoaded", "rendererGone",
      "webBootstrap", "webResumed", "reactCommit", "webVisible", "webFrames", "visualReady",
    ]), milliseconds),
  })).max(20),
});

export type AndroidStartupLog = z.infer<typeof startupLog> | { status: "unavailable" };
type Attempt = { id: number };
type WebMark = "webResumed" | "reactCommit" | "webVisible" | "webFrames";

interface StartupPlugin {
  read(): Promise<unknown>;
  clear(): Promise<void>;
  setEnabled(options: { enabled: boolean }): Promise<unknown>;
  bootstrap(): Promise<Attempt>;
  addListener(event: "foreground", callback: (attempt: Attempt) => void): Promise<PluginListenerHandle>;
  mark(options: Attempt & { event: WebMark }): Promise<void>;
  report(options: Attempt & z.infer<typeof resumeReportSchema>): Promise<void>;
}

const plugin = registerPlugin<StartupPlugin>("StartupDiagnostics");

export function hasAndroidStartupDiagnostics(): boolean {
  return isAndroidClient() && Capacitor.isPluginAvailable("StartupDiagnostics");
}

export async function readAndroidStartupLog(): Promise<AndroidStartupLog | undefined> {
  if (!hasAndroidStartupDiagnostics()) return undefined;
  try {
    await flushResumeTiming();
    return startupLog.parse(await plugin.read());
  }
  catch { return { status: "unavailable" }; }
}

export async function setAndroidStartupEnabled(enabled: boolean): Promise<boolean> {
  if (!enabled) {
    const pending = flushResumeTiming();
    if (pending) await pending;
  }
  const saved = startupLog.parse(await plugin.setEnabled({ enabled })).enabled;
  if (!saved) stopResumeTiming();
  return saved;
}

export async function clearAndroidStartupLog(): Promise<void> {
  if (hasAndroidStartupDiagnostics()) {
    await plugin.clear();
    stopResumeTiming();
  }
}

/** Install before React or authentication. Android owns the opt-in and the attempt clock. */
export function installAndroidStartupDiagnostics() {
  if (!hasAndroidStartupDiagnostics()) return;
  let disposed = false;
  let frame: number | undefined;
  let latest = 0;
  let waitingForVisibility = false;

  async function mark(id: number, event: WebMark) {
    try { await plugin.mark({ id, event }); } catch { /* Observational only. */ }
  }

  function visible() {
    if (!waitingForVisibility || document.visibilityState !== "visible") return;
    waitingForVisibility = false;
    document.removeEventListener("visibilitychange", visible);
    const id = latest;
    markResumeFrame(id, "visible");
    void mark(id, "webVisible");
    frame = requestAnimationFrame(() => {
      markResumeFrame(id, "frameOne");
      frame = requestAnimationFrame(() => {
        frame = undefined;
        if (!disposed && latest === id) {
          markResumeFrame(id, "frameTwo");
          void mark(id, "webFrames");
        }
      });
    });
  }

  function observe({ id }: Attempt, event: "reactCommit" | "webResumed") {
    if (disposed || !id || id < latest) return;
    latest = id;
    if (event === "webResumed") markResumeFrame(id, "foreground");
    void mark(id, event);
    if (frame !== undefined) cancelAnimationFrame(frame);
    waitingForVisibility = true;
    document.addEventListener("visibilitychange", visible);
    visible();
  }

  try {
    const listener = plugin.addListener("foreground", attempt => observe(attempt, "webResumed"))
      .catch(() => undefined);
    const initial = plugin.bootstrap().catch(() => undefined);
    const removeProbe = installResumeProbe(report => plugin.report(report));
    return {
      reactCommitted() {
        void initial.then(attempt => { if (attempt) observe(attempt, "reactCommit"); });
      },
      dispose() {
        disposed = true;
        removeProbe();
        document.removeEventListener("visibilitychange", visible);
        if (frame !== undefined) cancelAnimationFrame(frame);
        void listener.then(handle => handle?.remove()).catch(() => {});
      },
    };
  } catch { return; }
}
