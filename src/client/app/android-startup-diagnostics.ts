import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import { z } from "zod";
import { isAndroidClient } from "./client-platform.js";

const milliseconds = z.number().int().nonnegative();
const startupLog = z.object({
  enabled: z.boolean(),
  maximumEntries: z.literal(20),
  entries: z.array(z.object({
    kind: z.enum(["create", "recreate", "restart", "resume"]),
    wallTimeMilliseconds: milliseconds,
    processAgeMilliseconds: milliseconds,
    sincePauseMilliseconds: milliseconds.optional(),
    milestonesMilliseconds: z.partialRecord(z.enum([
      "bridgeStart", "bridgeReady", "activityStarted", "resumeStart", "resumeEnd", "windowFocus",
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
}

const plugin = registerPlugin<StartupPlugin>("StartupDiagnostics");

export function hasAndroidStartupDiagnostics(): boolean {
  return isAndroidClient() && Capacitor.isPluginAvailable("StartupDiagnostics");
}

export async function readAndroidStartupLog(): Promise<AndroidStartupLog | undefined> {
  if (!hasAndroidStartupDiagnostics()) return undefined;
  try { return startupLog.parse(await plugin.read()); }
  catch { return { status: "unavailable" }; }
}

export async function setAndroidStartupEnabled(enabled: boolean): Promise<boolean> {
  return startupLog.parse(await plugin.setEnabled({ enabled })).enabled;
}

export async function clearAndroidStartupLog(): Promise<void> {
  if (hasAndroidStartupDiagnostics()) await plugin.clear();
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
    void mark(id, "webVisible");
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        frame = undefined;
        if (!disposed && latest === id) void mark(id, "webFrames");
      });
    });
  }

  function observe({ id }: Attempt, event: "reactCommit" | "webResumed") {
    if (disposed || !id || id < latest) return;
    latest = id;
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
    return {
      reactCommitted() {
        void initial.then(attempt => { if (attempt) observe(attempt, "reactCommit"); });
      },
      dispose() {
        disposed = true;
        document.removeEventListener("visibilitychange", visible);
        if (frame !== undefined) cancelAnimationFrame(frame);
        void listener.then(handle => handle?.remove()).catch(() => {});
      },
    };
  } catch { return; }
}
