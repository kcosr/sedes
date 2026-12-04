import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import {
  MAX_THREAD_SEARCH_LABEL_LENGTH,
  type ThreadSearchPage,
  type ThreadSearchRequest,
  type ThreadSearchResultThread,
  type ThreadSearchSummaryMatch,
} from "../../shared/protocol/thread-search.js";
import { BACKEND_BRANDS, type BackendKind } from "../backends/contracts.js";
import { boundText } from "../conversations/payload-policy.js";
import { prepareCached } from "../db/prepared-statements.js";
import { DomainError } from "../domain/errors.js";
import type { RequestScope } from "../identity/identity-provider.js";

export interface ThreadSearchAccess {
  readonly environmentIds: readonly string[];
  readonly projectId?: string;
  readonly continuationScope: string;
}

type Position = { activity: number; id: string; turnId: string };

type SearchRow = Omit<ThreadSearchResultThread, "backendBrand" | "lastActivityAt"> & {
  lastActivityAt: number;
  backendKind: BackendKind;
} & (
  | { turnId: string; summaryRevision: number; summaryText: string }
  | { turnId: null; summaryRevision: null; summaryText: null }
);

function readPosition(encoded: string, fingerprint: string): Position {
  try {
    const [binding, activity, id, turnId] = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    if (binding === fingerprint && Number.isSafeInteger(activity) &&
        typeof id === "string" && id.length > 0 && id.length <= 160 &&
        typeof turnId === "string" && turnId.length <= 160) {
      return { activity, id, turnId };
    }
  } catch { /* Treat malformed cursors and search mismatches alike. */ }
  throw new DomainError("cursor_invalid", "Invalid cursor for this thread search. Restart the search.");
}

/** Translate offsets in lowercased text back to whole source code points. */
function sourceMatchRange(text: string, start: number, end: number): [number, number] {
  let original = 0;
  let lowered = 0;
  let sourceStart = 0;
  for (const character of text) {
    const lowerEnd = lowered + character.toLowerCase().length;
    if (lowered <= start && start < lowerEnd) sourceStart = original;
    original += character.length;
    if (end <= lowerEnd) return [sourceStart, original];
    lowered = lowerEnd;
  }
  throw new Error("A thread summary match could not be located in its source text.");
}

// Each code point occupies at most two code units, leaving room for an ellipsis.
const excerptContext = 79;

function summaryExcerpt(text: string, query: string): ThreadSearchSummaryMatch["excerpt"] {
  const lowered = text.toLowerCase();
  const matchStart = lowered.indexOf(query);
  if (matchStart < 0) throw new Error("A searched thread summary did not contain its match.");
  const matchEnd = matchStart + query.length;
  const [start, end] = lowered.length === text.length
    ? [matchStart, matchEnd]
    : sourceMatchRange(text, matchStart, matchEnd);
  const before = Array.from(text.slice(0, start));
  const after = Array.from(text.slice(end));
  return {
    before: (before.length > excerptContext ? "…" : "") + before.slice(-excerptContext).join(""),
    match: text.slice(start, end),
    after: after.slice(0, excerptContext).join("") + (after.length > excerptContext ? "…" : ""),
  };
}

function searchLabel(value: string): string {
  return value.length <= MAX_THREAD_SEARCH_LABEL_LENGTH ? value : boundText(value, MAX_THREAD_SEARCH_LABEL_LENGTH).text;
}

/** Match the durable inventory and its current saved summaries without opening conversations. */
export function searchThreads(
  database: Database.Database,
  scope: RequestScope,
  request: ThreadSearchRequest,
  access?: ThreadSearchAccess,
): ThreadSearchPage {
  // Use the same UTF-8 representation for SQLite bindings and JavaScript excerpts.
  const query = Buffer.from(request.query.trim(), "utf8").toString("utf8").toLowerCase();
  if (!query) throw new DomainError("bad_request", "Enter a thread search query.");
  const allowedEnvironments = access ? [...new Set(access.environmentIds)].sort() : null;
  const fingerprint = createHash("sha256").update(JSON.stringify([
    "thread-search", scope.tenantId, scope.principalId, query, request.environmentId, request.targetId,
    request.workspaceId, request.projectId, request.groupId === undefined ? "any" : request.groupId,
    request.lifecycle, request.pageSize, allowedEnvironments, access?.projectId, access?.continuationScope,
  ])).digest("base64url");
  const after = request.cursor ? readPosition(request.cursor, fingerprint) : undefined;

  // A NULL side of the summary join represents a thread matched by its details alone.
  const rows = prepareCached(database, `
    SELECT thread.id, thread.title, project.id AS projectId, project.name AS projectName,
      workspace.id AS workspaceId, workspace.display_name AS workspaceLabel,
      environment.id AS environmentId, environment.label AS environmentLabel,
      target.label AS targetLabel, backend.kind AS backendKind, backend.label AS backendLabel,
      state.inventory_state AS lifecycle, thread.last_activity_at AS lastActivityAt,
      summary.turn_id AS turnId, summary.revision AS summaryRevision, summary.summary_text AS summaryText
    FROM application_threads AS thread
    JOIN thread_principal_state AS state ON state.tenant_id = thread.tenant_id
      AND state.principal_id = thread.owner_principal_id AND state.thread_id = thread.id
    JOIN workspaces AS workspace ON workspace.tenant_id = thread.tenant_id
      AND workspace.owner_principal_id = thread.owner_principal_id AND workspace.id = thread.workspace_id
      AND workspace.environment_id = thread.environment_id AND workspace.removed_at IS NULL
    JOIN projects AS project ON project.tenant_id = workspace.tenant_id
      AND project.owner_principal_id = workspace.owner_principal_id AND project.id = workspace.project_id
      AND project.removed_at IS NULL
    JOIN execution_environments AS environment ON environment.tenant_id = thread.tenant_id
      AND environment.owner_principal_id = thread.owner_principal_id AND environment.id = thread.environment_id
    JOIN agent_connection_profiles AS target ON target.tenant_id = thread.tenant_id
      AND target.owner_principal_id = thread.owner_principal_id AND target.id = thread.connection_profile_id
      AND target.backend_instance_id = thread.backend_instance_id AND target.execution_environment_id = thread.environment_id
    JOIN agent_backend_instances AS backend ON backend.tenant_id = thread.tenant_id
      AND backend.id = target.backend_instance_id
    LEFT JOIN thread_group_memberships AS membership ON membership.tenant_id = thread.tenant_id
      AND membership.principal_id = thread.owner_principal_id AND membership.thread_id = thread.id
    LEFT JOIN turn_summaries AS summary ON summary.tenant_id = thread.tenant_id
      AND summary.principal_id = thread.owner_principal_id AND summary.thread_id = thread.id
      AND summary.summary_text IS NOT NULL AND summary.revision > 0
      AND instr(summary.summary_search_text, @query) > 0
    WHERE thread.tenant_id = @tenantId AND thread.owner_principal_id = @principalId
      AND (@environmentId IS NULL OR environment.id = @environmentId)
      AND (@targetId IS NULL OR target.id = @targetId)
      AND (@workspaceId IS NULL OR workspace.id = @workspaceId)
      AND (@projectId IS NULL OR project.id = @projectId)
      AND (@filterGroup = 0 OR membership.group_id IS @groupId)
      AND (@lifecycle IS NULL OR state.inventory_state = @lifecycle)
      AND (@allowedEnvironments IS NULL OR environment.id IN (SELECT value FROM json_each(@allowedEnvironments)))
      AND (@allowedProject IS NULL OR project.id = @allowedProject)
      AND (summary.turn_id IS NOT NULL OR (@summariesOnly = 0 AND (
        instr(sedes_lower(thread.title), @query) > 0 OR instr(sedes_lower(project.name), @query) > 0
        OR instr(sedes_lower(workspace.display_name), @query) > 0 OR instr(sedes_lower(environment.label), @query) > 0
        OR instr(sedes_lower(target.label), @query) > 0 OR instr(sedes_lower(backend.label), @query) > 0
      )))
      AND thread.last_activity_at <= coalesce(@afterActivity, 9007199254740991)
      AND (@afterActivity IS NULL OR thread.last_activity_at < @afterActivity OR (
        thread.last_activity_at = @afterActivity AND (
          thread.id > @afterId OR (thread.id = @afterId AND coalesce(summary.turn_id, '') > @afterTurnId)
        )
      ))
    ORDER BY thread.last_activity_at DESC, thread.id ASC, summary.turn_id ASC
    LIMIT @limit
  `).all({
    tenantId: scope.tenantId,
    principalId: scope.principalId,
    query,
    environmentId: request.environmentId ?? null,
    targetId: request.targetId ?? null,
    workspaceId: request.workspaceId ?? null,
    projectId: request.projectId ?? null,
    groupId: request.groupId ?? null,
    filterGroup: Number(request.groupId !== undefined),
    lifecycle: request.lifecycle ?? null,
    allowedEnvironments: allowedEnvironments === null ? null : JSON.stringify(allowedEnvironments),
    allowedProject: access?.projectId ?? null,
    summariesOnly: Number(access !== undefined),
    afterActivity: after?.activity ?? null,
    afterId: after?.id ?? null,
    afterTurnId: after?.turnId ?? null,
    limit: request.pageSize + 1,
  }) as SearchRow[];

  const page = rows.slice(0, request.pageSize);
  const last = page.at(-1);
  return {
    items: page.map(({ lastActivityAt, backendKind, turnId, summaryRevision, summaryText, ...thread }) => ({
      thread: {
        ...thread,
        title: searchLabel(thread.title),
        projectName: searchLabel(thread.projectName),
        workspaceLabel: searchLabel(thread.workspaceLabel),
        environmentLabel: searchLabel(thread.environmentLabel),
        targetLabel: searchLabel(thread.targetLabel),
        backendLabel: searchLabel(thread.backendLabel),
        backendBrand: BACKEND_BRANDS[backendKind],
        lastActivityAt: new Date(lastActivityAt).toISOString(),
      },
      summary: turnId === null || summaryRevision === null || summaryText === null
        ? null
        : { turnId, revision: summaryRevision, excerpt: summaryExcerpt(summaryText, query) },
    })),
    ...(last && rows.length > page.length ? {
      nextCursor: Buffer.from(JSON.stringify([fingerprint, last.lastActivityAt, last.id, last.turnId ?? ""])).toString("base64url"),
    } : {}),
  };
}
