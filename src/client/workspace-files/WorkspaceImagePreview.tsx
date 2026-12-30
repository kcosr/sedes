import { useLayoutEffect } from "react";
import {
  ZoomablePreview,
  type ZoomablePreviewInteractionMode,
  type ZoomableViewState,
} from "../components/preview/ZoomablePreview.js";

export type WorkspaceImageViewState = ZoomableViewState;

export function WorkspaceImagePreview({
  autoFocusTarget,
  initialViewState,
  interactionMode,
  onReadyChange,
  onViewStateChange,
  path,
  source,
  toolbarActions,
  zoomActions,
}: {
  readonly autoFocusTarget?: boolean;
  readonly initialViewState?: WorkspaceImageViewState;
  readonly interactionMode?: ZoomablePreviewInteractionMode;
  readonly onReadyChange?: (ready: boolean) => void;
  readonly onViewStateChange?: (state: WorkspaceImageViewState) => void;
  readonly path: string;
  readonly source: string;
  readonly toolbarActions?: React.ReactNode;
  readonly zoomActions?: React.ReactNode;
}): React.JSX.Element {
  useLayoutEffect(() => () => onReadyChange?.(false), [onReadyChange]);
  return (
    <ZoomablePreview
      autoFocusTarget={autoFocusTarget}
      controlsLabel="Image zoom controls"
      initialViewState={initialViewState}
      interactionMode={interactionMode}
      onViewStateChange={onViewStateChange}
      resetLabel="Reset image view"
      toolbarActions={toolbarActions}
      zoomActions={zoomActions}
      title={path}
      viewportLabel={`Image preview for ${path}`}
    >
      <img
        alt={path}
        draggable={false}
        src={source}
        onLoad={() => onReadyChange?.(true)}
        onError={() => onReadyChange?.(false)}
      />
    </ZoomablePreview>
  );
}
