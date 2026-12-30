import { PAGE_SOURCE_MAX_BYTES } from "../../shared/protocol/pages.js";
import {
  isWorkspaceHtmlPath,
  type WorkspaceHtmlPreviewRequest,
  type WorkspaceHtmlPreviewResult,
} from "../../shared/protocol/workspace-html-preview.js";
import { DomainError } from "../domain/errors.js";
import type { WorkspaceFileService } from "../domain/workspace-file-service.js";
import type { RequestScope } from "../identity/identity-provider.js";
import { importInlineHtmlPage, InlineImageReferenceError } from "./html-import.js";
import type { PageRenderTokens } from "./render-tokens.js";

const MAXIMUM_PREPARATIONS = 8;
const PREPARATION_TIMEOUT_MS = 30_000;
type Refusal = Extract<WorkspaceHtmlPreviewResult["preview"], { kind: "unavailable" }>;

/** A preview and the editable source must come from the same scoped Files read. */
export class WorkspaceHtmlPreviews {
  #active = 0;

  constructor(
    private readonly files: Pick<WorkspaceFileService, "read">,
    private readonly tokens: PageRenderTokens,
  ) {}

  async prepare(
    scope: RequestScope,
    workspaceId: string,
    request: WorkspaceHtmlPreviewRequest,
    caller: AbortSignal,
  ): Promise<WorkspaceHtmlPreviewResult> {
    if (this.#active >= MAXIMUM_PREPARATIONS) {
      throw new DomainError("runtime_unavailable", "HTML preview is busy. Retry in a moment.", true);
    }
    const timeout = AbortSignal.timeout(PREPARATION_TIMEOUT_MS);
    const signal = AbortSignal.any([caller, timeout]);
    this.#active++;
    try {
      signal.throwIfAborted();
      const { rootId, path, expectedRevision } = request;
      let assertCurrent: (() => void) | undefined;
      const file = await this.files.read(scope, workspaceId, rootId, path, signal, grant => { assertCurrent = grant; });
      signal.throwIfAborted();
      const refuse = (reason: Refusal["reason"], message: string): WorkspaceHtmlPreviewResult =>
        ({ file, preview: { kind: "unavailable", reason, message } });
      if (file.availability !== "available") return refuse("unavailable", "The file is unavailable.");
      if (file.rootId !== rootId || file.path !== path || !isWorkspaceHtmlPath(file.path)) {
        throw new DomainError("conflict", "The requested HTML file changed.");
      }
      if (expectedRevision !== undefined && file.revision !== expectedRevision) {
        throw new DomainError("workspace_file_revision_conflict", "The file changed. Refresh to preview the saved version.");
      }
      if (file.contentKind !== "text") return refuse("unsupported", "Preview requires UTF-8 text.");
      if (file.truncation || file.sizeBytes > PAGE_SOURCE_MAX_BYTES || Buffer.byteLength(file.content) > PAGE_SOURCE_MAX_BYTES) {
        return refuse("too_large", "Preview requires a complete HTML file up to 1 MiB.");
      }
      if (!file.sizeBytes || !file.content) return refuse("empty", "The HTML file is empty.");
      if (!assertCurrent) throw new DomainError("conflict", "The file is no longer available.");
      let document;
      try {
        document = await importInlineHtmlPage(file.content, signal);
      } catch (error) {
        if (error instanceof InlineImageReferenceError) {
          return refuse("unsupported", "Preview can’t load separate images. Keep the HTML self-contained by embedding images as data URLs.");
        }
        if (!(error instanceof DomainError) || error.code !== "bad_request") throw error;
        return refuse("unsupported", error.message);
      }
      signal.throwIfAborted();
      const token = this.tokens.mintFile({ scope, workspaceId, rootId, path, revision: file.revision, assertCurrent }, document);
      if (!token) return refuse("busy", "HTML preview is busy. Retry in a moment.");
      return { file, preview: { kind: "ready", ...token } };
    } catch (error) {
      caller.throwIfAborted();
      if (timeout.aborted) throw new DomainError("runtime_unavailable", "HTML preview timed out. Retry in a moment.", true);
      throw error;
    } finally {
      this.#active--;
    }
  }
}
