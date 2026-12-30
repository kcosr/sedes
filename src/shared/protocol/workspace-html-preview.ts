import { z } from "zod";
import { PAGE_SOURCE_MAX_BYTES } from "./pages.js";
import {
  workspaceFileContentResultSchema,
  workspaceFilePathSchema,
  workspaceFileRootIdSchema,
} from "./workspace-files.js";

export function isWorkspaceHtmlPath(path: string): boolean {
  return /\.html?$/iu.test(path);
}

export const workspaceHtmlPreviewRequestSchema = z.strictObject({
  rootId: workspaceFileRootIdSchema,
  path: workspaceFilePathSchema.refine(isWorkspaceHtmlPath, "Expected an HTML file."),
  expectedRevision: z.string().min(1).max(160).optional(),
});
export type WorkspaceHtmlPreviewRequest = z.infer<typeof workspaceHtmlPreviewRequestSchema>;

/** The authenticated response contains the same saved file that the render URL captures. */
export const workspaceHtmlPreviewResultSchema = z.strictObject({
  file: workspaceFileContentResultSchema,
  preview: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("ready"),
      url: z.string().regex(/^\/page-render\/[A-Za-z0-9_-]{43}$/u),
      expiresAt: z.iso.datetime(),
    }),
    z.strictObject({
      kind: z.literal("unavailable"),
      reason: z.enum(["empty", "too_large", "unsupported", "busy", "unavailable"]),
      message: z.string().min(1).max(512),
    }),
  ]),
}).refine(({ file, preview }) =>
  preview.kind !== "ready" ||
    (file.availability === "available" && file.contentKind === "text" &&
      isWorkspaceHtmlPath(file.path) && !file.truncation && file.sizeBytes > 0 &&
      file.sizeBytes <= PAGE_SOURCE_MAX_BYTES && file.content.length > 0),
  "An HTML preview requires a complete saved text file.",
);
export type WorkspaceHtmlPreviewResult = z.infer<typeof workspaceHtmlPreviewResultSchema>;
