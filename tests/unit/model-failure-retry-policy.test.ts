import { describe, expect, it } from "vitest";
import { createModelFailureRetryPolicy } from "../../src/server/backends/model-failure-retry.js";
import type { ConversationBinding } from "../../src/server/backends/contracts.js";
import { applyDatabaseMigrations, backendNormalizedMigrations } from "../../src/server/db/migrate.js";
import { ConversationBindingRepository } from "../../src/server/db/repositories/conversation-binding-repository.js";
import { InventoryRepository } from "../../src/server/db/repositories/inventory-repository.js";
import { PrincipalApplicationPreferenceRepository } from "../../src/server/db/repositories/principal-application-preference-repository.js";
import { modelRetryBindingFingerprint } from "../../src/server/db/repositories/model-failure-retry-state.js";
import { QueuedInputRepository } from "../../src/server/db/repositories/queued-input-repository.js";
import { insertPreProjectWorkspace, savedAgentDatabase } from "../support/saved-agent-fixture.js";

function fixture(version = Number.POSITIVE_INFINITY) {
  const current = savedAgentDatabase(125);
  const inventory = new InventoryRepository(current.database);
  const environment = inventory.getLocalEnvironment(current.scope);
  const workspace = insertPreProjectWorkspace(current.database, current.scope, {
    environmentId: environment.id, canonicalPath: "/tmp/model-retry-policy", displayName: "Retry policy",
    available: true, trustState: "trusted", environmentConfigurationRevision: environment.configurationRevision, now: 110,
  });
  const profile = current.database.prepare("SELECT id FROM agent_connection_profiles LIMIT 1").get() as { id: string };
  const bindings = new ConversationBindingRepository(current.database);
  const bound = [0, 1].map(index => {
    const thread = bindings.createUnboundThread(current.scope, {
      workspaceId: workspace.id, connectionProfileId: profile.id, title: `Retry ${index}`, now: 120,
    });
    const binding = bindings.bindDiscoveredConversation(current.scope, thread.id, { backendConversationId: `native-${index}`, now: 130 });
    return { ...binding, createdAt: new Date(binding.createdAt).toISOString() } satisfies ConversationBinding;
  });
  applyDatabaseMigrations(current.database, backendNormalizedMigrations.filter(migration => migration.version <= version));
  return { ...current, bindings: bound, policy: createModelFailureRetryPolicy(current.database, bound[0]!) };
}

describe("durable model-failure retry allowance", () => {
  it("allows one attempt across reconnects and restores it only for new successful feedback", () => {
    const current = fixture();
    try {
      expect(current.policy.enabled()).toBe(true);
      expect(current.policy.claim("failed-a")).toBe(true);
      const reattached = createModelFailureRetryPolicy(current.database, current.bindings[0]!);
      expect(reattached.claim("failed-a")).toBe(false);
      expect(reattached.claim("failed-b")).toBe(false);
      reattached.reset("response-1");
      expect(reattached.claim("failed-a")).toBe(false);
      expect(reattached.claim("failed-c")).toBe(true);
      reattached.reset("response-1");
      expect(reattached.claim("failed-d")).toBe(false);
      reattached.reset("response-2");
      expect(reattached.claim("failed-e")).toBe(true);
      expect(current.database.pragma("foreign_key_check")).toEqual([]);
    } finally { current.database.close(); }
  });

  it("preserves spent claims and both identities through migration away from admission order", () => {
    const { database, scope, bindings, policy } = fixture(206);
    try {
      const binding = bindings[0]!;
      database.prepare(`
        INSERT INTO model_failure_retry_state (
          tenant_id, owner_principal_id, application_thread_id, binding_fingerprint,
          retry_used, last_failure_identity, last_success_identity, last_input_sequence
        ) VALUES (?, ?, ?, ?, 1, 'failed-a', 'response-1', 400)
      `).run(scope.tenantId, scope.principalId, binding.applicationThreadId, modelRetryBindingFingerprint(binding));
      applyDatabaseMigrations(database, backendNormalizedMigrations);
      expect(policy.isClaimed("failed-a")).toBe(true);
      policy.reset("response-1");
      expect(policy.claim("failed-b")).toBe(false);
      policy.reset("response-2");
      expect(policy.claim("failed-a")).toBe(false);
      expect(policy.claim("failed-b")).toBe(true);
      expect(database.pragma("foreign_key_check")).toEqual([]);
    } finally { database.close(); }
  });

  it("resets in the acceptance transaction when an older Queue input follows a newer Steer", () => {
    const { database, scope, bindings, policy } = fixture();
    try {
      const threadId = bindings[0]!.applicationThreadId;
      const other = createModelFailureRetryPolicy(database, bindings[1]!);
      const queue = new QueuedInputRepository(database);
      const inventory = new InventoryRepository(database);
      const revision = () => inventory.getThread(scope, threadId).thread.revision;
      const enqueue = (mode: "queue" | "steer") => queue.enqueue(scope, threadId, {
        mutationId: mode, text: mode, contextExcerpts: [], attachmentIds: [], taskReferences: [],
        source: { kind: "direct_input", expectedThreadRevision: revision(), resolvedDeliveryMode: mode,
          ...(mode === "steer" ? { resolvedSteerTarget: { kind: "turn" as const, turnId: "live" } } : {}) },
        now: 200,
      }).item;
      const queued = enqueue("queue");
      const steer = enqueue("steer");
      expect(steer.sequence).toBeGreaterThan(queued.sequence);
      expect(policy.claim("older-failure")).toBe(true);
      expect(other.claim("older-failure")).toBe(true);
      queue.reserveHeadForSteer(scope, threadId, steer.id, {
        steerOperationId: steer.mutationId, target: { kind: "turn", turnId: "live" },
        expectedThreadRevision: revision(), now: 210,
      });
      queue.acceptSteered(scope, threadId, steer.id, {
        steerOperationId: steer.mutationId, expectedState: "dispatching", acceptedAt: 220,
      });
      expect(policy.claim("steered-turn-failure")).toBe(true);
      expect(queue.claimHead(scope, threadId, "anchor", 220)?.id).toBe(queued.id);
      const accept = () => queue.markAccepted(scope, threadId, queued.id, {
        expectedState: "dispatching", acceptedAt: 220,
      });
      expect(database.transaction(() => {
        accept();
        expect(policy.isClaimed("steered-turn-failure")).toBe(false);
        throw new Error("rollback");
      })).toThrow("rollback");
      expect(policy.isClaimed("steered-turn-failure")).toBe(true);
      expect(queue.get(scope, threadId, queued.id).state).toBe("dispatching");
      accept();
      // Simulate restart before any post-commit queue observer ran.
      const reattached = createModelFailureRetryPolicy(database, bindings[0]!);
      expect(reattached.claim("steered-turn-failure")).toBe(false);
      expect(reattached.claim("queued-turn-failure")).toBe(true);
      expect(accept).toThrow();
      expect(reattached.isClaimed("queued-turn-failure")).toBe(true);
      expect(other.isClaimed("older-failure")).toBe(true);
    } finally { database.close(); }
  });

  it("keeps thread budgets independent and reads the account switch at dispatch time", () => {
    const current = fixture();
    try {
      expect(current.policy.claim("same-failure")).toBe(true);
      expect(createModelFailureRetryPolicy(current.database, current.bindings[1]!).claim("same-failure")).toBe(true);
      const preferences = new PrincipalApplicationPreferenceRepository(current.database);
      const saved = { showOpenAIComposerSkills: false, realtimeDelegationSpeech: "latest_utterance",
        showDelegatedUnread: false,
        realtimeAnswerCasualQuestions: false,
        realtimeReplyMode: "automatic",
        realtimeHandoffAcknowledgment: false,
        realtimeResponsesModel: "gpt-6-luna",
        realtimeResponsesReasoningEffort: null,
        realtimeSpeechEagerness: "medium",
        realtimeCallStartup: "quiet",
        realtimeCallVoice: "marin",
        realtimeConversationalTone: "direct",
        realtimeInactivityMinutes: 5, realtimeStandbyEnabled: true, realtimeStandbySeconds: 60 } as const;
      preferences.update(current.scope, { ...saved, autoRetryModelFailures: false, expectedRevision: 0, now: 200 });
      expect(current.policy.enabled()).toBe(false);
      current.policy.reset("response-1");
      expect(current.policy.claim("failure-while-disabled")).toBe(false);
      preferences.update(current.scope, { ...saved, autoRetryModelFailures: true, expectedRevision: 1, now: 210 });
      expect(current.policy.claim("failure-after-enabling")).toBe(true);
    } finally { current.database.close(); }
  });

  it("does not carry old failure identities into a replacement conversation", () => {
    const current = fixture();
    try {
      expect(current.policy.claim("native-turn-1:failed")).toBe(true);
      current.database.prepare("UPDATE conversation_bindings SET backend_conversation_id = 'replacement' WHERE application_thread_id = ?")
        .run(current.bindings[0]!.applicationThreadId);
      const replacement = createModelFailureRetryPolicy(current.database, { ...current.bindings[0]!, backendConversationId: "replacement" });
      expect(replacement.isClaimed("native-turn-1:failed")).toBe(false);
      expect(replacement.claim("native-turn-1:failed")).toBe(true);
      expect(current.policy.enabled()).toBe(false);
    } finally { current.database.close(); }
  });

  it("denies foreign scope, replaced bindings, and archived threads", () => {
    const current = fixture();
    try {
      for (const override of [{ tenantId: "foreign" }, { ownerPrincipalId: "foreign" }, { backendConversationId: "replacement" }]) {
        const foreign = createModelFailureRetryPolicy(current.database, { ...current.bindings[0]!, ...override });
        expect(foreign.enabled()).toBe(false);
        expect(foreign.claim("failure")).toBe(false);
        foreign.reset("success");
        expect(foreign.isClaimed("failure")).toBe(false);
      }
      expect(current.database.prepare("SELECT count(*) AS count FROM model_failure_retry_state").get()).toEqual({ count: 0 });
      current.database.prepare("UPDATE thread_principal_state SET inventory_state = 'archived'").run();
      expect(current.policy.enabled()).toBe(false);
      expect(current.policy.claim("failure")).toBe(false);
    } finally { current.database.close(); }
  });
});
