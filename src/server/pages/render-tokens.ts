import { randomBytes } from "node:crypto";
import type { RequestScope } from "../identity/identity-provider.js";
import type { CapturedPageDocument } from "./html-policy.js";

export const PAGE_RENDER_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
export const PAGE_RENDER_TOKEN_LIFETIME_MS = 120_000;
const MAXIMUM_RENDER_TOKENS = 2_048;
const MAXIMUM_FILE_SNAPSHOTS = 64;
const MAXIMUM_FILE_SNAPSHOT_BYTES = 64 * 1_024 * 1_024;

export interface PageRenderAuthority {
  readonly scope: RequestScope;
  readonly threadId: string;
  readonly pageId: string;
  readonly revision: number;
}

interface TokenEntry extends PageRenderAuthority {
  readonly expiresAt: number;
}

interface FileRenderAuthority {
  readonly scope: RequestScope;
  readonly workspaceId: string;
  readonly rootId: string;
  readonly path: string;
  readonly revision: string;
  readonly assertCurrent: () => void;
}

interface FileSnapshot extends FileRenderAuthority {
  readonly document: CapturedPageDocument;
  readonly bytes: number;
  readonly expiresAt: number;
  readonly timer: NodeJS.Timeout;
}

/**
 * Short-lived, process-local authority for exactly one immutable revision.
 * Tokens never carry pairing credentials and cannot select another resource.
 * Reads still consult the scoped repository, so deletion revokes access.
 */
export class PageRenderTokens {
  readonly #entries = new Map<string, TokenEntry>();
  readonly #files = new Map<string, FileSnapshot>();
  #fileBytes = 0;

  constructor(private readonly now: () => number = Date.now) {}

  mint(authority: PageRenderAuthority): { readonly url: string; readonly expiresAt: string } {
    const now = this.now();
    this.#prune(now);
    while (this.#entries.size >= MAXIMUM_RENDER_TOKENS) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
    const token = randomBytes(32).toString("base64url");
    const expiresAt = now + PAGE_RENDER_TOKEN_LIFETIME_MS;
    this.#entries.set(token, {
      scope: Object.freeze({ ...authority.scope }),
      threadId: authority.threadId,
      pageId: authority.pageId,
      revision: authority.revision,
      expiresAt,
    });
    return { url: `/page-render/${token}`, expiresAt: new Date(expiresAt).toISOString() };
  }

  resolve(token: string): PageRenderAuthority | undefined {
    if (!PAGE_RENDER_TOKEN_PATTERN.test(token)) return undefined;
    const entry = this.#entries.get(token);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.#entries.delete(token);
      return undefined;
    }
    return entry;
  }

  /** Files have no revision repository. Hold only the captured render payload
   * until its single GET, without displacing published Page tokens. */
  mintFile(authority: FileRenderAuthority, { escapedHtml, bootstrapOffset }: CapturedPageDocument) {
    const now = this.now();
    for (const [token, file] of this.#files) {
      if (file.expiresAt <= now) this.#dropFile(token, file);
    }
    const bytes = Buffer.byteLength(escapedHtml);
    if (this.#files.size >= MAXIMUM_FILE_SNAPSHOTS || this.#fileBytes + bytes > MAXIMUM_FILE_SNAPSHOT_BYTES) {
      return undefined;
    }
    authority.assertCurrent();
    const token = randomBytes(32).toString("base64url");
    const expiresAt = now + PAGE_RENDER_TOKEN_LIFETIME_MS;
    const timer = setTimeout(() => {
      const file = this.#files.get(token);
      if (file) this.#dropFile(token, file);
    }, PAGE_RENDER_TOKEN_LIFETIME_MS).unref();
    this.#files.set(token, {
      ...authority, scope: Object.freeze({ ...authority.scope }),
      document: { escapedHtml, bootstrapOffset }, bytes, expiresAt, timer,
    });
    this.#fileBytes += bytes;
    return { url: `/page-render/${token}`, expiresAt: new Date(expiresAt).toISOString() };
  }

  resolveFile(token: string, consume: boolean): CapturedPageDocument | undefined {
    if (!PAGE_RENDER_TOKEN_PATTERN.test(token)) return undefined;
    const file = this.#files.get(token);
    if (!file) return undefined;
    if (file.expiresAt <= this.now()) {
      this.#dropFile(token, file);
      return undefined;
    }
    try { file.assertCurrent(); }
    catch {
      this.#dropFile(token, file);
      return undefined;
    }
    if (consume) this.#dropFile(token, file);
    return file.document;
  }

  #dropFile(token: string, file: FileSnapshot) {
    clearTimeout(file.timer);
    this.#files.delete(token);
    this.#fileBytes -= file.bytes;
  }

  #prune(now: number): void {
    for (const [token, entry] of this.#entries) {
      if (entry.expiresAt <= now) this.#entries.delete(token);
    }
  }
}
