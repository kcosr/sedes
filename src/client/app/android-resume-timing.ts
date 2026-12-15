import { useLayoutEffect } from "react";
import { z } from "zod";

const eventNames = [
  "probe", "nextTask", "firstFrame", "foreground", "visible", "frameOne", "frameTwo",
  "appActive", "appVisible", "appOnline", "reconnectStreams", "sessionRefresh", "sessionInstall",
  "applicationEvent", "threadEvent", "threadCheckpoint",
  "voiceRefresh", "voiceConnect", "voiceUpdate", "appRenderToCommit", "threadRenderToCommit",
  "longTask", "longFrame", "styleAndLayout",
] as const;
const limit = 48;
const milliseconds = z.number().int().min(0).max(120_000);
export const resumeReportSchema = z.object({
  longTasksSupported: z.boolean(),
  longFramesSupported: z.boolean(),
  truncated: z.boolean(),
  events: z.array(z.object({
    name: z.enum(eventNames),
    startMilliseconds: milliseconds,
    durationMilliseconds: milliseconds.optional(),
    count: z.number().int().min(0).max(10_000).optional(),
  })).max(limit),
});

type Report = z.infer<typeof resumeReportSchema>;
type EventName = typeof eventNames[number];
type Row = Report["events"][number];
type Send = (report: Report & { id: number }) => Promise<void>;
const round = (value: number) => Math.min(120_000, Math.max(0, Math.round(value)));

// One foreground attempt per document. All hot paths are inert without a native probe.
let active: ResumeTiming | undefined;

class ResumeTiming {
  readonly report: Report = { events: [], longTasksSupported: false, longFramesSupported: false, truncated: false };
  readonly observers: PerformanceObserver[] = [];
  readonly origin: number;
  private readonly counts = new Map<EventName, number>();
  private frame?: number;
  private task?: number;
  private deadline?: number;
  private settle?: number;

  constructor(readonly id: number, wallTime: number, private readonly send: Send) {
    // Use the wall clock once to align with activity entry. All subsequent spans
    // use the browser's monotonic clock, including buffered performance entries.
    this.origin = performance.now() - (Date.now() - wallTime);
  }

  start() {
    this.add("probe");
    this.task = window.setTimeout(() => this.add("nextTask"), 0);
    this.frame = requestAnimationFrame(() => this.add("firstFrame"));
    this.deadline = window.setTimeout(() => this.finish(), 12_000);
    this.report.longTasksSupported = this.observe("longtask");
    this.report.longFramesSupported = this.observe("long-animation-frame");
  }

  private observe(type: string) {
    try {
      if (!PerformanceObserver.supportedEntryTypes.includes(type)) return false;
      const observer = new PerformanceObserver(list => this.collect(list.getEntries()));
      observer.observe({ type, buffered: true });
      this.observers.push(observer);
      return true;
    } catch { return false; }
  }

  private collect(entries: PerformanceEntry[]) {
    for (const entry of entries) {
      const end = entry.startTime + entry.duration;
      if (end <= this.origin) continue;
      const start = Math.max(this.origin, entry.startTime);
      const frame = entry.entryType === "long-animation-frame";
      this.add(frame ? "longFrame" : "longTask", start, end - start);
      if (frame && "styleAndLayoutStart" in entry && typeof entry.styleAndLayoutStart === "number"
          && entry.styleAndLayoutStart >= this.origin && entry.styleAndLayoutStart < end) {
        this.add("styleAndLayout", entry.styleAndLayoutStart, end - entry.styleAndLayoutStart);
      }
    }
  }

  add(name: EventName, start = performance.now(), duration?: number) {
    if (active !== this) return;
    const { events } = this.report;
    const count = this.counts.get(name) ?? 0;
    if (events.length >= limit || count >= 6) {
      this.report.truncated = true;
      return;
    }
    this.counts.set(name, count + 1);
    const row: Row = { name, startMilliseconds: round(start - this.origin) };
    if (duration !== undefined) row.durationMilliseconds = round(duration);
    events.push(row);
    return row;
  }

  framesComplete() {
    // Let long-task observations and work initiated by the resume settle before exporting.
    this.settle ??= window.setTimeout(() => this.finish(), 1_500);
  }

  async flush() {
    try {
      for (const observer of this.observers) this.collect(observer.takeRecords());
      const events = this.report.events.map(row => ({ ...row })).sort((a, b) => a.startMilliseconds - b.startMilliseconds);
      await this.send({ id: this.id, ...this.report, events });
    } catch { /* Copy and application startup must work even if timing is unavailable. */ }
  }

  finish(save = true) {
    if (active !== this) return;
    if (save) void this.flush();
    active = undefined;
    for (const observer of this.observers) observer.disconnect();
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    window.clearTimeout(this.task);
    window.clearTimeout(this.deadline);
    window.clearTimeout(this.settle);
  }
}

export function installResumeProbe(send: Send) {
  let latest = 0;
  const probe = (event: Event) => {
    const { id, wallTimeMilliseconds } = (event as CustomEvent).detail ?? {};
    if (!Number.isSafeInteger(id) || id <= latest || !Number.isSafeInteger(wallTimeMilliseconds)) return;
    latest = id;
    active?.finish(false);
    active = new ResumeTiming(id, wallTimeMilliseconds, send);
    active.start();
  };
  window.addEventListener("sedes:resume-probe", probe);
  return () => {
    window.removeEventListener("sedes:resume-probe", probe);
    active?.finish(false);
  };
}

export function stopResumeTiming() { active?.finish(false); }
export function flushResumeTiming() { return active?.flush(); }

export function markResumeFrame(id: number, name: "foreground" | "visible" | "frameOne" | "frameTwo") {
  if (active?.id !== id) return;
  active.add(name);
  if (name === "frameTwo") active.framesComplete();
}

export function markResumeSignal(name: "appActive" | "appVisible" | "appOnline") {
  active?.add(name);
}

export function beginResumeWork(name: EventName) {
  const trace = active;
  if (!trace) return;
  const start = performance.now();
  const row = trace.add(name, start);
  if (!row) return;
  return (count?: number) => {
    if (active !== trace) return;
    row.durationMilliseconds = round(performance.now() - start);
    if (count !== undefined) row.count = Math.min(10_000, count);
  };
}

// Production React disables Profiler. Only report renders which actually commit.
// Elapsed time includes descendants and scheduling, not just React CPU time.
export function useResumeCommit(name: "appRenderToCommit" | "threadRenderToCommit") {
  const trace = active;
  const start = trace && performance.now();
  useLayoutEffect(() => {
    if (trace && start !== undefined) trace.add(name, start, performance.now() - start);
  });
}
