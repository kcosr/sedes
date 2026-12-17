import type {
  ThreadGroupMutationResult,
  UpdateThreadGroupAssignmentRequest,
  UpdateThreadGroupRequest,
} from "../../shared/protocol/thread-groups.js";
import type { ApplicationSnapshotPublicationBoundary } from "../application/application-snapshot-service.js";
import type { ThreadGroupRepository } from "../db/repositories/thread-group-repository.js";
import type { RequestScope } from "../identity/identity-provider.js";

/** Publishes principal-owned group changes after their transaction commits. */
export class ThreadGroupService {
  constructor(
    readonly repository: ThreadGroupRepository,
    readonly applicationSnapshots: Pick<
      ApplicationSnapshotPublicationBoundary,
      "handoffThreadGroupChange" | "publishAuthoritativeReplacement"
    >,
  ) {}

  async updateAssignment(
    scope: RequestScope,
    threadId: string,
    input: UpdateThreadGroupAssignmentRequest,
    now = Date.now(),
  ): Promise<ThreadGroupMutationResult> {
    const result =
      input.action === "create"
        ? this.repository.createAndAssign(scope, threadId, { ...input, now })
        : this.repository.assign(scope, threadId, {
            groupId: input.action === "assign" ? input.groupId : null,
            expectedRevision: input.expectedRevision,
            mutationId: input.mutationId,
            now,
          });
    if (result.replayed) {
      await this.applicationSnapshots.publishAuthoritativeReplacement(scope);
    } else if (result.change) {
      this.applicationSnapshots.handoffThreadGroupChange(scope, result.change);
    }
    return { groupId: result.groupId, threadId };
  }

  async updateGroup(
    scope: RequestScope,
    groupId: string,
    input: UpdateThreadGroupRequest,
    now = Date.now(),
  ): Promise<ThreadGroupMutationResult> {
    const result =
      input.action === "set_main"
        ? this.repository.setMain(scope, groupId, { ...input, now })
        : input.action === "rename"
          ? this.repository.rename(scope, groupId, { ...input, now })
          : this.repository.delete(scope, groupId, { ...input, now });
    await this.applicationSnapshots.publishAuthoritativeReplacement(scope);
    return { groupId: result.groupId };
  }
}
