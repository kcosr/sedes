import { randomUUID } from "node:crypto";
import { test, expect } from "./fixtures";
import { capture, fillAndPersistDraft, sendCurrentDraft, selectDeliveryMode, selectRadixOption, expectNoPageOverflow, overlaySettled } from "./helpers";
import { configurationLifecycleImpactSchema, configurationLifecycleResultSchema, configurationSnapshotSchema } from "../../src/shared/protocol/configuration-admin.js";
import { normalizedApplicationThreadSummarySchema } from "../../src/shared/protocol/application.js";
import { normalizedThreadSnapshotSchema, type NormalizedThreadSnapshot } from "../../src/shared/protocol/conversation.js";

test("Antigravity production connection streams, stops, requests permission and reloads native history", async ({ page, request }, testInfo) => {
  const started = await request.post("/__e2e/antigravity");
  expect(started.ok(), await started.text()).toBe(true);
  const fixture = await started.json() as { origin: string; workspaceId: string; targetId: string };
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(fixture.origin);
  await expect(page.getByTestId("desktop-sidebar")).toBeVisible();
  await page.getByTestId("desktop-sidebar").getByTestId("new-thread-trigger").click();
  await expect(page.getByRole("textbox", { name: "Thread name" })).toBeVisible();
  await page.getByRole("textbox", { name: "Thread name" }).fill("Antigravity native journey");
  const created = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/api/threads") && response.status() === 201);
  await page.getByRole("button", { name: "Create thread" }).click();
  const creation = await (await created).json() as { threadId: string };
  await expect(page).toHaveURL(new RegExp(`/threads/${creation.threadId}$`));
  const composer = page.getByRole("textbox", { name: "Message Antigravity" });
  await expect(composer).toBeVisible();
  const controls = page.getByTestId("composer").getByTestId("thread-configuration");
  await selectRadixOption(page, controls.getByRole("combobox", { name: "Model", exact: true }), "Fixture Alternate");
  const effort = controls.locator('[data-setting-id="thinking_level"] [role="combobox"]');
  await selectRadixOption(page, effort, "Extra High");
  await expect(effort).toContainText("Extra High");
  await expect(controls.getByRole("combobox", { name: "Model", exact: true })).toContainText("Fixture Alternate");
  await page.getByRole("button", { name: "Thread actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Antigravity mode", exact: true }).click();
  const modes = page.getByRole("menu", { name: "Antigravity mode" });
  await expect(modes.getByRole("menuitemradio", { name: "Auto", exact: true })).toBeDisabled();
  const modeSaved = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/operations") && response.ok());
  await modes.getByRole("menuitemradio", { name: "Plan", exact: true }).click();
  await modeSaved;
  await page.reload();
  await expect(composer).toBeVisible();
  await page.getByRole("button", { name: "Thread actions", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: "Antigravity mode", exact: true })).toContainText("Plan");
  await page.keyboard.press("Escape");
  await fillAndPersistDraft(page, "wait", "Message Antigravity");
  await sendCurrentDraft(page);
  await expect(page.getByText("Streaming fixture-alt at xhigh effort in plan mode.", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Antigravity native journey", exact: true }).click();
  const title = page.getByRole("textbox", { name: "Thread title", exact: true });
  await title.fill("My Antigravity thread");
  const renamed = page.waitForResponse(response => response.request().method() === "POST" &&
    response.url().endsWith("/operations") && response.request().postDataJSON().kind === "rename");
  await title.press("Enter");
  const renameResponse = await renamed;
  expect(renameResponse.ok(), await renameResponse.text()).toBe(true);
  const renameInput = renameResponse.request().postDataJSON();
  const threadUrl = `${fixture.origin}/api/threads/${creation.threadId}`;
  const snapshot = async () => normalizedThreadSnapshotSchema.parse(
    await (await page.request.get(`${threadUrl}?activityDetail=full`)).json());
  const operationUrl = `${threadUrl}/operations`;
  const headers = { "X-CSRF-Token": (await renameResponse.request().headerValue("X-CSRF-Token"))! };
  const replay = await page.request.post(operationUrl, { data: renameInput, headers });
  expect(replay.ok(), await replay.text()).toBe(true);
  expect(await replay.json()).toEqual(await renameResponse.json());
  const collision = await page.request.post(operationUrl, {
    headers,
    data: { ...renameInput, title: "Conflicting replay" },
  });
  expect(collision.status()).toBe(409);
  await expect(page.getByRole("heading", { name: "My Antigravity thread", exact: true })).toBeVisible();
  await capture(page, testInfo, "antigravity-native-streaming.png");
  const withdrawnText = "withdraw on Stop";
  await fillAndPersistDraft(page, withdrawnText, "Message Antigravity");
  await selectDeliveryMode(page, "Steer");
  await page.getByRole("button", { name: "Send as Steer", exact: true }).click();
  const originalOutput = "Streaming fixture-alt at xhigh effort in plan mode. Steer queued.";
  await expect(page.getByText(originalOutput, { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeHidden();
  await expect.poll(async () => {
    const stopped = await snapshot();
    return { runState: stopped.runState, recovery: stopped.recovery ?? null, queue: stopped.queue };
  }).toMatchObject({ runState: "idle", recovery: null, queue: [{ state: "failed", failureReason: "not_sent",
    resolvedDeliveryMode: "steer", preview: { text: withdrawnText } }] });
  const withdrawnId = (await snapshot()).queue[0]!.deliveryOperationId;
  await page.getByRole("button", { name: `Dismiss not-sent input: ${withdrawnText}` }).click();
  await expect(composer).toBeEnabled();

  await fillAndPersistDraft(page, "permission", "Message Antigravity");
  await sendCurrentDraft(page);
  const permission = page.getByRole("dialog", { name: "Read file", exact: true });
  await expect(permission).toBeVisible();
  // The new execution persisted the withdrawn row, its own submit, then a
  // planner response. Only the new submit owns the active turn.
  await expect(page.getByText("Awaiting permission.", { exact: true })).toBeVisible();
  const running = await snapshot();
  expect(running.orderedTurnIds.map(id => running.turnsById[id]!.status)).toEqual(["interrupted", "in_progress"]);
  expect(running.activeTurnId).toBe(running.orderedTurnIds[1]);
  expect(Object.values(running.itemsById).some(item => item.kind === "user_message" && item.deliveryOperationId === withdrawnId)).toBe(false);
  await page.reload();
  await expect(permission).toHaveCount(1);
  await expect(permission).toBeVisible();
  await capture(page, testInfo, "antigravity-native-permission.png");
  await permission.getByRole("button", { name: "Allow", exact: true }).click();
  await expect(permission).toBeHidden();
  await expect(page.getByText("Permission allowed.", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeHidden();
  await capture(page, testInfo, "antigravity-native-completed.png");
  const settled = await snapshot();
  expect(settled.capabilities.backend.brand).toBe("antigravity");
  expect(settled.orderedTurnIds).toHaveLength(2);
  expect(settled.orderedTurnIds.map(id => settled.turnsById[id]!.status)).toEqual(["interrupted", "completed"]);
  await page.reload();
  await expect(page.getByText(originalOutput, { exact: true })).toBeVisible();
  const fresh = await snapshot();
  expect(fresh.runState).toBe("idle");
  expect(fresh.activeTurnId).toBeUndefined();
  expect(fresh.orderedTurnIds).toEqual(running.orderedTurnIds);
  expect(Object.values(fresh.itemsById).some(item => item.kind === "user_message" && item.deliveryOperationId === withdrawnId)).toBe(false);
  const summary = normalizedApplicationThreadSummarySchema.parse(await (await page.request.get(`${threadUrl}/summary`)).json());
  expect(summary.runState).toBe("idle");
  await expect(page.getByRole("heading", { name: "My Antigravity thread", exact: true })).toBeVisible();
  await expect(page.getByText("Permission allowed.", { exact: true })).toBeVisible();
  await expect(composer).toBeEnabled();
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeHidden();

  const model = controls.getByRole("combobox", { name: "Model", exact: true });
  await selectRadixOption(page, model, "Gemini 4 Neon");
  const quota = page.getByRole("button", { name: /Antigravity included usage/ });
  if (process.platform === "linux") {
    await expect(quota).toHaveAccessibleName(/Weekly · Gemini, 74% remaining/);
    await quota.click();
    const card = page.getByRole("dialog", { name: "Antigravity included usage" });
    await expect(card.locator(".account-usage-window")).toHaveCount(4);
    const captured = await card.locator(".account-usage-checked time").getAttribute("datetime");
    await capture(page, testInfo, "antigravity-gemini-quota.png");
    await page.keyboard.press("Escape");
    await selectRadixOption(page, model, "Claude Sonnet 5.5");
    await expect(quota).toHaveAccessibleName(/Weekly · Claude and GPT, 100% remaining/);
    await quota.click();
    await expect(card.locator(".account-usage-window").first()).toContainText("Weekly · Claude and GPT");
    await expect(card.locator(".account-usage-checked time")).toHaveAttribute("datetime", captured!);
    await page.keyboard.press("Escape");
    await selectRadixOption(page, model, "Orchestrator (Neon)");
    await expect(quota).toHaveAccessibleName(/Weekly · Gemini, 74% remaining/);
  } else {
    await expect(quota).toHaveCount(0);
  }
  await selectRadixOption(page, model, "Fixture Alternate");
  await expect(quota).toHaveCount(0);

  // A steer can be dispatched while the provider is about to ask permission,
  // without reaching native history until that permission is answered.
  const steerBeforePermission = async (text: string) => {
    await fillAndPersistDraft(page, "permission after steer", "Message Antigravity");
    await sendCurrentDraft(page);
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
    await expect(page.getByText("Waiting for a steer before requesting permission.", { exact: true }).last()).toBeVisible();
    await fillAndPersistDraft(page, text, "Message Antigravity");
    await selectDeliveryMode(page, "Steer");
    await page.getByRole("button", { name: "Send as Steer", exact: true }).click();
    await expect(permission).toBeVisible();
  };
  const steerText = "steer into permission";
  await steerBeforePermission(steerText);
  const pendingSteer = page.getByRole("region", { name: "Pending inputs" })
    .getByRole("listitem").filter({ hasText: steerText });
  const reconcile = page.getByRole("button", { name: /Reconcile (operation|delivery)/ });
  await expect.poll(async () => {
    const value = await snapshot();
    return {
      recovery: value.recovery ?? null,
      canInterrupt: value.capabilities.operations.find(({ id }) => id === "interrupt")?.available,
      queue: value.queue.map(({ state, resolvedDeliveryMode, preview }) => ({ state, resolvedDeliveryMode, text: preview.text })),
    };
  }).toEqual({
    recovery: null,
    canInterrupt: true,
    queue: [{ state: "dispatching", resolvedDeliveryMode: "steer", text: steerText }],
  });
  const [queuedSteer] = (await snapshot()).queue;
  await expect(composer).toBeEnabled();
  await expect(reconcile).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeEnabled();
  await expect(permission.getByRole("button", { name: "Reject", exact: true })).toBeEnabled();
  await page.reload();
  await expect(permission).toBeVisible();
  // The permission panel owns the space normally occupied by the pending list.
  expect((await snapshot()).queue).toMatchObject([{
    id: queuedSteer!.id, deliveryOperationId: queuedSteer!.deliveryOperationId, state: "dispatching",
  }]);
  await expect(composer).toBeEnabled();
  await expect(reconcile).toHaveCount(0);
  await capture(page, testInfo, "antigravity-steering-permission.png");
  await permission.getByRole("button", { name: "Reject", exact: true }).click();
  await expect(permission).toBeHidden();

  await expect.poll(async () => {
    const value = await snapshot();
    return {
      runState: value.runState,
      recovery: value.recovery ?? null,
      pendingPermissions: value.interactions.length,
      turnStatuses: value.orderedTurnIds.map(id => value.turnsById[id]!.status),
      queue: value.queue.map(({ id, deliveryOperationId, state, preview }) => ({
        id, deliveryOperationId, state, text: preview.text,
      })),
    };
  }).toEqual({
    runState: "idle",
    recovery: null,
    pendingPermissions: 0,
    turnStatuses: ["interrupted", "completed", "interrupted"],
    queue: [{
      id: queuedSteer!.id,
      deliveryOperationId: queuedSteer!.deliveryOperationId,
      state: "failed",
      text: steerText,
    }],
  });
  await expect(reconcile).toBeHidden();
  await expect(pendingSteer).toContainText("Not sent");
  await expect(pendingSteer).toContainText("Antigravity withdrew this input when the execution was cancelled.");
  await pendingSteer.getByRole("button", { name: `Restore queued input to composer: ${steerText}` }).click();
  await expect(pendingSteer).toBeHidden();
  await expect(page.getByText("Steer unconfirmed", { exact: true })).toBeHidden();
  await expect(composer).toBeEnabled();
  await expect(composer).toHaveText(steerText);
  await sendCurrentDraft(page);
  await expect(page.getByText("Fixture response.", { exact: true })).toBeVisible();
  await expect.poll(async () => {
    const value = await snapshot();
    return value.orderedTurnIds.map(id => value.turnsById[id]!.status);
  }).toEqual(["interrupted", "completed", "interrupted", "completed"]);
  await page.reload();
  await expect(composer).toBeEnabled();
  await expect(page.getByText("Fixture response.", { exact: true })).toBeVisible();
  await expect(page.getByText(steerText, { exact: true })).toHaveCount(1);
  await capture(page, testInfo, "antigravity-reconciled.png");

  const nextTurnSteer = "steer consumed after permission";
  await steerBeforePermission(nextTurnSteer);
  const dispatched = (await snapshot()).queue.find(({ preview }) => preview.text === nextTurnSteer);
  expect(dispatched).toMatchObject({ state: "dispatching", resolvedDeliveryMode: "steer" });
  await permission.getByRole("button", { name: "Allow", exact: true }).click();
  await expect(page.getByText("Queued steer consumed.", { exact: true })).toBeVisible();
  await expect.poll(async () => {
    const value = await snapshot();
    const matchingItems = Object.values(value.itemsById).filter(
      item => item.kind === "user_message" && item.deliveryOperationId === dispatched!.deliveryOperationId,
    );
    return {
      runState: value.runState,
      queuedCount: value.queue.length,
      turnCount: value.orderedTurnIds.length,
      matchedTurns: matchingItems.map(item => value.orderedTurnIds.indexOf(item.turnId)),
    };
  }).toEqual({ runState: "idle", queuedCount: 0, turnCount: 6, matchedTurns: [5] });
  await page.reload();
  await expect(page.getByText(nextTurnSteer, { exact: true })).toHaveCount(1);

  const beforePermissionChanges = (await snapshot()).orderedTurnIds;
  const threadActions = page.getByRole("button", { name: "Thread actions", exact: true });
  const permissionAction = page.getByRole("menuitem", { name: "Antigravity permissions", exact: true });
  const openPermissionOptions = async () => {
    await threadActions.click();
    await permissionAction.click();
    return page.getByRole("menu", { name: "Antigravity permissions" });
  };
  const changePermissionPolicy = async (action: "enable" | "disable") => {
    const menu = await openPermissionOptions();
    const saved = page.waitForResponse(response => response.request().method() === "POST" &&
      response.url() === operationUrl &&
      response.request().postDataJSON().operation?.actionId === `${action}_skip_tool_permissions`);
    await menu.getByRole("menuitemradio", {
      name: action === "enable" ? "Skip tool permission prompts" : "Use native permission policy", exact: true,
    }).click();
    const response = await saved;
    expect(response.ok(), await response.text()).toBe(true);
    await threadActions.click();
    await expect(permissionAction).toContainText(action === "enable" ? "Skip prompts" : "Native policy");
    await page.keyboard.press("Escape");
    await expect(composer).toBeEnabled();
  };

  await changePermissionPolicy("enable");
  await fillAndPersistDraft(page, "permission", "Message Antigravity");
  await sendCurrentDraft(page);
  await expect(page.getByText("Permission skipped.", { exact: true })).toBeVisible();
  await expect(permission).toBeHidden();
  await expect.poll(async () => (await snapshot()).runState).toBe("idle");
  const permissionOptions = await openPermissionOptions();
  await expect(permissionOptions.getByRole("menuitemradio", { name: "Skip tool permission prompts" })).toHaveAttribute("aria-checked", "true");
  await capture(page, testInfo, "antigravity-skip-tool-permissions.png");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");

  await changePermissionPolicy("disable");
  await fillAndPersistDraft(page, "permission", "Message Antigravity");
  await sendCurrentDraft(page);
  await expect(permission).toBeVisible();
  await permission.getByRole("button", { name: "Allow", exact: true }).click();
  await expect.poll(async () => (await snapshot()).runState).toBe("idle");
  const afterPermissionChanges = (await snapshot()).orderedTurnIds;
  expect(afterPermissionChanges).toHaveLength(beforePermissionChanges.length + 2);
  expect(afterPermissionChanges.slice(0, beforePermissionChanges.length)).toEqual(beforePermissionChanges);
});

test("Antigravity restores native permissions after backend opt-in withdrawal with queued input", async () => {
  const { AntigravityProductionFixture } = await import("../support/antigravity-production-fixture.js");
  const fixture = await AntigravityProductionFixture.create({ allowSkipToolPermissions: true });
  try {
    const threadId = await fixture.createThread();
    const operations = `/api/threads/${threadId}/operations`;
    const featureId = "antigravity.permissions";
    const changePermission = async (snapshot: NormalizedThreadSnapshot, actionId: string) => {
      const feature = snapshot.capabilities.providerFeatures.find(({ ref }) => ref.featureId === featureId);
      expect(feature?.operations.map(action => action.actionId)).toContain(actionId);
      const result = await fixture.json(operations, "POST", {
        kind: "perform", mutationId: randomUUID(), expectedThreadRevision: snapshot.thread.threadRevision,
        operation: { action: "perform_provider_feature", feature: feature!.ref, actionId,
          arguments: null, expectedMutationRevision: feature!.mutationRevision },
      });
      expect(result).toMatchObject({ status: "accepted" });
    };
    const threadWithMessage = async (message: string) => {
      const snapshot = await fixture.thread(threadId);
      return snapshot.runState === "idle" && Object.values(snapshot.itemsById)
        .some(item => item.kind === "assistant_message" && item.markdown.text === message);
    };

    await changePermission(await fixture.thread(threadId), "enable_skip_tool_permissions");
    await fixture.send(threadId, "permission");
    await expect.poll(() => threadWithMessage("Permission skipped.")).toBe(true);
    const skipped = await fixture.thread(threadId);
    expect(skipped.orderedTurnIds).toHaveLength(1);
    expect(skipped.interactions).toEqual([]);
    expect(skipped.providerFeatures.find(({ ref }) => ref.featureId === featureId)?.state)
      .toMatchObject({ kind: "object", entries: [{ key: { text: "skipToolPermissions" }, value: true }] });

    const config = configurationSnapshotSchema.parse(await fixture.json("/api/configuration"));
    const backend = config.configuration.backends.find(({ id }) => id === fixture.backendId);
    if (backend?.kind !== "antigravity") throw new Error("Antigravity fixture backend is missing.");
    backend.moduleConfiguration.allowSkipToolPermissions = false;
    const saved = configurationSnapshotSchema.parse(await fixture.json("/api/configuration", "PUT", {
      mutationId: randomUUID(), expectedRevision: config.revision, configuration: config.configuration,
    }));
    const restart = { resourceKind: "backend", resourceId: fixture.backendId, action: "restart", expectedRevision: saved.revision };
    const impact = configurationLifecycleImpactSchema.parse(await fixture.json("/api/configuration/lifecycle/impact", "POST", restart));
    const restarted = configurationLifecycleResultSchema.parse(await fixture.json("/api/configuration/lifecycle", "POST", {
      ...restart, mutationId: randomUUID(), expectedIncarnation: impact.incarnation, impactToken: impact.token,
    }));
    expect(restarted.state).toBe("applied");
    expect(restarted.runtime.incarnation).not.toBe(impact.incarnation);

    const queued = fixture.seedRetryWaitingInput(threadId, "permission");
    const recovery = await fixture.thread(threadId);
    expect(recovery).toMatchObject({
      runState: "disconnected",
      queue: [{ id: queued.id, deliveryOperationId: queued.mutationId, preview: { text: "permission" }, state: "retry_wait" }],
    });
    const restoreNative = "disable_skip_tool_permissions";
    expect(recovery.capabilities.providerFeatures.find(({ ref }) => ref.featureId === featureId)?.operations.map(({ actionId }) => actionId))
      .toEqual([restoreNative]);
    await changePermission(recovery, restoreNative);

    const restored = await fixture.thread(threadId);
    expect(restored.runState).toBe("idle");
    expect(restored.orderedTurnIds).toEqual(skipped.orderedTurnIds);
    expect(restored.queue).toEqual(recovery.queue);
    expect(await fixture.json(operations, "POST", {
      kind: "restore_queued_input", queuedInputId: queued.id, mutationId: randomUUID(),
      expectedThreadRevision: restored.thread.threadRevision, expectedDraftRevision: restored.draft.revision,
    })).toMatchObject({ status: "queue_restored", draft: { text: "permission" }, queue: [] });

    await fixture.send(threadId, "permission");
    await expect.poll(async () => (await fixture.thread(threadId)).interactions.map(({ title }) => title.text)).toEqual(["Read file"]);
    const normal = await fixture.thread(threadId);
    expect(normal.orderedTurnIds.slice(0, skipped.orderedTurnIds.length)).toEqual(skipped.orderedTurnIds);
    const permission = normal.interactions[0];
    if (permission?.kind !== "decision") throw new Error("Antigravity fixture permission decision is missing.");
    const allow = permission.actions.find(action => action.label.text === "Allow");
    expect(allow).toBeDefined();
    await fixture.json(operations, "POST", { kind: "respond", operationId: randomUUID(), interactionId: permission.id,
      response: { kind: "decision", selectedActionId: allow!.id } });
    await expect.poll(() => threadWithMessage("Permission allowed.")).toBe(true);
  } finally { await fixture.close(); }
});

test("Settings records verified retirement for one disabled local Antigravity candidate", async ({ page }, testInfo) => {
  const { AntigravityProductionFixture } = await import("../support/antigravity-production-fixture.js");
  const fixture = await AntigravityProductionFixture.create({ emptyLocalEnvironment: true });
  try {
    const { environmentId, environmentLabel, candidates } = await fixture.seedLocalRetirementCandidates();
    const first = candidates[0]!;
    const second = candidates[1]!;
    const origin = fixture.url;
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${origin}/settings/backends/${first.id}`);
    const detail = page.getByRole("region", { name: `${first.label} details`, exact: true });
    const action = detail.getByRole("button", { name: "Confirm retirement", exact: true });
    const dialog = page.getByRole("dialog", { name: `Confirm retirement of ${first.label}?`, exact: true });
    await action.click();
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
    await expect(dialog).toContainText(environmentLabel);
    await expect(dialog).toContainText(environmentId);
    await expect(dialog).toContainText(first.id);
    await expect(dialog).not.toContainText(second.id);
    await expect(dialog.getByRole("button", { name: "I verified the processes have stopped" })).toBeInViewport();
    await expectNoPageOverflow(page);
    await capture(page, testInfo, "antigravity-confirm-local-retirement-mobile.png");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    const read = async () => configurationSnapshotSchema.parse(await (await page.request.get(origin + "/api/configuration")).json());
    expect((await read()).runtimes.find(r => r.resourceId === first.id)?.supportedActions).toEqual(["confirm_retirement"]);
    await action.click();
    const response = page.waitForResponse(value => value.url() === origin + "/api/configuration/lifecycle" && value.request().method() === "POST");
    await dialog.getByRole("button", { name: "I verified the processes have stopped" }).click();
    const executed = await response;
    expect(executed.request().postDataJSON()).toMatchObject({ resourceId: first.id, action: "confirm_retirement", impactToken: expect.any(String) });
    expect(configurationLifecycleResultSchema.parse(await executed.json()).state).toBe("applied");
    await expect(action).toHaveCount(0);
    const after = await read();
    for (const candidate of candidates) expect(after.configuration.backends.find(b => b.id === candidate.id)?.enabled).toBe(false);
    expect(after.runtimes.find(r => r.resourceId === first.id)?.supportedActions).not.toContain("confirm_retirement");
    expect(after.runtimes.find(r => r.resourceId === second.id)?.supportedActions).toEqual(["confirm_retirement"]);
  } finally {
    try { await page.goto("about:blank"); }
    finally { await fixture.close(); }
  }
});

test("desktop and mobile sidebar actions preserve the running thread while updating an unopened thread", async ({ page, browserDiagnostics }, testInfo) => {
  test.slow();
  const { AntigravityProductionFixture } = await import("../support/antigravity-production-fixture.js");
  const fixture = await AntigravityProductionFixture.create();
  try {
    const selected = await fixture.createThread({ title: "Still running" });
    await fixture.send(selected, "wait");
    const selectedUrl = `${fixture.url}/threads/${selected}`;
    await page.goto(selectedUrl);
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
    const navigated: string[] = [];
    page.on("framenavigated", frame => {
      if (frame === page.mainFrame()) navigated.push(frame.url());
    });

    for (const mobile of [false, true]) {
      const surface = mobile ? "mobile" : "desktop";
      const initialTitle = `Unopened ${surface}`;
      const desiredTitle = `Renamed from ${surface}`;
      const target = await fixture.createThread({ title: initialTitle });
      if (!mobile) {
        await fixture.send(target, "hello");
        await expect.poll(async () => (await fixture.thread(target)).orderedTurnIds.length).toBe(1);
        await expect.poll(async () => (await fixture.thread(target)).runState).toBe("idle");
      }
      await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 });
      const drawer = page.getByRole("dialog", { name: "Thread navigation" });
      if (mobile) await page.getByRole("button", { name: "Open thread navigation" }).click();
      const sidebar = mobile ? drawer : page.getByTestId("desktop-sidebar");
      const row = sidebar.locator(`[data-thread-id="${target}"]`).getByTestId(/^(flat-thread-row|thread-row)$/).first();
      await expect(row).toContainText(initialTitle);
      const touch = mobile ? await page.context().newCDPSession(page) : undefined;
      if (touch) await touch.send("Emulation.setTouchEmulationEnabled", { enabled: true });
      const openMenu = async () => {
        if (!touch) {
          await row.click({ button: "right" });
          return page.getByTestId("thread-context-menu");
        }
        // CDP uses screen coordinates. Wait for the drawer to finish sliding in.
        await overlaySettled(drawer);
        const bounds = await row.boundingBox();
        if (!bounds) throw new Error("Sidebar target is outside the drawer.");
        const point = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
        await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
        const menu = page.getByTestId("thread-actions-sheet");
        await expect(menu).toBeVisible();
        await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await expect(menu).toBeVisible();
        return menu;
      };

      const requests: unknown[] = [];
      const acknowledgements: string[] = [];
      page.on("request", request => {
        if (request.url() === `${fixture.url}/api/threads/${target}/attention/dismiss`) {
          acknowledgements.push(request.postDataJSON().kind);
        }
      });
      const renameUrl = `${fixture.url}/api/threads/${target}/operations`;
      await page.route(renameUrl, async route => {
        requests.push(route.request().postDataJSON());
        if (mobile && requests.length === 1) {
          // The server commits and sends its receipt before the browser loses it.
          const response = await route.fetch();
          expect(response.ok(), await response.text()).toBe(true);
          browserDiagnostics.allowNetworkFailures = true;
          await route.abort("failed");
        } else await route.continue();
      });
      const menu = await openMenu();
      if (!mobile) await capture(page, testInfo, "background-thread-actions-desktop.png");
      await menu.getByRole("menuitem", { name: "Rename", exact: true }).click();
      const editor = sidebar.getByRole("textbox", { name: "Thread title" });
      await editor.fill(desiredTitle);
      if (!mobile) {
        // Another turn updates the same thread while the title editor stays open.
        const revision = (await fixture.thread(target)).thread.threadRevision;
        await fixture.send(target, "hello again");
        await expect.poll(async () => (await fixture.thread(target)).orderedTurnIds.length).toBe(2);
        await expect.poll(async () => (await fixture.thread(target)).runState).toBe("idle");
        expect((await fixture.thread(target)).thread.threadRevision).toBeGreaterThan(revision);
      }
      const lostReply = mobile ? page.waitForEvent("requestfailed", request => request.url() === renameUrl) : undefined;
      await editor.press("Enter");
      if (mobile) {
        expect((await lostReply)!.failure()?.errorText).toContain("ERR_FAILED");
        const feedback = page.getByRole("dialog", { name: "Rename not confirmed" });
        await expect(feedback).toBeVisible();
        await expect(feedback).toHaveAccessibleDescription(desiredTitle);
        await expect(page.getByRole("dialog", { name: "Rename not confirmed", includeHidden: true })).toHaveCount(1);
        browserDiagnostics.allowNetworkFailures = false;
        await capture(page, testInfo, "background-thread-actions-mobile.png");
        await feedback.getByRole("button", { name: "Dismiss", exact: true }).click();
        await expect(feedback).toBeHidden();
        await page.getByRole("button", { name: "Close thread navigation" }).click();
        await page.getByRole("button", { name: "Open thread navigation" }).click();
        await expect(editor).toBeHidden();
        await expect(row.getByTestId("thread-row-link")).toBeVisible();
        const reopened = await openMenu();
        await expect(reopened.getByRole("menuitem", { name: "Archive", exact: true })).toBeEnabled();
        await reopened.getByRole("menuitem", { name: "Rename", exact: true }).click();
        await expect(feedback).toHaveAccessibleDescription(desiredTitle);
        await feedback.getByRole("button", { name: "Check rename status" }).click();
        await expect(feedback).toBeHidden();
      }
      await expect(editor).toBeHidden();
      await expect(row).toContainText(desiredTitle);
      expect(requests).toHaveLength(mobile ? 2 : 1);
      if (mobile) expect(requests[1]).toEqual(requests[0]);
      expect(requests[0]).toEqual({ kind: "rename", mutationId: expect.any(String), title: desiredTitle });
      await page.unroute(renameUrl);

      const archived = page.waitForResponse(response =>
        response.request().method() === "PATCH" && response.url() === `${fixture.url}/api/threads/${target}/inventory`);
      await (await openMenu()).getByRole("menuitem", { name: "Archive", exact: true }).click();
      const response = await archived;
      expect(response.ok(), await response.text()).toBe(true);
      expect(response.request().postDataJSON()).toMatchObject({ action: "archive", expectedPendingQuestionCount: 0 });
      expect(await response.json()).toEqual({ archivedThreadIds: [target] });
      await expect(row).toBeHidden();
      await expect(page).toHaveURL(selectedUrl);
      if (mobile) await page.getByRole("button", { name: "Close thread navigation" }).click();
      await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
      expect(acknowledgements).not.toContain("unseen_completion");
      await touch?.detach();
    }
    expect(navigated.filter(url => url !== selectedUrl)).toEqual([]);
  } finally {
    try { await page.goto("about:blank"); }
    finally { await fixture.close(); }
  }
});
