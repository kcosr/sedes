import { useEffect, useMemo, useRef, useState } from "react";
import { FileSymlink } from "lucide-react";
import type { WorkspaceFilesOpenTarget } from "./open-intent.js";
import {
  useWorkspaceFileLinkHandler,
  workspaceFileReferenceFromPath,
} from "./workspace-file-link-routing.js";

export function WorkspaceFileOpenButton({
  path,
  target,
}: {
  readonly path: string;
  readonly target: WorkspaceFilesOpenTarget;
}): React.JSX.Element | null {
  const handler = useWorkspaceFileLinkHandler();
  const reference = useMemo(() => workspaceFileReferenceFromPath(path), [path]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string>();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  if (
    !handler ||
    !reference ||
    (target.kind === "source_line" &&
      (!Number.isSafeInteger(target.lineNumber) || target.lineNumber < 1))
  ) {
    return null;
  }
  const label = target.kind === "source_line"
    ? `Open ${path} in Files at line ${target.lineNumber}`
    : `Open ${path} in Files`;
  return (
    <>
      <button
        aria-label={label}
        className="workspace-file-open-button"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          setNotice(undefined);
          void Promise.resolve(
            handler.openReference({ reference, target }),
          )
            .then((opened) => {
              if (mounted.current && opened === false) {
                setNotice("That file is not available in Files.");
              }
            })
            .catch(() => {
              if (mounted.current) {
                setNotice("Could not open that file. Try again.");
              }
            })
            .finally(() => {
              if (mounted.current) setBusy(false);
            });
        }}
        title={label}
        type="button"
      >
        <FileSymlink size={14} />
      </button>
      {notice && (
        <span className="workspace-file-open-notice" role="status">
          {notice}
        </span>
      )}
    </>
  );
}
