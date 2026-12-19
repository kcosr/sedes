import type { RealtimeTiming } from "./native-voice-plugin.js";

/** sampledAt belongs to this process's monotonic clock. Only elapsed durations cross the bridge. */
export interface RealtimeClock extends RealtimeTiming {
  readonly sampledAt: number;
  readonly phase: "audio" | "video" | "standby";
}

export function elapsedCallTime(clock: RealtimeClock, now: number): RealtimeTiming {
  const elapsed = Math.max(0, Math.floor(now) - clock.sampledAt);
  const standby = clock.phase === "standby";
  return {
    activeMilliseconds: clock.activeMilliseconds + (standby ? 0 : elapsed),
    standbyMilliseconds: clock.standbyMilliseconds + (standby ? elapsed : 0),
    videoMilliseconds: clock.videoMilliseconds + (clock.phase === "video" ? elapsed : 0),
  };
}

// GPT-Live 1.2 in US cents per minute. Video adds to the active rate. Delegated work is priced separately.
// https://developers.openai.com/api/docs/models/gpt-live-1.2
export const voiceRates = { active: 5, standby: 2, video: 2 } as const;
const minute = 60_000;

/** Round once across all phases and retain the fraction when finding the next visible cent. */
export function estimateVoiceCost(time: RealtimeTiming, phase: RealtimeClock["phase"]) {
  const weighted = time.activeMilliseconds * voiceRates.active + time.standbyMilliseconds * voiceRates.standby +
    time.videoMilliseconds * voiceRates.video;
  const cents = Math.round(weighted / minute);
  const rate = phase === "standby" ? voiceRates.standby : voiceRates.active + (phase === "video" ? voiceRates.video : 0);
  return {
    amount: "$" + (cents / 100).toFixed(2),
    nextChangeMilliseconds: Math.ceil(((cents + 0.5) * minute - weighted) / rate),
  };
}
