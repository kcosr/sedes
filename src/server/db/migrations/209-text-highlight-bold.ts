export const textHighlightBoldMigration = {
  version: 209,
  name: "text_highlight_bold",
  sql: `
UPDATE principal_text_highlights
SET rules_json = (
  SELECT json_group_array(json_set(value, '$.bold', json('false')) ORDER BY key)
  FROM json_each(principal_text_highlights.rules_json)
)
WHERE json_array_length(rules_json) > 0;
`,
} as const;
