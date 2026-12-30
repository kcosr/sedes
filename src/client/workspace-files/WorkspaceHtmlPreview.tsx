import { useCallback, type ReactNode, type RefObject } from "react";
import type {
  WorkspaceFileContentResult,
  WorkspaceHtmlPreviewResult,
} from "../../shared/index.js";
import { ApiError } from "../api/ApiClient.js";
import { HtmlPreviewFrame, PreviewUnavailable } from "../components/conversation/PageFrame.js";
import { useFilePreviewRecoveryKey } from "../components/conversation/page-frame-recovery.js";
import type { WorkspaceFilesApi } from "./WorkspaceFilesPanel.js";
import type { WorkspaceFileAddress, WorkspaceFileDocumentState } from "./workspace-file-editor-state.js";

type HtmlAdmission = WorkspaceHtmlPreviewResult["preview"];

/** The initial read supplies the frame's first admission. Never cache it with the tab. */
export interface PendingHtmlAdmission {
  readonly generation: number;
  readonly preview: HtmlAdmission;
}

export async function readFileForView(
  api: WorkspaceFilesApi,
  workspaceId: string,
  { rootId, path }: WorkspaceFileAddress,
  prepareHtml: boolean,
  signal: AbortSignal,
): Promise<{ file: WorkspaceFileContentResult; preview?: HtmlAdmission }> {
  if (prepareHtml) {
    return api.prepareWorkspaceHtmlPreview(workspaceId, { rootId, path, signal });
  }
  return { file: await api.readWorkspaceFile(workspaceId, rootId, path, signal) };
}

export function WorkspaceHtmlPreview({
  api,
  workspaceId,
  document: { rootId, path, revision, generation },
  initial,
  zoomActions,
  onEscape,
  autoFocusTarget,
  onReadyChange,
}: {
  readonly api: WorkspaceFilesApi;
  readonly workspaceId: string;
  readonly document: WorkspaceFileDocumentState;
  readonly initial: RefObject<PendingHtmlAdmission | undefined>;
  readonly zoomActions: ReactNode;
  readonly onEscape: (() => void) | undefined;
  readonly autoFocusTarget: boolean;
  readonly onReadyChange: (ready: boolean) => void;
}): React.JSX.Element {
  const recoveryKey = useFilePreviewRecoveryKey(workspaceId, rootId, path, revision);
  const createAdmission = useCallback(async (signal: AbortSignal) => {
    signal.throwIfAborted();
    let preview: HtmlAdmission | undefined;
    if (initial.current?.generation === generation) {
      preview = initial.current.preview;
      initial.current = undefined;
    }
    if (!preview || (preview.kind === "ready" && Date.parse(preview.expiresAt) <= Date.now())) {
      try {
        ({ preview } = await api.prepareWorkspaceHtmlPreview(workspaceId, {
          rootId, path, expectedRevision: revision, signal,
        }));
      } catch (error) {
        if (error instanceof ApiError && error.code === "workspace_file_revision_conflict") {
          throw new PreviewUnavailable("This file changed on disk. Refresh it to preview the latest version.");
        }
        throw new Error("Could not load the saved HTML file. Try again or view the source.");
      }
    }
    if (preview.kind === "unavailable") {
      if (preview.reason === "busy" || preview.reason === "unavailable") throw new Error(preview.message);
      throw new PreviewUnavailable(preview.message);
    }
    return preview;
  }, [api, workspaceId, rootId, path, generation, revision, initial]);

  return (
    <HtmlPreviewFrame
      title={path}
      recoveryKey={recoveryKey}
      createAdmission={createAdmission}
      enabled
      zoomActions={zoomActions}
      onEscape={onEscape}
      autoFocusTarget={autoFocusTarget}
      onReadyChange={onReadyChange}
    />
  );
}
