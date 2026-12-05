export const realtimeAnswerCasualQuestionsMigration = {
  version: 196,
  name: "realtime_answer_casual_questions",
  sql: `
ALTER TABLE principal_application_preferences
ADD COLUMN realtime_answer_casual_questions INTEGER NOT NULL DEFAULT 0
  CHECK (realtime_answer_casual_questions IN (0, 1));
`,
} as const;
