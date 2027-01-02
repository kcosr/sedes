import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { QueuedInputRepository } from "../../src/server/db/repositories/queued-input-repository.js";
import { SingleUserIdentityProvider } from "../../src/server/identity/identity-provider.js";
import { requestTools } from "../../src/shared/protocol/delegation.js";
import { DELEGATED_FINISH, DELEGATED_LAUNCH, DELEGATED_RELEASE } from "../support/outbound-claude-sdk-fixture.js";
import { cleanups, OutboundFixture, runOutboundCleanups } from "../support/outbound-production-fixture.js";

afterEach(runOutboundCleanups, 60_000);

it.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
  "wakes an idle coordinator for a headless Claude approval and still delivers the final result once",
  async () => {
    const fixture = await OutboundFixture.create("offline");
    cleanups.push(() => fixture.close());
    await fixture.startBusyHost("outbound", true);
    const targetId = await fixture.addClaudeBackend();
    const workspace = await fixture.json("/api/workspaces/open", "POST", {
      path: fixture.workspace, environmentId: fixture.environmentId, project: { kind: "new", name: "Reviews" },
    }) as { id: string };
    const coordinator = await fixture.createThread(workspace.id, targetId, "Coordinator");
    const route = `/api/threads/${coordinator}`;
    await fixture.waitFor(async () => (await fixture.thread(coordinator)).agentTools.runtimeAvailability.availability === "available");
    const { agentTools, draft } = await fixture.thread(coordinator);
    await fixture.json(`${route}/operations`, "POST", {
      kind: "set_agent_tool_policy", mutationId: randomUUID(), expectedPolicyRevision: agentTools.revision,
      enabled: true, enabledToolIds: ["thread.create", "thread.send", ...requestTools],
      presentation: { surface: "cli", mode: "progressive" }, resourceScope: agentTools.resourceScope,
    });
    expect(await fixture.json(`${route}/delegation`)).toMatchObject({ mode: "off", revision: 0, missingTools: [] });
    expect(await fixture.json(`${route}/delegation`, "PUT", { mode: "decide", expectedRevision: 0 }))
      .toMatchObject({ mode: "decide", revision: 1 });

    // The offline coordinator invokes the real CLI. No worker snapshot or SSE
    // stream attaches a viewer to either thread while the review runs.
    const db = new Database(path.join(fixture.stateDirectory, "overlay.sqlite"), { readonly: true });
    cleanups.push(async () => { db.close(); });
    const callback = () => db.prepare(`
      SELECT id AS callbackId, target_thread_id AS workerId, state
      FROM thread_completion_callbacks WHERE caller_thread_id=?
    `).get(coordinator) as { callbackId: string; workerId: string; state: string } | undefined;
    const completed = () => db.prepare(`
      SELECT count(*) AS count FROM submission_completion_observations
      WHERE application_thread_id=? AND completion_outcome='completed'
    `).get(coordinator);
    const queue = new QueuedInputRepository(db);
    const scope = new SingleUserIdentityProvider(db).getScope();
    const deliveries = () => queue.list(scope, coordinator).flatMap(row => {
      const origin = row.inputOrigin;
      return origin?.kind === "agent_request" || origin?.kind === "agent_result"
        ? [{ kind: origin.kind, workerId: origin.sourceThreadId, callbackId: row.completionCallbackId, text: row.text }]
        : [];
    });
    await fixture.json(`${route}/draft`, "PUT", {
      text: DELEGATED_LAUNCH + targetId, contextExcerpts: [], attachmentIds: [], taskReferenceIds: [], expectedRevision: draft.revision,
    });
    const before = await fixture.thread(coordinator);
    expect(await fixture.json(`${route}/operations`, "POST", {
      kind: "deliver", mode: "submit", mutationId: randomUUID(),
      expectedThreadRevision: before.thread.threadRevision, expectedDraftRevision: before.draft.revision,
    })).toMatchObject({ status: expect.stringMatching(/^delivery_(accepted|queued)$/u) });

    await vi.waitFor(() => {
      expect(callback()).toMatchObject({ state: "registered" });
      expect(completed()).toEqual({ count: 1 });
    }, { timeout: 30_000 });
    const { callbackId, workerId } = callback()!;
    expect(deliveries()).toEqual([]);
    await writeFile(path.join(fixture.workspace, DELEGATED_RELEASE), "");
    await vi.waitFor(() => expect(deliveries()[0]).toMatchObject({
      kind: "agent_request", workerId, callbackId: null,
      text: expect.stringContaining('"actionable":true'),
    }), { timeout: 20_000 });
    // Resolving the interim request must leave the original obligation intact.
    await vi.waitFor(() => expect(completed()).toEqual({ count: 2 }), { timeout: 30_000 });
    expect(callback()).toEqual({ callbackId, workerId, state: "registered" });
    expect(deliveries()).toHaveLength(1);
    await writeFile(path.join(fixture.workspace, DELEGATED_FINISH), "");
    await vi.waitFor(() => expect(callback()?.state).toBe("materialized"), { timeout: 30_000 });
    await vi.waitFor(() => expect(completed()).toEqual({ count: 3 }), { timeout: 20_000 });
    expect(fixture.threadStreams.size).toBe(0);
    expect(deliveries()).toEqual([
      { kind: "agent_request", workerId, callbackId: null, text: expect.not.stringContaining("printf outbound-fixture") },
      { kind: "agent_result", workerId, callbackId, text: expect.stringContaining("Offline permission approved.") },
    ]);
    const events = await fixture.claudeEvents();
    expect(events.filter(event => event.event === "permission_pending")).toHaveLength(1);
    expect(events.filter(event => event.event === "permission_resolved")).toMatchObject([{ behavior: "allow" }]);
    const history = JSON.stringify((await fixture.thread(coordinator)).itemsById);
    expect(history).toContain(`Started review ${workerId} with callback ${callbackId}.`);
    expect(history).toContain("Reviewed fixture command. Decision completed.");
    expect(await fixture.json(`${route}/delegation`)).toMatchObject({
      recent: [{
        workerThreadId: workerId, responderThreadId: coordinator, decision: "allow_once",
        status: "accepted", reason: "The offline command prints a fixed test string.",
      }],
    });
  }, 120_000,
);
