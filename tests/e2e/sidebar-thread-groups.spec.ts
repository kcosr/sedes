import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { loadE2ERunContext } from "./run-context.js";
import type { Locator, Page } from "@playwright/test";
import {
  normalizedApplicationSessionSchema,
  normalizedApplicationSnapshotSchema,
  applicationPreferencesSchema,
  type ApplicationEventEnvelope,
  type NormalizedApplicationEvent,
  taskMutationResultSchema,
  threadGroupMutationResultSchema,
} from "../../src/shared/index.js";
import { configurationSnapshotSchema } from "../../src/shared/protocol/configuration-admin.js";
import { expect, test } from "./fixtures";
import {
  openSettingsPage,
  returnFromSettings,
  capture,
  expectNoPageOverflow,
  fillAndPersistDraft,
  openSedesWorkspace,
  openWorkspaceDirectory,
  overlaySettled,
  selectCustomNewThreadTarget,
  selectRadixOption,
  sendCurrentDraft,
} from "./helpers";

async function createNamedDraft(page: Page, title: string): Promise<string> {
  const sidebar = page.getByTestId("desktop-sidebar");
  await sidebar.getByTestId("new-thread-trigger").click();
  const creation = page.getByRole("dialog", { name: "New thread" });
  await creation.getByRole("textbox", { name: "Thread name" }).fill(title);
  await selectCustomNewThreadTarget(page, "Pi SDK");
  const created = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/api/threads") &&
      response.status() === 201,
  );
  await creation.getByRole("button", { name: "Create thread" }).click();
  const result = (await (await created).json()) as { threadId: string };
  await expect(page).toHaveURL(new RegExp(`/threads/${result.threadId}$`));
  return result.threadId;
}

async function currentSession(page: Page) {
  const response = await page.request.get("/api/application/session");
  expect(response.ok()).toBe(true);
  return normalizedApplicationSessionSchema.parse(await response.json());
}

async function currentSnapshot(page: Page) {
  const response = await page.request.get("/api/application/snapshot");
  expect(response.ok()).toBe(true);
  return normalizedApplicationSnapshotSchema.parse(await response.json());
}

async function setAutomaticModelRetry(
  page: Page,
  enabled: boolean,
  csrfToken: string,
): Promise<boolean> {
  const response = await page.request.get("/api/application/preferences");
  expect(response.ok()).toBe(true);
  const current = applicationPreferencesSchema.parse(await response.json());
  const updated = await page.request.put("/api/application/preferences", {
    headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
    data: {
      showOpenAIComposerSkills: current.showOpenAIComposerSkills,
      showDelegatedUnread: current.showDelegatedUnread,
      autoRetryModelFailures: enabled,
      realtimeDelegationSpeech: current.realtimeDelegationSpeech,
      realtimeAnswerCasualQuestions: current.realtimeAnswerCasualQuestions,
      realtimeReplyMode: current.realtimeReplyMode,
      realtimeHandoffAcknowledgment: current.realtimeHandoffAcknowledgment,
      realtimeInactivityMinutes: current.realtimeInactivityMinutes,
      realtimeStandbyEnabled: current.realtimeStandbyEnabled,
      realtimeSpeechEagerness: current.realtimeSpeechEagerness,
      realtimeCallStartup: current.realtimeCallStartup,
      realtimeCallVoice: current.realtimeCallVoice,
      realtimeConversationalTone: current.realtimeConversationalTone,
      realtimeStandbySeconds: current.realtimeStandbySeconds,
      realtimeResponsesModel: current.realtimeResponsesModel,
      realtimeResponsesReasoningEffort: current.realtimeResponsesReasoningEffort,
      expectedRevision: current.revision,
    },
  });
  expect(updated.ok()).toBe(true);
  return current.autoRetryModelFailures;
}

async function pickerContext(page: Page, threadId: string) {
  const snapshot = await currentSnapshot(page);
  const thread = snapshot.threads.find(({ id }) => id === threadId);
  const workspace = snapshot.workspaces.find(({ id }) => id === thread?.workspaceId);
  const project = snapshot.projects.find(({ id }) => id === workspace?.projectId);
  const environment = snapshot.environments.find(({ id }) => id === workspace?.environmentId);
  if (!project || !environment) throw new Error("thread_picker_context_missing");
  return { project, environment: environment.label.text, environmentId: environment.id };
}

async function renameEnvironment(page: Page, environmentId: string, label: string, csrfToken: string): Promise<void> {
  const response = await page.request.get("/api/configuration");
  expect(response.ok()).toBe(true);
  const snapshot = configurationSnapshotSchema.parse(await response.json());
  const environment = snapshot.configuration.executionEnvironments.find(({ id }) => id === environmentId);
  if (!environment) throw new Error("thread_picker_environment_missing");
  if (environment.label === label) return;
  const saved = await page.request.put("/api/configuration", {
    headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
    data: {
      mutationId: randomUUID(),
      expectedRevision: snapshot.revision,
      configuration: {
        ...snapshot.configuration,
        executionEnvironments: snapshot.configuration.executionEnvironments.map((entry) =>
          entry.id === environmentId ? { ...entry, label } : entry),
      },
    },
  });
  expect(saved.status()).toBe(200);
}

async function expectPickerContextLayout(
  option: Locator,
  context: { readonly project: string; readonly environment: string },
  layout: "flow" | "two-lines",
  options: {
    readonly requireProjectTruncation?: boolean;
    readonly requireEnvironmentTruncation?: boolean;
    readonly environmentFullyVisible?: boolean;
    readonly compactLabels?: boolean;
  } = {},
): Promise<void> {
  const project = option.locator(".composer-thread-picker-project");
  const environment = option.locator(".composer-thread-picker-environment");
  await expect(project).toHaveText(context.project);
  await expect(project).toHaveAttribute("title", context.project);
  await expect(environment).toHaveText(context.environment);
  await expect(environment).toHaveAttribute("title", context.environment);
  const geometry = await option.evaluate((element) => {
    const box = (selector: string) => {
      const target = element.querySelector<HTMLElement>(selector);
      if (!target) throw new Error(`thread_picker_geometry_missing:${selector}`);
      const bounds = target.getBoundingClientRect();
      const text = document.createRange();
      text.selectNodeContents(target);
      return {
        left: bounds.left,
        right: bounds.right,
        top: bounds.top,
        bottom: bounds.bottom,
        center: bounds.top + bounds.height / 2,
        clientWidth: target.clientWidth,
        scrollWidth: target.scrollWidth,
        textRight: text.getBoundingClientRect().right,
      };
    };
    const row = element.getBoundingClientRect();
    return {
      row: { left: row.left, right: row.right },
      title: box(".composer-thread-picker-title"),
      context: box(".composer-thread-picker-context"),
      project: box(".composer-thread-picker-project"),
      projectText: box(".composer-thread-picker-project > .truncate"),
      environment: box(".composer-thread-picker-environment"),
      environmentText: box(".composer-thread-picker-environment > .truncate"),
      status: box(".flat-row-glyph"),
      provider: box("[data-backend-brand]"),
    };
  });
  expect(geometry.status.right).toBeLessThanOrEqual(geometry.provider.left);
  expect(geometry.provider.right).toBeLessThanOrEqual(geometry.title.left);
  expect(Math.abs(geometry.title.center - geometry.provider.center)).toBeLessThanOrEqual(2);
  expect(Math.abs(geometry.project.center - geometry.environment.center)).toBeLessThanOrEqual(2);
  const locationGap = geometry.environment.left - geometry.project.right;
  expect(locationGap).toBeGreaterThanOrEqual(8);
  expect(locationGap).toBeLessThanOrEqual(16);
  expect(geometry.project.left).toBeGreaterThanOrEqual(geometry.row.left);
  expect(geometry.environment.right).toBeLessThanOrEqual(geometry.row.right);
  if (options.environmentFullyVisible ?? true) {
    expect(geometry.environmentText.scrollWidth).toBeLessThanOrEqual(geometry.environmentText.clientWidth);
  }
  if (options.requireProjectTruncation) {
    expect(geometry.projectText.scrollWidth).toBeGreaterThan(geometry.projectText.clientWidth);
    expect(geometry.row.right - geometry.environment.right).toBeLessThanOrEqual(12);
  }
  if (options.compactLabels) {
    expect(geometry.projectText.scrollWidth).toBeLessThanOrEqual(geometry.projectText.clientWidth);
    expect(geometry.environment.left - geometry.projectText.textRight).toBeLessThanOrEqual(16);
  }
  if (options.requireEnvironmentTruncation) {
    expect(geometry.environmentText.scrollWidth).toBeGreaterThan(geometry.environmentText.clientWidth);
    expect(geometry.row.right - geometry.environment.right).toBeLessThanOrEqual(12);
  }
  if (layout === "flow") {
    if (geometry.projectText.scrollWidth > geometry.projectText.clientWidth || geometry.environmentText.scrollWidth > geometry.environmentText.clientWidth) {
      // Ellipsis must use the row's available space rather than an arbitrary
      // field cap that clips a label while leaving room unused on its right.
      expect(geometry.row.right - geometry.context.right).toBeLessThanOrEqual(12);
    }
    expect(Math.abs(geometry.title.center - geometry.context.center)).toBeLessThanOrEqual(2);
    const contextGap = geometry.project.left - geometry.title.right;
    expect(contextGap).toBeGreaterThanOrEqual(8);
    expect(contextGap).toBeLessThanOrEqual(16);
    if (options.compactLabels) {
      expect(geometry.project.left - geometry.title.textRight).toBeLessThanOrEqual(16);
    }
  } else {
    expect(geometry.project.top).toBeGreaterThanOrEqual(geometry.title.bottom);
    expect(Math.abs(geometry.title.left - geometry.project.left)).toBeLessThanOrEqual(1);
  }
}

async function assignGroup(
  page: Page,
  firstThreadId: string,
  secondThreadId: string,
  name: string,
): Promise<string> {
  const [session, initial] = await Promise.all([
    currentSession(page),
    currentSnapshot(page),
  ]);
  const first = initial.threads.find(({ id }) => id === firstThreadId);
  expect(first).toBeDefined();
  if (!first) throw new Error("thread_group_first_thread_missing");

  const created = await page.request.patch(
    `/api/threads/${firstThreadId}/group`,
    {
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": session.csrfToken,
      },
      data: {
        action: "create",
        name,
        members: [{ threadId: firstThreadId, expectedRevision: first.groupAssignmentRevision }],
        mutationId: randomUUID(),
      },
    },
  );
  expect(created.status()).toBe(200);
  const groupId = threadGroupMutationResultSchema.parse(
    await created.json(),
  ).groupId;
  expect(groupId).not.toBeNull();
  if (!groupId) throw new Error("thread_group_create_missing_id");

  const afterCreate = await currentSnapshot(page);
  const second = afterCreate.threads.find(
    ({ id }) => id === secondThreadId,
  );
  expect(second).toBeDefined();
  if (!second) throw new Error("thread_group_second_thread_missing");
  const assigned = await page.request.patch(
    `/api/threads/${secondThreadId}/group`,
    {
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": session.csrfToken,
      },
      data: {
        action: "assign",
        groupId,
        expectedRevision: second.groupAssignmentRevision,
        mutationId: randomUUID(),
      },
    },
  );
  expect(assigned.status()).toBe(200);
  return groupId;
}

async function assignExistingGroup(
  page: Page,
  threadId: string,
  groupId: string,
): Promise<void> {
  const [session, snapshot] = await Promise.all([
    currentSession(page),
    currentSnapshot(page),
  ]);
  const thread = snapshot.threads.find(({ id }) => id === threadId);
  expect(thread).toBeDefined();
  if (!thread) throw new Error("thread_group_assignment_thread_missing");
  const assigned = await page.request.patch(`/api/threads/${threadId}/group`, {
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": session.csrfToken,
    },
    data: {
      action: "assign",
      groupId,
      expectedRevision: thread.groupAssignmentRevision,
      mutationId: randomUUID(),
    },
  });
  expect(assigned.status()).toBe(200);
}

async function expectInventoryStates(
  page: Page,
  expected: Readonly<
    Record<string, "active" | "snoozed" | "parked" | "settled" | "archived">
  >,
): Promise<void> {
  await expect
    .poll(async () => {
      const snapshot = await currentSnapshot(page);
      return Object.fromEntries(
        Object.keys(expected).map((threadId) => [
          threadId,
          snapshot.threads.find(({ id }) => id === threadId)
            ?.inventoryState,
        ]),
      );
    })
    .toEqual(expected);
}

async function transitionInventory(
  page: Page,
  threadId: string,
  action: "snooze" | "wake" | "park" | "settle",
): Promise<void> {
  const [session, snapshot] = await Promise.all([
    currentSession(page),
    currentSnapshot(page),
  ]);
  const thread = snapshot.threads.find(({ id }) => id === threadId);
  expect(thread).toBeDefined();
  if (!thread) throw new Error("inventory_transition_thread_missing");
  const response = await page.request.patch(
    `/api/threads/${threadId}/inventory`,
    {
      headers: {
        "Content-Type": "application/json",
        "X-CSRF-Token": session.csrfToken,
      },
      data: {
        action,
        expectedRevision: thread.inventoryRevision,
        mutationId: randomUUID(),
        ...(action === "park" ? { expectedStashedPromptCount: thread.stashedPromptCount } : {}),
        ...(action === "snooze"
          ? { snoozedUntil: new Date(Date.now() + 3_600_000).toISOString() }
          : {}),
      },
    },
  );
  expect(response.status()).toBe(204);
}

async function chooseThreadGroups(page: Page, sidebar: Locator): Promise<void> {
  // Choosing a grouping closes the menu; the next press on the trigger
  // reopens it even while the closing menu still fades out.
  await sidebar.getByTestId("view-options-trigger").click();
  await page
    .getByRole("group", { name: "Group by" })
    .getByRole("menuitemradio", { name: "Timeline" })
    .click();
  await sidebar.getByTestId("view-options-trigger").click();
  await page
    .getByRole("group", { name: "Stack by" })
    .getByRole("menuitemradio", { name: "Thread groups" })
    .click();
  await expect(page.getByRole("menu", { name: "View options" })).toBeHidden();
  await expect(sidebar.getByTestId("view-options-trigger")).toBeVisible();
}

async function dragThreadOver(page: Page, source: Locator, target: Locator): Promise<void> {
  await source.hover();
  await page.mouse.down();
  await target.hover();
  await target.hover(); // A second move delivers dragover after dragstart.
  await expect(target).toHaveAttribute("data-thread-drop-target", "true");
  await expect(target.getByTestId("flat-thread-row")).toHaveCSS("outline-width", "2px");
}

test("dragging individual threads creates a group and adds to its stack", async ({ page, browserDiagnostics }, testInfo) => {
  const groupChanges: Extract<NormalizedApplicationEvent, { type: "thread_groups_changed" }>[] = [];
  // Start each observation at its PATCH. A client that rejects the delta
  // can still render the correct stack after reopening the application stream.
  let refreshesSinceGroupPatch: string[] | undefined;
  const network = await page.context().newCDPSession(page);
  await network.send("Network.enable");
  network.on("Network.requestWillBeSent", ({ request }) => {
    const path = new URL(request.url).pathname;
    if (request.method === "PATCH" && /^\/api\/threads\/[^/]+\/group$/u.test(path)) {
      refreshesSinceGroupPatch = [];
    } else if (path === "/api/application/events") {
      refreshesSinceGroupPatch?.push("application stream opened");
    }
  });
  network.on("Network.eventSourceMessageReceived", ({ eventName, data }) => {
    if (eventName !== "application") return;
    const { event } = JSON.parse(data) as ApplicationEventEnvelope;
    if (event.type === "snapshot") refreshesSinceGroupPatch?.push("snapshot received");
    if (event.type === "thread_groups_changed") groupChanges.push(event);
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSedesWorkspace(page);
  // Native discovery titles include the checkout name, so use a unique search marker.
  const sourceMarker = randomUUID();
  const sourceTitle = `Drag source thread ${sourceMarker}`;
  const sourceId = await createNamedDraft(page, sourceTitle);
  const targetId = await createNamedDraft(page, "Drag target group");
  const thirdId = await createNamedDraft(page, "Add third thread");
  const initialContext = await pickerContext(page, targetId);
  const projectName = "Reference selector interface preview with a deliberately long project name";
  const session = await currentSession(page);
  let environmentNeedsRestore = false;
  let previousAutomaticRetry: boolean | undefined;
  try {
    const renamed = await page.request.patch(`/api/projects/${initialContext.project.id}`, {
      headers: { "Content-Type": "application/json", "X-CSRF-Token": session.csrfToken },
      data: { name: projectName, expectedRevision: initialContext.project.revision },
    });
    expect(renamed.status()).toBe(200);
    const context = { project: projectName, environment: initialContext.environment };
    const sidebar = page.getByTestId("desktop-sidebar");
    await chooseThreadGroups(page, sidebar);
    const source = sidebar.locator(`[data-thread-id="${sourceId}"]`);
    const target = sidebar.locator(`[data-thread-id="${targetId}"]`);
    await expect(source).toHaveAttribute("draggable", "true");
    const composer = page.getByTestId("composer");
    const message = composer.getByRole("textbox");
    await message.fill("Compare both.");
    const lineStart = await message.evaluate(element => {
      const range = document.createRange();
      range.setStart(element.firstChild!, 0);
      range.collapse(true);
      const caret = range.getBoundingClientRect();
      return { x: caret.left, y: caret.top + caret.height / 2 };
    });
    await page.mouse.click(lineStart.x, lineStart.y);
    await expect.poll(() => message.evaluate(element => element.ownerDocument.getSelection()?.focusOffset)).toBe(0);
    const bounds = (await composer.boundingBox())!;
    const editorBounds = (await message.boundingBox())!;
    const gutter = { x: 5, y: bounds.height - 5 };
    expect(bounds.y + gutter.y).toBeGreaterThan(editorBounds.y + editorBounds.height);
    await source.dragTo(composer, { targetPosition: gutter });
    const dropped = message.locator(`[data-thread-reference-id="${sourceId}"]`);
    await expect(dropped).toContainText(sourceTitle);
    await expect(message).toHaveText(new RegExp(`^${sourceTitle}\\s*Compare both\\.$`, "u"));
    await message.fill("Compare ");
    await message.pressSequentially("@");
    const desktopPicker = page.getByRole("dialog", { name: "Reference a thread" }).and(page.locator('[data-state="open"]'));
    const choices = desktopPicker.getByRole("option");
    await expect(choices.nth(2)).toBeVisible();
    await message.press("ArrowDown");
    await message.press("ArrowDown");
    await expect(choices.nth(2)).toHaveAttribute("aria-selected", "true");
    await expect(message).toBeFocused();
    await message.press("ArrowUp");
    await expect(choices.nth(1)).toHaveAttribute("aria-selected", "true");
    const desktopList = desktopPicker.locator(".composer-thread-picker-list");
    expect((await desktopList.boundingBox())!.width).toBeGreaterThan(620);
    await expectPickerContextLayout(choices.nth(1), context, "flow");
    await capture(page, testInfo, "thread-reference-composer-picker-desktop.png");
    await page.setViewportSize({ width: 900, height: 900 });
    await expect(sidebar).toBeVisible();
    await expect.poll(async () => (await desktopList.boundingBox())!.width).toBeLessThanOrEqual(620);
    await expectPickerContextLayout(choices.nth(1), context, "two-lines", { requireProjectTruncation: true });
    await expect(message).toBeFocused();
    await expectNoPageOverflow(page);
    await capture(page, testInfo, "thread-reference-composer-picker-narrow-desktop.png");
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect.poll(async () => (await desktopList.boundingBox())!.width).toBeGreaterThan(620);
    await page.keyboard.press("Escape");
    await expect(message).toBeFocused();
    await expect(message).toHaveText("Compare @");
    await message.fill("Compare ");
    await message.fill("Compare @interface");
    await expect(desktopPicker.getByRole("option", { name: "All threads…" })).toBeVisible();
    await expect(desktopPicker.getByRole("option", { name: "Drag target group", exact: true })).toBeVisible();
    await expect(message).toBeFocused();
    await message.fill(`Compare @${context.environment}`);
    await expect(desktopPicker.getByRole("option", { name: "All threads…" })).toBeVisible();
    await expect(desktopPicker.getByRole("option", { name: "Drag target group", exact: true })).toBeVisible();
    await expect(message).toBeFocused();
    await message.fill("Compare ");
    await message.pressSequentially("@target");
    await expect(message).toBeFocused();
    const targetOption = desktopPicker.getByRole("option", { name: "Drag target group", exact: true });
    await expect(targetOption).toBeVisible();
    await expect(targetOption.locator('[data-glyph="draft"]')).toBeVisible();
    await expect(targetOption).toHaveAccessibleDescription(`Draft. Project: ${context.project}. Environment: ${context.environment}`);
    const draftGlyph = targetOption.locator('[data-glyph="draft"]');
    const draftColor = await draftGlyph.evaluate((element) => getComputedStyle(element).color);
    await expect(draftGlyph.locator("svg")).toHaveCSS("color", draftColor);
    await expect(draftGlyph.locator("svg")).toHaveCSS("width", "14px");
    await expect(draftGlyph.locator("svg")).toHaveCSS("height", "14px");
    await expect(targetOption.locator('[data-backend-brand="pi"]')).toBeVisible();
    await expect(desktopPicker).not.toContainText(targetId);
    await expect(desktopPicker.getByRole("searchbox", { name: "Search threads" })).toHaveCount(0);
    await expect(message).toHaveAttribute("aria-expanded", "true");
    await expect(targetOption).toHaveAttribute("aria-selected", "true");
    await message.press("Enter");
    await expect(message.locator(`[data-thread-reference-id="${targetId}"]`)).toContainText("Drag target group");
    await capture(page, testInfo, "thread-reference-composer.png");
    await dragThreadOver(page, source, target);
    await page.mouse.up();
    const dialog = page.getByRole("dialog", { name: "New group", exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("textbox", { name: "Group name" })).toHaveValue("Drag target group");
    await expect(dialog).toContainText("Creates a group with these 2 threads in it.");
    await capture(page, testInfo, "thread-drag-new-group.png");
    const created = page.waitForResponse((response) =>
      response.request().method() === "PATCH" && response.url().endsWith(`/api/threads/${targetId}/group`) && response.status() === 200);
    await dialog.getByRole("button", { name: "Create", exact: true }).click();
    const groupId = threadGroupMutationResultSchema.parse(await (await created).json()).groupId!;
    await expect(dialog).toBeHidden();
    const stack = sidebar.locator(`[data-testid="thread-group-stack"][data-group-id="${groupId}"]`);
    await expect(stack).toBeVisible();
    await expect(stack).toHaveAttribute("draggable", "false");
    await expect.poll(() => groupChanges[0]?.memberships.map(({ threadId }) => threadId).sort())
      .toEqual([sourceId, targetId].sort());
    expect(groupChanges[0]?.groups).toMatchObject([{ id: groupId, memberCount: 2 }]);
    expect(refreshesSinceGroupPatch).toEqual([]);

    // A concurrent group change must be visible inside the viewport, including
    // when the application shell clips its contents to the screen height.
    const assignmentRoute = `**/api/threads/${thirdId}/group`;
    browserDiagnostics.allowedConsoleErrors.push(/^Failed to load resource: the server responded with a status of 409 \(Conflict\)$/u);
    await page.route(assignmentRoute, async (route) => {
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({ error: {
          code: "group_assignment_revision_conflict",
          message: "The thread group changed in another client.",
          retryable: false,
        } }),
      });
    });
    const third = sidebar.locator(`[data-thread-id="${thirdId}"]`);
    await dragThreadOver(page, third, stack);
    await capture(page, testInfo, "thread-drag-stack-target.png");
    const conflict = page.waitForResponse((response) => response.request().method() === "PATCH" && response.url().endsWith(`/api/threads/${thirdId}/group`) && response.status() === 409);
    await page.mouse.up();
    await conflict;
    await expect(stack).not.toHaveAttribute("data-thread-drop-target", "true");
    const dropError = page.getByRole("alert", { name: "Thread drop failed" });
    await expect(dropError).toContainText("The thread group changed in another client.");
    expect((await currentSnapshot(page)).threads.find(({ id }) => id === thirdId)?.groupId).toBeNull();
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      await expect(dropError).toBeVisible();
      const bounds = await dropError.boundingBox();
      expect(bounds).not.toBeNull();
      expect(bounds!.x).toBeGreaterThanOrEqual(0);
      expect(bounds!.y).toBeGreaterThanOrEqual(0);
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(viewport.width);
      expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(viewport.height);
      await capture(page, testInfo, `thread-drag-conflict-${viewport.width}.png`);
    }
    await dropError.getByRole("button", { name: "Dismiss" }).click();
    await expect(dropError).toBeHidden();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.unroute(assignmentRoute);
    await third.dragTo(stack);
    await expect.poll(() => groupChanges[1]).toMatchObject({
      groups: [{ id: groupId, memberCount: 3 }],
      memberships: [{ threadId: thirdId, groupId }],
    });
    await stack.hover();
    const roster = page.getByTestId("thread-group-roster");
    await expect(roster.getByTestId("thread-group-member")).toHaveCount(3);
    expect(refreshesSinceGroupPatch).toEqual([]);
    expect((await currentSnapshot(page)).groups.find(({ id }) => id === groupId)?.memberCount).toBe(3);
    await capture(page, testInfo, "thread-drag-group-members.png");
    await message.click();
    await page.setViewportSize({ width: 390, height: 844 });
    await message.fill("Compare ");
    await message.pressSequentially(`@${sourceMarker}`);
    const picker = page.getByRole("dialog", { name: "Reference a thread" }).and(page.locator('[data-state="open"]'));
    await expect(picker).toBeVisible();
    const mobileOption = picker.getByRole("option", { name: sourceTitle, exact: true });
    await expect(mobileOption).toBeVisible();
    expect((await picker.locator(".composer-thread-picker-list").boundingBox())!.width).toBeLessThanOrEqual(620);
    await expectPickerContextLayout(mobileOption, context, "two-lines", { requireProjectTruncation: true });
    await expect(picker.getByRole("searchbox", { name: "Search threads" })).toHaveCount(0);
    await expect(message).toBeFocused();
    await expect(picker.getByRole("option")).toHaveCount(2);
    await expectNoPageOverflow(page);
    await capture(page, testInfo, "thread-reference-composer-picker-mobile.png");
    await page.keyboard.press("Escape");
    await expect(picker).toBeHidden();
    await expect(message).toBeFocused();

    // Use a deterministic short label: the shared project's initial name
    // depends on the checkout directory and may itself require truncation.
    // The finally block restores the shared fixture's original project name.
    const shortProjectName = "Selector";
    const currentProject = (await pickerContext(page, targetId)).project;
    const restored = await page.request.patch(`/api/projects/${currentProject.id}`, {
      headers: { "Content-Type": "application/json", "X-CSRF-Token": session.csrfToken },
      data: { name: shortProjectName, expectedRevision: currentProject.revision },
    });
    expect(restored.status()).toBe(200);
    const shortContext = { project: shortProjectName, environment: initialContext.environment };
    await page.setViewportSize({ width: 1440, height: 900 });
    await message.fill("Compare ");
    await message.pressSequentially(`@${sourceMarker}`);
    const shortOption = desktopPicker.getByRole("option", { name: sourceTitle, exact: true });
    await expect(shortOption).toBeVisible();
    await expectPickerContextLayout(shortOption, shortContext, "flow", { compactLabels: true });
    await expect(message).toHaveAttribute("aria-expanded", "true");
    await expect(message).toBeFocused();
    await capture(page, testInfo, "thread-reference-composer-picker-short-desktop.png");
    await page.keyboard.press("Escape");
    await expect(desktopPicker).toBeHidden();
    await page.setViewportSize({ width: 390, height: 844 });
    await message.fill("Compare ");
    await message.pressSequentially(`@${sourceMarker}`);
    const shortMobileOption = picker.getByRole("option", { name: sourceTitle, exact: true });
    await expect(shortMobileOption).toBeVisible();
    await expect.poll(async () => (await desktopList.boundingBox())!.width).toBeLessThanOrEqual(620);
    await expectPickerContextLayout(shortMobileOption, shortContext, "two-lines", { compactLabels: true });
    await expect(message).toHaveAttribute("aria-expanded", "true");
    await expect(message).toBeFocused();
    await expectNoPageOverflow(page);
    await capture(page, testInfo, "thread-reference-composer-picker-short-mobile.png");
    await page.keyboard.press("Escape");
    await expect(picker).toBeHidden();

    // A long environment uses the space a short project leaves available.
    // Only its presentation label changes; the same execution host is retained.
    const longEnvironmentName = "Development machine for thread reference interface layout qualification";
    environmentNeedsRestore = true;
    await renameEnvironment(page, initialContext.environmentId, longEnvironmentName, session.csrfToken);
    await message.fill("Compare ");
    await message.pressSequentially(`@${sourceMarker}`);
    const longEnvironmentOption = picker.getByRole("option", { name: sourceTitle, exact: true });
    await expect(longEnvironmentOption).toBeVisible();
    await expectPickerContextLayout(longEnvironmentOption,
      { project: shortContext.project, environment: longEnvironmentName }, "two-lines",
      { compactLabels: true, environmentFullyVisible: false, requireEnvironmentTruncation: true });
    await expect(message).toHaveAttribute("aria-expanded", "true");
    await expect(message).toBeFocused();
    await expectNoPageOverflow(page);
    await capture(page, testInfo, "thread-reference-composer-picker-long-environment-mobile.png");
    await page.keyboard.press("Escape");
    await expect(picker).toBeHidden();
    await renameEnvironment(page, initialContext.environmentId, initialContext.environment, session.csrfToken);
    environmentNeedsRestore = false;

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/threads/${sourceId}`);
    // This journey exercises the final failure glyph. The separate automatic
    // retry scenarios cover recovery with the default account preference on.
    previousAutomaticRetry = await setAutomaticModelRetry(page, false, session.csrfToken);
    await fillAndPersistDraft(page, "Fail with a visible model configuration diagnostic");
    await sendCurrentDraft(page);
    await expect(page.locator(".thread-notice.error").filter({ hasText: "The configured model is unavailable." })).toBeVisible();
    await page.goto(`/threads/${thirdId}`);
    await message.fill("Compare ");
    await message.pressSequentially(`@${sourceMarker}`);
    const failedOption = desktopPicker.getByRole("option", { name: sourceTitle, exact: true });
    await expect(failedOption).toHaveAccessibleDescription(`Failed. Project: ${shortContext.project}. Environment: ${shortContext.environment}`);
    const failedGlyph = failedOption.locator('[data-glyph="failed"]');
    const failedColor = await failedGlyph.evaluate((element) => getComputedStyle(element).color);
    await expect(failedGlyph.locator("svg")).toHaveCSS("color", failedColor);
    await expect(failedGlyph.locator("svg")).toHaveCSS("width", "14px");
    await expect(failedGlyph.locator("svg")).toHaveCSS("height", "14px");
    await expect(message).toBeFocused();
    await capture(page, testInfo, "thread-reference-failed-status-desktop.png");
    await message.press("Enter");
    await expect(message.locator(`[data-thread-reference-id="${sourceId}"]`)).toContainText(sourceTitle);
  } finally {
    if (previousAutomaticRetry !== undefined) {
      await setAutomaticModelRetry(page, previousAutomaticRetry, session.csrfToken);
    }
    if (environmentNeedsRestore) {
      await renameEnvironment(page, initialContext.environmentId, initialContext.environment, session.csrfToken);
    }
    // This spec reuses its server across cases; restore shared project context
    // even when a layout assertion fails before the reference journey finishes.
    const project = (await currentSnapshot(page)).projects.find(({ id }) => id === initialContext.project.id);
    if (!project) throw new Error("thread_picker_project_restore_missing");
    if (project.name !== initialContext.project.name) {
      const restored = await page.request.patch(`/api/projects/${project.id}`, {
        headers: { "Content-Type": "application/json", "X-CSRF-Token": session.csrfToken },
        data: { name: initialContext.project.name, expectedRevision: project.revision },
      });
      expect(restored.status()).toBe(200);
    }
  }
});

test("thread groups stack on desktop and open as a member sheet on mobile", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSedesWorkspace(page);
  const selectedId = await createNamedDraft(page, "Grouped selected thread");
  const filteredId = await createNamedDraft(page, "Filtered group member");
  const siblingId = await createNamedDraft(page, "Grouped recent sibling");
  const ordinaryId = await createNamedDraft(page, "Ordinary ungrouped thread");
  const groupId = await assignGroup(
    page,
    selectedId,
    siblingId,
    "Focus cluster",
  );
  await assignExistingGroup(page, filteredId, groupId);
  await transitionInventory(page, filteredId, "snooze");

  await page.goto(`/threads/${siblingId}`);
  const desktopSidebar = page.getByTestId("desktop-sidebar");
  await chooseThreadGroups(page, desktopSidebar);
  await desktopSidebar.getByTestId("view-options-trigger").click();
  const showSnoozed = page.getByRole("menuitemcheckbox", { name: "Snoozed" });
  const showThreadDetailCards = page.getByRole("menuitemcheckbox", {
    name: "Show thread detail cards",
  });
  await expect(showThreadDetailCards).not.toBeChecked();
  await expect(showSnoozed).toBeChecked();
  await showSnoozed.click();
  await page.keyboard.press("Escape");

  const groupStack = desktopSidebar.locator(
    `[data-testid="thread-group-stack"][data-group-id="${groupId}"]`,
  );
  await expect(groupStack).toHaveCount(1);
  await expect(groupStack).toHaveAttribute(
    "data-representative-thread-id",
    selectedId,
  );
  await expect(groupStack).toHaveAttribute("data-density", "compact");
  await expect(
    desktopSidebar.locator(`[data-thread-id="${ordinaryId}"]`),
  ).toBeVisible();
  await expect(
    groupStack.locator(
      ".thread-group-stack-count, [data-testid=thread-group-count]",
    ),
  ).toHaveCount(0);
  await expect(groupStack).not.toContainText(/Focus cluster\s*[·(]\s*2/u);

  await groupStack.getByTestId("thread-row-link").click();
  await expect(page).toHaveURL(new RegExp(`/threads/${selectedId}$`));
  await page.reload();
  await expect(groupStack).toHaveCount(1);

  await groupStack.hover();
  const roster = page.getByTestId("thread-group-roster");
  await expect(roster).toBeVisible();
  await expect(roster.getByTestId("thread-group-member")).toHaveCount(2);
  const selectedMember = roster.locator(
    `[data-testid="thread-group-member"][data-thread-id="${selectedId}"]`,
  );
  const siblingMember = roster.locator(
    `[data-testid="thread-group-member"][data-thread-id="${siblingId}"]`,
  );
  await expect(selectedMember).toHaveAttribute("data-representative", "true");
  await expect(roster.getByTestId("thread-group-member").first()).toContainText("Main");
  const makeMain = page.getByRole("menuitem", { name: "Make main in group" });
  await siblingMember.click({ button: "right" });
  await makeMain.click();
  await expect(groupStack).toHaveAttribute("data-representative-thread-id", siblingId);
  await groupStack.hover();
  await expect(siblingMember).toHaveAttribute("data-representative", "true");
  await expect(siblingMember).toContainText("Main");
  await selectedMember.click({ button: "right" });
  await makeMain.click();
  await expect(groupStack).toHaveAttribute("data-representative-thread-id", selectedId);
  await groupStack.hover();
  await expect(selectedMember).toHaveAttribute("data-selected", "true");
  const peek = page.getByTestId("thread-peek");
  await siblingMember.hover();
  // The optional detail card has a 180 ms hover delay.
  await page.waitForTimeout(250);
  await expect(peek).toHaveCount(0);
  await expect(roster).toBeVisible();

  const viewOptions = desktopSidebar.getByTestId("view-options-trigger");
  await viewOptions.hover();
  await expect(roster).toBeHidden();
  await viewOptions.click();
  await showThreadDetailCards.click();
  await expect(showThreadDetailCards).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(showThreadDetailCards).toBeHidden();
  await groupStack.hover();
  await expect(roster).toBeVisible();

  await roster
    .getByRole("button", { name: "More actions for Focus cluster", exact: true })
    .click();
  const renameGroupItem = page.getByRole("menuitem", {
    name: "Rename group…",
  });
  await expect(renameGroupItem).toBeVisible();
  await expect(roster).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(renameGroupItem).toBeHidden();
  await expect(roster).toBeVisible();

  await siblingMember.click({ button: "right" });
  const archiveItem = page.getByRole("menuitem", { name: "Archive" });
  await expect(archiveItem).toBeVisible();
  await page.waitForTimeout(250);
  await expect(archiveItem).toBeVisible();
  await expect(roster).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(archiveItem).toBeHidden();
  await expect(roster).toBeVisible();

  await siblingMember.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Snooze…" }).click();
  const snoozeDialog = page.getByRole("dialog", {
    name: "Snooze this thread",
  });
  await expect(snoozeDialog).toBeVisible();
  await expect(roster).toBeVisible();
  const layers = await page.evaluate(() => {
    const rosterElement = document.querySelector<HTMLElement>(
      '[data-testid="thread-group-roster"]',
    );
    const rosterSurface = rosterElement?.closest<HTMLElement>(
      ".thread-group-roster-popover",
    );
    const dialogElement = document.querySelector<HTMLElement>(
      '[data-slot="dialog-content"][data-layer="over-dialog"]',
    );
    const overlayElement = document.querySelector<HTMLElement>(
      '[data-testid="dialog-overlay"][data-layer="over-dialog"]',
    );
    if (!rosterSurface || !dialogElement || !overlayElement) {
      throw new Error("stack_dialog_layer_missing");
    }
    const zIndex = (element: HTMLElement) =>
      Number.parseInt(getComputedStyle(element).zIndex, 10);
    return {
      roster: zIndex(rosterSurface),
      dialog: zIndex(dialogElement),
      overlay: zIndex(overlayElement),
    };
  });
  expect(layers.overlay).toBeGreaterThan(layers.roster);
  expect(layers.dialog).toBeGreaterThan(layers.overlay);
  await snoozeDialog.getByRole("button", { name: "Close" }).click();
  await expect(snoozeDialog).toBeHidden();

  await siblingMember.hover();
  await expect(peek).toBeVisible();
  await expect(peek).toContainText("Grouped recent sibling");
  const [memberBox, peekBox] = await Promise.all([
    siblingMember.boundingBox(),
    peek.boundingBox(),
  ]);
  expect(memberBox).not.toBeNull();
  expect(peekBox).not.toBeNull();
  expect(Math.abs(memberBox!.y - peekBox!.y)).toBeLessThanOrEqual(3);
  expect(peekBox!.x).toBeGreaterThan(memberBox!.x + memberBox!.width);
  await capture(page, testInfo, "sidebar-thread-group-roster-desktop.png");
  await siblingMember.getByTestId("thread-row-link").click();
  await expect(page).toHaveURL(new RegExp(`/threads/${siblingId}$`));
  await expect(peek).toHaveCount(0);
  await expect(roster).toBeHidden();

  const search = desktopSidebar.getByPlaceholder("Search threads");
  await search.fill("Grouped selected");
  await expect(groupStack).toHaveCount(0);
  await expect(
    desktopSidebar.locator(`[data-thread-id="${selectedId}"]`),
  ).toBeVisible();
  await expect(
    desktopSidebar.locator(`[data-thread-id="${siblingId}"]`),
  ).toHaveCount(0);
  await search.fill("");
  await expect(groupStack).toHaveCount(1);

  await desktopSidebar.getByTestId("group-filter").click();
  const groupSearch = page.getByRole("combobox", { name: "Search groups", exact: true });
  await groupSearch.fill("cluster");
  await expect(page.getByRole("option", { name: "All groups", exact: true })).toBeVisible();
  await expect(page.getByRole("option", { name: "Ungrouped", exact: true })).toBeVisible();
  await expect(groupStack).toHaveCount(1);
  await page.getByRole("option", { name: /^Focus cluster/u }).click();
  await expect(groupStack).toHaveCount(0);
  await expect(
    desktopSidebar.locator(`[data-thread-id="${selectedId}"]`),
  ).toBeVisible();
  await expect(
    desktopSidebar.locator(`[data-thread-id="${siblingId}"]`),
  ).toBeVisible();
  await selectRadixOption(
    page,
    desktopSidebar.getByTestId("group-filter"),
    "All groups",
  );
  await expect(groupStack).toHaveCount(1);

  await expect(groupStack).toHaveCount(1);
  await groupStack.hover();
  const more = groupStack.getByRole("button", { name: "More actions for Focus cluster", exact: true });
  const taskSession = await currentSession(page);
  const stackTasks = [];
  for (const [threadId, title] of [
    [selectedId, "Finish selected thread"],
    [siblingId, "Finish sibling thread"],
    [filteredId, "Keep filtered thread task open"],
  ] as const) {
    const response = await page.request.post("/api/tasks", {
      headers: { "X-CSRF-Token": taskSession.csrfToken },
      data: { mutationId: randomUUID(), title, scope: { kind: "thread", threadId } },
    });
    expect(response.status()).toBe(201);
    stackTasks.push(taskMutationResultSchema.parse(await response.json()).task);
  }
  const parkRequest = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/api/thread-inventory/bulk") &&
      response.status() === 200,
  );
  await more.click();
  const stateActions = page.getByRole("menuitem", { name: /^(?:Park|Unpark|Settle|Unsettle)$/u });
  await expect(stateActions).toHaveText(["Park", "Settle"]);
  await page.getByRole("menuitem", { name: "Park", exact: true }).click();
  const stackActionDialog = page.getByRole("dialog", {
    name: "Park threads in Focus cluster",
  });
  await expect(stackActionDialog).toContainText(
    "Park 2 threads.",
  );
  await expect(stackActionDialog.getByText("Finish selected thread", { exact: true })).toHaveCount(0);
  await expect(stackActionDialog.getByText("Finish sibling thread", { exact: true })).toHaveCount(0);
  await expect(stackActionDialog.getByText("Keep filtered thread task open", { exact: true })).toHaveCount(0);
  await expect(stackActionDialog.getByRole("radiogroup", { name: "Open task handling" })).toHaveCount(0);
  await capture(page, testInfo, "sidebar-thread-stack-park.png");
  await stackActionDialog.getByRole("button", { name: "Park" }).click();
  await parkRequest;
  await expect(stackActionDialog).toBeHidden();
  await expectInventoryStates(page, {
    [selectedId]: "parked",
    [siblingId]: "parked",
    [filteredId]: "snoozed",
  });
  const afterPark = await currentSnapshot(page);
  for (const task of stackTasks) {
    const current = afterPark.tasks.find(({ id }) => id === task.id);
    expect(current).toMatchObject(task);
  }

  await groupStack.click({ button: "right" });
  const stackMenu = page.getByTestId("thread-stack-context-menu");
  await expect(stackMenu).toBeVisible();
  await expect(stateActions).toHaveText(["Unpark", "Settle"]);
  await expect(stackMenu.getByRole("menuitem", { name: "Pin" })).toHaveCount(0);
  await expect(
    stackMenu.getByRole("menuitem", { name: "Snooze…" }),
  ).toHaveCount(0);
  await stackMenu
    .getByRole("menuitem", { name: "Unpark", exact: true })
    .click();
  const unparkDialog = page.getByRole("dialog", {
    name: "Unpark threads in Focus cluster",
  });
  await expect(unparkDialog).toContainText(
    "Unpark 2 threads.",
  );
  const unparkRequest = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/api/thread-inventory/bulk") &&
      response.status() === 200,
  );
  await unparkDialog.getByRole("button", { name: "Unpark" }).click();
  await unparkRequest;
  await expect(unparkDialog).toBeHidden();
  await expectInventoryStates(page, {
    [selectedId]: "active",
    [siblingId]: "active",
    [filteredId]: "snoozed",
  });

  await page.goto(`/threads/${siblingId}`);
  const label = groupStack.getByRole("button", { name: "Filter threads by group Focus cluster" });
  await expect(label).toBeVisible();
  const idlePosition = await label.boundingBox();
  await fillAndPersistDraft(page, "Keep one visible stack member running");
  await sendCurrentDraft(page);
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  await expect(groupStack).toHaveCount(1);
  const activity = groupStack.getByRole("button", { name: /1 other active thread · 1 running/ });
  await expect(activity).toHaveText("1");
  await expect(groupStack).toHaveAttribute("data-representative-thread-id", selectedId);
  expect((await label.boundingBox())?.x).toBe(idlePosition?.x);
  await expect.poll(() => groupStack.locator(".flat-row-title").evaluate(node => node.clientWidth)).toBeGreaterThan(36);
  await capture(page, testInfo, "sidebar-thread-group-running-desktop.png");
  await viewOptions.click();
  await page.getByRole("menuitemradio", { name: "Card" }).click();
  await page.keyboard.press("Escape");
  await expect(groupStack).toHaveAttribute("data-density", "card");
  await expect(activity).toHaveText("1");
  const cardPosition = await label.boundingBox();
  await capture(page, testInfo, "sidebar-thread-group-running-card-desktop.png");
  await activity.focus();
  await page.keyboard.press("Enter");
  await expect(roster).toBeVisible();
  await expect(selectedMember).toContainText("Main");
  await page.keyboard.press("Escape");
  await expect(roster).toBeHidden();
  await expect(activity).toBeFocused();
  await activity.hover();
  await expect(roster).toBeVisible();
  const hoveredRoster = await roster.elementHandle();
  await activity.click();
  await expect(roster).toBeVisible();
  expect(await hoveredRoster.evaluate(node => node.isConnected)).toBe(true);
  await expect(activity).toHaveAttribute("aria-expanded", "true");
  await groupStack.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Archive", exact: true }).click();
  const blockedArchiveDialog = page.getByRole("dialog", {
    name: "Archive threads in Focus cluster",
  });
  await expect(blockedArchiveDialog).toContainText("1 blocked thread");
  await expect(
    blockedArchiveDialog.getByRole("button", { name: "Archive" }),
  ).toBeDisabled();
  await capture(
    page,
    testInfo,
    "sidebar-thread-stack-running-blocker-desktop.png",
  );
  await blockedArchiveDialog.getByRole("button", { name: "Cancel" }).click();
  await expectInventoryStates(page, {
    [selectedId]: "active",
    [siblingId]: "active",
    [filteredId]: "snoozed",
  });
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeHidden();
  await expect(activity).toBeHidden();
  expect((await label.boundingBox())?.x).toBe(cardPosition?.x);
  await viewOptions.click();
  await page.getByRole("menuitemradio", { name: "Compact" }).click();
  await page.keyboard.press("Escape");
  await expect(groupStack).toHaveAttribute("data-density", "compact");
  await transitionInventory(page, filteredId, "wake");
  await expectInventoryStates(page, {
    [selectedId]: "active",
    [siblingId]: "active",
    [filteredId]: "active",
  });
  await expect(groupStack).toHaveCount(1);

  // Project stacks still use the underlying sort order, independent of Group main.
  await viewOptions.click();
  await page.getByRole("group", { name: "Stack by" }).getByRole("menuitemradio", { name: "Off" }).click();
  await expect(groupStack).toHaveCount(0);
  const projectAnchorId = await desktopSidebar
    .locator(".flat-list-item[data-thread-id]")
    .first()
    .getAttribute("data-thread-id");
  expect(projectAnchorId).not.toBeNull();

  await desktopSidebar.getByTestId("view-options-trigger").click();
  await page
    .getByRole("group", { name: "Stack by" })
    .getByRole("menuitemradio", { name: "Projects" })
    .click();
  // The menu restores focus after its exit motion. Let that finish before
  // opening a hover roster, which dismisses on focus outside its boundary.
  await expect(
    page.getByRole("menu", { name: "View options", exact: true, includeHidden: true }),
  ).toHaveCount(0);
  await expect(desktopSidebar.getByTestId("view-options-trigger")).toBeFocused();
  const projectStack = desktopSidebar.locator(
    '[data-testid="project-stack"][data-project-id]',
  );
  await expect(projectStack).toHaveCount(1);
  await expect(projectStack).toHaveAttribute(
    "data-representative-thread-id",
    projectAnchorId!,
  );
  await projectStack.hover();
  await expect(roster).toBeVisible();
  expect(
    await roster.getByTestId("thread-group-member").count(),
  ).toBeGreaterThanOrEqual(3);
  for (const threadId of [selectedId, siblingId, filteredId, ordinaryId]) {
    await expect(
      roster.locator(
        `[data-testid="thread-group-member"][data-thread-id="${threadId}"]`,
      ),
    ).toHaveCount(1);
  }
  await expect(roster.getByRole("button", { name: /^Filter by /u })).toBeVisible();
  await expect(projectStack).not.toContainText(/3 threads?/iu);
  await capture(page, testInfo, "sidebar-project-stack-desktop.png");

  await desktopSidebar.getByTestId("view-options-trigger").click();
  await page
    .getByRole("group", { name: "Stack by" })
    .getByRole("menuitemradio", { name: "Thread groups" })
    .click();
  await expect(groupStack).toHaveCount(1);

  await desktopSidebar.getByTestId("view-options-trigger").click();
  await page.getByRole("menuitemradio", { name: "Card" }).click();
  await page.keyboard.press("Escape");
  await expect(groupStack).toHaveAttribute("data-density", "card");
  await openSettingsPage(page, "appearance");
  const settings = page.getByTestId("settings-view");
  await settings.getByRole("radio", { name: "Dark" }).click();
  await returnFromSettings(page);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  const stackEdgeStyles = await groupStack.evaluate((stack) => {
    const face = stack.querySelector<HTMLElement>(".flat-row");
    if (!face) throw new Error("thread_group_stack_face_missing");
    const faceStyle = getComputedStyle(face);
    const middleSheetStyle = getComputedStyle(stack, "::before");
    const backSheetStyle = getComputedStyle(stack, "::after");
    return {
      faceTopColor: faceStyle.borderTopColor,
      faceTopWidth: faceStyle.borderTopWidth,
      faceRightWidth: faceStyle.borderRightWidth,
      faceBottomWidth: faceStyle.borderBottomWidth,
      faceLeftWidth: faceStyle.borderLeftWidth,
      faceTopRightRadius: faceStyle.borderTopRightRadius,
      middleSheetTopWidth: middleSheetStyle.borderTopWidth,
      middleSheetRightColor: middleSheetStyle.borderRightColor,
      middleSheetRightWidth: middleSheetStyle.borderRightWidth,
      middleSheetTopRightRadius: middleSheetStyle.borderTopRightRadius,
      middleSheetTransform: middleSheetStyle.transform,
      backSheetContent: backSheetStyle.content,
      backSheetRightWidth: backSheetStyle.borderRightWidth,
      backSheetTopRightRadius: backSheetStyle.borderTopRightRadius,
      backSheetTransform: backSheetStyle.transform,
    };
  });
  expect(stackEdgeStyles).toMatchObject({
    faceTopWidth: "1px",
    faceRightWidth: "1px",
    faceBottomWidth: "1px",
    faceLeftWidth: "1px",
    faceTopRightRadius: "8px",
    middleSheetTopWidth: "1px",
    middleSheetRightWidth: "1px",
    middleSheetTopRightRadius: "8px",
    middleSheetTransform: "matrix(1, 0, 0, 1, 4, 4)",
    backSheetRightWidth: "1px",
    backSheetTopRightRadius: "8px",
    backSheetTransform: "matrix(1, 0, 0, 1, 8, 8)",
  });
  expect(stackEdgeStyles.backSheetContent).not.toBe("none");
  expect(stackEdgeStyles.faceTopColor).not.toBe("rgba(0, 0, 0, 0)");
  expect(stackEdgeStyles.middleSheetRightColor).not.toBe("rgba(0, 0, 0, 0)");
  await capture(page, testInfo, "sidebar-thread-group-card-desktop.png");
  await expectNoPageOverflow(page);

  // A two-member sheet is shorter than the anchored group menu. Its actions
  // must still be visible and clickable above the sheet.
  await transitionInventory(page, filteredId, "snooze");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/threads/${selectedId}`);
  await page.getByRole("button", { name: "Open thread navigation" }).click();
  const drawer = page.getByRole("dialog", { name: "Thread navigation" });
  await expect(drawer).toBeVisible();
  const mobileStack = drawer.locator(
    `[data-testid="thread-group-stack"][data-group-id="${groupId}"]`,
  );
  await mobileStack.click({ button: "right" });
  const sheet = page.getByTestId("thread-group-sheet");
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId("thread-group-member")).toHaveCount(2);
  await expect(sheet.getByTestId("thread-group-member").first()).toContainText("Main");
  const headerMore = sheet.getByRole("button", { name: "More actions for Focus cluster", exact: true });
  await expect(headerMore).toBeInViewport();
  await expect(sheet.getByRole("button", { name: "Filter by Focus cluster", exact: true })).toBeInViewport();
  await expect(
    page.getByTestId("thread-stack-context-menu"),
  ).toHaveCount(0);
  await expect
    .poll(async () => {
      const box = await sheet.boundingBox();
      return box ? Math.abs(box.y + box.height - 844) : Number.POSITIVE_INFINITY;
    })
    .toBeLessThanOrEqual(1);
  await capture(page, testInfo, "sidebar-thread-stack-combined-sheet-mobile.png");
  await headerMore.click();
  await expect(stateActions).toHaveText(["Park", "Settle"]);
  await expect(page.getByRole("menuitem", { name: "Rename group…", exact: true })).toBeVisible();
  await capture(page, testInfo, "sidebar-thread-stack-actions-mobile.png");
  await page.getByRole("menuitem", { name: "Settle", exact: true }).click();
  const settleDialog = page.getByRole("dialog", { name: "Settle threads in Focus cluster" });
  await expect(settleDialog).toContainText("Settle 2 threads.");
  await expect(settleDialog.getByRole("list", { name: "Affected threads" }).getByRole("listitem")).toHaveCount(2);
  await settleDialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(settleDialog).toBeHidden();
  await expect(sheet).toBeHidden();
  await expect(drawer).toBeVisible();

  const mobileRepresentativeId = await mobileStack.getAttribute(
    "data-representative-thread-id",
  );
  expect(mobileRepresentativeId).not.toBeNull();
  await mobileStack.getByTestId("thread-row-link").click();
  await expect(page).toHaveURL(
    new RegExp(`/threads/${mobileRepresentativeId!}$`),
  );
  await expect(drawer).toBeHidden();
  await transitionInventory(page, filteredId, "wake");

  await page.getByRole("button", { name: "Open thread navigation" }).click();
  await expect(drawer).toBeVisible();
  await mobileStack.click({ button: "right" });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId("thread-group-member")).toHaveCount(3);
  await expect(
    sheet.locator(
      `[data-testid="thread-group-member"][data-thread-id="${mobileRepresentativeId!}"]`,
    ),
  ).toHaveAttribute("data-selected", "true");
  await expect(page.getByTestId("thread-peek")).toHaveCount(0);
  await capture(page, testInfo, "sidebar-thread-group-sheet-mobile.png");

  const mobileMember = sheet.locator(
    `[data-testid="thread-group-member"][data-thread-id="${siblingId}"]`,
  );
  await mobileMember.click({ button: "right" });
  const threadContextSheet = page.getByTestId("thread-actions-sheet");
  await expect(threadContextSheet).toBeVisible();
  await expect(threadContextSheet).toContainText("Grouped recent sibling");
  await expect(threadContextSheet).toContainText("Make main in group");
  await expect(page.getByTestId("thread-context-menu")).toHaveCount(0);
  await overlaySettled(threadContextSheet);
  const threadContextBox = await threadContextSheet.boundingBox();
  expect(threadContextBox).not.toBeNull();
  expect(
    Math.abs(threadContextBox!.y + threadContextBox!.height - 844),
  ).toBeLessThanOrEqual(1);
  await page.keyboard.press("Escape");
  await expect(threadContextSheet).toBeHidden();
  await expect(sheet).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect(drawer).toBeVisible();
  await mobileStack.click({ button: "right" });
  await expect(sheet).toBeVisible();
  await sheet
    .locator(
      `[data-testid="thread-group-member"][data-thread-id="${siblingId}"]`,
    )
    .getByTestId("thread-row-link")
    .click();
  await expect(page).toHaveURL(new RegExp(`/threads/${siblingId}$`));
  await expect(sheet).toBeHidden();
  await expect(drawer).toBeHidden();

  await page.getByRole("button", { name: "Open thread navigation" }).click();
  await expect(drawer).toBeVisible();
  await mobileStack.click({ button: "right" });
  await expect(sheet).toBeVisible();
  await expect(headerMore).toBeInViewport();
  await expect(sheet.getByRole("button", { name: "Archive Focus cluster stack", exact: true })).toBeInViewport();
  const mobileArchiveImpact = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/api/thread-inventory/bulk-impact") &&
      response.status() === 200,
  );
  await sheet.getByTestId("thread-stack-header-archive").click();
  await mobileArchiveImpact;
  const archiveDialog = page.getByRole("dialog", {
    name: "Archive threads in Focus cluster",
  });
  await expect(archiveDialog).toContainText(
    "Archive 3 threads.",
  );
  await expect(sheet).toBeHidden();
  await capture(
    page,
    testInfo,
    "sidebar-thread-stack-archive-confirmation-mobile.png",
  );
  const archiveRequest = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/api/thread-inventory/bulk") &&
      response.status() === 200,
  );
  await archiveDialog.getByRole("button", { name: "Archive" }).click();
  await archiveRequest;
  await expect(archiveDialog).toBeHidden();
  await expect(page).toHaveURL(/\/$/u);
  await expectInventoryStates(page, {
    [selectedId]: "archived",
    [siblingId]: "archived",
    [filteredId]: "archived",
    [ordinaryId]: "active",
  });
  await expectNoPageOverflow(page);
});

test("mobile project stack applies state actions to matching members", async ({ page }, testInfo) => {
  const projectName = "Release checks";
  const workspace = path.join(loadE2ERunContext().workspacesDirectory, randomUUID(), projectName);
  await mkdir(workspace, { recursive: true });
  await openWorkspaceDirectory(page, workspace);
  const parkedId = await createNamedDraft(page, "Resume work");
  const settledId = await createNamedDraft(page, "Merged change");
  await transitionInventory(page, parkedId, "park");
  await transitionInventory(page, settledId, "settle");

  // Discovery contributes the project's third member, an active conversation.
  const { project } = await pickerContext(page, parkedId);
  const snapshot = await currentSnapshot(page);
  const active = snapshot.threads.find(thread => thread.title.text === `Imported Codex history — ${projectName}`);
  if (!active) throw new Error("Missing project history fixture");
  const sidebar = page.getByTestId("desktop-sidebar");
  await sidebar.getByTestId("view-options-trigger").click();
  await page.getByRole("group", { name: "Group by" }).getByRole("menuitemradio", { name: "Timeline" }).click();
  await sidebar.getByTestId("view-options-trigger").click();
  await page.getByRole("group", { name: "Stack by" }).getByRole("menuitemradio", { name: "Projects" }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Open thread navigation" }).click();
  const drawer = page.getByRole("dialog", { name: "Thread navigation" });
  const stack = drawer.locator(`[data-testid="project-stack"][data-project-id="${project.id}"]`);
  await stack.click({ button: "right" });
  const sheet = page.getByTestId("thread-group-sheet");
  await expect(sheet.getByTestId("thread-group-member")).toHaveCount(3);
  await expect(sheet.getByRole("button", { name: `Filter by ${projectName}`, exact: true })).toBeInViewport();
  await expect(sheet.getByRole("button", { name: `Archive ${projectName} stack`, exact: true })).toBeInViewport();
  await sheet.getByRole("button", { name: `More actions for ${projectName}`, exact: true }).click();
  const stateActions = page.getByRole("menuitem", { name: /^(?:Park|Unpark|Settle|Unsettle)$/u });
  await expect(stateActions).toHaveText(["Park", "Unpark", "Settle", "Unsettle"]);
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "sidebar-project-stack-actions-mobile.png");
  await page.getByRole("menuitem", { name: "Settle", exact: true }).click();
  const confirmation = page.getByRole("dialog", { name: `Settle threads in ${projectName}` });
  await expect(confirmation).toContainText("Settle 2 threads. 1 of 3 unchanged.");
  const affected = confirmation.getByRole("list", { name: "Affected threads" });
  await expect(affected.getByRole("listitem")).toHaveCount(2);
  await expect(affected).toContainText("Resume work");
  await expect(affected).toContainText(active.title.text);
  await capture(page, testInfo, "sidebar-project-stack-settle-mobile.png");
  await confirmation.getByRole("button", { name: "Settle", exact: true }).click();
  await expect(confirmation).toBeHidden();
  await expectInventoryStates(page, { [parkedId]: "settled", [settledId]: "settled", [active.id]: "settled" });

  const settledShelf = drawer.locator('[data-testid="flat-group"][data-group="settled"]');
  await settledShelf.getByRole("button", { name: /^Settled · /u }).click();
  await stack.click({ button: "right" });
  await sheet.getByRole("button", { name: `More actions for ${projectName}`, exact: true }).click();
  await expect(stateActions).toHaveText(["Park", "Unsettle"]);
  await page.getByRole("menuitem", { name: "Unsettle", exact: true }).click();
  const unsettle = page.getByRole("dialog", { name: `Unsettle threads in ${projectName}` });
  await expect(unsettle).toContainText("Unsettle 3 threads.");
  await unsettle.getByRole("button", { name: "Unsettle", exact: true }).click();
  await expect(unsettle).toBeHidden();
  await expectInventoryStates(page, { [parkedId]: "active", [settledId]: "active", [active.id]: "active" });
});

test("move to group searches destinations on desktop and mobile", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSedesWorkspace(page);
  const targetId = await createNamedDraft(page, "Move this thread");
  const siblingId = await createNamedDraft(page, "Group destination member");
  const otherId = await createNamedDraft(page, "Another destination member");
  const alphaId = await assignGroup(page, targetId, siblingId, "Alpha planning");
  const betaId = await assignGroup(page, siblingId, otherId, "Beta delivery");
  await page.goto(`/threads/${targetId}`);

  const sidebar = page.getByTestId("desktop-sidebar");
  const row = sidebar.locator(`[data-thread-id="${targetId}"]`);
  const rowLink = row.getByTestId("thread-row-link");
  // "Move to group" is a searchable submenu: a search row, "New group…",
  // the groups, and "Remove from group" while grouped.
  const submenu = page.getByRole("menu", { name: "Move to group", exact: true });
  const search = submenu.getByRole("searchbox", { name: "Search groups", exact: true });
  const groupRows = submenu.getByRole("menuitemradio");
  const openDesktopMove = async () => {
    await rowLink.focus();
    await row.click({ button: "right" });
    await page
      .getByTestId("thread-context-menu")
      .getByRole("menuitem", { name: "Move to group", exact: true })
      .click();
    await expect(submenu).toBeVisible();
    await expect(search).toBeFocused();
    await expect(search).toHaveValue("");
  };
  const groupAssignment = async () => {
    const snapshot = await currentSnapshot(page);
    return snapshot.threads.find(({ id }) => id === targetId)?.groupId;
  };
  const assignedGroupName = async () => {
    const snapshot = await currentSnapshot(page);
    const groupId = snapshot.threads.find(({ id }) => id === targetId)?.groupId;
    return snapshot.groups.find(({ id }) => id === groupId)?.name;
  };
  const newGroupDialog = page.getByRole("dialog", { name: "New group", exact: true });
  const newGroupName = newGroupDialog.getByRole("textbox", { name: "Group name", exact: true });

  await openDesktopMove();
  // Every group is listed (this file's earlier groups too); the current one
  // carries the check.
  await expect(submenu.getByRole("menuitemradio", { name: "Alpha planning" })).toBeChecked();
  await expect(submenu.getByRole("menuitemradio", { name: "Beta delivery" })).not.toBeChecked();
  await expect(submenu.getByRole("menuitem", { name: "New group…", exact: true })).toBeVisible();
  await expect(submenu.getByRole("menuitem", { name: "Remove from group", exact: true })).toBeVisible();
  // Enter with nothing typed picks nothing.
  await search.press("Enter");
  await expect(submenu).toBeVisible();
  expect(await groupAssignment()).toBe(alphaId);
  await search.press("Escape");
  await expect(submenu).toBeHidden();
  expect(await groupAssignment()).toBe(alphaId);

  // Typing filters; Enter takes the first result.
  await openDesktopMove();
  await page.keyboard.type("DELIVERY");
  await expect(groupRows).toHaveText(["Beta delivery"]);
  await expect(submenu.getByRole("menuitem", { name: "New group…", exact: true })).toBeVisible();
  expect(await groupAssignment()).toBe(alphaId);
  await capture(page, testInfo, "thread-move-group-search-desktop.png");
  await search.press("Enter");
  await expect(submenu).toBeHidden();
  await expect.poll(groupAssignment).toBe(betaId);

  // The arrow keys follow the rows: New group… leads, then the groups; the
  // current group carries the check.
  await openDesktopMove();
  await search.press("ArrowDown");
  await expect(submenu.getByRole("menuitem", { name: "New group…", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(submenu.getByRole("menuitemradio", { name: "Alpha planning" })).toBeFocused();
  await expect(submenu.getByRole("menuitemradio", { name: "Beta delivery" })).toBeChecked();
  await page.keyboard.press("ArrowUp");
  await expect(submenu.getByRole("menuitem", { name: "New group…", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(search).toBeFocused();

  // A search that matches no group offers to create it, in one step.
  await page.keyboard.type("Ops rotation");
  await expect(groupRows).toHaveCount(0);
  await submenu.getByRole("menuitem", { name: "Create group “Ops rotation”", exact: true }).click();
  await expect(submenu).toBeHidden();
  await expect.poll(assignedGroupName).toBe("Ops rotation");

  // New group… opens the create-only dialog, prefilled with the search.
  await openDesktopMove();
  await page.keyboard.type("Launch");
  await submenu.getByRole("menuitem", { name: "New group…", exact: true }).click();
  await expect(newGroupDialog).toBeVisible();
  await expect(newGroupName).toHaveValue("Launch");
  await expect(newGroupName).toBeFocused();
  await expect(newGroupDialog.getByRole("searchbox")).toHaveCount(0);
  await expect(newGroupDialog.getByRole("menuitemradio")).toHaveCount(0);
  await expect(newGroupDialog.getByText("Alpha planning")).toHaveCount(0);
  // A duplicate name stays on the field.
  await newGroupName.fill("alpha PLANNING");
  await newGroupDialog.getByRole("button", { name: "Create", exact: true }).click();
  await expect(newGroupName).toHaveAttribute("aria-invalid", "true");
  await expect(newGroupDialog.getByText("A group named “alpha PLANNING” already exists.")).toBeVisible();
  await capture(page, testInfo, "thread-new-group-dialog-desktop.png");
  await newGroupName.fill("New release planning");
  await newGroupName.press("Enter");
  await expect(newGroupDialog).toBeHidden();
  await expect(rowLink).toBeFocused();
  await expect.poll(assignedGroupName).toBe("New release planning");

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/threads/${targetId}`);
  await page.getByRole("button", { name: "Open thread navigation" }).click();
  const drawer = page.getByRole("dialog", { name: "Thread navigation", exact: true });
  const mobileRow = drawer.locator(`[data-thread-id="${targetId}"]`);
  const actions = page.getByTestId("thread-actions-sheet");
  const openMobileMove = async () => {
    await mobileRow.click({ button: "right" });
    await expect(actions).toBeVisible();
    await actions.getByRole("menuitem", { name: "Move to group", exact: true }).click();
  };
  const mobileSearch = actions.getByRole("searchbox", { name: "Search groups", exact: true });
  const mobileGroupRows = actions.getByRole("menuitemradio");

  // The drill-in is the same searchable picker; it opens for browsing.
  await openMobileMove();
  await expect(mobileSearch).toBeVisible();
  await expect(mobileSearch).not.toBeFocused();
  await expect(actions.getByRole("menuitemradio", { name: "New release planning" })).toBeChecked();
  await expect(actions.getByRole("menuitemradio", { name: "Ops rotation" })).not.toBeChecked();
  await mobileSearch.click();
  await expect(mobileSearch).toBeFocused();
  await mobileSearch.fill("ALPHA");
  await expect(mobileGroupRows).toHaveText(["Alpha planning"]);
  await expectNoPageOverflow(page);
  await capture(page, testInfo, "thread-move-group-search-mobile.png");
  await actions.getByRole("menuitemradio", { name: "Alpha planning" }).click();
  await expect(actions).toBeHidden();
  await expect.poll(groupAssignment).toBe(alphaId);

  // Create from the search, then New group… hands off to its dialog.
  await openMobileMove();
  await mobileSearch.fill("Night shift");
  await actions.getByRole("menuitem", { name: "Create group “Night shift”", exact: true }).click();
  await expect(actions).toBeHidden();
  await expect.poll(assignedGroupName).toBe("Night shift");
  await openMobileMove();
  await mobileSearch.fill("Weekend");
  await actions.getByRole("menuitem", { name: "New group…", exact: true }).click();
  await expect(actions).toBeHidden();
  await expect(newGroupDialog).toBeVisible();
  await expect(newGroupName).toHaveValue("Weekend");
  await expect(newGroupDialog.getByRole("searchbox")).toHaveCount(0);
  await capture(page, testInfo, "thread-new-group-dialog-mobile.png");
  await newGroupDialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(newGroupDialog).toBeHidden();
  await expect.poll(assignedGroupName).toBe("Night shift");

  await openMobileMove();
  await actions.getByRole("menuitem", { name: "Remove from group", exact: true }).click();
  await expect(actions).toBeHidden();
  await expect.poll(groupAssignment).toBeNull();
  await expect(drawer).toBeVisible();
});
