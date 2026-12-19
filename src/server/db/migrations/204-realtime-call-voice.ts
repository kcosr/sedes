export const realtimeCallVoiceMigration = {
  version: 204,
  name: "realtime_call_voice",
  sql: `
ALTER TABLE principal_application_preferences
ADD COLUMN realtime_call_voice TEXT NOT NULL DEFAULT 'marin'
  CHECK (realtime_call_voice IN (
    'aabha', 'alloy', 'ash', 'bailin', 'ballad', 'beacon', 'bossa', 'brise',
    'calandria', 'cedar', 'cinder', 'compas', 'coral', 'delta', 'destello', 'echo',
    'flitz', 'gleam', 'halo', 'harema', 'hornero', 'juni', 'lino', 'luciernaga',
    'marin', 'meridian', 'nader', 'nira', 'noeul', 'nuri', 'orkun', 'pearl',
    'quartz', 'ripple', 'sage', 'sandeul', 'senda', 'shida', 'shimmer', 'sillage',
    'stone', 'tanyang', 'tempo', 'verse', 'vesper', 'willow', 'yaz', 'yomna'
  ));
`,
} as const;
