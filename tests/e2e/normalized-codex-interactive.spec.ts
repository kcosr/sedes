import path from "node:path";
import { test, expect } from "./fixtures";
import { normalizedThreadSnapshotSchema } from "../../src/shared/protocol/conversation.js";
import { capture, openSedesWorkspace, selectRadixOption } from "./helpers";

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

const CODEX_C2_OPERATION_IDS = new Set([
  "rename",
  "compact",
  "interrupt",
  "archive",
  "park",
  "settle",
  "snooze",
  "acknowledge_attention",
  "recover_uncertain",
  "attach_automation",
]);

const repositoryDisplayName = path.basename(process.cwd());
const CODEX_ASYNC_QUESTION_FALLBACK =
  "Which deployment region?\n- us-east-1\n- eu-west-1\n\nWhat should I keep in mind?";

test.describe.serial("normalized interactive Codex projection", () => {
  test("interactive Pi and imported Codex streaming coexist", async ({
    page,
  }, testInfo) => {
    await page.goto("/");
    await openSedesWorkspace(page);

    const sidebar = page.getByTestId("desktop-sidebar");
    const importedTitle = `Imported Codex history — ${repositoryDisplayName}`;
    const renamedTitle = `Interactive Codex — ${repositoryDisplayName}`;
    await expect(
      sidebar.getByText(importedTitle, { exact: true }),
    ).toBeVisible();
    await expect(
      sidebar.getByText("New thread", { exact: true }).first(),
    ).toBeVisible();

    await sidebar.getByTestId("new-thread-trigger").click();
    const targetPicker = page.getByRole("combobox", {
      name: "Target",
      exact: true,
    });
    await targetPicker.click();
    const targetOptions = page
      .getByRole("listbox", { name: "Target options", exact: true })
      .getByRole("option");
    await expect(targetOptions).toHaveCount(6);
    await expect(targetOptions).toHaveText([
      "Claude subscription · Claude",
      "Codex stdio owned · Codex stdio",
      "Codex TCP external · Codex TCP",
      "Codex UDS external · Codex UDS",
      "Alternate scripted agent · Pi SDK",
      "Pi SDK",
    ]);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Cancel" }).click();

    await sidebar
      .getByTestId("thread-row-link")
      .filter({ hasText: importedTitle })
      .click();
    await expect(page).toHaveURL(/\/threads\/[0-9a-f-]+$/);
    const importedThreadPath = new URL(page.url()).pathname;
    const threadSnapshotResponse = await page.request.get(
      `/api${importedThreadPath}?activityDetail=full`,
    );
    expect(threadSnapshotResponse.ok()).toBe(true);
    const serializedThreadSnapshot = await threadSnapshotResponse.text();
    const threadSnapshot = normalizedThreadSnapshotSchema.parse(
      JSON.parse(serializedThreadSnapshot),
    );
    expect(
      threadSnapshot.capabilities.operations
        .map(({ id }) => id)
        .filter((id) => !CODEX_C2_OPERATION_IDS.has(id)),
    ).toEqual([]);
    expect(threadSnapshot.capabilities.settings.map(({ id }) => id)).toEqual([
      "model",
      "thinking_level",
    ]);
    const initialProviderFeatureIds =
      threadSnapshot.capabilities.providerFeatures.map(
        ({ ref }) => ref.featureId,
      );
    expect(initialProviderFeatureIds).toEqual(
      expect.arrayContaining(["codex.execution", "codex.tui"]),
    );
    expect(
      initialProviderFeatureIds.every((featureId) =>
        ["codex.execution", "codex.fast_mode", "codex.tui"].includes(featureId),
      ),
    ).toBe(true);
    expect(threadSnapshot.composerCommands).toEqual([]);
    await expect(
      page.getByRole("heading", { name: importedTitle }),
    ).toBeVisible();
    await expect(
      page
        .locator('[data-item-kind="user_message"]')
        .getByText(
          "Explain how this imported Codex conversation is preserved.",
          { exact: true },
        ),
    ).toBeVisible();
    const asyncQuestionItem = Object.values(threadSnapshot.itemsById).find(
      (item) =>
        item.kind === "assistant_message" &&
        item.nonblockingQuestions !== undefined,
    );
    expect(asyncQuestionItem).toMatchObject({
      kind: "assistant_message",
      markdown: { text: CODEX_ASYNC_QUESTION_FALLBACK },
    });
    const questionDisclosure = page.getByTestId(
      "question-transcript-disclosure",
    );
    await expect(questionDisclosure).toHaveCount(1);
    await questionDisclosure.locator("summary").click();
    await expect(questionDisclosure.locator("li")).toHaveText([
      "Which deployment region?",
      "What should I keep in mind?",
    ]);
    await expect(questionDisclosure.getByRole("textbox")).toHaveCount(0);
    await questionDisclosure.locator("summary").click();
    // Historical question payloads remain readable without resurrecting inbox work.
    const historicalInbox = await page.request.get(
      `/api${importedThreadPath}/questions`,
    );
    expect(historicalInbox.ok()).toBe(true);
    expect((await historicalInbox.json()).requests).toEqual([]);
    await expect(page.getByTestId("question-attention")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: /^Open questions, \d+ pending$/ }),
    ).toHaveCount(0);
    const composer = page.getByRole("textbox", { name: /Message/ });
    await expect(composer).toBeVisible();
    const turnContainers = page.locator("[data-turn-id]");
    const ordinaryReply =
      "1. Which deployment region?\nus-west-2\n\n2. What should I keep in mind?\nKeep the migration reversible.";
    await composer.fill(ordinaryReply);
    await page
      .getByTestId("activity-group")
      .first()
      .getByRole("button", { name: /^Activity/ })
      .click();
    const mcpDetails = page.getByRole("button", { name: /inspect_history/ });
    await expect(mcpDetails).toBeVisible();
    await mcpDetails.click();
    await expect(
      page.getByText("Safe fixture result", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("Sensitive value redacted", { exact: true }),
    ).toBeVisible();

    const browserHtml = await page.content();
    for (const forbidden of FORBIDDEN_CODEX_VALUES) {
      expect(serializedThreadSnapshot).not.toContain(forbidden);
      expect(browserHtml).not.toContain(forbidden);
      await expect(page.getByText(forbidden, { exact: false })).toHaveCount(0);
    }

    const titleButton = page
      .getByTestId("thread-heading")
      .getByRole("button", { name: importedTitle });
    await expect(titleButton).toBeEnabled();
    await titleButton.click();
    const titleInput = page.getByRole("textbox", { name: "Thread title" });
    await titleInput.fill(renamedTitle);
    await titleInput.press("Enter");
    await expect(
      page.getByRole("heading", { name: renamedTitle }),
    ).toBeVisible();

    // Thread settings render as composer pills on desktop (Phase 4); the
    // actions menu opens afterwards for the execution settings below.
    const threadConfiguration = page
      .getByTestId("composer")
      .getByTestId("thread-configuration");
    await expect(threadConfiguration).toHaveCount(1);
    await expect(threadConfiguration.getByRole("combobox")).toHaveCount(2);
    await expect(
      threadConfiguration.getByRole("combobox", { name: "Model" }),
    ).toBeVisible();
    await expect(
      threadConfiguration.getByRole("combobox", { name: "Reasoning" }),
    ).toBeVisible();
    const modelSetting = threadConfiguration.getByRole("combobox", {
      name: "Model",
    });
    if (!(await modelSetting.textContent())?.includes("GPT-5.6 Codex")) {
      const modelSelectionResponse = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          response.url().endsWith("/operations") &&
          response.ok() &&
          response.request().postDataJSON().kind === "perform" &&
          response.request().postDataJSON().operation?.action ===
            "set_setting" &&
          response.request().postDataJSON().operation?.settingId === "model",
      );
      await selectRadixOption(page, modelSetting, "GPT-5.6 Codex");
      await modelSelectionResponse;
    }
    await expect(
      threadConfiguration.getByRole("combobox", { name: "Model" }),
    ).toContainText("GPT-5.6 Codex");
    await expect(
      threadConfiguration.getByRole("combobox", { name: "Reasoning" }),
    ).toContainText(/low/i);
    await page.getByRole("button", { name: "Thread actions" }).click();
    const desktopThreadControls = page.getByTestId("thread-controls");
    await expect(desktopThreadControls).toBeVisible();
    const threadActions = page.getByRole("menu", { name: "Thread actions" });
    await expect(threadActions).toBeVisible();
    // The execution settings are a submenu of four radio groups.
    const codexExecution = threadActions.getByRole("menuitem", {
      name: "Codex execution",
    });
    const executionSettings = page.getByRole("menu", {
      name: "Codex execution",
    });
    const executionChoice = (group: string, choice: string) =>
      executionSettings
        .getByRole("group", { name: group, exact: true })
        .getByRole("menuitemradio", { name: choice, exact: true });
    await codexExecution.click();
    await expect(executionSettings).toBeVisible();
    await expect(executionSettings.getByRole("group")).toHaveCount(4);
    await expect(executionChoice("Sandbox", "Read-only")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await expect(executionChoice("Network", "Disabled")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await expect(executionChoice("Approval policy", "Never")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    const approvalReviewer = executionSettings
      .getByRole("group", { name: "Approval reviewer", exact: true })
      .getByRole("menuitemradio");
    await expect(approvalReviewer).toHaveCount(2);
    for (const reviewer of await approvalReviewer.all()) {
      await expect(reviewer).toBeDisabled();
    }
    await expect(
      threadConfiguration.getByText(
        /Current:|applies (?:on )?(?:the )?next turn/i,
      ),
    ).toHaveCount(0);
    const compact = threadActions.getByRole("menuitem", {
      name: "Compact context",
    });
    await expect(compact).toBeEnabled();
    await expect(
      threadActions.getByRole("menuitem", { name: "Automations…" }),
    ).toBeEnabled();
    await expect(page.getByText(/Approve/)).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(threadActions).toHaveCount(0);
    await page.getByRole("button", { name: "Thread actions" }).click();
    await threadActions.getByRole("menuitem", { name: "Automations…" }).click();
    const automationThreadId = importedThreadPath.split("/").at(-1)!;
    await expect(page).toHaveURL(`/threads/${automationThreadId}/automations`);
    await page.getByRole("button", { name: "Add automation", exact: true }).click();
    await expect(page).toHaveURL(`/threads/${automationThreadId}/automations/new`);
    const automationEditor = page.getByRole("region", {
      name: "New automation",
    });
    await expect(
      automationEditor.getByRole("heading", { name: "New automation" }),
    ).toBeVisible();
    await expect(
      automationEditor.getByRole("radio", { name: /^This thread/ }),
    ).toBeChecked();
    await expect(
      automationEditor.getByRole("radio", { name: /^Fork/ }),
    ).toBeEnabled();
    await automationEditor.getByRole("textbox", { name: "Name", exact: true }).fill("Scheduled thread review");
    await automationEditor
      .getByRole("textbox", { name: "Prompt", exact: true })
      .fill("Review this thread on schedule");
    const saveAsPaused = automationEditor.getByRole("button", {
      name: "Save as paused",
    });
    await expect(saveAsPaused).toBeEnabled();
    const automationCreated = page.waitForResponse(response =>
      response.request().method() === "POST" &&
      response.url().endsWith("/api/automations") && response.ok());
    await saveAsPaused.click();
    const automationId = ((await (await automationCreated).json()) as { id: string }).id;
    await expect(page).toHaveURL(`/automations/${automationId}`);
    const automationPage = page.getByRole("region", {
      name: "Scheduled thread review automation",
    });
    await expect(
      automationPage.getByRole("heading", { level: 1, name: "Scheduled thread review" }),
    ).toBeVisible();
    await expect(
      automationPage.getByText("Not started", { exact: true }),
    ).toBeVisible();
    await expect(
      automationPage.getByText("Review this thread on schedule", {
        exact: true,
      }),
    ).toBeVisible();
    // The thread named in the meta line walks back to the thread the editor
    // was opened from.
    await automationPage.locator(".automation-page-meta").getByRole("link").click();
    await expect(page).toHaveURL(new RegExp(`${importedThreadPath}$`));
    const automationChip = page.getByRole("button", {
      name: "Automations",
      exact: true,
    });
    await expect(automationChip).toBeVisible();
    await automationChip.click();
    await expect(page).toHaveURL(`/threads/${automationThreadId}/automations`);
    await page.getByRole("link", { name: "Scheduled thread review", exact: true }).click();
    await expect(page).toHaveURL(`/automations/${automationId}`);
    await page
      .getByRole("button", { name: "Edit automation", exact: true })
      .click();
    const editAutomation = page.getByRole("region", {
      name: "Automation editor",
    });
    await expect(
      editAutomation.getByRole("textbox", { name: "Prompt", exact: true }),
    ).toHaveValue("Review this thread on schedule");
    await editAutomation
      .getByRole("button", { name: "Delete automation…" })
      .click();
    const deleteAutomation = page.getByRole("dialog", {
      name: "Delete this automation?",
    });
    await deleteAutomation
      .getByRole("button", { name: "Delete automation", exact: true })
      .click();
    await expect(deleteAutomation).toBeHidden();
    await expect(page).toHaveURL(/\/automations$/);
    await sidebar
      .getByTestId("thread-row-link")
      .filter({ hasText: renamedTitle })
      .click();
    await expect(page).toHaveURL(new RegExp(`${importedThreadPath}$`));
    await expect(automationChip).toHaveCount(0);
    // The reply drafted before the automation pages is still there.
    await expect.poll(() => composer.innerText()).toBe(ordinaryReply);
    await page.getByRole("button", { name: "Thread actions" }).click();
    await expect(
      threadActions.getByRole("menuitem", { name: "Automations…" }),
    ).toBeEnabled();
    await page.keyboard.press("Escape");

    await expect(composer).toBeVisible();
    const turnCountBeforeSend = await turnContainers.count();
    const submitMaterializationArmed = await page.request.post(
      "/__e2e/codex/submit-materialization/arm",
    );
    expect(submitMaterializationArmed.status()).toBe(204);
    // Keep the command and turn active until their streaming UI is inspected.
    const turnCompletionArmed = await page.request.post(
      "/__e2e/codex/turn-completion/arm",
    );
    expect(turnCompletionArmed.status()).toBe(204);
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(turnContainers).toHaveCount(turnCountBeforeSend + 1);
    const stagedUserMessage = page
      .getByRole("region", { name: "Messages" })
      .locator('[data-message-role="user"]')
      .filter({ hasText: "Which deployment region?" });
    await expect(stagedUserMessage).toHaveCount(1);
    await expect(stagedUserMessage).toHaveAttribute(
      "data-client-provisional",
      "true",
    );
    await expect(stagedUserMessage).toContainText("us-west-2");
    await expect(stagedUserMessage).toContainText(
      "Keep the migration reversible.",
    );
    const submitMaterializationReleased = await page.request.post(
      "/__e2e/codex/submit-materialization/release",
    );
    expect(submitMaterializationReleased.status()).toBe(204);
    await expect(stagedUserMessage).not.toHaveAttribute(
      "data-client-provisional",
    );
    await expect(stagedUserMessage).toHaveCount(1);
    const submittedTurn = turnContainers.nth(turnCountBeforeSend);
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
    const activityToggle = submittedTurn
      .getByTestId("activity-group")
      .getByRole("button", { name: /^Activity/ });
    await expect(activityToggle).toBeVisible();
    await activityToggle.click();
    const streamingCommand = submittedTurn.locator(
      '[data-item-kind="command"][data-item-status="streaming"]',
    );
    await expect(streamingCommand).toBeVisible();
    await streamingCommand.getByRole("button", { name: /Command/ }).click();
    await expect(streamingCommand).toContainText("Codex stream started");
    await expect(streamingCommand).toContainText(
      "Normalized Codex tool output",
    );
    await page.getByRole("button", { name: "Thread actions" }).click();
    await expect(threadActions).toBeVisible();
    const streamingSnapshotResponse = await page.request.get(
      `/api${importedThreadPath}?activityDetail=full`,
    );
    expect(streamingSnapshotResponse.ok()).toBe(true);
    const streamingSnapshot = normalizedThreadSnapshotSchema.parse(
      await streamingSnapshotResponse.json(),
    );
    expect(streamingSnapshot.runState).toBe("running");
    expect(
      streamingSnapshot.capabilities.providerFeatures.find(
        ({ ref }) => ref.featureId === "codex.execution",
      ),
    ).toMatchObject({
      availability: "read_only",
      unavailableReason: {
        text: "This feature cannot change while the thread has active, queued, or uncertain work.",
      },
    });
    // Read-only execution settings stay visible but unchangeable, with the
    // capability's reason above them.
    await codexExecution.click();
    await expect(executionSettings.getByRole("status")).toHaveText(
      "This feature cannot change while the thread has active, queued, or uncertain work.",
    );
    await expect(executionChoice("Sandbox", "Read-only")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    for (const choice of await executionSettings
      .getByRole("menuitemradio")
      .all()) {
      await expect(choice).toBeDisabled();
    }
    await expect(streamingCommand).toBeVisible();
    await capture(page, testInfo, "codex-normalized-streaming.png");
    await page.keyboard.press("Escape");
    const partialEmitted = await page.request.post(
      `/__e2e/codex/partial-answer/${importedThreadPath.split("/").at(-1)}`,
    );
    expect(partialEmitted.status()).toBe(204);
    const partialReply = submittedTurn.locator('[data-item-kind="assistant_message"]')
      .filter({ hasText: "The first compatibility finding is confirmed." });
    await expect(partialReply).toHaveAttribute("data-item-status", "completed");
    await expect(partialReply).toContainText("I am checking the remaining paths.");
    await expect(submittedTurn).toHaveAttribute("data-turn-status", "in_progress");
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
    const collaboration = submittedTurn.getByLabel("Collaboration activity", { exact: true });
    await expect(collaboration).toHaveCount(1);
    await expect(collaboration).toHaveClass("collab-row marker-label");
    // Only reasoning differs from the parent, so the existing inline row shows both settings.
    await expect(collaboration).toHaveText("Started `/root/reviewer` · gpt-5.6-codex · ultra");
    await expect(collaboration.locator("button, details")).toHaveCount(0);
    await partialReply.scrollIntoViewIfNeeded();
    await capture(page, testInfo, "codex-partial-answer-active.png");
    const turnCompletionReleased = await page.request.post(
      "/__e2e/codex/turn-completion/release",
    );
    expect(turnCompletionReleased.status()).toBe(204);
    await expect(
      submittedTurn.locator(
        '[data-item-kind="command"][data-item-status="completed"]',
      ),
    ).toContainText("Normalized Codex tool output");
    await expect(
      submittedTurn.locator(
        '[data-item-kind="assistant_message"][data-item-status="completed"]',
      ).filter({ hasText: "Codex is streaming a browser-neutral normalized response." }),
    ).toContainText(
      "Codex is streaming a browser-neutral normalized response.",
    );
    await expect
      .poll(async () => {
        const response = await page.request.get(
          `/api${importedThreadPath}?activityDetail=full`,
        );
        expect(response.ok()).toBe(true);
        return normalizedThreadSnapshotSchema
          .parse(await response.json())
          .capabilities.providerFeatures.map(({ ref }) => ref.featureId);
      })
      .toEqual(["codex.execution", "codex.fast_mode", "codex.tui"]);
    await expect(
      page.getByRole("button", { name: "Send message" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Automations", exact: true }),
    ).toHaveCount(0);
    await page.getByRole("button", { name: "Thread actions" }).click();
    await expect(codexExecution).toBeEnabled();
    await codexExecution.click();
    await expect(executionChoice("Approval policy", "Never")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await expect(executionChoice("Approval policy", "On request")).toBeEnabled();
    const approvalChanged = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith("/operations") &&
        response.ok() &&
        response.request().postDataJSON().operation?.actionId ===
          "set_approval_on_request",
    );
    await executionChoice("Approval policy", "On request").click();
    await approvalChanged;
    // Choosing a radio row closes the menu; reopen it to read the choice.
    await expect(threadActions).toHaveCount(0);
    await page.getByRole("button", { name: "Thread actions" }).click();
    await codexExecution.click();
    await expect(
      executionChoice("Approval policy", "On request"),
    ).toHaveAttribute("aria-checked", "true");
    const approvalRestored = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith("/operations") &&
        response.ok() &&
        response.request().postDataJSON().operation?.actionId ===
          "set_approval_never",
    );
    await executionChoice("Approval policy", "Never").click();
    await approvalRestored;
    await expect(threadActions).toHaveCount(0);
    await page.getByRole("button", { name: "Thread actions" }).click();
    await codexExecution.click();
    await expect(executionChoice("Approval policy", "Never")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await expect(
      threadActions.getByRole("menuitem", { name: "Compact context" }),
    ).toBeEnabled();
    await expect(
      threadActions.getByRole("menuitem", { name: "Automations…" }),
    ).toBeEnabled();
    await page.keyboard.press("Escape");
    await capture(page, testInfo, "mixed-backend-interactive-codex.png");
  });
});
