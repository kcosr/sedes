export const realtimeResponsesSettingsMigration = {
  version: 198,
  name: "realtime_responses_settings",
  sql: `
ALTER TABLE principal_application_preferences
ADD COLUMN realtime_responses_reasoning_effort TEXT DEFAULT NULL
  CHECK (realtime_responses_reasoning_effort IN ('none', 'low', 'medium', 'high', 'xhigh'));

ALTER TABLE principal_application_preferences
ADD COLUMN realtime_responses_model_next TEXT NOT NULL DEFAULT 'gpt-6-luna'
  CHECK (realtime_responses_model_next IN ('gpt-6-luna', 'gpt-6-sol', 'gpt-6.1-terra', 'gpt-6.2-sol'))
  CHECK (realtime_responses_model_next <> 'gpt-6.2-sol' OR realtime_responses_reasoning_effort IS NOT 'none');

UPDATE principal_application_preferences
SET realtime_responses_model_next = realtime_responses_model;

ALTER TABLE principal_application_preferences DROP COLUMN realtime_responses_model;
ALTER TABLE principal_application_preferences
RENAME COLUMN realtime_responses_model_next TO realtime_responses_model;
`,
} as const;
