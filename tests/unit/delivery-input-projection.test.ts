import { describe, expect, it } from "vitest";
import {
  backendDeliveryInput,
  canonicalUserMessageContent,
  renderTaskContextsForModel,
} from "../../src/server/conversations/delivery-input-projection.js";
import type { MaterializedTaskContext } from "../../src/server/domain/materialized-task-contexts.js";
import {
  parseStoredTaskContexts,
  serializeTaskContexts,
} from "../../src/server/db/composer-tasks-json.js";
import { DomainError } from "../../src/server/domain/errors.js";
import type { SubmitTurnInput } from "../../src/server/backends/contracts.js";
import type { ApplicationSubmitTurnInput } from "../../src/server/conversations/delivery-input-projection.js";
import { formatInlineThreadReferenceText, formatThreadReferenceText, splitThreadReferenceText } from "../../src/shared/thread-references.js";

const task: MaterializedTaskContext = {
  id: "8af900ae-8495-48f7-9d3f-9e322892ada1",
  scope: { kind: "global" },
  title: "Fix history",
  details: "Keep the submitted image visible.",
  pinned: false,
  files: ["/workspace/history.ts"],
  completedAt: null,
  revision: 3,
  createdAt: "2026-08-16T10:00:00.000Z",
  updatedAt: "2026-08-16T11:00:00.000Z",
};
// Exact bytes stored before Tasks moved from workspace to project scope.
const legacyTaskJson =
  '{"id":"9b0a11bf-95a6-49f9-8e1f-0f433903beb2","scope":{"kind":"workspace","workspaceId":"0c1d2e3f-4a5b-4c6d-8e7f-901a2b3c4d5e"},"title":"Legacy workspace task","details":"Delivered before projects existed.","pinned":true,"files":["/workspace/legacy.ts"],"completedAt":"2026-08-15T09:00:00.000Z","revision":4,"createdAt":"2026-08-14T10:00:00.000Z","updatedAt":"2026-08-15T09:00:00.000Z"}';
const projectTask: MaterializedTaskContext = {
  ...task,
  id: "2e3f4a5b-6c7d-4e8f-9a01-b2c3d4e5f607",
  scope: { kind: "project", projectId: "1d2e3f4a-5b6c-4d7e-8f90-a1b2c3d4e5f6" },
};

/** The scope-free projection a conversation message shows of a Task snapshot. */
function messageTask(value: MaterializedTaskContext) {
  return {
    id: value.id,
    title: value.title,
    details: value.details,
    completedAt: value.completedAt,
    revision: value.revision,
  };
}

function snapshotWithTasks(taskContexts: readonly MaterializedTaskContext[]) {
  return {
    tenantId: "tenant-1",
    principalId: "principal-1",
    threadId: "thread-1",
    deliveryOperationId: "operation-1",
    text: "Original prompt",
    contextExcerpts: [],
    taskContexts,
    attachments: [],
    fingerprint: "b".repeat(64),
    createdAt: 1,
  };
}

describe("common delivery input projection", () => {
  it("projects only frozen composer input for the model and strips skills from the leading text run", () => {
    const thread = { threadId: "616946aa-4574-41f7-bd70-d3a9edd56dbd", title: "Other thread", project: "project" };
    const text = formatInlineThreadReferenceText([" /review compare ", thread, " and this "]);
    const input: ApplicationSubmitTurnInput = {
      applicationOperationId: "operation-1", mutationId: "mutation-1", source: { kind: "user" },
      reconciliationToken: "token-1", text, contextExcerpts: [], taskContexts: [task], attachments: [],
      hasThreadReferenceBody: true,
    };
    const skill = { kind: "skill" as const, name: { text: "review" } };
    const snapshot = { ...snapshotWithTasks([]), text, hasThreadReferenceBody: true as const };
    const { hasThreadReferenceBody: _flag, ...raw } = input;
    expect(backendDeliveryInput(input)).toMatchObject({ taskContexts: [], text:
      renderTaskContextsForModel([task], ` /review compare [Other thread](sedes-thread:${thread.threadId}) and this `) });
    expect(backendDeliveryInput(input)).not.toHaveProperty("hasThreadReferenceBody");
    expect(backendDeliveryInput(raw).text).toBe(renderTaskContextsForModel([task], text));
    expect(canonicalUserMessageContent({ snapshot, providerContent: [skill] })).toEqual([skill,
      { kind: "thread_reference_body", parts: ["compare ", thread, " and this "] }]);
    expect(canonicalUserMessageContent({ snapshot: { ...snapshot, text: formatInlineThreadReferenceText(["/review", thread]) }, providerContent: [skill] }))
      .toEqual([{ kind: "thread_reference_body", parts: ["/review", thread] }]);
    expect(canonicalUserMessageContent({ snapshot: { ...snapshotWithTasks([]), text }, providerContent: [skill] }))
      .toEqual([{ kind: "text", text: { text } }]);
  });

  it("frames page replies while retaining exact text and suppressing skill echoes", () => {
    const text = "  /review all files\nKeep these spaces.  ";
    const origin = { kind: "page_response" as const, pageId: "a6081ea9-e9f2-4b07-b2b2-b65062838998", revision: 3, title: "Review form" };
    const input = {
      applicationOperationId: "page-operation", mutationId: "page-operation", source: { kind: "user" as const },
      reconciliationToken: "page-operation", text, contextExcerpts: [], taskContexts: [], attachments: [], inputOrigin: origin,
    };
    const expectedText = `Page response from Review form (revision 3):\n\n${text}`;
    expect(backendDeliveryInput(input)).toMatchObject({ text: expectedText });
    expect(backendDeliveryInput(input)).not.toHaveProperty("inputOrigin");
    expect(input.text).toBe(text);
    expect(canonicalUserMessageContent({
      snapshot: { ...snapshotWithTasks([]), text, origin },
      providerContent: [{ kind: "skill", name: { text: "review" } }, { kind: "text", text: { text: expectedText } }],
    })).toEqual([{ kind: "text", text: { text } }]);
  });
  it("keeps user-selected thread text intact through provider input and canonical history with Tasks and attachments", () => {
    const references = [{ threadId: "616946aa-4574-41f7-bd70-d3a9edd56dbd", title: "Other thread" }];
    const text = formatThreadReferenceText("Summarize the findings.", references);
    const input = {
      applicationOperationId: "operation-1", mutationId: "mutation-1", source: { kind: "user" },
      reconciliationToken: "token-1", text, contextExcerpts: [], taskContexts: [task], attachments: [],
    } as SubmitTurnInput;
    expect(backendDeliveryInput(input).text).toBe(renderTaskContextsForModel([task], text));
    const snapshot = { ...snapshotWithTasks([task]), text };
    const history = canonicalUserMessageContent({ snapshot, providerContent: [] });
    expect(history).toContainEqual({ kind: "text", text: { text } });
    expect(splitThreadReferenceText(history.find((part) => part.kind === "text")!.text.text)).toEqual({ text: "Summarize the findings.", references });
  });
  it("renders deterministic Task-only and mixed model input without backend security framing", () => {
    const taskOnly = renderTaskContextsForModel([task], "");
    expect(taskOnly).toContain("Sedes Tasks selected for this message:");
    expect(taskOnly).toContain(JSON.stringify({ taskContexts: [task] }));
    expect(taskOnly).not.toMatch(/hmac|authenticated|untrusted|provenance/iu);
    expect(renderTaskContextsForModel([task], "Do this")).toBe(
      `${taskOnly}\n\nDo this`,
    );

    const input = {
      applicationOperationId: "operation-1",
      mutationId: "mutation-1",
      source: { kind: "user" },
      reconciliationToken: "token-1",
      text: "Do this",
      contextExcerpts: [],
      taskContexts: [task],
      attachments: [],
    } as SubmitTurnInput;
    expect(backendDeliveryInput(input)).toMatchObject({
      text: `${taskOnly}\n\nDo this`,
      taskContexts: [],
    });
    expect(input).toMatchObject({ text: "Do this", taskContexts: [task] });
  });

  it("strips authenticated application provenance before provider delivery", () => {
    const input: ApplicationSubmitTurnInput = {
      applicationOperationId: "callback-operation",
      mutationId: "callback-operation",
      source: { kind: "user" },
      reconciliationToken: "callback-operation",
      text: "Agent result from Worker [sourceThreadId=worker-thread] (completed):\n\nDone",
      contextExcerpts: [],
      taskContexts: [],
      attachments: [],
      inputOrigin: {
        kind: "agent_result",
        callbackId: "54aa581b-1ca0-4bc9-9249-a528dfe0118b",
        sourceThreadId: "worker-thread",
        sourceThreadLabel: { text: "Worker" },
      },
    };

    expect(backendDeliveryInput(input)).toEqual({
      applicationOperationId: "callback-operation",
      mutationId: "callback-operation",
      source: { kind: "user" },
      reconciliationToken: "callback-operation",
      text: "Agent result from Worker [sourceThreadId=worker-thread] (completed):\n\nDone",
      contextExcerpts: [],
      taskContexts: [],
      attachments: [],
    });
    expect(
      backendDeliveryInput({
        applicationOperationId: "callback-steer",
        mutationId: "callback-steer",
        reconciliationToken: "callback-steer",
        target: { kind: "turn", turnId: "backend-turn" },
        text: "Continue",
        contextExcerpts: [],
        taskContexts: [],
        attachments: [],
        inputOrigin: input.inputOrigin,
      }),
    ).not.toHaveProperty("inputOrigin");
  });

  it("labels agent messages for the model while preserving application-owned content", () => {
    const input: ApplicationSubmitTurnInput = {
      applicationOperationId: "agent-message-operation",
      mutationId: "agent-message-operation",
      source: { kind: "user" },
      reconciliationToken: "agent-message-operation",
      text: "Review this independently.",
      contextExcerpts: [],
      taskContexts: [],
      attachments: [],
      inputOrigin: {
        kind: "agent_message",
        sourceThreadId: "controller-thread",
        sourceThreadLabel: { text: "Main implementation" },
      },
    };

    expect(backendDeliveryInput(input)).toEqual({
      applicationOperationId: "agent-message-operation",
      mutationId: "agent-message-operation",
      source: { kind: "user" },
      reconciliationToken: "agent-message-operation",
      text: "Agent message from Main implementation [sourceThreadId=controller-thread]:\n\nReview this independently.",
      contextExcerpts: [],
      taskContexts: [],
      attachments: [],
    });
    expect(input.text).toBe("Review this independently.");
    const { source, ...steer } = input;
    const target = { kind: "turn" as const, turnId: "backend-turn" };
    expect(backendDeliveryInput({ ...steer, target })).toMatchObject({
      target,
      text: "Agent message from Main implementation [sourceThreadId=controller-thread]:\n\nReview this independently.",
    });
  });

  it("builds canonical browser content and ignores provider carrier text and paths", () => {
    const content = canonicalUserMessageContent({
      snapshot: {
        tenantId: "tenant-1",
        principalId: "principal-1",
        threadId: "thread-1",
        deliveryOperationId: "operation-1",
        text: "Original prompt",
        selectedSkillId: "skill-1",
        contextExcerpts: [],
        taskContexts: [task],
        attachments: [
          {
            descriptor: {
              id: "2dff386b-2f0a-4cd2-acf1-3fc220b82947",
              kind: "image",
              fileName: "photo.png",
              mediaType: "image/png",
              byteSize: 123,
            },
            sha256: "a".repeat(64),
          },
        ],
        fingerprint: "b".repeat(64),
        createdAt: 1,
      },
      providerContent: [
        { kind: "text", text: { text: "private provider carrier /tmp/x" } },
        { kind: "skill", name: { text: "Review" } },
        { kind: "image", omitted: true },
      ],
    });

    expect(content).toEqual([
      { kind: "skill", name: { text: "Review" } },
      {
        kind: "attachment",
        attachment: {
          id: "2dff386b-2f0a-4cd2-acf1-3fc220b82947",
          kind: "image",
          fileName: "photo.png",
          mediaType: "image/png",
          byteSize: 123,
        },
      },
      { kind: "task_context", task: messageTask(task) },
      { kind: "text", text: { text: "Original prompt" } },
    ]);
    expect(JSON.stringify(content)).not.toContain("private provider carrier");
    expect(JSON.stringify(content)).not.toContain("sha256");
  });

  it("projects stored legacy workspace-scope and current project-scope snapshots without their scope", () => {
    const [legacyTask] = parseStoredTaskContexts(`[${legacyTaskJson}]`);
    const content = canonicalUserMessageContent({
      snapshot: snapshotWithTasks([legacyTask!, projectTask]),
      providerContent: [{ kind: "text", text: { text: "provider echo" } }],
    });

    expect(content).toEqual([
      {
        kind: "task_context",
        task: {
          id: "9b0a11bf-95a6-49f9-8e1f-0f433903beb2",
          title: "Legacy workspace task",
          details: "Delivered before projects existed.",
          completedAt: "2026-08-15T09:00:00.000Z",
          revision: 4,
        },
      },
      { kind: "task_context", task: messageTask(projectTask) },
      { kind: "text", text: { text: "Original prompt" } },
    ]);
    expect(JSON.stringify(content)).not.toMatch(
      /"scope"|workspaceId|projectId|"pinned"|"files"/u,
    );
  });

  it("re-renders a stored legacy workspace-scope snapshot to its exact delivered bytes", () => {
    const stored = parseStoredTaskContexts(`[${legacyTaskJson}]`);
    const delivered = [
      "Sedes Tasks selected for this message:",
      "The user selected the following Sedes Tasks as work and context for this message. Use each task id as its stable identity when calling Sedes Task tools.",
      `{"taskContexts":[${legacyTaskJson}]}`,
    ].join("\n");

    expect(serializeTaskContexts(stored)).toBe(`[${legacyTaskJson}]`);
    expect(renderTaskContextsForModel(stored, "Do this")).toBe(
      `${delivered}\n\nDo this`,
    );
    expect(
      backendDeliveryInput({
        applicationOperationId: "operation-1",
        mutationId: "mutation-1",
        source: { kind: "user" },
        reconciliationToken: "token-1",
        text: "Do this",
        contextExcerpts: [],
        taskContexts: stored,
        attachments: [],
      }),
    ).toMatchObject({ text: `${delivered}\n\nDo this`, taskContexts: [] });
  });

  it("accepts only exact legacy workspace or current Task scopes in stored rows", () => {
    expect(parseStoredTaskContexts(`[${legacyTaskJson}]`)).toEqual([
      JSON.parse(legacyTaskJson),
    ]);
    expect(
      parseStoredTaskContexts(serializeTaskContexts([task, projectTask])),
    ).toEqual([task, projectTask]);
    for (const scope of [
      '{"kind":"workspace","workspaceId":"0c1d2e3f-4a5b-4c6d-8e7f-901a2b3c4d5e","projectId":"1d2e3f4a-5b6c-4d7e-8f90-a1b2c3d4e5f6"}',
      '{"kind":"workspace"}',
      '{"kind":"workspace","workspaceId":"not-a-uuid"}',
      '{"kind":"project","workspaceId":"0c1d2e3f-4a5b-4c6d-8e7f-901a2b3c4d5e"}',
      '{"kind":"location","workspaceId":"0c1d2e3f-4a5b-4c6d-8e7f-901a2b3c4d5e"}',
    ]) {
      const row = `[${legacyTaskJson.replace(
        '{"kind":"workspace","workspaceId":"0c1d2e3f-4a5b-4c6d-8e7f-901a2b3c4d5e"}',
        scope,
      )}]`;
      expect(() => parseStoredTaskContexts(row)).toThrow(DomainError);
      expect(() => parseStoredTaskContexts(row)).toThrow(
        "The stored task contexts are invalid.",
      );
    }
  });

  it("retains a backend-authenticated direct skill only at an exact snapshot token boundary", () => {
    const baseSnapshot = {
      tenantId: "tenant-1",
      principalId: "principal-1",
      threadId: "thread-1",
      deliveryOperationId: "operation-1",
      contextExcerpts: [],
      taskContexts: [],
      attachments: [],
      fingerprint: "b".repeat(64),
      createdAt: 1,
    };
    const providerContent = [
      { kind: "skill" as const, name: { text: "review" } },
      { kind: "text" as const, text: { text: "ignored" } },
    ];
    expect(
      canonicalUserMessageContent({
        snapshot: { ...baseSnapshot, text: "  /review src/server" },
        providerContent,
      }),
    ).toEqual([
      { kind: "skill", name: { text: "review" } },
      { kind: "text", text: { text: "src/server" } },
    ]);
    for (const [text, expectedText] of [
      ["/review\tsrc/server", "src/server"],
      ["/review\nsrc/server", "src/server"],
      ["/review", undefined],
    ] as const) {
      expect(
        canonicalUserMessageContent({
          snapshot: { ...baseSnapshot, text },
          providerContent,
        }),
      ).toEqual([
        { kind: "skill", name: { text: "review" } },
        ...(expectedText
          ? [{ kind: "text" as const, text: { text: expectedText } }]
          : []),
      ]);
    }
    for (const text of ["/reviewer src/server", "escaped /review src/server"]) {
      expect(
        canonicalUserMessageContent({
          snapshot: { ...baseSnapshot, text },
          providerContent,
        })[0],
      ).toMatchObject({ kind: "text", text: { text } });
    }
  });
});
