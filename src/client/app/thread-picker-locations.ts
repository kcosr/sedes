import { useMemo } from "react";
import { describeProjectLocations, type ProjectLocationCatalog } from "./project-locations.js";
import { environmentDisplayLabel } from "./sidebar-scope-presentation.js";

export interface ThreadReferenceLocation {
  readonly project: string | undefined;
  readonly environment: string | undefined;
}

export function resolveThreadReferenceLocation(
  catalog: ProjectLocationCatalog | undefined,
  workspaceId: string,
): ThreadReferenceLocation | undefined {
  const { projects, workspaces, environments } = catalog ?? {};
  if (!projects || !workspaces || !environments) return undefined;
  const workspace = workspaces.find(({ id }) => id === workspaceId);
  if (!workspace) return undefined;
  const projectLocations = describeProjectLocations({
    projects,
    workspaces,
    environments,
  });
  const environment = environments.find(({ id }) => id === workspace.environmentId);
  return {
    project: projectLocations.projectFolderLabel(workspace.id),
    environment: environment
      ? environmentDisplayLabel(environment, environments)
      : undefined,
  };
}

/** The same workspace labels for thread references and voice destinations. */
export function useThreadPickerLocations(catalog: ProjectLocationCatalog | undefined): ReadonlyMap<string, ThreadReferenceLocation> {
  const { projects, workspaces, environments } = catalog ?? {};
  return useMemo(() => {
    const locations = new Map<string, ThreadReferenceLocation>();
    if (!projects || !workspaces || !environments) return locations;
    const projectLocations = describeProjectLocations({ projects, workspaces, environments });
    const environmentLabels = new Map(environments.map(environment =>
      [environment.id, environmentDisplayLabel(environment, environments)]));
    for (const workspace of workspaces) {
      locations.set(workspace.id, {
        project: projectLocations.projectFolderLabel(workspace.id),
        environment: environmentLabels.get(workspace.environmentId),
      });
    }
    return locations;
  }, [projects, workspaces, environments]);
}
