import { randomUUID } from "node:crypto";
import { describe, expect, it, onTestFinished } from "vitest";
import { agentThreadAttentionColumns } from "../../src/server/agent-tools/application/thread-attention-read.js";
import { BackendCheckpointRepository } from "../../src/server/db/repositories/backend-checkpoint-repository.js";
import { ConversationCreationRepository } from "../../src/server/db/repositories/conversation-creation-repository.js";
import { PrincipalAgentToolClientRepository } from "../../src/server/db/repositories/principal-agent-tool-client-repository.js";
import { PrincipalApplicationPreferenceRepository } from "../../src/server/db/repositories/principal-application-preference-repository.js";
import { ThreadGroupRepository } from "../../src/server/db/repositories/thread-group-repository.js";
import { ThreadLineageRepository } from "../../src/server/db/repositories/thread-lineage-repository.js";
import { applicationSummaryFixture } from "../support/application-summary-fixture.js";

function fixture(count = 2) {
  const f = applicationSummaryFixture(count);
  const { database, scope, environment, completion } = f;
  onTestFinished(() => { database.close(); });
  const reader = f.createReader();
  const preferences = new PrincipalApplicationPreferenceRepository(database);
  const source = f.ids[0]!;
  function setVisible(showDelegatedUnread: boolean, owner = scope) {
    const { revision, ...values } = preferences.read(owner);
    preferences.update(owner, { ...values, showDelegatedUnread, expectedRevision: revision, now: 1_000 + revision });
  }
  function client() {
    return new PrincipalAgentToolClientRepository(database, { eligibleToolIds: new Set(["thread.create"]) })
      .create(scope, {
        id: randomUUID(), name: "Client", enabled: true, toolIds: ["thread.create"],
        defaultEnvironmentId: environment.id, allowedEnvironmentIds: [environment.id],
        creationRequestId: randomUUID(), credentialGeneration: 1, credentialVerifier: new Uint8Array(32), now: 400,
      }).id;
  }
  function recordCreation(threadId: string, clientId?: string) {
    database.prepare(`INSERT INTO thread_tool_creation_origins(
      tenant_id, owner_principal_id, thread_id, initiator_kind, initiating_agent_thread_id,
      initiating_tool_client_id, creation_mutation_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 500)`).run(scope.tenantId, scope.principalId, threadId,
      clientId ? "principal_client" : "thread_agent", clientId ? null : source, clientId ?? null, randomUUID());
  }
  function observe(threadId: string, operationId: string, outcome: "completed" | "failed" | "interrupted" | null, at = 700) {
    completion.recordAccepted(scope, threadId, { operationId, acceptedAt: at - 10 });
    completion.observeCompletion(scope, threadId, operationId, {
      completionIdentity: operationId, observedAt: at, createAttention: true,
      ...(outcome === null ? {} : {
        finalized: { applicationTurnId: operationId, outcome, result: { text: "Result" }, classifiedResult: null },
      }),
    });
  }
  function expectUnread(threadId: string, operationId: string | null) {
    for (const rows of [reader.list(scope, environment.id), reader.listByIds(scope, [threadId])]) {
      expect(rows.find(row => row.id === threadId)?.attention.unseenCompletion)
        .toEqual(operationId === null ? null : { operationId });
    }
  }
  return { ...f, reader, source, setVisible, client, recordCreation, observe, expectUnread };
}

describe("delegated completion indicators", () => {
  it("hides only the owner's helper success without clearing pending reads or wakes", () => {
    const f = fixture();
    const { database, scope } = f;
    const helper = f.ids[1]!;
    f.recordCreation(helper);
    f.observe(helper, "success", "completed");
    database.prepare(`UPDATE thread_principal_state SET woke_at = 800, wake_reason = 'deadline'
      WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?`).run(scope.tenantId, scope.principalId, helper);

    database.prepare("INSERT INTO tenants(id, created_at) VALUES ('another-tenant', 1)").run();
    for (const owner of [{ ...scope, tenantId: "another-tenant" }, { ...scope, principalId: "another-principal" }]) {
      database.prepare("INSERT INTO principals(tenant_id, id, kind, created_at) VALUES (?, ?, 'local_human', 1)")
        .run(owner.tenantId, owner.principalId);
      f.setVisible(true, owner);
      expect(f.reader.showDelegatedUnread(owner)).toBe(true);
      expect(f.reader.showDelegatedUnread(scope)).toBe(false);
      expect(f.reader.listByIds(owner, [helper])).toEqual([]);
    }
    f.expectUnread(helper, null);
    f.setVisible(true);
    f.expectUnread(helper, "success");
    f.setVisible(false);
    f.expectUnread(helper, null);
    expect(f.reader.listByIds(scope, [helper])[0]?.attention.wake).toEqual({ wokeAt: new Date(800).toISOString() });
    expect(f.completion.latestUnacknowledgedAttention(scope, helper)).toEqual({ operationId: "success", attentionCreatedAt: 700 });
    expect(database.prepare(`SELECT ${agentThreadAttentionColumns} FROM thread_principal_state AS principal
      WHERE tenant_id = ? AND principal_id = ? AND thread_id = ?`).get(scope.tenantId, scope.principalId, helper))
      .toMatchObject({ unseenCompletion: 1, pendingWakeAt: 800 });
    f.completion.acknowledgeThrough(scope, helper, "success", 1_100);
    f.setVisible(true);
    f.expectUnread(helper, null);
  });

  it.each(["failed", "interrupted", null] as const)("keeps the older %s outcome visible behind a later success", outcome => {
    const f = fixture();
    const helper = f.ids[1]!;
    f.recordCreation(helper);
    f.observe(helper, "older", outcome);
    f.observe(helper, "success", "completed", 800);
    f.expectUnread(helper, "older");
    f.setVisible(true);
    f.expectUnread(helper, "success");
    f.setVisible(false);
    f.expectUnread(helper, "older");
    f.completion.acknowledgeThrough(f.scope, helper, "older", 1_100);
    f.expectUnread(helper, null);
    f.setVisible(true);
    f.expectUnread(helper, "success");
  });

  it("distinguishes agent creation from manual grouping and principal tool clients", () => {
    const f = fixture(4);
    const [source, helper, manual, clientThread] = f.ids as [string, string, string, string];
    f.recordCreation(helper);
    f.recordCreation(clientThread, f.client());
    new ThreadGroupRepository(f.database).createAndAssign(f.scope, source, {
      members: [source, helper, manual].map(threadId => ({ threadId, expectedRevision: 0 })),
      mutationId: randomUUID(), name: "Shared group", now: 600,
    });
    for (const threadId of f.ids) f.observe(threadId, threadId, "completed");
    for (const threadId of f.ids) f.expectUnread(threadId, threadId === helper ? null : threadId);
  });

  it("applies the preference to committed agent forks only", () => {
    const f = fixture(4);
    const { scope, database, source } = f;
    f.bindings.bindDiscoveredConversation(scope, source, { backendConversationId: "source", now: 400 });
    const checkpoint = new BackendCheckpointRepository(database).create(scope, source, {
      id: "checkpoint", applicationTurnId: "turn", opaqueReference: "leaf", now: 450,
    });
    const clientId = f.client();
    const lineage = new ThreadLineageRepository(database);
    const creation = new ConversationCreationRepository(database);
    const origins = [
      { originKind: "agent_fork", sourceKind: "agent_control", initiatingAgentThreadId: source },
      { originKind: "principal_client_fork", sourceKind: "principal_client", initiatingToolClientId: clientId },
      { originKind: "user_fork", sourceKind: "user_fork" },
    ] as const;
    for (const [index, provenance] of origins.entries()) {
      const child = f.ids[index + 1]!;
      const mutationId = randomUUID();
      const attemptId = randomUUID();
      lineage.prepareOrigin(scope, {
        ...provenance, childThreadId: child, sourceThreadId: source, sourceTurnId: "turn",
        sourceTurnCompletedAt: 440, sourceTurnRevision: 1, sourceCheckpointId: checkpoint.id,
        initiatingPrincipalId: scope.principalId, branchMethod: "provider_native",
        creationOperationId: mutationId, now: 500,
      });
      creation.prepare(scope, child, {
        ...provenance, attemptId, mutationId, expectedThreadRevision: 0,
        creationKind: "fork", forkChildIdentity: "application_reserved", forkCreationRecovery: "idempotent",
        initialInputText: null, initialAttachmentIds: [], backendCreationCorrelation: mutationId, now: 510,
      });
      creation.markExternalCallStarted(scope, child, attemptId, 520);
      creation.recordConversationIdentified(scope, child, attemptId, {
        backendConversationId: child, opaqueBindingDetail: "detail", now: 530,
      });
      // A prepared origin alone cannot suppress a marker. Commit the binding
      // and compare the projection of the same outstanding observation.
      f.observe(child, child, "completed", 550);
      f.expectUnread(child, child);
      f.bindings.bindCreatedConversation(scope, child, { attemptId, backendConversationId: child, acceptedAt: 560 });
      f.expectUnread(child, provenance.originKind === "agent_fork" ? null : child);
    }
    f.setVisible(true);
    f.expectUnread(f.ids[1]!, f.ids[1]!);
  });
});
