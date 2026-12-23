import {
  expect,
  test as base,
  type ConsoleMessage,
  type Request,
  type Response,
} from "@playwright/test";

const configuredBaseUrl = process.env.E2E_BASE_URL;
if (!configuredBaseUrl) throw new Error("E2E_BASE_URL is required.");
const configuredOrigin = new URL(configuredBaseUrl).origin;

export interface BrowserDiagnostics {
  allowNetworkFailures: boolean;
  /** Narrow, explicitly asserted negative-test browser errors. */
  allowedConsoleErrors: RegExp[];
}

function sameOrigin(url: string, currentPageUrl: string): boolean {
  try {
    const current = new URL(currentPageUrl);
    if (current.protocol === "http:" || current.protocol === "https:") {
      return new URL(url).origin === current.origin;
    }
  } catch {
    // The page can still be about:blank during its first navigation.
  }
  return url.startsWith(`${configuredOrigin}/`);
}

function consoleDescription(message: ConsoleMessage): string {
  return `console.${message.type()}: ${message.text()}`;
}

function requestDescription(request: Request): string {
  return `${request.method()} ${request.url()}: ${request.failure()?.errorText ?? "failed"}`;
}

function responseDescription(response: Response): string {
  return `${response.status()} ${response.request().method()} ${response.url()}`;
}

export const test = base.extend<{
  browserDiagnostics: BrowserDiagnostics;
}>({
  browserDiagnostics: [
    async ({ page }, use) => {
      const diagnostics: BrowserDiagnostics = { allowNetworkFailures: false, allowedConsoleErrors: [] };
      const failures: string[] = [];
      page.on("pageerror", (error) =>
        failures.push(`pageerror: ${error.message}`),
      );
      page.on("console", (message) => {
        if (message.type() === "error" && !diagnostics.allowNetworkFailures && !diagnostics.allowedConsoleErrors.some(pattern => pattern.test(message.text()))) {
          failures.push(consoleDescription(message));
        }
      });
      page.on("requestfailed", (request) => {
        if (
          sameOrigin(request.url(), page.url()) &&
          !diagnostics.allowNetworkFailures &&
          !(
            (request.url().includes("/events") ||
              request.url().includes("/files/download?") ||
              // Policy resolution is read-only; closing creation cancels its preview.
              (request.method() === "POST" && new URL(request.url()).pathname === "/api/tool-policies/resolve") ||
              // Usage availability is a read-only POST batch. Closing or
              // navigating away from its view deliberately cancels the read.
              (request.method() === "POST" &&
                /^\/api\/threads\/[^/]+\/usage\/turn-availability$/u.test(new URL(request.url()).pathname)) ||
              // Loss of authority or leaving the thread can cancel a batched body read.
              (request.method() === "POST" &&
                /^\/api\/threads\/[^/]+\/turn-summaries\/bodies$/u.test(new URL(request.url()).pathname)) ||
              // Voice cancels its summary read when the inventory supplies the thread or the target changes.
              (request.method() === "GET" &&
                /^\/api\/threads\/[^/]+\/summary$/u.test(new URL(request.url()).pathname)) ||
              // Each query or scope change cancels the superseded mention search.
              (request.method() === "GET" &&
                /^\/api\/threads\/[^/]+\/mention-candidates$/u.test(new URL(request.url()).pathname)) ||
              // Leaving thread search or changing its query cancels the pending read.
              (request.method() === "POST" && new URL(request.url()).pathname === "/api/threads/search") ||
              // Exact input-abandonment lookup is read-only. Materialization,
              // loss of authority, or closing the thread aborts the stale read.
              (request.method() === "POST" &&
                /^\/api\/threads\/[^/]+\/abandoned-input-operations$/u.test(new URL(request.url()).pathname)) ||
              // Page frames are deliberately unloaded offscreen, and changing
              // revisions or closing the library cancels stale reads/admissions.
              (request.method() === "GET" &&
                (/^\/page-render\/[A-Za-z0-9_-]+$/u.test(new URL(request.url()).pathname) ||
                  /^\/api\/threads\/[^/]+\/pages(?:\/|$)/u.test(new URL(request.url()).pathname))) ||
              (request.method() === "POST" &&
                /^\/api\/threads\/[^/]+\/pages\/[^/]+\/revisions\/\d+\/render-token$/u.test(new URL(request.url()).pathname)) ||
              // The automation page and editor abort stale reads (the
              // definition, runs, capability and schedule preview) when the
              // automation changes or they close.
              (request.method() === "GET" &&
                (/^\/api\/automations(?:\/[^/]+(?:\/runs)?)?$/u.test(new URL(request.url()).pathname) ||
                  /^\/api\/threads\/[^/]+\/automations\/capability$/u.test(new URL(request.url()).pathname))) ||
              (request.method() === "POST" &&
                /^\/api\/threads\/[^/]+\/automations\/preview$/u.test(new URL(request.url()).pathname)) ||
              // Thread switching, pausing, or closing deliberately aborts
              // read-only thread auxiliary and worktree-root fetches.
              (request.method() === "GET" &&
                (/^\/api\/threads\/[^/]+\/(?:questions|bookmarks)$/u.test(new URL(request.url()).pathname) ||
                  /^\/api\/workspaces\/[^/]+\/file-roots$/u.test(new URL(request.url()).pathname))) ||
              (request.method() === "POST" &&
                /^\/api\/threads\/[^/]+\/question-statuses$/u.test(new URL(request.url()).pathname)) ||
              // A replacement snapshot or reconnect cancels the previous rules read.
              (request.method() === "GET" && new URL(request.url()).pathname === "/api/application/text-highlights") ||
              // Settings and variable previews explicitly abort stale reads
              // on close/selection change; mutation failures remain visible.
              (request.method() === "GET" &&
                (/^\/api\/configuration(?:\/|$)/u.test(new URL(request.url()).pathname) ||
                  new URL(request.url()).pathname === "/api/projects" ||
                  new URL(request.url()).pathname === "/api/host-registrations" ||
                  new URL(request.url()).pathname === "/api/environment-variables/preview" ||
                  /^\/api\/tool-policies(?:\/options)?$/u.test(new URL(request.url()).pathname) ||
                  new URL(request.url()).pathname === "/api/tool-policy-selections"))) &&
            request.failure()?.errorText.includes("ERR_ABORTED")
          )
        ) {
          failures.push(requestDescription(request));
        }
      });
      page.on("response", (response) => {
        if (
          sameOrigin(response.url(), page.url()) &&
          response.status() >= 500 &&
          !diagnostics.allowNetworkFailures
        ) {
          failures.push(responseDescription(response));
        }
      });

      await use(diagnostics);
      expect(failures, "unexpected browser or same-origin failures").toEqual(
        [],
      );
    },
    { auto: true },
  ],
});

export { expect };
