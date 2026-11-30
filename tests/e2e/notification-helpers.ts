import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "@playwright/test";
import type { NotificationPayload } from "../../src/shared/protocol/notification.js";
import { openSettingsPage } from "./helpers";
import { loadE2ERunContext } from "./run-context.js";

export async function openNotifications(page: Page) {
  await openSettingsPage(page, "notifications");
  return page.getByTestId("settings-view");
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
