import { normalizedThreadSnapshotSchema } from "../../src/shared/protocol/conversation.js";
import { expect, test } from "./fixtures.js";
import {
  capture,
  openSedesWorkspace,
  selectCustomNewThreadTarget,
} from "./helpers.js";
import { exerciseClaudeParityCoverage } from "./claude-parity-coverage.js";

test("compiled Claude backend streams, settles, and reloads through normalized UI", async ({
  page,
}, testInfo) => {
  await openSedesWorkspace(page);

  const created = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/api/threads") &&
      response.status() === 201,
  );
  await page
    .getByTestId("desktop-sidebar")
    .getByTestId("new-thread-trigger")
    .click();
  await page
    .getByRole("textbox", { name: "Thread name" })
    .fill("Claude browser integration");
  await selectCustomNewThreadTarget(page, "Claude subscription · Claude");
  await page.getByRole("button", { name: "Create thread" }).click();
  await created;
  await expect(page).toHaveURL(/\/threads\/[0-9a-f-]+$/);

  const threadPath = new URL(page.url()).pathname;
  const composer = page.getByTestId("composer");
  const configuration = composer.getByTestId("thread-configuration");
  await expect(
    configuration.getByRole("combobox", { name: "Model" }),
  ).toContainText("Claude Sonnet 5");
  await expect(
    configuration.getByRole("combobox", { name: /Reasoning|Effort/ }),
  ).toContainText(/low/i);
  await expect(configuration.getByRole("combobox")).toHaveCount(2);

  const initialSnapshotResponse = await page.request.get(
    `/api${threadPath}?activityDetail=full`,
  );
  expect(initialSnapshotResponse.ok()).toBe(true);
  const initialSnapshot = normalizedThreadSnapshotSchema.parse(
    await initialSnapshotResponse.json(),
  );
  expect(initialSnapshot.capabilities.backend).toMatchObject({
    brand: "claude",
    modelLabel: { text: "Claude Sonnet 5" },
  });
  expect(initialSnapshot.capabilities.settings.map(({ id }) => id)).toEqual([
    "model",
    "thinking_level",
  ]);
  expect(initialSnapshot.capabilities.providerFeatures).toEqual([
    expect.objectContaining({
      ref: { featureId: "claude.permissions", schemaVersion: 1 },
      availability: "available",
    }),
  ]);
  const initialOperationIds = initialSnapshot.capabilities.operations.map(
    ({ id }) => id,
  );
  expect(initialOperationIds).not.toContain("clone");
  expect(initialOperationIds).not.toContain("compact");
  const initialDeliveryModes = initialSnapshot.capabilities.deliveryModes.map(
    ({ id }) => id,
  );
  expect(initialDeliveryModes).toContain("submit");
  expect(initialDeliveryModes).not.toContain("steer"); // Still an unbound draft.

  await page.getByRole("button", { name: "Thread actions" }).click();
  const threadControls = page.getByRole("menu", { name: "Thread actions" });
  await expect(threadControls).toBeVisible();
  await expect(
    threadControls.getByRole("menuitem", { name: "Compact context" }),
  ).toHaveCount(0);
  await expect(
    threadControls.getByText(/Claude execution settings/i),
  ).toHaveCount(0);
  const permissionMode = threadControls.getByRole("menuitem", {
    name: "Permission mode",
  });
  await expect(permissionMode).toContainText("Default");
  await expect(
    threadControls.getByText(/Fast mode|provider feature|tool access/i),
  ).toHaveCount(0);
  // The Claude permission modes are a submenu of radio rows.
  await permissionMode.click();
  const permissionModes = page.getByRole("menu", { name: "Permission mode" });
  await expect(
    permissionModes.getByRole("group", { name: "Permission mode" }),
  ).toBeVisible();
  await expect(
    permissionModes.getByRole("menuitemradio", { name: "Default", exact: true }),
  ).toHaveAttribute("aria-checked", "true");

  await page.keyboard.press("Escape");
  await expect(threadControls).toHaveCount(0);

  const prompt = "Exercise the Claude browser integration";
  await page.getByRole("textbox", { name: /Message Claude/ }).fill(prompt);
  const accepted = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/operations") &&
      response.ok(),
  );
  await page.getByRole("button", { name: "Send message" }).click();
  await accepted;
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  const permission = page.getByRole("dialog", {
    name: "Run fixture command?",
  });
  await expect(permission).toBeVisible();
  await expect(permission.getByTestId("interaction-prompt-code")).toContainText(
    "npm run typecheck",
  );
  const allowOnce = permission.getByTestId("decision-primary-action");
  await expect(allowOnce).toContainText("Allow once");
  await permission.getByTestId("decision-primary-menu").click();
  await capture(page, testInfo, "claude-permission-session-grant.png");
  await page
    .getByRole("menuitem", { name: "Allow for Claude session" })
    .click();
  await expect(permission).toHaveCount(0);
  const guarded = page.getByRole("dialog", { name: "Run guarded fixture command?", exact: true });
  await expect(guarded).toBeVisible();
  const guardedDeny = guarded.getByRole("button", { name: "Deny", exact: true });
  await expect(guardedDeny).toHaveCount(1);
  await expect(guardedDeny).toBeFocused();
  await expect(guarded.getByRole("button", { name: "Allow once", exact: true })).toBeVisible();
  await expect(guarded.getByTestId("decision-primary-action")).toHaveCount(0);
  await expect(guarded.getByTestId("decision-primary-menu")).toHaveCount(0);
  await expect(guarded.getByText("Allow for Claude session", { exact: true })).toHaveCount(0);
  await capture(page, testInfo, "claude-permission-default-deny.png");
  // Enter must activate the focused Deny, never the old primary approval.
  await page.keyboard.press("Enter");
  await expect(guarded).toHaveCount(0);
  const nextGuarded = page.getByRole("dialog", { name: "Run another guarded fixture command?", exact: true });
  await expect(nextGuarded).toBeVisible();
  await expect(nextGuarded.getByRole("button", { name: "Deny", exact: true })).toBeFocused();
  await expect(nextGuarded.getByTestId("decision-primary-menu")).toHaveCount(0);
  await expect(nextGuarded.getByText("Allow for Claude session", { exact: true })).toHaveCount(0);
  await nextGuarded.getByRole("button", { name: "Allow once", exact: true }).click();
  await expect(nextGuarded).toHaveCount(0);
  await expect(
    page.getByText("Claude is streaming through the normalized browser UI…", {
      exact: true,
    }),
  ).toBeVisible();
  await capture(page, testInfo, "claude-normalized-streaming.png");

  const completedText =
    "Claude completed this offline subscription-backed browser fixture.";
  await expect(page.getByText(completedText, { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Send message" }),
  ).toBeVisible();
  await expect(page.getByText(prompt, { exact: true })).toBeVisible();

  // Native conversation steering joins active work without an exact-turn request.
  await page.getByRole("textbox", { name: /Message Claude/ }).fill("Exercise Claude Steer");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  await page.getByRole("textbox", { name: /Message Claude/ }).fill("Use the revised Claude approach");
  const steerRequest = page.waitForRequest(request => request.method() === "POST" &&
    request.url().endsWith("/operations") && request.postDataJSON()?.mode === "steer");
  await capture(page, testInfo, "claude-steer-active.png");
  await page.getByRole("button", { name: "Send as Steer", exact: true }).click();
  expect((await steerRequest).postDataJSON().steerTarget).toEqual({ kind: "conversation" });
  // Claude takes the steer at its next tool boundary. It resolves there, in
  // place, while the turn still runs, and the composer can steer again.
  const messages = page.getByRole("region", { name: "Messages" });
  const pendingInputs = page.getByRole("region", { name: "Pending inputs" });
  const firstSteer = "Use the revised Claude approach", secondSteer = "Also keep the Claude tests green";
  const thirdSteer = "Mention the Claude changelog too";
  const steeredAnswer = "Claude incorporated every correction.";
  await expect(messages.getByText(firstSteer, { exact: true })).toBeVisible();
  await expect(pendingInputs.getByText(firstSteer, { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  await capture(page, testInfo, "claude-steer-taken-mid-turn.png");
  // Claude queues further steers until its next tool boundary. Several stay
  // unconfirmed at once, in order, and the composer keeps steering.
  const heldSteers = async () =>
    ((await (await page.request.get("/__e2e/claude/steers/state")).json()) as { heldCount: number }).heldCount;
  for (const [index, text] of [secondSteer, thirdSteer].entries()) {
    await page.getByRole("textbox", { name: /Message Claude/ }).fill(text);
    await expect(page.getByRole("button", { name: "Send as Steer", exact: true })).toBeEnabled();
    await page.getByRole("button", { name: "Send as Steer", exact: true }).click();
    await expect(pendingInputs.getByRole("listitem").filter({ hasText: text })).toContainText("Steering");
    await expect.poll(heldSteers).toBe(index + 1);
  }
  await expect(pendingInputs.getByRole("listitem")).toHaveText([
    new RegExp(`${secondSteer}.*Steering`), new RegExp(`${thirdSteer}.*Steering`),
  ]);
  await expect(page.getByRole("textbox", { name: /Message Claude/ })).toBeEnabled();
  await capture(page, testInfo, "claude-steers-unconfirmed.png");
  expect((await page.request.post("/__e2e/claude/steers/fold")).status()).toBe(204);
  await expect(messages.getByText(steeredAnswer, { exact: true })).toBeVisible();
  await expect(pendingInputs.getByRole("listitem")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Send message" })).toBeVisible();
  const ordered = async () => {
    const text = await messages.innerText();
    return [firstSteer, secondSteer, thirdSteer, steeredAnswer].map(value => text.indexOf(value));
  };
  expect(await ordered()).toEqual([...(await ordered())].sort((a, b) => a - b));
  await page.reload();
  await expect(messages.getByText(firstSteer, { exact: true })).toHaveCount(1);
  await expect(messages.getByText(secondSteer, { exact: true })).toHaveCount(1);
  await expect(messages.getByText(thirdSteer, { exact: true })).toHaveCount(1);
  await expect(messages.getByText(steeredAnswer, { exact: true })).toHaveCount(1);
  const reloaded = await ordered();
  expect(reloaded.every(index => index >= 0)).toBe(true);
  expect(reloaded).toEqual([...reloaded].sort((a, b) => a - b));

  // The parent is ready for ordinary input while the child remains alive.
  const input = page.getByRole("textbox", { name: /Message Claude/ });
  await input.fill("Start background fixture");
  await page.getByRole("button", { name: "Send message" }).click();
  const backgroundActivity = page.getByTestId("background-activity-status");
  await expect(backgroundActivity).toContainText("Waiting for subagent");
  await expect(backgroundActivity).toContainText("Sleep 20 seconds test");
  const startedAgent = page.getByLabel("Collaboration activity").filter({ hasText: "Started subagent · Sleep 20 seconds test" });
  await expect(startedAgent).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Send message" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  const pulse = backgroundActivity.locator(".reasoning-summary-status-dot");
  await expect.poll(() => pulse.evaluate((element) => getComputedStyle(element, "::after").animationName)).toBe("reasoning-summary-status-pulse");
  await expect.poll(() => pulse.evaluate((element) => getComputedStyle(element).animationName)).toBe("background-activity-dot-pulse");
  // Check visible changes in the core, not just a declared animation name.
  const pulseFrames = await pulse.evaluate((element) => {
    const animation = element.getAnimations().find(candidate =>
      candidate instanceof CSSAnimation && candidate.animationName === "background-activity-dot-pulse")!;
    animation.pause();
    animation.currentTime = 0;
    const bright = { opacity: Number(getComputedStyle(element).opacity), transform: getComputedStyle(element).transform };
    animation.currentTime = 750;
    const dim = { opacity: Number(getComputedStyle(element).opacity), transform: getComputedStyle(element).transform };
    animation.play();
    return { bright, dim };
  });
  expect(pulseFrames.bright.opacity - pulseFrames.dim.opacity).toBeGreaterThan(0.5);
  expect(pulseFrames.bright.transform).not.toBe(pulseFrames.dim.transform);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect.poll(() => pulse.evaluate((element) => getComputedStyle(element, "::after").animationName)).toBe("none");
  await expect.poll(() => pulse.evaluate((element) => getComputedStyle(element).animationName)).toBe("none");
  await expect.poll(() => pulse.evaluate((element) => getComputedStyle(element).opacity)).toBe("1");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect.poll(() => pulse.evaluate((element) => getComputedStyle(element, "::after").animationName)).toBe("reasoning-summary-status-pulse");
  await capture(page, testInfo, "claude-background-waiting.png");
  const desktopViewport = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(backgroundActivity).toBeVisible();
  await expect(page.getByRole("button", { name: "Send message" })).toBeVisible();
  await capture(page, testInfo, "claude-background-waiting-mobile.png");
  await page.setViewportSize(desktopViewport);

  await input.fill("Complete the background fixture");
  const backgroundFollowup = page.waitForResponse((response) =>
    response.request().method() === "POST" && response.url().endsWith("/operations"),
  );
  await page.getByRole("button", { name: "Send message" }).click();
  const backgroundFollowupResponse = await backgroundFollowup;
  expect(backgroundFollowupResponse.status()).toBe(200);
  expect(await backgroundFollowupResponse.json()).toMatchObject({ resolvedDeliveryMode: "submit" });
  await expect(backgroundActivity).toHaveCount(0);
  const completedAgent = page.getByLabel("Collaboration activity").filter({ hasText: "Subagent completed" });
  await expect(completedAgent).toHaveCount(1);
  await expect(completedAgent).toContainText("Sleep 20 seconds test");
  await expect(startedAgent).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Send message" })).toBeVisible();
  await capture(page, testInfo, "claude-background-completed.png");

  await page.getByRole("button", { name: "Thread actions" }).click();
  await expect(permissionMode).toContainText("Default");
  const permissionChanged = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/operations") &&
      response.ok(),
  );
  await permissionMode.click();
  await permissionModes
    .getByRole("menuitemradio", { name: "Don't ask", exact: true })
    .click();
  await permissionChanged;
  // Choosing a mode closes the menu; reopen it to read the new mode.
  await expect(threadControls).toHaveCount(0);
  await page.getByRole("button", { name: "Thread actions" }).click();
  await expect(permissionMode).toContainText("Don't ask");
  await page.keyboard.press("Escape");

  await page.reload();
  await expect(page).toHaveURL(threadPath);
  await expect(page.getByText(prompt, { exact: true })).toBeVisible();
  await expect(page.getByText(completedText, { exact: true }).first()).toBeVisible();
  await expect(backgroundActivity).toHaveCount(0);
  await expect(completedAgent).toHaveCount(1);
  await expect(completedAgent).toContainText("Sleep 20 seconds test");
  await expect(startedAgent).toHaveCount(1);
  await expect(
    page.getByTestId("composer").getByRole("combobox", { name: "Model" }),
  ).toContainText("Claude Sonnet 5");
  await page.getByRole("button", { name: "Thread actions" }).click();
  await expect(permissionMode).toContainText("Don't ask");
  await expect(
    threadControls.getByRole("menuitem", { name: "Compact context" }),
  ).toBeEnabled();
  await permissionMode.click();
  await expect(
    permissionModes.getByRole("menuitemradio", { name: "Don't ask", exact: true }),
  ).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("Escape");
  await expect(threadControls).toHaveCount(0);

  const restoredSnapshotResponse = await page.request.get(
    `/api${threadPath}?activityDetail=full`,
  );
  expect(restoredSnapshotResponse.ok()).toBe(true);
  const restoredSnapshot = normalizedThreadSnapshotSchema.parse(
    await restoredSnapshotResponse.json(),
  );
  expect(restoredSnapshot.capabilities.backend.brand).toBe("claude");
  expect(restoredSnapshot.capabilities.providerFeatures).toEqual([
    expect.objectContaining({
      ref: { featureId: "claude.permissions", schemaVersion: 1 },
      availability: "available",
    }),
  ]);
  expect(restoredSnapshot.providerFeatures).toEqual([
    expect.objectContaining({
      ref: { featureId: "claude.permissions", schemaVersion: 1 },
      state: expect.objectContaining({ kind: "object" }),
    }),
  ]);
  const restoredDeliveryModes = restoredSnapshot.capabilities.deliveryModes.map(
    ({ id }) => id,
  );
  expect(restoredDeliveryModes).toContain("submit");
  expect(restoredDeliveryModes).toContain("steer");
  expect(restoredSnapshot.capabilities.deliveryModes.find(mode => mode.id === "steer")?.steerTarget).toBe("conversation");
  const restoredOperationIds = restoredSnapshot.capabilities.operations.map(
    ({ id }) => id,
  );
  expect(restoredOperationIds).not.toContain("clone");
  expect(restoredOperationIds).toContain("compact");

  const compact = async () => {
    await page.getByRole("button", { name: "Thread actions" }).click();
    const response = page.waitForResponse(candidate =>
      candidate.request().method() === "POST" && candidate.url().endsWith("/operations") &&
      candidate.request().postDataJSON().kind === "perform" &&
      candidate.request().postDataJSON().operation?.action === "compact",
    );
    await threadControls.getByRole("menuitem", { name: "Compact context" }).click();
    const accepted = await response;
    expect(accepted.status()).toBe(200);
    expect(await accepted.json()).toMatchObject({ status: "accepted" });
  };
  await compact();
  const compactedSnapshotResponse = await page.request.get(`/api${threadPath}?activityDetail=full`);
  expect(compactedSnapshotResponse.ok()).toBe(true);
  const compactedSnapshot = normalizedThreadSnapshotSchema.parse(await compactedSnapshotResponse.json());
  // Compact applies the pending permission selection at its own idle boundary,
  // without requiring a separate ordinary message first.
  expect(compactedSnapshot.providerFeatures).toEqual([
    expect.objectContaining({
      ref: { featureId: "claude.permissions", schemaVersion: 1 },
      state: expect.objectContaining({ kind: "object", entries: expect.arrayContaining([
        { key: { text: "desired" }, value: { text: "dontAsk" } },
        { key: { text: "effective" }, value: { text: "dontAsk" } },
        { key: { text: "effectiveState" }, value: { text: "confirmed" } },
      ]) }),
    }),
  ]);
  const compactionMarker = messages.getByLabel("Conversation compacted");
  const summaryText = "Claude compacted the earlier browser conversation. Keep every correction, completed background task, and selected permission mode.";
  await expect(compactionMarker).toHaveCount(1);
  await compactionMarker.locator("summary").click();
  await expect(compactionMarker.getByText(summaryText, { exact: true })).toBeVisible();
  await expect(messages.getByText(summaryText, { exact: true })).toHaveCount(1);
  await expect(messages.getByText(prompt, { exact: true })).toBeVisible();
  await expect(messages.getByText(firstSteer, { exact: true })).toHaveCount(1);
  await expect(messages.getByText(steeredAnswer, { exact: true })).toHaveCount(1);
  await expect(messages.getByText("/compact", { exact: true })).toHaveCount(0);
  await capture(page, testInfo, "claude-manual-compaction.png");
  await page.reload();
  await expect(compactionMarker).toHaveCount(1);
  await compactionMarker.locator("summary").click();
  await expect(compactionMarker.getByText(summaryText, { exact: true })).toBeVisible();
  await expect(messages.getByText(prompt, { exact: true })).toBeVisible();
  await expect(messages.getByText(completedText, { exact: true }).first()).toBeVisible();
  await expect(messages.getByText(firstSteer, { exact: true })).toHaveCount(1);
  await expect(messages.getByText(secondSteer, { exact: true })).toHaveCount(1);
  await expect(messages.getByText(thirdSteer, { exact: true })).toHaveCount(1);
  await expect(completedAgent).toHaveCount(1);
  await page.getByRole("button", { name: "Thread actions" }).click();
  await threadControls.getByRole("menuitem", { name: "Session stats" }).click();
  const stats = page.getByRole("dialog", { name: "Session stats" });
  await expect(stats.getByTestId("session-stat-group").filter({ hasText: "Compactions" })
    .getByText("1", { exact: true })).toBeVisible();
  await capture(page, testInfo, "claude-manual-compaction-restored-stats.png");
  await page.keyboard.press("Escape");

  // Claude can complete a native command without changing the context. That
  // outcome must not fabricate another summary or visible user prompt.
  expect((await page.request.post("/__e2e/claude/arm-compact-noop")).status()).toBe(204);
  await compact();
  await expect(compactionMarker).toHaveCount(1);
  await expect(page.getByText("Error: No messages to compact", { exact: true })).toBeVisible();
  await expect(messages.getByText("Error: No messages to compact", { exact: true })).toHaveCount(0);
  await expect(messages.getByText("<local-command-stdout>Compacted </local-command-stdout>", { exact: true })).toHaveCount(0);
  await expect(messages.getByText("/compact", { exact: true })).toHaveCount(0);

  await input.fill("Exercise Claude Stop");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Thread actions" }).click();
  await expect(threadControls.getByRole("menuitem", { name: "Compact context" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await capture(page, testInfo, "claude-stop-working.png");
  // Two steers Claude queued but never started when Stop lands.
  const stopPending = page.getByRole("region", { name: "Pending inputs" });
  const unstarted = ["Claude never started this steer", "Nor this second steer"];
  for (const [index, text] of unstarted.entries()) {
    await input.fill(text);
    await page.getByRole("button", { name: "Send as Steer", exact: true }).click();
    await expect(stopPending.getByRole("listitem").filter({ hasText: text })).toContainText("Steering");
    await expect.poll(async () =>
      ((await (await page.request.get("/__e2e/claude/steers/state")).json()) as { heldCount: number }).heldCount,
    ).toBe(index + 1);
  }
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Send message" })).toBeVisible();
  await expect(page.getByText("[Request interrupted by user for tool use]", { exact: true })).toHaveCount(0);
  // The call Stop aborted reads as interrupted, not failed.
  const stoppedActivity = messages.getByTestId("activity-group").last();
  await expect(stoppedActivity).toHaveAttribute("data-activity-status", "interrupted");
  await expect(stoppedActivity).toContainText("1 tool call · Interrupted");
  // Stop means stop: each unstarted steer returns as not sent, never resent.
  for (const text of unstarted) {
    const row = stopPending.getByRole("listitem").filter({ hasText: text });
    await expect(row).toContainText("Not sent");
    await expect(row.getByRole("button", { name: `Restore queued input to composer: ${text}` })).toBeEnabled();
    await expect(row.getByRole("button", { name: `Dismiss not-sent input: ${text}` })).toBeEnabled();
    await expect(row.getByRole("button", { name: `Delete queued input: ${text}` })).toHaveCount(0);
    await expect(messages.getByText(text, { exact: true })).toHaveCount(0);
  }
  await capture(page, testInfo, "claude-stop-steers-not-sent.png");
  await stopPending.getByRole("button", { name: `Dismiss not-sent input: ${unstarted[0]}` }).click();
  await expect(stopPending.getByRole("listitem").filter({ hasText: unstarted[0]! })).toHaveCount(0);
  await expect(stopPending.getByRole("listitem").filter({ hasText: unstarted[1]! })).toContainText("Not sent");
  await stopPending.getByRole("button", { name: `Restore queued input to composer: ${unstarted[1]}` }).click();
  await expect(stopPending.getByRole("listitem")).toHaveCount(0);
  await expect(input).toHaveText(unstarted[1]!);
  await page.reload();
  // Restore returned the text to the durable draft; nothing was sent.
  await expect(input).toHaveText(unstarted[1]!);
  await expect(page.getByRole("button", { name: "Send message" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  await expect(page.getByText("[Request interrupted by user for tool use]", { exact: true })).toHaveCount(0);
  for (const text of unstarted) await expect(messages.getByText(text, { exact: true })).toHaveCount(0);
  await expect(messages.getByTestId("activity-group").last()).toHaveAttribute("data-activity-status", "interrupted");
  await capture(page, testInfo, "claude-stop-restored.png");
});

test("Claude sends native images and restores semantic tool activity", async ({
  page,
  browserDiagnostics,
}, testInfo) =>
  exerciseClaudeParityCoverage({ page, browserDiagnostics }, testInfo));
