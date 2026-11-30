import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "@playwright/test";
import {
  notificationSettingsSchema,
  type NotificationPayload,
} from "../../src/shared/protocol/notification.js";
import { expect, test } from "./fixtures";
import { openSettingsPage } from "./helpers";
import { loadE2ERunContext } from "./run-context.js";

const notificationSettingsRestores = new WeakMap<Page, () => Promise<void>>();

export async function openNotifications(page: Page) {
  await openSettingsPage(page, "notifications");
  return page.getByTestId("settings-view");
}

/**
 * Registers an `afterEach` hook that restores any captured notification
 * settings without masking a failure thrown from the test body.
 */
export function registerNotificationSettingsCleanup(): void {
  test.afterEach(async ({ page }) => {
    const restore = notificationSettingsRestores.get(page);
    notificationSettingsRestores.delete(page);
    if (restore) await restore();
  });
}

/**
 * Captures the principal's current notification settings for restoration in
 * `afterEach`, keeping split specs order-independent in single-lane
 * (`--lanes=1`) runs where multiple spec files share one server.
 */
export async function captureNotificationSettingsRestore(
  page: Page,
): Promise<void> {
  const [initialResponse, sessionResponse] = await Promise.all([
    page.request.get("/api/application/notifications"),
    page.request.get("/api/application/session"),
  ]);
  expect(initialResponse.ok()).toBe(true);
  expect(sessionResponse.ok()).toBe(true);
  const initial = notificationSettingsSchema.parse(await initialResponse.json());
  const session = (await sessionResponse.json()) as { csrfToken: string };
  const headers = { "X-CSRF-Token": session.csrfToken };

  notificationSettingsRestores.set(page, async () => {
    const latestResponse = await page.request.get("/api/application/notifications");
    if (!latestResponse.ok()) return;
    const latest = notificationSettingsSchema.parse(await latestResponse.json());
    const { silenced, revision: _ignored, ...config } = initial;
    const restored = await page.request.put("/api/application/notifications", {
      headers,
      data: { ...config, expectedRevision: latest.revision },
    });
    expect(restored.ok(), await restored.text()).toBe(true);
    if (latest.silenced !== silenced) {
      const silenceRestored = await page.request.put(
        "/api/application/notifications/silence",
        { headers, data: { silenced } },
      );
      expect(silenceRestored.ok(), await silenceRestored.text()).toBe(true);
    }
  });
}

export async function createNotificationScriptWorkspace(directoryName: string) {
  const workspace = path.join(
    loadE2ERunContext().workspacesDirectory,
    directoryName,
  );
  const scriptPath = path.join(workspace, "capture-notification.cjs");
  const payloadPath = path.join(workspace, "notifications.jsonl");
  await mkdir(workspace, { recursive: true });
  await writeFile(payloadPath, "");
  // An actual server-local interpreter validates the stdin/argument contract without
  // contacting an external notification provider or replacing the hook service.
  await writeFile(
    scriptPath,
    `const fs = require("node:fs");\nconst payload = JSON.parse(fs.readFileSync(0, "utf8"));\nfs.appendFileSync(process.argv[2], JSON.stringify(payload) + "\\n");\nprocess.stdout.write("Hook accepted JSON\\n");\n`,
  );
  const payloads = async (): Promise<NotificationPayload[]> =>
    (await readFile(payloadPath, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as NotificationPayload);
  return { workspace, scriptPath, payloadPath, payloads };
}
