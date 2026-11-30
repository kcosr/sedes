import { createHash } from "node:crypto";
import { test, expect } from "./fixtures";
import { boundValue } from "../../src/server/conversations/payload-policy.js";
import { speedArgumentsValue, speedResultWireSchema, type SpeedCurrentRunResult } from "../../src/shared/provider-features/codex-speed.js";
import { normalizedThreadSnapshotSchema } from "../../src/shared/protocol/conversation.js";
import {
  capture,
  expectNoPageOverflow,
  fillAndPersistDraft,
  openSedesWorkspace,
  overlaySettled,
  selectCustomNewThreadTarget,
  selectRadixOption,
  sendCurrentDraft,
} from "./helpers";

const FORBIDDEN_CODEX_VALUES = [
  "FORBIDDEN_NATIVE_ROLLOUT_6f1d7e65a77f",
  "FORBIDDEN_NATIVE_SESSION_2bc9a48f1163",
  "FORBIDDEN_NATIVE_API_KEY_a71e0c84d592",
  "/private/FORBIDDEN_CODEX_UDS_HOME_0fa75541d579",
  "/private/FORBIDDEN_CODEX_UDS_SOCKET_5cfd39db45ed.sock",
  "ws://127.0.0.1:65431",
  "SEDES_CODEX_FORBIDDEN_E2E_TOKEN",
  "canonicalSocketIdentity",
  "environmentChannelIdentity",
  "filesystemIdentity",
  "private_unix_socket",
  "websocketUpgradeVerified",
] as const;

test.describe.serial("normalized Codex thread state", () => {
  let codexThreadPath = "";

  test("two Codex backend targets remain durably bound and client-isolated", async ({
    page,
  }) => {
    type FixtureState = {
      requestCount: number;
      requests: Array<{ method: string; generation: number }>;
    };
    const readFixtureState = async (
      backendInstanceId: "codex-import-e2e" | "codex-uds-e2e",
    ): Promise<FixtureState> => {
      const response = await page.request.get(
        `/__e2e/codex/backends/${backendInstanceId}/state`,
      );
      expect(response.ok()).toBe(true);
      return (await response.json()) as FixtureState;
    };
    const threadStartCount = (state: FixtureState) =>
      state.requests.filter(({ method }) => method === "thread/start").length;
    const openPicker = async () => {
      const newThread = page
        .locator(".desktop-sidebar")
        .getByTestId("new-thread-trigger");
      await expect(newThread).toBeEnabled();
      await newThread.click();
      await expect(page.getByRole("combobox", { name: "Agent" })).toBeVisible();
    };

    await page.goto("/");
    await openSedesWorkspace(page);

    await openPicker();
    const primaryPicker = await selectCustomNewThreadTarget(
      page,
      "Codex TCP external · Codex TCP",
    );
    const primaryTargetId = await primaryPicker.getAttribute("data-target-id");
    if (!primaryTargetId) throw new Error("primary_target_id_missing");
    const primaryBefore = await readFixtureState("codex-import-e2e");
    const udsBeforePrimary = await readFixtureState("codex-uds-e2e");
    const primaryCreated = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith("/api/threads") &&
        response.status() === 201,
    );
    await page.getByRole("button", { name: "Create thread" }).click();
    const primaryCreateResponse = await primaryCreated;
    const primaryCreate = await primaryCreateResponse.json();
    expect(primaryCreateResponse.request().postDataJSON()).toMatchObject({
      configuration: { kind: "custom", targetId: primaryTargetId },
    });
    await expect(page).toHaveURL(/\/threads\/[0-9a-f-]+$/);
    const primaryThreadPath = new URL(page.url()).pathname;
    await fillAndPersistDraft(
      page,
      "Exercise the primary Codex backend",
      "Message Codex",
    );
    await sendCurrentDraft(page);
    await expect(
      page.locator(
        '[data-item-kind="assistant_message"][data-item-status="completed"]',
      ),
    ).toContainText(
      "Codex is streaming a browser-neutral normalized response.",
    );
    await expect(page.locator(".turn-throughput")).toHaveCount(0);
    const primaryAfter = await readFixtureState("codex-import-e2e");
    const udsAfterPrimary = await readFixtureState("codex-uds-e2e");
    expect(threadStartCount(primaryAfter)).toBe(
      threadStartCount(primaryBefore) + 1,
    );
    expect(threadStartCount(udsAfterPrimary)).toBe(
      threadStartCount(udsBeforePrimary),
    );
    await page.reload();
    await expect(
      page.getByRole("textbox", { name: "Message Codex" }),
    ).toBeVisible();
    const primarySnapshotResponse = await page.request.get(
      `/api${primaryThreadPath}?activityDetail=full`,
    );
    expect(primarySnapshotResponse.ok()).toBe(true);

    await page.goto("/");
    await openPicker();
    const udsPicker = await selectCustomNewThreadTarget(
      page,
      "Codex UDS external · Codex UDS",
    );
    const udsTargetId = await udsPicker.getAttribute("data-target-id");
    if (!udsTargetId) throw new Error("uds_target_id_missing");
    expect(udsTargetId).not.toBe(primaryTargetId);
    const primaryBeforeUds = await readFixtureState("codex-import-e2e");
    const udsBefore = await readFixtureState("codex-uds-e2e");
    const udsCreated = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith("/api/threads") &&
        response.status() === 201,
    );
    await page.getByRole("button", { name: "Create thread" }).click();
    const udsCreateResponse = await udsCreated;
    const udsCreate = await udsCreateResponse.json();
    expect(udsCreateResponse.request().postDataJSON()).toMatchObject({
      configuration: { kind: "custom", targetId: udsTargetId },
    });
    await expect(page).toHaveURL(/\/threads\/[0-9a-f-]+$/);
    const udsThreadPath = new URL(page.url()).pathname;
    await fillAndPersistDraft(
      page,
      "Exercise the external UDS Codex backend",
      "Message Codex UDS",
    );
    await sendCurrentDraft(page);
    await expect(
      page.locator(
        '[data-item-kind="assistant_message"][data-item-status="completed"]',
      ),
    ).toContainText(
      "Codex is streaming a browser-neutral normalized response.",
    );
    const primaryAfterUds = await readFixtureState("codex-import-e2e");
    const udsAfter = await readFixtureState("codex-uds-e2e");
    expect(threadStartCount(primaryAfterUds)).toBe(
      threadStartCount(primaryBeforeUds),
    );
    expect(threadStartCount(udsAfter)).toBe(threadStartCount(udsBefore) + 1);
    await page.reload();
    await expect(
      page.getByRole("textbox", { name: "Message Codex UDS" }),
    ).toBeVisible();
    const udsSnapshotResponse = await page.request.get(
      `/api${udsThreadPath}?activityDetail=full`,
    );
    expect(udsSnapshotResponse.ok()).toBe(true);

    await page.goto(primaryThreadPath);
    await page.reload();
    await expect(
      page.getByRole("textbox", { name: "Message Codex" }),
    ).toBeVisible();

    const applicationSnapshotResponse = await page.request.get(
      "/api/application/snapshot",
    );
    expect(applicationSnapshotResponse.ok()).toBe(true);
    const browserStorage = await page.evaluate(() => ({
      local: { ...localStorage },
      session: { ...sessionStorage },
    }));
    const normalizedBrowserAndApiState = JSON.stringify({
      applicationSnapshot: await applicationSnapshotResponse.json(),
      primaryCreate,
      primarySnapshot: await primarySnapshotResponse.json(),
      udsCreate,
      udsSnapshot: await udsSnapshotResponse.json(),
      browserStorage,
      document: await page.locator("body").innerText(),
    });
    for (const forbidden of FORBIDDEN_CODEX_VALUES) {
      expect(normalizedBrowserAndApiState).not.toContain(forbidden);
    }
    expect(normalizedBrowserAndApiState).not.toContain("unix_websocket");
    expect(normalizedBrowserAndApiState).not.toContain("socketPath");
    expect(normalizedBrowserAndApiState).not.toContain("tcp_websocket");
    expect(normalizedBrowserAndApiState).not.toContain("capability_token");
    expect(normalizedBrowserAndApiState).not.toContain("Authorization");
  });

  test("Codex target creates and durably sends its first prompt", async ({
    page,
  }, testInfo) => {
    await page.goto("/");
    await openSedesWorkspace(page);
    await page
      .getByTestId("desktop-sidebar")
      .getByTestId("new-thread-trigger")
      .click();
    await selectCustomNewThreadTarget(page, "Codex TCP external · Codex TCP");
    const createTitle = "Named Codex browser thread";
    await page.getByRole("textbox", { name: "Thread name" }).fill(createTitle);
    const created = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith("/api/threads") &&
        response.status() === 201,
    );
    await page.getByRole("button", { name: "Create thread" }).click();
    const createResponse = await created;
    expect(createResponse.request().postDataJSON()).toMatchObject({
      title: createTitle,
    });
    await expect(page).toHaveURL(/\/threads\/[0-9a-f-]+$/);
    codexThreadPath = new URL(page.url()).pathname;
    await expect(
      page.getByRole("heading", { name: createTitle }),
    ).toBeVisible();

    const composer = page.getByRole("textbox", { name: /Message/ });
    await expect(composer).toBeVisible();
    const prompt = "Create this Codex thread and complete its first prompt";
    const saved = page.waitForResponse(
      (response) =>
        response.request().method() === "PUT" &&
        response.url().endsWith("/draft") &&
        response.ok(),
    );
    await composer.fill(prompt);
    await saved;
    const accepted = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith("/operations") &&
        response.ok(),
    );
    await page.getByRole("button", { name: "Send message" }).click();
    await accepted;

    await expect(
      page.locator('[data-item-kind="user_message"]').getByText(prompt, {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      page.locator(
        '[data-item-kind="assistant_message"][data-item-status="completed"]',
      ),
    ).toContainText(
      "Codex is streaming a browser-neutral normalized response.",
    );
    const codexStateResponse = await page.request.get(
      "/__e2e/codex/backends/codex-import-e2e/state",
    );
    expect(codexStateResponse.ok()).toBe(true);
    const codexState = (await codexStateResponse.json()) as {
      requests: Array<{ method: string }>;
    };
    expect(
      codexState.requests.some(({ method }) => method === "thread/name/set"),
    ).toBe(true);
    const snapshotResponse = await page.request.get(
      `/api${new URL(page.url()).pathname}?activityDetail=full`,
    );
    expect(snapshotResponse.ok()).toBe(true);
    const snapshot = normalizedThreadSnapshotSchema.parse(
      await snapshotResponse.json(),
    );
    expect(snapshot.thread.backingState).toBe("bound");
    expect(snapshot.recovery).toBeUndefined();
    await page.reload();
    await expect(page.getByText(prompt, { exact: true })).toBeVisible();
    const desktopThreadConfiguration = page
      .getByTestId("composer")
      .getByTestId("thread-configuration");
    await expect(desktopThreadConfiguration.getByRole("combobox")).toHaveCount(
      2,
    );
    await expect(
      desktopThreadConfiguration.getByRole("combobox", { name: "Model" }),
    ).toBeVisible();
    await expect(
      desktopThreadConfiguration.getByRole("combobox", { name: "Reasoning" }),
    ).toBeVisible();
    const threadActions = page.getByRole("menu", { name: "Thread actions" });
    // The execution settings are a submenu of four radio groups; choosing a
    // radio row closes the menu, so each check reopens it.
    const executionSettings = page.getByRole("menu", {
      name: "Codex execution",
    });
    const openExecutionSettings = async () => {
      await page.getByRole("button", { name: "Thread actions" }).click();
      await threadActions
        .getByRole("menuitem", { name: "Codex execution" })
        .click();
      await expect(executionSettings).toBeVisible();
    };
    const executionGroup = (name: string) =>
      executionSettings.getByRole("group", { name, exact: true });
    const executionChoice = (group: string, choice: string) =>
      executionGroup(group).getByRole("menuitemradio", {
        name: choice,
        exact: true,
      });
    const expectChosen = (group: string, choice: string) =>
      expect(executionChoice(group, choice)).toHaveAttribute(
        "aria-checked",
        "true",
      );
    const expectGroupEnabled = async (group: string, enabled: boolean) => {
      const choices = executionGroup(group).getByRole("menuitemradio");
      await expect(choices).toHaveCount(2);
      for (const choice of await choices.all()) {
        if (enabled) await expect(choice).toBeEnabled();
        else await expect(choice).toBeDisabled();
      }
    };
    const choose = async (group: string, choice: string) => {
      await executionChoice(group, choice).click();
      await expect(threadActions).toHaveCount(0);
    };
    await openExecutionSettings();
    await expect(executionSettings.getByRole("group")).toHaveCount(4);
    await expectChosen("Sandbox", "Read-only");
    await expectChosen("Network", "Disabled");
    await expectChosen("Approval policy", "Never");
    await expectChosen("Approval reviewer", "User");
    await expectGroupEnabled("Approval reviewer", false);
    const approvalOnRequestApplied = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith("/operations") &&
        response.ok() &&
        response.request().postDataJSON().operation?.actionId ===
          "set_approval_on_request",
    );
    await choose("Approval policy", "On request");
    await approvalOnRequestApplied;
    await openExecutionSettings();
    await expectGroupEnabled("Approval reviewer", true);
    const workspaceApplied = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith("/operations") &&
        response.ok() &&
        response.request().postDataJSON().operation?.actionId ===
          "set_sandbox_workspace",
    );
    await choose("Sandbox", "Workspace");
    await workspaceApplied;
    await openExecutionSettings();
    await expectChosen("Sandbox", "Workspace");

    const unrestrictedApplied = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith("/operations") &&
        response.ok() &&
        response.request().postDataJSON().operation?.actionId ===
          "set_sandbox_unrestricted",
    );
    await choose("Sandbox", "Unrestricted");
    await unrestrictedApplied;
    await openExecutionSettings();
    await expectChosen("Sandbox", "Unrestricted");
    await expectChosen("Network", "Enabled");
    await expectGroupEnabled("Network", false);
    const approvalNeverApplied = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith("/operations") &&
        response.ok() &&
        response.request().postDataJSON().operation?.actionId ===
          "set_approval_never",
    );
    await choose("Approval policy", "Never");
    await approvalNeverApplied;
    await openExecutionSettings();
    await expectGroupEnabled("Approval reviewer", false);
    await expect(page.getByTestId("dialog-overlay")).toHaveCount(0);
    await expect(page.getByText(/no sandbox or approval prompts/i)).toHaveCount(
      0,
    );
    await expect(
      page.getByText(
        /Codex permissions (?:unconfirmed|unavailable)|Settings changed for the next turn|Custom Codex permissions/i,
      ),
    ).toHaveCount(0);
    await expect(
      page.getByText(/Permissions changed in another window/i),
    ).toHaveCount(0);
    await expect(
      page
        .getByTestId("composer")
        .getByText(/Current:|applies (?:on )?(?:the )?next turn/i),
    ).toHaveCount(0);
    await expect(
      executionSettings.locator(".danger, [data-danger='true']"),
    ).toHaveCount(0);
    await capture(page, testInfo, "codex-created-first-send.png");
  });

  test("Codex Fast speed is a quiet persistent composer toggle", async ({
    page,
  }, testInfo) => {
    expect(codexThreadPath).toMatch(/^\/threads\/[0-9a-f-]+$/);
    await page.goto(codexThreadPath);

    // The default fixture model offers only Fast, so Speed is one toggle.
    const standardToggle = page.getByRole("button", {
      name: "Speed, Standard saved",
    });
    await expect(standardToggle).toBeVisible();
    await expect(standardToggle).toHaveAttribute("aria-pressed", "false");
    await expect(standardToggle).toHaveAttribute("data-accelerated", "false");
    await expect(standardToggle).not.toHaveAttribute("aria-haspopup");
    await expect(standardToggle.locator("svg")).toHaveAttribute("fill", "none");
    await capture(page, testInfo, "codex-fast-mode-standard.png");

    await standardToggle.hover();
    await expect(
      page.getByRole("tooltip", {
        name: "Applies from the next model step. Saved for future turns.",
      }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("tooltip")).toHaveCount(0);

    const enabled = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith("/operations") &&
        response.ok() &&
        response.request().postDataJSON().operation?.feature?.featureId ===
          "codex.fast_mode" &&
        response.request().postDataJSON().operation?.actionId === "set_speed",
    );
    await standardToggle.click();
    expect((await enabled).request().postDataJSON().operation).toMatchObject({
      feature: { featureId: "codex.fast_mode", schemaVersion: 3 },
      actionId: "set_speed",
      arguments: speedArgumentsValue({ selection: "fast", currentRunTarget: null }),
      expectedMutationRevision: expect.any(Number),
    });

    const fastToggle = page.getByRole("button", { name: "Speed, Fast saved" });
    await expect(fastToggle).toBeVisible();
    await expect(fastToggle).toHaveAttribute("aria-pressed", "true");
    await expect(fastToggle).toHaveAttribute("data-accelerated", "true");
    await expect(fastToggle.locator("svg")).toHaveAttribute(
      "fill",
      "currentColor",
    );
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("alert")).toHaveCount(0);
    await capture(page, testInfo, "codex-fast-mode-enabled.png");

    await page.reload();
    await expect(
      page.getByRole("button", { name: "Speed, Fast saved" }),
    ).toBeVisible();

    await page.setViewportSize({ width: 390, height: 844 });
    const mobileFastToggle = page.getByRole("button", {
      name: "Speed, Fast saved",
    });
    await expect(mobileFastToggle).toBeVisible();
    await expect(mobileFastToggle).toHaveAttribute("aria-pressed", "true");
    await expectNoPageOverflow(page);
    await capture(page, testInfo, "codex-fast-mode-mobile.png");
  });

  test("Codex Speed offers Ultrafast through a menu on a model that advertises it", async ({
    page,
  }, testInfo) => {
    expect(codexThreadPath).toMatch(/^\/threads\/[0-9a-f-]+$/);
    await page.goto(codexThreadPath);
    const desktopViewport = page.viewportSize()!;
    const threadConfiguration = page
      .getByTestId("composer")
      .getByTestId("thread-configuration");
    const modelSetting = threadConfiguration.getByRole("combobox", {
      name: "Model",
    });
    const chooseModel = async (label: string) => {
      const selected = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          response.url().endsWith("/operations") &&
          response.ok() &&
          response.request().postDataJSON().operation?.action ===
            "set_setting" &&
          response.request().postDataJSON().operation?.settingId === "model",
      );
      await selectRadixOption(page, modelSetting, label);
      await selected;
      await expect(modelSetting).toContainText(label);
    };
    // Radix names the floating menu by its trigger, e.g. "Speed, Fast saved".
    const speedMenu = page.getByRole("menu", { name: /^Speed\b/ });
    const speedChoice = (name: string) =>
      speedMenu
        .getByRole("group", { name: "Speed", exact: true })
        .getByRole("menuitemradio", { name: new RegExp(`^${name}\\b`) });
    const ultrafastDescription =
      "The fastest available responses for latency-sensitive work.";

    await expect(
      page.getByRole("button", { name: "Speed, Fast saved" }),
    ).toBeVisible();

    // A model offering Fast and Ultrafast turns the toggle into a menu; the
    // retained Fast selection survives because the new model offers it.
    await chooseModel("GPT-5.6 Spark");
    const fastTrigger = page.getByRole("button", {
      name: "Speed, Fast saved",
      exact: true,
    });
    await expect(fastTrigger).toBeVisible();
    await expect(fastTrigger).toHaveAttribute("aria-haspopup", "menu");
    await expect(fastTrigger).not.toHaveAttribute("aria-pressed");
    await expect(fastTrigger).toHaveAttribute("data-accelerated", "true");
    await expect(
      fastTrigger.locator('svg[data-speed-icon="fast"]'),
    ).toHaveAttribute("fill", "currentColor");

    await fastTrigger.click();
    await expect(speedMenu).toBeVisible();
    await expect(
      speedMenu
        .getByRole("group", { name: "Speed", exact: true })
        .getByRole("menuitemradio"),
    ).toHaveCount(3);
    await expect(speedChoice("Standard")).toHaveAttribute(
      "aria-checked",
      "false",
    );
    await expect(speedChoice("Fast")).toHaveAttribute("aria-checked", "true");
    await expect(speedChoice("Ultrafast")).toHaveAttribute(
      "aria-checked",
      "false",
    );
    await expect(speedChoice("Ultrafast")).toContainText(ultrafastDescription);
    await expect(
      speedChoice("Ultrafast").locator('svg[data-speed-icon="ultrafast"]'),
    ).toBeVisible();
    await overlaySettled(speedMenu);
    await capture(page, testInfo, "codex-speed-menu.png");

    const ultrafastSelected = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith("/operations") &&
        response.ok() &&
        response.request().postDataJSON().operation?.feature?.featureId ===
          "codex.fast_mode" &&
        response.request().postDataJSON().operation?.actionId ===
          "set_speed",
    );
    await speedChoice("Ultrafast").click();
    expect(
      (await ultrafastSelected).request().postDataJSON().operation,
    ).toMatchObject({
      feature: { featureId: "codex.fast_mode", schemaVersion: 3 },
      actionId: "set_speed",
      arguments: speedArgumentsValue({ selection: "ultrafast", currentRunTarget: null }),
      expectedMutationRevision: expect.any(Number),
    });
    // The live thread applies the tier at once and the menu stays closed.
    const ultrafastTrigger = page.getByRole("button", {
      name: "Speed, Ultrafast saved",
      exact: true,
    });
    await expect(ultrafastTrigger).toHaveAttribute("data-accelerated", "true");
    await expect(
      ultrafastTrigger.locator('svg[data-speed-icon="ultrafast"]'),
    ).toBeVisible();
    await expect(speedMenu).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("alert")).toHaveCount(0);
    await capture(page, testInfo, "codex-speed-ultrafast.png");

    await page.reload();
    await expect(
      page.getByRole("button", { name: "Speed, Ultrafast saved", exact: true }),
    ).toBeVisible();

    const prompt = "Answer this Codex turn at Ultrafast speed";
    await fillAndPersistDraft(page, prompt, "Message Codex");
    await sendCurrentDraft(page);
    await expect(
      page
        .locator('.conversation-turn[data-turn-status="completed"]')
        .filter({ hasText: prompt }),
    ).toBeVisible();
    const codexStateResponse = await page.request.get(
      "/__e2e/codex/backends/codex-import-e2e/state",
    );
    expect(codexStateResponse.ok()).toBe(true);
    const codexState = (await codexStateResponse.json()) as {
      turnStarts: Array<{
        generation: number;
        model: string | null;
        serviceTier: string | null;
      }>;
    };
    expect(codexState.turnStarts.at(-1)).toEqual({
      generation: expect.any(Number),
      model: "gpt-5.6-spark",
      serviceTier: "ultrafast",
    });

    // Under touch density the same choices stay anchored to the trigger.
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileTrigger = page.getByRole("button", {
      name: "Speed, Ultrafast saved",
      exact: true,
    });
    await expect(mobileTrigger).toBeVisible();
    const triggerBounds = (await mobileTrigger.boundingBox())!;
    await mobileTrigger.click();
    await expect(speedMenu).toBeVisible();
    await expect(speedMenu).toHaveAttribute("data-side", "top");
    await overlaySettled(speedMenu);
    const menuBounds = (await speedMenu.boundingBox())!;
    const gap = triggerBounds.y - (menuBounds.y + menuBounds.height);
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThanOrEqual(8);
    const expectedLeft = Math.max(8, triggerBounds.x + triggerBounds.width - menuBounds.width);
    expect(menuBounds.x).toBeCloseTo(expectedLeft, 0);
    const mobileChoices = speedMenu.getByRole("menuitemradio");
    await expect(mobileChoices).toHaveCount(3);
    await expect(mobileChoices.nth(2)).toHaveAttribute("aria-checked", "true");
    await expect(mobileChoices.nth(2)).toContainText(ultrafastDescription);
    await expectNoPageOverflow(page);
    await capture(page, testInfo, "codex-speed-menu-mobile.png");
    await page.keyboard.press("Escape");
    await expect(speedMenu).toHaveCount(0);
    await page.setViewportSize(desktopViewport);

    // A model without Ultrafast falls back to Standard for the next turn.
    await chooseModel("GPT-5.6 Codex");
    const fallbackToggle = page.getByRole("button", {
      name: "Speed, Standard saved",
    });
    await expect(fallbackToggle).toBeVisible();
    await expect(fallbackToggle).toHaveAttribute("aria-pressed", "false");
    await expect(fallbackToggle).toHaveAttribute("data-accelerated", "false");
    await expect(
      fallbackToggle.locator('svg[data-speed-icon="fast"]'),
    ).toHaveAttribute("fill", "none");
    await expect(fallbackToggle).not.toHaveAttribute("aria-haspopup");
    await capture(page, testInfo, "codex-speed-model-fallback.png");
  });

  test("active Speed preserves its exact receipt through a lost reply and updates another client", async ({ page, browser, browserDiagnostics }, testInfo) => {
    await page.goto(codexThreadPath);
    const observerContext = await browser.newContext({ baseURL: new URL(page.url()).origin });
    const second = await observerContext.newPage();
    await second.goto(codexThreadPath);
    const state = async () => (await (await page.request.get("/__e2e/codex/backends/codex-import-e2e/state")).json()) as { requests: Array<{ method: string }> };
    const updateCount = async () => (await state()).requests.filter(request => request.method === "turn/settings/update").length;
    const before = await updateCount();
    expect((await page.request.post("/__e2e/codex/turn-completion/arm")).status()).toBe(204);
    const requests: unknown[] = [];
    let loseReply = true;
    let visualOutcome: Omit<SpeedCurrentRunResult, "target" | "selection"> | undefined;
    await page.route("**/operations", async route => {
      const request = route.request().postDataJSON();
      if (request.operation?.feature?.featureId !== "codex.fast_mode") return route.continue();
      requests.push(request);
      if (loseReply) { loseReply = false; await route.fetch(); browserDiagnostics.allowNetworkFailures = true; return route.abort("failed"); }
      if (visualOutcome) {
        // Partial receipts must leave the saved-choice UI quiet; native and
        // persistence tests qualify the corresponding server outcomes.
        const response = await route.fetch(); const body = await response.json();
        const result = speedResultWireSchema.parse(body.result);
        body.result = boundValue({ ...result, currentRun: { ...result.currentRun, ...visualOutcome } });
        return route.fulfill({ response, json: body });
      }
      await route.continue();
    });
    try {
      await fillAndPersistDraft(page, "Keep working while I change Speed", "Message Codex");
      await sendCurrentDraft(page);
      await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
      const trigger = page.getByRole("button", { name: "Speed, Standard saved", exact: true });
      await expect(trigger).toHaveAttribute("aria-haspopup", "menu");
      await trigger.click();
      await page.getByRole("menuitemradio", { name: /^Fast/ }).click();
      await expect.poll(() => requests.length).toBe(2);
      browserDiagnostics.allowNetworkFailures = false;
      await expect(second.getByRole("button", { name: "Speed, Fast saved", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Speed, Fast saved", exact: true })).toHaveAttribute("aria-disabled", "false");
      await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeEnabled();
      await expect(page.getByRole("button", { name: "Check Speed result" })).toHaveCount(0);
      expect(requests).toHaveLength(2);
      expect(requests[1]).toEqual(requests[0]);
      const original = requests[0] as { operation: { arguments: { entries: Array<{ key: { text: string }; value: unknown }> } } };
      expect(original.operation.arguments.entries.find(entry => entry.key.text === "currentRunTarget")?.value).toMatchObject({ kind: "object" });
      expect(await updateCount()).toBe(before + 1);
      await capture(page, testInfo, "codex-speed-active-desktop.png");
      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByRole("button", { name: "Speed, Fast saved", exact: true }).click();
      const mobileSpeedMenu = page.getByRole("menu", { name: /^Speed\b/ });
      await expect(mobileSpeedMenu).toBeVisible();
      await capture(page, testInfo, "codex-speed-active-mobile.png");
      await mobileSpeedMenu.getByRole("menuitemradio", { name: /^Standard/ }).click();
      await expect(second.getByRole("button", { name: "Speed, Standard saved", exact: true })).toBeVisible();
      expect(await updateCount()).toBe(before + 2);
      const outcomes = [
        { status: "uncertain", reason: "response_lost" },
        { status: "rejected", reason: "provider_rejected", message: { text: "Rejected" } },
        { status: "not_attempted", reason: "ownership_changed" },
        { status: "target_finished" },
      ] as const;
      for (const [index, outcome] of outcomes.entries()) {
        visualOutcome = outcome;
        const selection = index % 2 === 0 ? "Fast" : "Standard";
        await page.getByRole("button", { name: /^Speed, .* saved$/ }).click();
        await mobileSpeedMenu.getByRole("menuitemradio", { name: new RegExp(`^${selection}`) }).click();
        await expect(second.getByRole("button", { name: `Speed, ${selection} saved`, exact: true })).toBeVisible();
        await expect(page.getByRole("button", { name: `Speed, ${selection} saved`, exact: true })).toHaveAttribute("aria-disabled", "false");
        await expect(page.locator(".codex-speed-result, .codex-speed-recheck")).toHaveCount(0);
        await page.getByRole("button", { name: `Speed, ${selection} saved`, exact: true }).click();
        await expect(mobileSpeedMenu.getByRole("menuitemradio", { name: new RegExp(`^${selection}`) })).toHaveAttribute("aria-checked", "true");
        await expect(mobileSpeedMenu.locator(".codex-speed-sheet-status, details")).toHaveCount(0);
        await page.keyboard.press("Escape");
      }
      visualOutcome = undefined;
      await expectNoPageOverflow(page);
    } finally {
      await page.unroute("**/operations");
      await page.request.post("/__e2e/codex/turn-completion/release");
      browserDiagnostics.allowNetworkFailures = false;
      await observerContext.close();
    }
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole("button", { name: "Speed, Standard saved", exact: true })).not.toHaveAttribute("aria-haspopup");
    expect(await updateCount()).toBe(before + 6);
  });

  test("mobile Codex thread actions expose all execution controls", async ({
    page,
  }, testInfo) => {
    expect(codexThreadPath).toMatch(/^\/threads\/[0-9a-f-]+$/);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(codexThreadPath);

    await page.getByRole("button", { name: "Thread actions" }).click();
    // Under the touch density Thread actions is a bottom sheet named by the
    // thread, with the thread settings as its first rows.
    const sheet = page.getByTestId("thread-settings-sheet");
    await expect(sheet).toHaveAccessibleName("Named Codex browser thread");
    await overlaySettled(sheet);
    const sheetBounds = await sheet.boundingBox();
    expect(sheetBounds).not.toBeNull();
    expect(sheetBounds!.width).toBeCloseTo(390, 0);
    expect(sheetBounds!.y).toBeGreaterThanOrEqual(16);
    expect(sheetBounds!.y + sheetBounds!.height).toBeCloseTo(844, 0);
    const actions = sheet.getByRole("menu", { name: "Thread actions" });
    // Model opens its picker while the settings with their own rows drill in.
    await expect(actions.getByRole("menuitem", { name: "Model" })).toHaveAttribute(
      "aria-haspopup",
      "dialog",
    );
    for (const name of ["Reasoning", "Reply view", "Codex execution"]) {
      await expect(actions.getByRole("menuitem", { name, exact: true })).toHaveAttribute("aria-haspopup", "menu");
    }
    await actions.getByRole("menuitem", { name: "Codex execution" }).click();
    const execution = actions.getByRole("group", {
      name: "Codex execution",
      exact: true,
    });
    await expect(
      execution.getByRole("menuitem", { name: "Codex execution", exact: true }),
    ).toBeVisible();
    await expect(
      execution.getByRole("group", {
        name: /^(?:Sandbox|Network|Approval policy|Approval reviewer)$/,
      }),
    ).toHaveCount(4);
    const executionChoice = (group: string, choice: string) =>
      execution
        .getByRole("group", { name: group, exact: true })
        .getByRole("menuitemradio", { name: choice, exact: true });
    await expect(executionChoice("Sandbox", "Unrestricted")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await expect(executionChoice("Network", "Enabled")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await expect(executionChoice("Approval policy", "Never")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    const approvalReviewer = execution
      .getByRole("group", { name: "Approval reviewer", exact: true })
      .getByRole("menuitemradio");
    await expect(approvalReviewer).toHaveCount(2);
    for (const reviewer of await approvalReviewer.all()) {
      await expect(reviewer).toBeDisabled();
    }
    // Re-selecting a current value and changing several axes keeps this pane open.
    await executionChoice("Sandbox", "Unrestricted").click();
    await expect(execution).toBeVisible();
    for (const [group, choice] of [
      ["Sandbox", "Workspace"],
      ["Network", "Disabled"],
      ["Approval policy", "On request"],
      ["Approval reviewer", "Auto-review"],
    ]) {
      await executionChoice(group!, choice!).click();
      await expect(executionChoice(group!, choice!)).toBeChecked();
      await expect(execution).toBeVisible();
    }
    await execution.getByRole("menuitem", { name: "Codex execution", exact: true }).click();
    await expect(actions.getByRole("menuitem", { name: "Reasoning" })).toBeVisible();
    await actions.getByRole("menuitem", { name: "Codex execution" }).click();
    await expect(executionChoice("Approval reviewer", "Auto-review")).toBeChecked();
    await expectNoPageOverflow(page);
    await capture(page, testInfo, "codex-thread-mobile.png");
  });

  test("viewed images arrive after later text and survive reload without the source file", async ({ page }, testInfo) => {
    await page.goto("/");
    await openSedesWorkspace(page);
    await page.getByTestId("desktop-sidebar").getByTestId("new-thread-trigger").click();
    await selectCustomNewThreadTarget(page, "Codex TCP external · Codex TCP");
    const created = page.waitForResponse(response => response.request().method() === "POST" &&
      response.url().endsWith("/api/threads") && response.status() === 201);
    await page.getByRole("button", { name: "Create thread" }).click();
    await created;
    await expect(page).toHaveURL(/\/threads\/[0-9a-f-]+$/);
    const threadPath = new URL(page.url()).pathname;
    const threadId = threadPath.split("/").at(-1)!;
    expect((await page.request.post("/__e2e/codex/turn-completion/arm")).status()).toBe(204);
    try {
      await fillAndPersistDraft(page, "View the fixture image and continue describing it", "Message Codex");
      await sendCurrentDraft(page);
      await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
      const emitted = await page.request.post(`/__e2e/codex/viewed-image/${threadId}/emit`);
      expect(emitted.ok(), await emitted.text()).toBe(true);
      const expectedImage = await emitted.json() as { sha256: string; byteSize: number };
      const followingText = page.locator('[data-item-kind="assistant_message"]').filter({ hasText: "The file was viewed; work continues while its preview is captured." });
      await expect(followingText).toBeVisible();
      await expect.poll(async () => (await (await page.request.get("/__e2e/codex/viewed-image/state")).json())).toEqual({ reads: 1 });
      // Before capture the row names the file but has nothing to disclose.
      const viewedRow = page.getByTestId("viewed-image-group");
      await expect(viewedRow).toHaveText("Viewed image · viewed-image-fixture.png");
      await expect(viewedRow.getByRole("button")).toHaveCount(0);
      await expect(page.locator('[data-item-kind="image"]')).toHaveCount(0);
      await capture(page, testInfo, "codex-viewed-image-streaming.png");

      // Settling provider work must not wait for the already-open file read.
      expect((await page.request.post("/__e2e/codex/turn-completion/release")).status()).toBe(204);
      await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
      await expect(page.locator('[data-item-kind="image"]')).toHaveCount(0);
      expect((await page.request.post("/__e2e/codex/viewed-image/release")).status()).toBe(204);
      const disclosure = page.getByRole("button", { name: "Viewed image · viewed-image-fixture.png", exact: true });
      await expect(disclosure).toHaveAttribute("aria-expanded", "false");
      await expect(page.locator('[data-item-kind="image"]')).toHaveCount(0);
      await capture(page, testInfo, "codex-viewed-image-collapsed.png");
      await disclosure.click();
      const image = page.getByRole("img", { name: "viewed-image-fixture.png", exact: true });
      await expect(image).toBeVisible();
      await expect(viewedRow.locator("figcaption")).toHaveCount(0);
      await expect.poll(() => image.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
      const ordering = await page.locator('[data-item-kind]').evaluateAll(items => items.map(item => ({ kind: item.getAttribute("data-item-kind"), text: item.textContent ?? "" })));
      const imageIndex = ordering.findIndex(item => item.kind === "image");
      const followingIndex = ordering.findIndex(item => item.text.includes("The file was viewed; work continues"));
      expect(imageIndex).toBeGreaterThanOrEqual(0);
      expect(followingIndex).toBeGreaterThan(imageIndex);
      await expectNoPageOverflow(page);
      await capture(page, testInfo, "codex-viewed-image-complete.png");

      const readSnapshot = async () => {
        const response = await page.request.get(`/api${threadPath}?activityDetail=full`);
        expect(response.ok()).toBe(true);
        return normalizedThreadSnapshotSchema.parse(await response.json());
      };
      const snapshot = await readSnapshot();
      const retained = Object.values(snapshot.itemsById).find(item => item.kind === "image");
      if (retained?.kind !== "image" || retained.image.representation !== "artifact") throw new Error("viewed_image_artifact_missing");
      expect(retained.image).toMatchObject(expectedImage);
      expect(Object.values(snapshot.itemsById).find(item => item.kind === "viewed_image"))
        .toMatchObject({ fileName: { text: "viewed-image-fixture.png" } });
      // Only the file name reaches the browser, never its directory.
      expect(JSON.stringify(snapshot)).not.toMatch(/[\\/]viewed-image-fixture\.png/u);
      const content = await page.request.get(`/api${threadPath}/output-artifacts/${retained.image.artifactId}/content`);
      expect(content.ok()).toBe(true);
      expect(createHash("sha256").update(await content.body()).digest("hex")).toBe(expectedImage.sha256);
      expect((await page.request.post("/__e2e/codex/viewed-image/remove")).status()).toBe(204);
      await page.goto("/");
      await expect.poll(async () => (await page.request.post(`/__e2e/threads/${threadId}/close-idle-runtime`)).status()).toBe(204);
      await page.goto(threadPath);
      await page.reload();
      await page.getByRole("button", { name: "Viewed image · viewed-image-fixture.png", exact: true }).click();
      await expect(page.getByRole("img", { name: "viewed-image-fixture.png", exact: true })).toBeVisible();
      const replay = await readSnapshot();
      const replayImage = Object.values(replay.itemsById).find(item => item.kind === "image");
      expect(replayImage?.kind === "image" ? replayImage.image : undefined).toEqual(retained.image);
      expect((await (await page.request.get("/__e2e/codex/viewed-image/state")).json()).reads).toBe(1);
    } finally {
      await page.request.post("/__e2e/codex/viewed-image/release");
      await page.request.post("/__e2e/codex/turn-completion/reset");
    }
  });

  test("Codex history stays readable through archive and restore without resuming the archived session", async ({
    page,
  }, testInfo) => {
    await page.goto("/");
    await openSedesWorkspace(page);
    await page
      .getByTestId("desktop-sidebar")
      .getByTestId("new-thread-trigger")
      .click();
    await selectCustomNewThreadTarget(page, "Codex TCP external · Codex TCP");
    const created = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith("/api/threads") &&
        response.status() === 201,
    );
    await page.getByRole("button", { name: "Create thread" }).click();
    await created;
    await expect(page).toHaveURL(/\/threads\/[0-9a-f-]+$/);
    const threadPath = new URL(page.url()).pathname;
    const threadId = threadPath.split("/").at(-1);
    if (!threadId) throw new Error("e2e_codex_thread_id_missing");

    await fillAndPersistDraft(
      page,
      "Materialize this Codex thread before replacing its history",
      "Message Codex",
    );
    await sendCurrentDraft(page);
    await expect(
      page.locator(
        '[data-item-kind="assistant_message"][data-item-status="completed"]',
      ),
    ).toBeVisible();
    const seeded = await page.request.post(
      `/__e2e/codex/readable-abandoned-history/${threadId}`,
    );
    expect(seeded.ok(), `${seeded.status()} ${await seeded.text()}`).toBe(true);

    await page.goto(threadPath);
    const initialAbandoned = page
      .locator('.conversation-turn[data-turn-status="interrupted"]')
      .filter({ hasText: "Abandoned initial-window Codex turn" });
    await expect(initialAbandoned).toBeVisible();
    await expect(
      page.locator('.conversation-turn[data-turn-status="in_progress"]'),
    ).toHaveCount(1);
    await expect(
      page
        .locator('.conversation-turn[data-turn-status="in_progress"]')
        .filter({ hasText: "Live Codex head remains active" }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Load more" }).click();
    const olderAbandoned = page
      .locator('.conversation-turn[data-turn-status="interrupted"]')
      .filter({ hasText: "Abandoned older-page Codex turn" });
    await expect(olderAbandoned).toBeVisible();
    await expect(
      page.locator('.conversation-turn[data-turn-status="in_progress"]'),
    ).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Load more" })).toHaveCount(
      0,
    );

    const oldestTurnId = await olderAbandoned.getAttribute("data-turn-id");
    expect(oldestTurnId).toBeTruthy();
    await capture(page, testInfo, "codex-history-before-archive-streaming.png");
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await expect(page.locator('.conversation-turn[data-turn-status="in_progress"]')).toHaveCount(0);
    await page.getByRole("button", { name: "Thread actions" }).click();
    await page.getByRole("menu", { name: "Thread actions" }).getByRole("menuitem", { name: "Archive", exact: true }).click();
    await expect(page).toHaveURL("/");
    const readMethods = async () => {
      const response = await page.request.get("/__e2e/codex/backends/codex-import-e2e/state");
      expect(response.ok()).toBe(true);
      return ((await response.json()) as { requests: Array<{ method: string }> }).requests.map(({ method }) => method);
    };
    const before = await readMethods();
    await page.getByTestId("desktop-sidebar").getByRole("button", { name: "More" }).click();
    await page.getByRole("menuitem", { name: "Archived threads" }).click();
    await expect(page).toHaveURL("/archived");
    await page.locator(`[data-testid="archive-row"][data-thread-id="${threadId}"] .archive-row-open`).click();
    await expect(page).toHaveURL(threadPath);
    await expect(initialAbandoned).toBeVisible();
    await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeDisabled();
    const session = await (await page.request.get("/api/application/session")).json() as { csrfToken: string };
    const sought = await page.request.post(`/api/threads/${threadId}/history/seek`, {
      headers: { "X-CSRF-Token": session.csrfToken }, data: { turnId: oldestTurnId, activityDetail: "full" },
    });
    expect(sought.ok(), await sought.text()).toBe(true);
    expect(await sought.json()).toMatchObject({ status: "found" });
    await page.getByRole("button", { name: "Load more", exact: true }).click();
    await expect(olderAbandoned).toBeVisible();
    await capture(page, testInfo, "codex-archived-history-readable.png");
    const after = await readMethods();
    const archivedMethods = after.slice(before.length);
    expect(archivedMethods).toContain("thread/read");
    expect(archivedMethods).not.toContain("thread/resume");
    expect(archivedMethods).not.toContain("thread/start");
    expect(archivedMethods).not.toContain("turn/start");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "Thread actions" }).click();
    await expect(page.getByTestId("thread-settings-sheet")).toBeVisible();
    const restoration = page.waitForResponse(response => response.request().method() === "PATCH" &&
      response.url().endsWith(`/api/threads/${threadId}/inventory`) && response.ok());
    await page.getByRole("menu", { name: "Thread actions" }).getByRole("menuitem", { name: "Restore to Active", exact: true }).click();
    await restoration;
    await expect(page.getByRole("textbox", { name: "Message Codex" })).toBeEnabled();
    await page.getByRole("button", { name: "Thread actions" }).click();
    const restoredActions = page.getByTestId("thread-settings-sheet").getByRole("menu", { name: "Thread actions" });
    await expect(restoredActions.getByRole("menuitem", { name: "Restore to Active", exact: true })).toHaveCount(0);
    await expect(restoredActions.getByRole("menuitem", { name: "Park", exact: true })).toBeEnabled();
    await page.keyboard.press("Escape");
    await fillAndPersistDraft(page, "Continue after restoring the archived transcript", "Message Codex");
    await expect(page.getByRole("button", { name: "Send message" })).toBeEnabled();
    await sendCurrentDraft(page);
    await expect(page.locator('[data-item-kind="user_message"]').filter({ hasText: "Continue after restoring the archived transcript" })).toBeVisible();
    await expect(page.locator('.conversation-turn[data-turn-status="in_progress"]')).toHaveCount(0);
  });
});
