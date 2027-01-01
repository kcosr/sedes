import { nativeCredentialStore } from "@sedes/electron-client-credentials/electron/dist/plugin.mjs";
import { createWriteStream } from "node:fs";
import { rename, unlink } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { BrowserWindow, dialog, net } from "electron";

const ELECTRON_ORIGIN = "capacitor-electron://localhost";
const MAXIMUM_DOWNLOAD_BYTES = 1_024 * 1_024 * 1_024;
const MAXIMUM_PAGE_DOWNLOAD_BYTES = 16 * 1_024 * 1_024 + 3;
const UUID_PATH = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const WORKSPACE_DOWNLOAD_PATH = new RegExp(`^/api/workspaces/${UUID_PATH}/files/download$`, "u");
const PAGE_DOWNLOAD_PATH = new RegExp(`^/api/threads/${UUID_PATH}/pages/${UUID_PATH}/revisions/([1-9][0-9]*)/download$`, "u");

function pluginError(code, message, cause) {
  const error = new Error(message, cause === undefined ? undefined : { cause });
  error.code = code;
  return error;
}

function requiredString(value, name, maximumLength = 4_096) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maximumLength ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw pluginError(
      "workspace_file_download_input_invalid",
      `${name} is invalid.`,
    );
  }
  return value;
}

function exactByteCounter(expectedByteSize) {
  let receivedByteSize = 0;
  return new Transform({
    transform(chunk, _encoding, callback) {
      receivedByteSize += chunk.byteLength;
      callback(
        receivedByteSize <= expectedByteSize
          ? null
          : pluginError(
              "workspace_file_download_byte_size_exceeded",
              "The download exceeded its expected size.",
            ),
        chunk,
      );
    },
    flush(callback) {
      callback(
        receivedByteSize === expectedByteSize
          ? null
          : pluginError(
              "workspace_file_download_byte_size_mismatch",
              "The download did not match its expected size.",
            ),
      );
    },
  });
}

function validatedInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw pluginError(
      "workspace_file_download_input_invalid",
      "Download input is invalid.",
    );
  }
  const transferId = requiredString(input.transferId, "transferId", 160);
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
      transferId,
    )
  ) {
    throw pluginError(
      "workspace_file_download_input_invalid",
      "transferId is invalid.",
    );
  }
  const serverOrigin = new URL(
    requiredString(input.serverOrigin, "serverOrigin"),
  );
  const requestUrl = new URL(requiredString(input.url, "url", 16_384));
  // URL normalizes dot segments before exposing pathname. Match the original
  // path as well so malformed native input cannot become an allowed route.
  const rawPath = /^https?:\/\/[^/?#]+([^?#]*)/u.exec(input.url)?.[1];
  const pageMatch = PAGE_DOWNLOAD_PATH.exec(requestUrl.pathname);
  const isPageDownload = pageMatch !== null && Number.isSafeInteger(Number(pageMatch[1]));
  if (
    (serverOrigin.protocol !== "http:" && serverOrigin.protocol !== "https:") ||
    serverOrigin.origin !== input.serverOrigin ||
    serverOrigin.pathname !== "/" ||
    serverOrigin.username ||
    serverOrigin.password ||
    requestUrl.origin !== serverOrigin.origin ||
    requestUrl.username ||
    requestUrl.password ||
    rawPath !== requestUrl.pathname ||
    input.url.includes("#") ||
    !(WORKSPACE_DOWNLOAD_PATH.test(requestUrl.pathname) || isPageDownload) ||
    (isPageDownload && input.url.includes("?"))
  ) {
    throw pluginError(
      "workspace_file_download_input_invalid",
      "The download URL is outside the configured server origin.",
    );
  }
  const suggestedFileName = requiredString(
    input.suggestedFileName,
    "suggestedFileName",
    255,
  );
  if (
    path.basename(suggestedFileName) !== suggestedFileName ||
    suggestedFileName === "." ||
    suggestedFileName === ".."
  ) {
    throw pluginError(
      "workspace_file_download_input_invalid",
      "The suggested file name is invalid.",
    );
  }
  if (
    !Number.isSafeInteger(input.expectedContentLength) ||
    input.expectedContentLength < 0 ||
    input.expectedContentLength > (isPageDownload ? MAXIMUM_PAGE_DOWNLOAD_BYTES : MAXIMUM_DOWNLOAD_BYTES)
  ) {
    throw pluginError(
      "workspace_file_download_input_invalid",
      "The expected content length is invalid.",
    );
  }
  const expectedContentDisposition = requiredString(
    input.expectedContentDisposition,
    "expectedContentDisposition",
    1_024,
  );
  if (!/^attachment;/iu.test(expectedContentDisposition)) {
    throw pluginError("workspace_file_download_input_invalid", "The download disposition is invalid.");
  }
  return {
    transferId,
    profileId: requiredString(input.profileId, "profileId", 160),
    serverOrigin: serverOrigin.origin,
    requestUrl: requestUrl.href,
    suggestedFileName,
    expectedContentDisposition,
    expectedContentLength: input.expectedContentLength,
    expectedRevision: requiredString(
      input.expectedRevision,
      "expectedRevision",
      512,
    ),
  };
}

class WorkspaceFileDownloadImpl {
  activeDownloads = new Map();

  async downloadFile(input) {
    const download = validatedInput(input);
    if (this.activeDownloads.size !== 0) {
      throw pluginError(
        "workspace_file_download_busy",
        "Another file download is active.",
      );
    }
    // A floating activity widget or a credential dialog can own focus.
    const window = BrowserWindow.getAllWindows().find(candidate =>
      !candidate.isDestroyed() && candidate.webContents.getURL().startsWith("capacitor-electron://localhost/"),
    );
    if (!window || window.isDestroyed()) {
      throw pluginError(
        "workspace_file_download_destination_unavailable",
        "The download window is unavailable.",
      );
    }
    const controller = new AbortController();
    this.activeDownloads.set(download.transferId, controller);
    let selectedPath;
    let temporaryPath;
    let completed = false;
    try {
      const selected = await dialog.showSaveDialog(window, {
        defaultPath: download.suggestedFileName,
        properties: ["showOverwriteConfirmation", "createDirectory"],
      });
      if (selected.canceled || !selected.filePath) {
        return { action: "cancelled" };
      }
      selectedPath = selected.filePath;
      temporaryPath = path.join(
        path.dirname(selectedPath),
        `.${path.basename(selectedPath)}.sedes-${download.transferId}.part`,
      );
      controller.signal.throwIfAborted();
      // The server decides whether this download requires authentication. An
      // unavailable keyring must not block an explicitly public server, and
      // reading failure never changes the saved encrypted credential.
      const { credential } = await nativeCredentialStore()
        .getCredential({ profileId: download.profileId, serverUrl: download.serverOrigin })
        .catch(() => ({ credential: null }));
      const response = await net.fetch(download.requestUrl, {
        method: "GET",
        headers: {
          Origin: ELECTRON_ORIGIN,
          Accept: "application/octet-stream",
          "Accept-Encoding": "identity",
          ...(credential ? { Authorization: `Bearer ${credential}` } : {}),
        },
        redirect: "error",
        signal: controller.signal,
      });
      if (response.status !== 200) {
        throw pluginError(
          "download_http_status_invalid",
          "The server refused the file download.",
        );
      }
      if (
        response.headers.get("content-type") !== "application/octet-stream" ||
        response.headers.get("content-disposition") !==
          download.expectedContentDisposition
      ) {
        throw pluginError(
          "download_content_disposition_mismatch",
          "The server returned invalid download metadata.",
        );
      }
      if (
        response.headers.get("x-sedes-download-revision") !==
        download.expectedRevision
      ) {
        throw pluginError(
          "download_revision_mismatch",
          "The download revision changed before download.",
        );
      }
      const contentLengthHeader = response.headers.get("content-length");
      const contentLength = Number(contentLengthHeader);
      if (
        contentLengthHeader === null || !/^[0-9]+$/u.test(contentLengthHeader) ||
        !Number.isSafeInteger(contentLength) ||
        contentLength !== download.expectedContentLength
      ) {
        throw pluginError(
          "download_content_length_mismatch",
          "The download length changed before download.",
        );
      }
      if (!response.body) {
        throw pluginError(
          "workspace_file_download_unavailable",
          "The download response has no body.",
        );
      }
      await pipeline(
        Readable.fromWeb(response.body),
        exactByteCounter(download.expectedContentLength),
        createWriteStream(temporaryPath, { flags: "wx", mode: 0o600 }),
        { signal: controller.signal },
      );
      try {
        await rename(temporaryPath, selectedPath);
      } catch (error) {
        if (
          !error ||
          typeof error !== "object" ||
          !("code" in error) ||
          (error.code !== "EEXIST" && error.code !== "EPERM")
        ) {
          throw error;
        }
        await unlink(selectedPath);
        await rename(temporaryPath, selectedPath);
      }
      completed = true;
      return { action: "saved" };
    } catch (error) {
      if (controller.signal.aborted) {
        throw pluginError(
          "workspace_file_download_cancelled",
          "The file download was cancelled.",
          error,
        );
      }
      if (error && typeof error === "object" && "code" in error) throw error;
      throw pluginError(
        "workspace_file_download_destination_unavailable",
        "The file could not be written to the selected destination.",
        error,
      );
    } finally {
      this.activeDownloads.delete(download.transferId);
      if (!completed && temporaryPath) {
        await unlink(temporaryPath).catch(() => undefined);
      }
    }
  }

  async cancelDownload(input) {
    const transferId = requiredString(input?.transferId, "transferId", 160);
    this.activeDownloads.get(transferId)?.abort();
  }
}

WorkspaceFileDownloadImpl.__capacitorElectronPlugin = {
  name: "WorkspaceFileDownload",
  methods: ["downloadFile", "cancelDownload"],
};

export { WorkspaceFileDownloadImpl as WorkspaceFileDownload };
