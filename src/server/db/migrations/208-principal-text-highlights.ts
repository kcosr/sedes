export const principalTextHighlightsMigration = {
  version: 208,
  name: "principal_text_highlights",
  sql: `
CREATE TABLE principal_text_highlights (
  tenant_id TEXT NOT NULL,
  owner_principal_id TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  rules_json TEXT NOT NULL CHECK (
    json_valid(rules_json) AND json_type(rules_json) = 'array'
    AND length(CAST(rules_json AS BLOB)) <= 65536
  ),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  PRIMARY KEY (tenant_id, owner_principal_id),
  FOREIGN KEY (tenant_id, owner_principal_id)
    REFERENCES principals(tenant_id, id) ON DELETE RESTRICT
) STRICT;
`,
} as const;
