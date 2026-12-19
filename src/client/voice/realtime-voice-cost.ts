import type { RealtimeTiming } from "./native-voice-plugin.js";

/** sampledAt belongs to this process's monotonic clock. Only elapsed durations cross the bridge. */
export interface RealtimeClock extends RealtimeTiming {
  readonly sampledAt: number;
}

export function elapsedCallTime(clock: RealtimeClock, standby: boolean, now: number): RealtimeTiming {
  const elapsed = Math.max(0, Math.floor(now) - clock.sampledAt);
  return {
    activeMilliseconds: clock.activeMilliseconds + (standby ? 0 : elapsed),
    standbyMilliseconds: clock.standbyMilliseconds + (standby ? elapsed : 0),
  };
}

// GPT-Live 1.2 audio duration, in US cents per minute. Delegated work is priced separately.
// https://developers.openai.com/api/docs/models/gpt-live-1.2
export const voiceRates = { active: 5, standby: 2 } as const;
const minute = 60_000;

/** Round once across both phases and retain the fraction when finding the next visible cent. */
export function estimateVoiceCost(time: RealtimeTiming, standby: boolean) {
  const weighted = time.activeMilliseconds * voiceRates.active + time.standbyMilliseconds * voiceRates.standby;
  const cents = Math.round(weighted / minute);
  const rate = standby ? voiceRates.standby : voiceRates.active;
  return {
    amount: "$" + (cents / 100).toFixed(2),
    nextChangeMilliseconds: Math.ceil(((cents + 0.5) * minute - weighted) / rate),
  };
}
