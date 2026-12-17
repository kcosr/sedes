import { describe, expect, it } from "vitest";
import { threadGroupsChangedEventSchema } from "../../src/shared/protocol/application.js";
import { updateThreadGroupAssignmentRequestSchema } from "../../src/shared/protocol/thread-groups.js";

const threadId = "ae282c19-d927-45b0-b10e-5db4e779d1a7";
const secondId = "40a7b081-8df4-41fb-bef6-d314caa2c116";
const mutationId = "65fa1d7b-157f-4851-8b4e-0769b7b0105c";

describe("group creation contract", () => {
  it("requires one bounded set of distinct revisioned members", () => {
    const request = {
      action: "create", name: "Together", mutationId,
      members: [{ threadId, expectedRevision: 1 }, { threadId: secondId, expectedRevision: 0 }],
    };
    expect(updateThreadGroupAssignmentRequestSchema.parse(request)).toEqual(request);
    const boundedMembers = Array.from({ length: 101 }, (_, index) => ({
      threadId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      expectedRevision: 0,
    }));
    expect(updateThreadGroupAssignmentRequestSchema.safeParse({ ...request, members: boundedMembers.slice(0, 100) }).success).toBe(true);
    for (const members of [[], [request.members[0], request.members[0]], boundedMembers]) {
      expect(updateThreadGroupAssignmentRequestSchema.safeParse({ ...request, members }).success).toBe(false);
    }
    expect(updateThreadGroupAssignmentRequestSchema.safeParse({ action: "create", name: "Old shape", mutationId, expectedRevision: 0 }).success).toBe(false);
  });
});

describe("group publication contract", () => {
  it("bounds the directory and memberships and rejects duplicates and impossible counts", () => {
    const groups = Array.from({ length: 101 }, (_, index) => ({
      id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`, name: `Group ${index}`,
      mainThreadId: null, memberCount: 0, activeMemberCount: 0, revision: 0,
    }));
    const memberships = groups.slice(1).map(({ id }) => ({
      threadId: id, groupId: groups[0]!.id, groupAssignmentRevision: 1,
    }));
    const event = { type: "thread_groups_changed", generation: "g", groups, memberships };
    expect(threadGroupsChangedEventSchema.parse(event)).toEqual(event);
    for (const patch of [
      { groups: [] },
      { groups: [{ ...groups[0], mainThreadId: threadId }] },
      { groups: [{ ...groups[0], memberCount: 1 }] },
      { memberships: [] },
      { groups: [groups[0], groups[0]] },
      { groups: [{ ...groups[0], mainThreadId: threadId, memberCount: 1, activeMemberCount: 2 }] },
      { groups: [...groups, { ...groups[0], id: mutationId }] },
      { memberships: [memberships[0], memberships[0]] },
      { memberships: [...memberships, { ...memberships[0], threadId }] },
    ]) {
      expect(threadGroupsChangedEventSchema.safeParse({ ...event, ...patch }).success).toBe(false);
    }
  });
});
