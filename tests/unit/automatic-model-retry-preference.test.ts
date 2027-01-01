import { describe, expect, it } from "vitest";
import { applyDatabaseMigrations, backendNormalizedMigrations } from "../../src/server/db/migrate.js";
import { automaticModelRetryMigration } from "../../src/server/db/migrations/155-automatic-model-retry.js";
import { PrincipalApplicationPreferenceRepository } from "../../src/server/db/repositories/principal-application-preference-repository.js";
import { PrincipalApplicationPreferenceService } from "../../src/server/domain/principal-application-preference-service.js";
import { realtimeCallVoiceSchema } from "../../src/shared/protocol/application-preferences.js";
import { savedAgentDatabase } from "../support/saved-agent-fixture.js";

describe("principal application preferences", () => {
  it("enables retry for existing preferences without changing their revision or skill visibility", () => {
    const current = savedAgentDatabase(154);
    try {
      current.database.prepare(`
        INSERT INTO principal_application_preferences (
          tenant_id, owner_principal_id, show_openai_composer_skills,
          revision, created_at, updated_at
        ) VALUES (?, ?, 1, 7, 100, 110)
      `).run(current.scope.tenantId, current.scope.principalId);
      applyDatabaseMigrations(
        current.database,
        backendNormalizedMigrations.filter((migration) => migration.version <= automaticModelRetryMigration.version),
      );
      expect(current.database.prepare(`
        SELECT show_openai_composer_skills AS showOpenAIComposerSkills,
               auto_retry_model_failures AS autoRetryModelFailures, revision
        FROM principal_application_preferences
        WHERE tenant_id = ? AND owner_principal_id = ?
      `).get(current.scope.tenantId, current.scope.principalId)).toEqual({
        showOpenAIComposerSkills: 1,
        autoRetryModelFailures: 1,
        revision: 7,
      });
      expect(() => current.database.prepare(`
        UPDATE principal_application_preferences SET auto_retry_model_failures = 2
      `).run()).toThrow(/CHECK constraint failed/);
      expect(current.database.pragma("foreign_key_check")).toEqual([]);
    } finally {
      current.database.close();
    }
  });

  it("defaults existing preferences to latest utterance at migration", () => {
    const current = savedAgentDatabase(189);
    try {
      current.database.prepare(`
        INSERT INTO principal_application_preferences (
          tenant_id, owner_principal_id, show_openai_composer_skills,
          auto_retry_model_failures, revision, created_at, updated_at
        ) VALUES (?, ?, 1, 0, 7, 100, 110)
      `).run(current.scope.tenantId, current.scope.principalId);
      applyDatabaseMigrations(current.database, backendNormalizedMigrations);
      expect(new PrincipalApplicationPreferenceRepository(current.database).read(current.scope)).toEqual({
        showOpenAIComposerSkills: true,
        showDelegatedUnread: false,
        autoRetryModelFailures: false,
        realtimeDelegationSpeech: "latest_utterance",
        realtimeAnswerCasualQuestions: false,
        realtimeReplyMode: "automatic",
        realtimeHandoffAcknowledgment: false,
        realtimeResponsesModel: "gpt-6-luna",
        realtimeResponsesReasoningEffort: null,
        realtimeInactivityMinutes: 5,
        realtimeSpeechEagerness: "medium",
        realtimeCallStartup: "quiet",
        realtimeCallVoice: "marin",
        realtimeConversationalTone: "direct",
        realtimeStandbyEnabled: true, realtimeStandbySeconds: 60,
        revision: 7,
      });
      expect(() => current.database.prepare(`
        UPDATE principal_application_preferences SET realtime_delegation_speech = 'invalid'
      `).run()).toThrow(/CHECK constraint failed/);
      expect(current.database.pragma("foreign_key_check")).toEqual([]);
    } finally {
      current.database.close();
    }
  });

  it("defaults the inactivity timeout for existing preferences at migration", () => {
    const current = savedAgentDatabase(190);
    try {
      current.database.prepare(`
        INSERT INTO principal_application_preferences (
          tenant_id, owner_principal_id, show_openai_composer_skills, auto_retry_model_failures,
          realtime_delegation_speech, revision, created_at, updated_at
        ) VALUES (?, ?, 0, 1, 'all_since_last_delegation', 3, 100, 110)
      `).run(current.scope.tenantId, current.scope.principalId);
      applyDatabaseMigrations(current.database, backendNormalizedMigrations);
      expect(new PrincipalApplicationPreferenceRepository(current.database).read(current.scope)).toEqual({
        showOpenAIComposerSkills: false, autoRetryModelFailures: true, realtimeDelegationSpeech: "all_since_last_delegation",
        showDelegatedUnread: false,
        realtimeAnswerCasualQuestions: false,
        realtimeReplyMode: "automatic",
        realtimeHandoffAcknowledgment: false,
        realtimeResponsesModel: "gpt-6-luna",
        realtimeResponsesReasoningEffort: null,
        realtimeInactivityMinutes: 5,
        realtimeSpeechEagerness: "medium",
        realtimeCallStartup: "quiet",
        realtimeCallVoice: "marin",
        realtimeConversationalTone: "direct",
        realtimeStandbyEnabled: true, realtimeStandbySeconds: 60, revision: 3,
      });
      expect(() => current.database.prepare("UPDATE principal_application_preferences SET realtime_inactivity_minutes = 61")
        .run()).toThrow(/CHECK constraint failed/);
    } finally {
      current.database.close();
    }
  });

  it("keeps defaults, updates, and revision conflicts within the principal and tenant", () => {
    const current = savedAgentDatabase();
    try {
      const repository = new PrincipalApplicationPreferenceRepository(current.database);
      const service = new PrincipalApplicationPreferenceService({ repository, now: () => 200 });
      const foreignPrincipal = { ...current.scope, principalId: "other-principal" };
      const foreignTenant = { ...current.scope, tenantId: "other-tenant" };
      current.database.prepare("INSERT INTO tenants(id, created_at) VALUES (?, 100)").run(foreignTenant.tenantId);
      const insertPrincipal = current.database.prepare(`
        INSERT INTO principals(tenant_id, id, kind, created_at) VALUES (?, ?, 'local_human', 100)
      `);
      insertPrincipal.run(foreignPrincipal.tenantId, foreignPrincipal.principalId);
      insertPrincipal.run(foreignTenant.tenantId, foreignTenant.principalId);
      const defaults = {
        showOpenAIComposerSkills: false,
        showDelegatedUnread: false,
        autoRetryModelFailures: true,
        realtimeDelegationSpeech: "latest_utterance",
        realtimeAnswerCasualQuestions: false,
        realtimeReplyMode: "automatic",
        realtimeHandoffAcknowledgment: false,
        realtimeResponsesModel: "gpt-6-luna",
        realtimeResponsesReasoningEffort: null,
        realtimeInactivityMinutes: 5,
        realtimeSpeechEagerness: "medium",
        realtimeCallStartup: "quiet",
        realtimeCallVoice: "marin",
        realtimeConversationalTone: "direct",
        realtimeStandbyEnabled: true, realtimeStandbySeconds: 60,
      } as const;
      const selected = {
        showOpenAIComposerSkills: true,
        showDelegatedUnread: true,
        autoRetryModelFailures: false,
        realtimeDelegationSpeech: "all_since_last_delegation",
        realtimeAnswerCasualQuestions: true,
        realtimeReplyMode: "agent_tool",
        realtimeHandoffAcknowledgment: true,
        realtimeResponsesModel: "gpt-6-sol",
        realtimeResponsesReasoningEffort: null,
        realtimeInactivityMinutes: 12,
        realtimeSpeechEagerness: "low",
        realtimeCallStartup: "greet",
        realtimeCallVoice: "cedar",
        realtimeConversationalTone: "warm",
        realtimeStandbyEnabled: false, realtimeStandbySeconds: 25,
      } as const;
      expect(service.read(current.scope)).toEqual({ ...defaults, revision: 0 });
      expect(service.update(current.scope, {
        ...selected,
        expectedRevision: 0,
      })).toEqual({ ...selected, revision: 1 });
      for (const otherScope of [foreignPrincipal, foreignTenant]) {
        expect(service.read(otherScope)).toEqual({ ...defaults, revision: 0 });
        expect(() => service.update(otherScope, {
          ...defaults,
          expectedRevision: 1,
        })).toThrow(/changed before this update/);
        expect(service.read(otherScope)).toEqual({ ...defaults, revision: 0 });
      }
      expect(() => service.update(current.scope, {
        ...defaults,
        expectedRevision: 0,
      })).toThrow(/changed before this update/);
      expect(service.read(current.scope)).toEqual({ ...selected, revision: 1 });
      const updated = {
        ...selected,
        showDelegatedUnread: false,
        autoRetryModelFailures: true,
        realtimeSpeechEagerness: "high",
        realtimeCallStartup: "speech",
        realtimeCallVoice: "halo",
        realtimeConversationalTone: "upbeat",
        realtimeStandbyEnabled: true,
        realtimeReplyMode: "automatic",
        realtimeResponsesModel: "gpt-6-luna",
        realtimeResponsesReasoningEffort: null,
      } as const;
      expect(service.update(current.scope, {
        ...updated,
        expectedRevision: 1,
      })).toEqual({ ...updated, revision: 2 });
    } finally {
      current.database.close();
    }
  });

  it("preserves a saved disconnect timeout and enables 60-second standby at migration", () => {
    const current = savedAgentDatabase(191);
    try {
      current.database.prepare(`
        INSERT INTO principal_application_preferences (
          tenant_id, owner_principal_id, show_openai_composer_skills, auto_retry_model_failures,
          realtime_delegation_speech, realtime_inactivity_minutes, revision, created_at, updated_at
        ) VALUES (?, ?, 1, 0, 'all_since_last_delegation', 12, 3, 100, 110)
      `).run(current.scope.tenantId, current.scope.principalId);
      applyDatabaseMigrations(current.database, backendNormalizedMigrations);
      expect(new PrincipalApplicationPreferenceRepository(current.database).read(current.scope)).toEqual({
        showOpenAIComposerSkills: true, autoRetryModelFailures: false, realtimeDelegationSpeech: "all_since_last_delegation",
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
        realtimeInactivityMinutes: 12, realtimeStandbyEnabled: true, realtimeStandbySeconds: 60, revision: 3,
      });
      expect(() => current.database.prepare("UPDATE principal_application_preferences SET realtime_standby_seconds = 61")
        .run()).toThrow(/CHECK constraint failed/);
      expect(() => current.database.prepare("UPDATE principal_application_preferences SET realtime_standby_enabled = 2")
        .run()).toThrow(/CHECK constraint failed/);
    } finally {
      current.database.close();
    }
  });

  it("preserves existing preferences and defaults their spoken replies to automatic at migration", () => {
    const current = savedAgentDatabase(193);
    try {
      current.database.prepare(`
        INSERT INTO principal_application_preferences (
          tenant_id, owner_principal_id, show_openai_composer_skills, auto_retry_model_failures,
          realtime_delegation_speech, realtime_inactivity_minutes, realtime_standby_enabled,
          realtime_standby_seconds, revision, created_at, updated_at
        ) VALUES (?, ?, 1, 0, 'all_since_last_delegation', 12, 0, 25, 3, 100, 110)
      `).run(current.scope.tenantId, current.scope.principalId);
      applyDatabaseMigrations(current.database, backendNormalizedMigrations);
      expect(new PrincipalApplicationPreferenceRepository(current.database).read(current.scope)).toEqual({
        showOpenAIComposerSkills: true, autoRetryModelFailures: false, realtimeDelegationSpeech: "all_since_last_delegation",
        showDelegatedUnread: false,
        realtimeAnswerCasualQuestions: false,
        realtimeResponsesModel: "gpt-6-luna",
        realtimeResponsesReasoningEffort: null,
        realtimeReplyMode: "automatic", realtimeHandoffAcknowledgment: false, realtimeInactivityMinutes: 12,
        realtimeSpeechEagerness: "medium",
        realtimeCallStartup: "quiet",
        realtimeCallVoice: "marin",
        realtimeConversationalTone: "direct",
        realtimeStandbyEnabled: false, realtimeStandbySeconds: 25, revision: 3,
      });
      expect(() => current.database.prepare("UPDATE principal_application_preferences SET realtime_reply_mode = 'unsupported'")
        .run()).toThrow(/CHECK constraint failed/);
    } finally {
      current.database.close();
    }
  });

  it("defaults acknowledgments off for existing agent tool replies preferences", () => {
    const current = savedAgentDatabase(194);
    try {
      current.database.prepare(`
        INSERT INTO principal_application_preferences (
          tenant_id, owner_principal_id, show_openai_composer_skills,
          realtime_reply_mode, revision, created_at, updated_at
        ) VALUES (?, ?, 1, 'agent_tool', 3, 100, 110)
      `).run(current.scope.tenantId, current.scope.principalId);
      applyDatabaseMigrations(current.database, backendNormalizedMigrations);
      expect(new PrincipalApplicationPreferenceRepository(current.database).read(current.scope)).toMatchObject({
        realtimeReplyMode: "agent_tool", realtimeHandoffAcknowledgment: false, revision: 3,
      });
      expect(() => current.database.prepare("UPDATE principal_application_preferences SET realtime_handoff_acknowledgment = 2")
        .run()).toThrow(/CHECK constraint failed/);
    } finally {
      current.database.close();
    }
  });

  it("defaults casual answers off for existing preferences without changing their revision or reply settings", () => {
    const current = savedAgentDatabase(195);
    try {
      current.database.prepare(`
        INSERT INTO principal_application_preferences (
          tenant_id, owner_principal_id, show_openai_composer_skills,
          realtime_reply_mode, realtime_handoff_acknowledgment, revision, created_at, updated_at
        ) VALUES (?, ?, 1, 'agent_tool', 1, 3, 100, 110)
      `).run(current.scope.tenantId, current.scope.principalId);
      applyDatabaseMigrations(current.database, backendNormalizedMigrations);
      expect(new PrincipalApplicationPreferenceRepository(current.database).read(current.scope)).toMatchObject({
        realtimeAnswerCasualQuestions: false,
        realtimeReplyMode: "agent_tool",
        realtimeHandoffAcknowledgment: true,
        revision: 3,
      });
      expect(() => current.database.prepare("UPDATE principal_application_preferences SET realtime_answer_casual_questions = 2")
        .run()).toThrow(/CHECK constraint failed/);
    } finally {
      current.database.close();
    }
  });

  it("defaults existing GPT call preferences to Luna without changing existing settings or revision", () => {
    const current = savedAgentDatabase(196);
    try {
      current.database.prepare(`
        INSERT INTO principal_application_preferences (
          tenant_id, owner_principal_id, show_openai_composer_skills,
          realtime_reply_mode, realtime_answer_casual_questions, revision, created_at, updated_at
        ) VALUES (?, ?, 1, 'agent_tool', 1, 3, 100, 110)
      `).run(current.scope.tenantId, current.scope.principalId);
      applyDatabaseMigrations(current.database, backendNormalizedMigrations);
      expect(new PrincipalApplicationPreferenceRepository(current.database).read(current.scope)).toMatchObject({
        realtimeResponsesModel: "gpt-6-luna",
        realtimeResponsesReasoningEffort: null,
        realtimeReplyMode: "agent_tool",
        realtimeAnswerCasualQuestions: true,
        revision: 3,
      });
      expect(() => current.database.prepare("UPDATE principal_application_preferences SET realtime_responses_model = ?")
        .run("unsupported")).toThrow(/CHECK constraint failed/);
    } finally {
      current.database.close();
    }
  });

  it("defaults existing calls to medium speech eagerness without changing saved settings or revisions", () => {
    const current = savedAgentDatabase(202);
    try {
      current.database.prepare(`
        INSERT INTO principal_application_preferences (
          tenant_id, owner_principal_id, show_openai_composer_skills, realtime_responses_reasoning_effort,
          realtime_delegation_speech, revision, created_at, updated_at
        ) VALUES (?, ?, 1, 'high', 'all_since_last_delegation', 6, 100, 110)
      `).run(current.scope.tenantId, current.scope.principalId);
      applyDatabaseMigrations(current.database, backendNormalizedMigrations);
      expect(new PrincipalApplicationPreferenceRepository(current.database).read(current.scope)).toMatchObject({
        realtimeSpeechEagerness: "medium", realtimeResponsesReasoningEffort: "high",
        realtimeDelegationSpeech: "all_since_last_delegation", revision: 6,
      });
      expect(() => current.database.prepare("UPDATE principal_application_preferences SET realtime_speech_eagerness = ?")
        .run("invalid")).toThrow(/CHECK constraint failed/);
    } finally {
      current.database.close();
    }
  });

  it("keeps existing accounts on Marin and accepts every built-in call voice after migration", () => {
    const current = savedAgentDatabase(203);
    try {
      current.database.prepare(`
        INSERT INTO principal_application_preferences (
          tenant_id, owner_principal_id, show_openai_composer_skills, realtime_speech_eagerness,
          realtime_responses_model, revision, created_at, updated_at
        ) VALUES (?, ?, 1, 'low', 'gpt-6-sol', 8, 100, 110)
      `).run(current.scope.tenantId, current.scope.principalId);
      applyDatabaseMigrations(current.database, backendNormalizedMigrations);
      const repository = new PrincipalApplicationPreferenceRepository(current.database);
      expect(repository.read(current.scope)).toMatchObject({
        realtimeCallVoice: "marin", realtimeSpeechEagerness: "low", realtimeResponsesModel: "gpt-6-sol", revision: 8,
      });
      const setVoice = current.database.prepare("UPDATE principal_application_preferences SET realtime_call_voice = ?");
      for (const voice of realtimeCallVoiceSchema.options) {
        setVoice.run(voice);
        expect(repository.read(current.scope).realtimeCallVoice).toBe(voice);
      }
      expect(() => setVoice.run("unknown")).toThrow(/CHECK constraint failed/);
    } finally {
      current.database.close();
    }
  });

  it("preserves both saved delegation modes and their owners when adding intelligent delegation", () => {
    const { database, scope } = savedAgentDatabase(204);
    try {
      const other = { ...scope, tenantId: "other-tenant" };
      database.prepare("INSERT INTO tenants(id, created_at) VALUES (?, 100)").run(other.tenantId);
      database.prepare(`
        INSERT INTO principals(tenant_id, id, kind, created_at) VALUES (?, ?, 'local_human', 100)
      `).run(other.tenantId, other.principalId);
      const insert = database.prepare(`
        INSERT INTO principal_application_preferences (
          tenant_id, owner_principal_id, show_openai_composer_skills, realtime_delegation_speech,
          realtime_call_voice, revision, created_at, updated_at
        ) VALUES (?, ?, 1, ?, ?, ?, 100, 120)
      `);
      insert.run(scope.tenantId, scope.principalId, "all_since_last_delegation", "halo", 8);
      insert.run(other.tenantId, other.principalId, "latest_utterance", "cedar", 3);
      const rows = () => database.prepare<[], Record<string, unknown>>(`
        SELECT * FROM principal_application_preferences ORDER BY tenant_id, owner_principal_id
      `).all();
      const before = rows();
      applyDatabaseMigrations(database, backendNormalizedMigrations.filter(migration => migration.version <= 205));
      expect(rows()).toEqual(before);
      applyDatabaseMigrations(database, backendNormalizedMigrations);
      expect(rows()).toEqual(before.map(row => ({
        ...row, realtime_conversational_tone: "direct", realtime_call_startup: "quiet", show_delegated_unread: 0,
      })));

      const repository = new PrincipalApplicationPreferenceRepository(database);
      const { revision, ...preferences } = repository.read(scope);
      expect(repository.update(scope, {
        ...preferences, realtimeDelegationSpeech: "intelligent", expectedRevision: revision, now: 130,
      })).toEqual({ ...preferences, realtimeDelegationSpeech: "intelligent", revision: 9 });
      expect(repository.read(other)).toMatchObject({ realtimeDelegationSpeech: "latest_utterance", revision: 3 });
      const setMode = database.prepare("UPDATE principal_application_preferences SET realtime_delegation_speech = ?");
      expect(() => setMode.run("invalid")).toThrow(/CHECK constraint failed/);
      expect(() => setMode.run(null)).toThrow(/NOT NULL constraint failed/);
      expect(database.pragma("foreign_key_check")).toEqual([]);
    } finally {
      database.close();
    }
  });

  it("adds Direct to existing accounts without changing saved voice settings or revisions", () => {
    const { database, scope } = savedAgentDatabase(205);
    try {
      database.prepare(`
        INSERT INTO principal_application_preferences (
          tenant_id, owner_principal_id, show_openai_composer_skills, realtime_delegation_speech,
          realtime_call_voice, revision, created_at, updated_at
        ) VALUES (?, ?, 1, 'intelligent', 'halo', 8, 100, 120)
      `).run(scope.tenantId, scope.principalId);
      applyDatabaseMigrations(database, backendNormalizedMigrations);
      expect(new PrincipalApplicationPreferenceRepository(database).read(scope)).toMatchObject({
        realtimeConversationalTone: "direct", realtimeCallVoice: "halo", realtimeDelegationSpeech: "intelligent", revision: 8,
      });
      const setTone = database.prepare("UPDATE principal_application_preferences SET realtime_conversational_tone = ?");
      expect(() => setTone.run("invalid")).toThrow(/CHECK constraint failed/);
      expect(() => setTone.run(null)).toThrow(/NOT NULL constraint failed/);
    } finally {
      database.close();
    }
  });

  it("starts existing accounts quietly and retains their standby and inactivity settings", () => {
    const { database, scope } = savedAgentDatabase(213);
    try {
      database.prepare(`
        INSERT INTO principal_application_preferences (
          tenant_id, owner_principal_id, show_openai_composer_skills, realtime_standby_enabled,
          realtime_standby_seconds, realtime_inactivity_minutes, revision, created_at, updated_at
        ) VALUES (?, ?, 0, 1, 25, 12, 8, 100, 120)
      `).run(scope.tenantId, scope.principalId);
      applyDatabaseMigrations(database, backendNormalizedMigrations);
      const repository = new PrincipalApplicationPreferenceRepository(database);
      const { revision, ...preferences } = repository.read(scope);
      expect(revision).toBe(8);
      expect(preferences).toMatchObject({
        realtimeCallStartup: "quiet", realtimeStandbyEnabled: true, realtimeStandbySeconds: 25, realtimeInactivityMinutes: 12,
      });
      expect(repository.update(scope, { ...preferences, realtimeCallStartup: "speech", expectedRevision: revision, now: 130 }))
        .toEqual({ ...preferences, realtimeCallStartup: "speech", revision: 9 });
      const setStartup = database.prepare("UPDATE principal_application_preferences SET realtime_call_startup = ?");
      expect(() => setStartup.run("invalid")).toThrow(/CHECK constraint failed/);
      expect(() => setStartup.run(null)).toThrow(/NOT NULL constraint failed/);
    } finally {
      database.close();
    }
  });

  it("defaults delegated unread off without changing existing preferences or their revision", () => {
    const { database, scope } = savedAgentDatabase(215);
    try {
      database.prepare(`
        INSERT INTO principal_application_preferences (
          tenant_id, owner_principal_id, show_openai_composer_skills, auto_retry_model_failures,
          realtime_call_startup, revision, created_at, updated_at
        ) VALUES (?, ?, 1, 0, 'greet', 8, 100, 120)
      `).run(scope.tenantId, scope.principalId);
      const read = () => database.prepare<[], Record<string, unknown>>("SELECT * FROM principal_application_preferences").get();
      const before = read();
      applyDatabaseMigrations(database, backendNormalizedMigrations);
      expect(read()).toEqual({ ...before, show_delegated_unread: 0 });
      const repository = new PrincipalApplicationPreferenceRepository(database);
      const { revision, ...preferences } = repository.read(scope);
      expect(preferences.showDelegatedUnread).toBe(false);
      expect(repository.update(scope, { ...preferences, showDelegatedUnread: true, expectedRevision: revision, now: 130 }))
        .toEqual({ ...preferences, showDelegatedUnread: true, revision: 9 });
      const set = database.prepare("UPDATE principal_application_preferences SET show_delegated_unread = ?");
      expect(() => set.run(2)).toThrow(/CHECK constraint failed/);
      expect(() => set.run(null)).toThrow(/NOT NULL constraint failed/);
    } finally {
      database.close();
    }
  });

  it("preserves the saved model and revision while adding GPT call settings", () => {
    const current = savedAgentDatabase(197);
    try {
      current.database.prepare(`
        INSERT INTO principal_application_preferences (
          tenant_id, owner_principal_id, show_openai_composer_skills, realtime_responses_model,
          revision, created_at, updated_at
        ) VALUES (?, ?, 0, 'gpt-6-sol', 3, 100, 110)
      `).run(current.scope.tenantId, current.scope.principalId);
      applyDatabaseMigrations(current.database, backendNormalizedMigrations);
      const repository = new PrincipalApplicationPreferenceRepository(current.database);
      expect(repository.read(current.scope)).toMatchObject({
        realtimeResponsesModel: "gpt-6-sol",
        realtimeResponsesReasoningEffort: null,
        revision: 3,
      });
      expect(() => current.database.prepare("UPDATE principal_application_preferences SET realtime_responses_reasoning_effort = ?")
        .run("max")).toThrow(/CHECK constraint failed/);

      const selectModel = current.database.prepare(`
        UPDATE principal_application_preferences
        SET realtime_responses_model = ?, realtime_responses_reasoning_effort = ?
      `);
      selectModel.run("gpt-6.1-terra", "none");
      expect(repository.read(current.scope)).toMatchObject({
        realtimeResponsesModel: "gpt-6.1-terra", realtimeResponsesReasoningEffort: "none",
      });
      expect(() => selectModel.run("gpt-6.2-sol", "none")).toThrow(/CHECK constraint failed/);
      selectModel.run("gpt-6.2-sol", null);
      expect(repository.read(current.scope)).toMatchObject({
        realtimeResponsesModel: "gpt-6.2-sol", realtimeResponsesReasoningEffort: null,
      });
      expect(() => current.database.prepare("UPDATE principal_application_preferences SET realtime_responses_reasoning_effort = ?")
        .run("none")).toThrow(/CHECK constraint failed/);
    } finally {
      current.database.close();
    }
  });
});
