import { z } from "zod";
import { applicationTurnIdSchema, backendBrandSchema } from "./domain.js";
import { threadGroupIdSchema } from "./thread-groups.js";

export const MAX_THREAD_SEARCH_QUERY_LENGTH = 240;
export const MAX_THREAD_SEARCH_PAGE_SIZE = 50;
export const MAX_THREAD_SEARCH_LABEL_LENGTH = 512;

const id = z.string().min(1).max(160);
const label = z.string().max(MAX_THREAD_SEARCH_LABEL_LENGTH);
const cursor = z.string().min(1).max(2048);
export const threadSearchLifecycleSchema = z.enum(["active", "snoozed", "parked", "archived"]);

export const threadSearchRequestSchema = z.strictObject({
  query: z.string().trim().min(1).max(MAX_THREAD_SEARCH_QUERY_LENGTH),
  environmentId: id.optional(),
  targetId: id.optional(),
  workspaceId: id.optional(),
  projectId: id.optional(),
  groupId: threadGroupIdSchema.nullable().optional(),
  lifecycle: threadSearchLifecycleSchema.optional(),
  cursor: cursor.optional(),
  pageSize: z.number().int().min(1).max(MAX_THREAD_SEARCH_PAGE_SIZE).default(25),
});

export const threadSearchSummaryMatchSchema = z.strictObject({
  turnId: applicationTurnIdSchema,
  revision: z.number().int().positive(),
  excerpt: z.strictObject({
    before: z.string().max(160),
    match: z.string().min(1).max(512),
    after: z.string().max(160),
  }),
});

export const threadSearchResultThreadSchema = z.strictObject({
  id,
  title: label,
  projectId: id,
  projectName: label,
  workspaceId: id,
  workspaceLabel: label,
  environmentId: id,
  environmentLabel: label,
  targetLabel: label,
  backendBrand: backendBrandSchema,
  backendLabel: label,
  lifecycle: threadSearchLifecycleSchema,
  lastActivityAt: z.iso.datetime(),
});

export const threadSearchHitSchema = z.strictObject({
  thread: threadSearchResultThreadSchema,
  summary: threadSearchSummaryMatchSchema.nullable(),
});

export const threadSearchPageSchema = z.strictObject({
  items: z.array(threadSearchHitSchema).max(MAX_THREAD_SEARCH_PAGE_SIZE),
  nextCursor: cursor.optional(),
});

export type ThreadSearchInput = z.input<typeof threadSearchRequestSchema>;
export type ThreadSearchRequest = z.infer<typeof threadSearchRequestSchema>;
export type ThreadSearchResultThread = z.infer<typeof threadSearchResultThreadSchema>;
export type ThreadSearchSummaryMatch = z.infer<typeof threadSearchSummaryMatchSchema>;
export type ThreadSearchPage = z.infer<typeof threadSearchPageSchema>;
