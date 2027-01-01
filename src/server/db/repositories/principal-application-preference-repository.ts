import type Database from "better-sqlite3";
import {
  defaultRealtimeCallStartup,
  defaultRealtimeCallVoice,
  defaultRealtimeConversationalTone,
  defaultRealtimeResponsesModel,
  realtimeInactivityMinutes,
  realtimeStandbySeconds,
  type ApplicationPreferences,
  type RealtimeCallStartup,
  type RealtimeCallVoice,
  type RealtimeConversationalTone,
  type RealtimeDelegationSpeech,
  type RealtimeReplyMode,
  type RealtimeResponsesModel,
  type RealtimeResponsesReasoningEffort,
  type RealtimeSpeechEagerness,
  type UpdateApplicationPreferencesRequest,
} from "../../../shared/protocol/application-preferences.js";
import {
  textHighlightSettingsSchema,
  type TextHighlightSettings,
  type UpdateTextHighlightsRequest,
} from "../../../shared/protocol/text-highlights.js";
import { DomainError } from "../../domain/errors.js";
import type { RequestScope } from "../../identity/identity-provider.js";

type PreferenceRow = {
  readonly showOpenAIComposerSkills: 0 | 1;
  readonly showDelegatedUnread: 0 | 1;
  readonly autoRetryModelFailures: 0 | 1;
  readonly realtimeDelegationSpeech: RealtimeDelegationSpeech;
  readonly realtimeAnswerCasualQuestions: 0 | 1;
  readonly realtimeReplyMode: RealtimeReplyMode;
  readonly realtimeHandoffAcknowledgment: 0 | 1;
  readonly realtimeResponsesModel: RealtimeResponsesModel;
  readonly realtimeResponsesReasoningEffort: RealtimeResponsesReasoningEffort | null;
  readonly realtimeSpeechEagerness: RealtimeSpeechEagerness;
  readonly realtimeCallStartup: RealtimeCallStartup;
  readonly realtimeCallVoice: RealtimeCallVoice;
  readonly realtimeConversationalTone: RealtimeConversationalTone;
  readonly realtimeInactivityMinutes: number;
  readonly realtimeStandbyEnabled: 0 | 1;
  readonly realtimeStandbySeconds: number;
  readonly revision: number;
};

export const DEFAULT_APPLICATION_PREFERENCES: ApplicationPreferences =
  Object.freeze({
    showOpenAIComposerSkills: false,
    showDelegatedUnread: false,
    autoRetryModelFailures: true,
    realtimeDelegationSpeech: "latest_utterance",
    realtimeAnswerCasualQuestions: false,
    realtimeReplyMode: "automatic",
    realtimeHandoffAcknowledgment: false,
    realtimeResponsesModel: defaultRealtimeResponsesModel,
    realtimeResponsesReasoningEffort: null,
    realtimeSpeechEagerness: "medium",
    realtimeCallStartup: defaultRealtimeCallStartup,
    realtimeCallVoice: defaultRealtimeCallVoice,
    realtimeConversationalTone: defaultRealtimeConversationalTone,
    realtimeInactivityMinutes: realtimeInactivityMinutes.default,
    realtimeStandbyEnabled: true,
    realtimeStandbySeconds: realtimeStandbySeconds.default,
    revision: 0,
  });

export class PrincipalApplicationPreferenceRepository {
  constructor(readonly database: Database.Database) {}

  // Keep the rule list off the preferences revision used by the skill catalog.
  readTextHighlights(scope: RequestScope): TextHighlightSettings {
    const row = this.database.prepare(`
      SELECT enabled, rules_json, revision FROM principal_text_highlights
      WHERE tenant_id = ? AND owner_principal_id = ?
    `).get(scope.tenantId, scope.principalId) as
      { enabled: number; rules_json: string; revision: number } | undefined;
    if (!row) return { enabled: true, rules: [], revision: 0 };

    const settings = textHighlightSettingsSchema.safeParse({
      enabled: row.enabled === 1,
      rules: JSON.parse(row.rules_json),
      revision: row.revision,
    });
    if (!settings.success) throw new Error("Invalid stored text highlight settings.");
    return settings.data;
  }

  updateTextHighlights(scope: RequestScope, input: UpdateTextHighlightsRequest): TextHighlightSettings {
    const { enabled, rules, expectedRevision } = input;
    const values = { ...scope, enabled: enabled ? 1 : 0, rules: JSON.stringify(rules) };
    const result = expectedRevision === 0
      ? this.database.prepare(`
          INSERT INTO principal_text_highlights (tenant_id, owner_principal_id, enabled, rules_json, revision)
          VALUES (@tenantId, @principalId, @enabled, @rules, 1)
          ON CONFLICT (tenant_id, owner_principal_id) DO NOTHING
        `).run(values)
      : this.database.prepare(`
          UPDATE principal_text_highlights
          SET enabled = @enabled, rules_json = @rules, revision = revision + 1
          WHERE tenant_id = @tenantId AND owner_principal_id = @principalId AND revision = @expectedRevision
        `).run({ ...values, expectedRevision });
    if (result.changes !== 1) {
      throw new DomainError("conflict", "Text highlights changed before this update.");
    }
    return { enabled, rules, revision: expectedRevision + 1 };
  }

  read(scope: RequestScope): ApplicationPreferences {
    const row = this.database
      .prepare(
        `
          SELECT
            show_openai_composer_skills AS showOpenAIComposerSkills,
            show_delegated_unread AS showDelegatedUnread,
            auto_retry_model_failures AS autoRetryModelFailures,
            realtime_delegation_speech AS realtimeDelegationSpeech,
            realtime_answer_casual_questions AS realtimeAnswerCasualQuestions,
            realtime_reply_mode AS realtimeReplyMode,
            realtime_handoff_acknowledgment AS realtimeHandoffAcknowledgment,
            realtime_responses_model AS realtimeResponsesModel,
            realtime_responses_reasoning_effort AS realtimeResponsesReasoningEffort,
            realtime_speech_eagerness AS realtimeSpeechEagerness,
            realtime_call_startup AS realtimeCallStartup,
            realtime_call_voice AS realtimeCallVoice,
            realtime_conversational_tone AS realtimeConversationalTone,
            realtime_inactivity_minutes AS realtimeInactivityMinutes,
            realtime_standby_enabled AS realtimeStandbyEnabled,
            realtime_standby_seconds AS realtimeStandbySeconds,
            revision
          FROM principal_application_preferences
          WHERE tenant_id = ? AND owner_principal_id = ?
        `,
      )
      .get(scope.tenantId, scope.principalId) as PreferenceRow | undefined;
    return row
      ? {
          showOpenAIComposerSkills: row.showOpenAIComposerSkills === 1,
          showDelegatedUnread: row.showDelegatedUnread === 1,
          autoRetryModelFailures: row.autoRetryModelFailures === 1,
          realtimeDelegationSpeech: row.realtimeDelegationSpeech,
          realtimeAnswerCasualQuestions: row.realtimeAnswerCasualQuestions === 1,
          realtimeReplyMode: row.realtimeReplyMode,
          realtimeHandoffAcknowledgment: row.realtimeHandoffAcknowledgment === 1,
          realtimeResponsesModel: row.realtimeResponsesModel,
          realtimeResponsesReasoningEffort: row.realtimeResponsesReasoningEffort,
          realtimeSpeechEagerness: row.realtimeSpeechEagerness,
          realtimeCallStartup: row.realtimeCallStartup,
          realtimeCallVoice: row.realtimeCallVoice,
          realtimeConversationalTone: row.realtimeConversationalTone,
          realtimeInactivityMinutes: row.realtimeInactivityMinutes,
          realtimeStandbyEnabled: row.realtimeStandbyEnabled === 1,
          realtimeStandbySeconds: row.realtimeStandbySeconds,
          revision: row.revision,
        }
      : DEFAULT_APPLICATION_PREFERENCES;
  }

  update(
    scope: RequestScope,
    input: UpdateApplicationPreferencesRequest & {
      readonly now: number;
    },
  ): ApplicationPreferences {
    return this.database.transaction(() => {
      const current = this.read(scope);
      if (current.revision !== input.expectedRevision) {
        throw new DomainError(
          "conflict",
          "Application preferences changed before this update.",
        );
      }
      if (current.revision === 0) {
        try {
          this.database
            .prepare(
              `
                INSERT INTO principal_application_preferences(
                  tenant_id, owner_principal_id,
                  show_openai_composer_skills, show_delegated_unread, auto_retry_model_failures,
                  realtime_delegation_speech, realtime_answer_casual_questions,
                  realtime_reply_mode, realtime_handoff_acknowledgment,
                  realtime_responses_model, realtime_responses_reasoning_effort,
                  realtime_speech_eagerness, realtime_call_startup, realtime_call_voice, realtime_conversational_tone,
                  realtime_inactivity_minutes, realtime_standby_enabled, realtime_standby_seconds,
                  revision, created_at, updated_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
              `,
            )
            .run(
              scope.tenantId,
              scope.principalId,
              input.showOpenAIComposerSkills ? 1 : 0,
              input.showDelegatedUnread ? 1 : 0,
              input.autoRetryModelFailures ? 1 : 0,
              input.realtimeDelegationSpeech,
              input.realtimeAnswerCasualQuestions ? 1 : 0,
              input.realtimeReplyMode,
              input.realtimeHandoffAcknowledgment ? 1 : 0,
              input.realtimeResponsesModel,
              input.realtimeResponsesReasoningEffort,
              input.realtimeSpeechEagerness,
              input.realtimeCallStartup,
              input.realtimeCallVoice,
              input.realtimeConversationalTone,
              input.realtimeInactivityMinutes,
              input.realtimeStandbyEnabled ? 1 : 0,
              input.realtimeStandbySeconds,
              input.now,
              input.now,
            );
        } catch (error) {
          if (isUniqueConstraint(error)) {
            throw new DomainError(
              "conflict",
              "Application preferences changed before this update.",
              false,
              { cause: error },
            );
          }
          throw error;
        }
      } else {
        const result = this.database
          .prepare(
            `
              UPDATE principal_application_preferences
              SET show_openai_composer_skills = ?,
                  show_delegated_unread = ?,
                  auto_retry_model_failures = ?,
                  realtime_delegation_speech = ?,
                  realtime_answer_casual_questions = ?,
                  realtime_reply_mode = ?,
                  realtime_handoff_acknowledgment = ?,
                  realtime_responses_model = ?,
                  realtime_responses_reasoning_effort = ?,
                  realtime_speech_eagerness = ?,
                  realtime_call_startup = ?,
                  realtime_call_voice = ?,
                  realtime_conversational_tone = ?,
                  realtime_inactivity_minutes = ?,
                  realtime_standby_enabled = ?,
                  realtime_standby_seconds = ?,
                  revision = revision + 1,
                  updated_at = max(updated_at, ?)
              WHERE tenant_id = ? AND owner_principal_id = ?
                AND revision = ?
            `,
          )
          .run(
            input.showOpenAIComposerSkills ? 1 : 0,
            input.showDelegatedUnread ? 1 : 0,
            input.autoRetryModelFailures ? 1 : 0,
            input.realtimeDelegationSpeech,
            input.realtimeAnswerCasualQuestions ? 1 : 0,
            input.realtimeReplyMode,
            input.realtimeHandoffAcknowledgment ? 1 : 0,
            input.realtimeResponsesModel,
            input.realtimeResponsesReasoningEffort,
            input.realtimeSpeechEagerness,
            input.realtimeCallStartup,
            input.realtimeCallVoice,
            input.realtimeConversationalTone,
            input.realtimeInactivityMinutes,
            input.realtimeStandbyEnabled ? 1 : 0,
            input.realtimeStandbySeconds,
            input.now,
            scope.tenantId,
            scope.principalId,
            input.expectedRevision,
          );
        if (result.changes !== 1) {
          throw new DomainError(
            "conflict",
            "Application preferences changed before this update.",
          );
        }
      }
      return this.read(scope);
    })();
  }
}

function isUniqueConstraint(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    (error.code === "SQLITE_CONSTRAINT_PRIMARYKEY" ||
      error.code === "SQLITE_CONSTRAINT_UNIQUE")
  );
}
