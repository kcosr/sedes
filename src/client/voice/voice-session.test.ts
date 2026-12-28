import { describe, expect, it } from "vitest";
import { voiceSettings } from "./native-voice-test-fixture.js";
import { firstUpdateOverride, handsFreeHint } from "./voice-session.js";

describe("Hands-free hints", () => {
  const interrupt = voiceSettings({ audioMode: "speak", interruptByVoice: true, waitForFirstUpdate: true, autoListen: false });

  it("keeps Input silent even with playback preferences saved", () => {
    const settings = { ...interrupt, audioMode: "input" } as const;
    expect(handsFreeHint(settings)).toBe("The mic reopens after each successful send. Replies stay silent.");
    expect(firstUpdateOverride(settings)).toBeNull();
  });

  it("explains when talking over a reply is safe, even with Auto-listen off", () => {
    expect(handsFreeHint(interrupt)).toBe("The mic reopens after each successful send. Replies can play between messages. You can interrupt when the bar says “Speaking · Listening”.");
    expect(firstUpdateOverride(interrupt)).toContain("Interrupt spoken replies takes priority");
  });

  it.each([{ interruptByVoice: false }, { ttsGain: 0 }, { keepListeningByDefault: true }])(
    "allows the saved update wait when interruption between messages is unavailable with %j", patch => {
      const settings = { ...interrupt, ...patch };
      expect(firstUpdateOverride(settings)).toBeNull();
      expect(handsFreeHint(settings)).toContain("sometimes waiting for the first spoken update");
      expect(handsFreeHint(settings).includes("A pause won’t send your next recording.")).toBe(settings.keepListeningByDefault);
    });

  it.each([{ waitForFirstUpdate: false }, { readAloud: "summaries" }, { readAloud: "none" }] as const)(
    "explains queued replies in Speak without an eligible wait with %j", patch => {
      const settings = voiceSettings({ audioMode: "speak", waitForFirstUpdate: true, ...patch });
      expect(handsFreeHint(settings)).toBe("The mic reopens after each successful send. Queued replies wait until rearming ends.");
    });
});
