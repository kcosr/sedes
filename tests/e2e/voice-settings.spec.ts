import { expect, test } from "./fixtures.js";
import { capture, createDraftThread, expectNoPageOverflow, openSedesWorkspace, overlaySettled } from "./helpers.js";
import { installVoiceFixture, publishVoiceState, voiceFixtureState } from "./voice-controls-fixture.js";

test.use({ hasTouch: true });

test("summary playback offers direct recipient replies on the mobile Voice settings page", async ({ page }, testInfo) => {
  await installVoiceFixture(page);
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto("/settings/voice");
  const readAloud = page.getByRole("combobox", { name: "Read aloud" });
  const directReplies = page.getByRole("switch", { name: "Read recipient’s direct replies" });
  await expect(readAloud).toContainText("Messages");
  await expect(directReplies).toHaveCount(0);
  await readAloud.click();
  await page.getByRole("option", { name: "Summaries" }).click();
  await expect(directReplies).not.toBeChecked();
  await directReplies.click();
  await expect(directReplies).toBeChecked();
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-settings-direct-recipient-replies.png");
});

test("Android upload quality follows optional model capabilities and preserves an unsupported selection until changed", async ({ page }, testInfo) => {
  await installVoiceFixture(page);
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto("/settings/voice");
  const quality = page.getByRole("combobox", { name: "Upload quality", exact: true });
  await expect(quality).toHaveValue("original");
  await expect(quality.locator("option")).toHaveCount(1);

  const base = voiceFixtureState();
  const serverSettings = { ...base.settings, speechProvider: "server" as const, speechEndpoint: "https://speech.example/v1", sttModel: "local-asr" };
  const catalog = { source: "server" as const, sttModels: ["local-asr"], ttsModels: [], voices: [], speed: null,
    formats: ["pcm"], audioInputFormats: { "local-asr": { binaryPcm: false, binaryOpus: false } } };
  await publishVoiceState(page, { settings: serverSettings,
    speech: { ...base.speech, catalogStatus: "ready", catalog } });
  await expect(quality.locator("option")).toHaveCount(1);
  await publishVoiceState(page, { speech: { ...base.speech, catalogStatus: "ready",
    catalog: { ...catalog, audioInputFormats: { "local-asr": { binaryPcm: true, binaryOpus: true } } } } });
  await expect(quality.locator("option")).toHaveCount(3);
  await quality.selectOption("opus_low");
  await expect(quality).toHaveValue("opus_low");
  expect(await page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "setSpeechAudioQuality"))).toEqual([
    { method: "setSpeechAudioQuality", args: { expectedConnectionGeneration: 1, expectedAudioQualityRevision: 0, audioQuality: "opus_low" } },
  ]);
  await quality.scrollIntoViewIfNeeded();
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-upload-quality-supported-360.png");

  const selectedSpeech = await page.evaluate(() => window.__voiceFixture.state.speech);
  await publishVoiceState(page, { speech: { ...selectedSpeech, catalog: null, catalogStatus: "loading" } });
  await expect(quality).toHaveValue("opus_low");
  await expect(quality).toHaveAccessibleDescription(/Checking this model’s Opus support/);
  await expect(quality).not.toHaveAttribute("aria-invalid", "true");
  await expect(quality.getByRole("option", { name: "Low bandwidth (checking support…)", exact: true })).toBeDisabled();
  await expect(page.getByText(/Choose Original to record/)).toHaveCount(0);
  await quality.scrollIntoViewIfNeeded();
  await capture(page, testInfo, "voice-upload-quality-checking-360.png");
  await publishVoiceState(page, { speech: { ...selectedSpeech, catalog: null, catalogStatus: "error", error: "Couldn’t refresh." } });
  await expect(quality).toHaveValue("opus_low");
  await expect(quality).toHaveAccessibleDescription(/Opus support is unverified/);
  await expect(quality).not.toHaveAttribute("aria-invalid", "true");
  await expect(page.getByText(/Choose Original to record/)).toHaveCount(0);
  expect(await page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "setSpeechAudioQuality"))).toHaveLength(1);
  await quality.scrollIntoViewIfNeeded();
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-upload-quality-unverified-360.png");

  await page.getByRole("combobox", { name: "Provider", exact: true }).selectOption("openai");
  await expect(quality).toHaveValue("opus_low");
  await expect(quality).toHaveAccessibleDescription(/Choose Original to record/);
  await expect(quality.getByRole("option", { name: "Low bandwidth (unavailable)", exact: true })).toBeDisabled();
  expect(await page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "setSpeechAudioQuality"))).toHaveLength(1);
  await quality.scrollIntoViewIfNeeded();
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-upload-quality-unsupported-360.png");
  await quality.selectOption("original");
  await expect(quality).toHaveValue("original");
  expect(await page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "setSpeechAudioQuality").at(-1))).toEqual({
    method: "setSpeechAudioQuality", args: { expectedConnectionGeneration: 1, expectedAudioQualityRevision: 1, audioQuality: "original" },
  });
  await publishVoiceState(page, { phase: "listening", active: { id: "recording", eventKind: "manual", threadId: null,
    threadTitle: null, recognitionThreadId: null, recognitionThreadTitle: null, automatic: false,
    recording: { id: "capture", keepListening: true, reconnecting: false } } });
  await expect(quality).toBeDisabled();
  await quality.scrollIntoViewIfNeeded();
  await capture(page, testInfo, "voice-upload-quality-recording-360.png");
});

test("Early reply playback keeps one device preference when its voice settings are hidden", async ({ page }, testInfo) => {
  await installVoiceFixture(page);
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto("/settings/voice");
  const early = page.getByRole("combobox", { name: "Early reply playback", exact: true });
  await expect(early).toHaveText("Off");
  await expect(early).toHaveAccessibleDescription(/final answers and enabled progress updates/);
  await early.tap();
  await expect(page.getByRole("listbox").getByRole("option")).toHaveCount(4);
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-early-reply-choices-360.png");
  await page.getByRole("option", { name: /^Balanced/ }).tap();
  await expect(early).toHaveText("Balanced");
  expect(await page.evaluate(() => window.__voiceFixture.calls.filter(call => call.method === "setEarlyReplyPlayback"))).toEqual([
    { method: "setEarlyReplyPlayback", args: { expectedConnectionGeneration: 1, expectedEarlyReplyRevision: 0, earlyReplyPlayback: "balanced" } },
  ]);
  const { settings } = voiceFixtureState();
  for (const [audioMode, readAloud] of [["speak", "none"], ["speak", "summaries"], ["input", "messages"], ["off", "messages"]] as const) {
    await publishVoiceState(page, { settings: { ...settings, audioMode, readAloud } });
    await expect(early).toHaveCount(0);
  }
  await publishVoiceState(page, { settings: { ...settings, audioMode: "speak", readAloud: "messages" } });
  await expect(early).toHaveText("Balanced");
  await early.scrollIntoViewIfNeeded();
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "voice-early-reply-settings-360.png");
});

test("mobile Quick settings controls voice alongside notification and reply preferences", async ({ page }, testInfo) => {
  await installVoiceFixture(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openSedesWorkspace(page);
  const threadPath = await createDraftThread(page, "Deployment review");
  await page.goto("/settings/notifications");
  const settings = page.getByTestId("settings-view");
  const recipient = settings.locator('[data-slot="settings-action-row"]').filter({ has: page.getByText("Recipient thread", { exact: true }) });
  await recipient.getByRole("button").first().click();
  await page.getByRole("dialog", { name: "Recipient thread" }).getByRole("button", { name: /^Deployment review/ }).click();
  await settings.getByRole("switch", { name: "Enable notifications", exact: true }).check();
  await settings.getByRole("switch", { name: "Send to thread: Turn completed", exact: true }).uncheck();
  const defaultView = settings.getByRole("combobox", { name: "Default reply view" });
  await defaultView.click();
  await page.getByRole("option", { name: "Full", exact: true }).click();
  await settings.getByRole("button", { name: "Save notifications", exact: true }).click();
  await expect(settings.locator('[data-slot="save-bar-status"]')).toHaveText("Saved");

  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(threadPath);
  await page.getByRole("button", { name: "Quick settings", exact: true }).click();
  const quick = page.getByRole("dialog", { name: "Quick settings" });
  await expect(quick.getByRole("switch", { name: "Notifications enabled" })).toBeChecked();
  for (const name of ["Send completed turns to thread", "Show summaries by default"]) {
    const toggle = quick.getByRole("switch", { name });
    await toggle.click();
    await expect(toggle).toBeChecked();
  }
  const voice = quick.getByRole("switch", { name: "Voice enabled" });
  await expect(voice).toBeChecked();
  await overlaySettled(quick);
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "quick-settings-mobile-voice.png");
  await voice.click();
  await expect(voice).not.toBeChecked();
  await voice.click();
  await expect(voice).toBeChecked();
});
