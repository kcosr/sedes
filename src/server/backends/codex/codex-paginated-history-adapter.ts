import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import { BackendError } from "../contracts.js";
import { mapCodexReadError } from "./codex-read-errors.js";
import type { CodexSharedClientFacade } from "./codex-client-facade.js";
import {
  CODEX_C1_MAX_ITEMS_PER_TURN,
  CODEX_C1_MAX_THREAD_ITEMS_PAGE_ITEMS,
  CODEX_C1_MAX_TURNS_PAGE_ITEMS,
  codexThreadReadMethod,
  codexThreadItemsListMethod,
  codexThreadTurnsListMethod,
  type CodexThread,
  type CodexThreadItem,
  type CodexThreadResumeResponse,
  type CodexThreadTurnsListResponse,
  type CodexTurn,
  type CodexItemLifecycleTimestamps,
} from "./codex-c1-protocol.js";
import {
  codexBackendTurnId,
  codexNativeHistoryVisibleTurnCount,
  codexNativeItemCoordinate,
  type CodexHistoryItemTimestamps,
} from "./codex-history-projector.js";
import type { CodexSubmissionCorrelationScope } from "./codex-submission-correlation.js";
import { CODEX_HISTORY_TIMEOUT_MILLISECONDS } from "./codex-history-timeouts.js";

const CURRENT_HEAD_REFRESH_TIMEOUT_MILLISECONDS = 1_000;
const CURSOR_PREFIX = "codex-paginated-history:v1:";
const MAXIMUM_NORMALIZED_CURSOR_CHARACTERS = 512;
const OPTIONAL_LOOKAHEAD_TIMEOUT_MILLISECONDS = 1_000;
const OPTIONAL_LOOKAHEAD_SAFETY_MARGIN_MILLISECONDS = 500;
const RECENT_PROVIDER_CURSOR_WINDOW = 8;

type ProviderCursorState = {
  readonly mode: "paginated";
  readonly threadId: string;
  readonly generation: number;
  readonly sortDirection: "desc";
  readonly itemsView: "notLoaded";
  readonly providerCursor: string;
  readonly skip: number;
};

type LazyTurnCursorState = {
  readonly mode: "paginated_from_turn";
  readonly threadId: string;
  readonly generation: number;
  readonly sortDirection: "desc";
  readonly itemsView: "notLoaded";
  readonly startNativeTurnIdDigest: string;
};

type PaginatedCursorState = ProviderCursorState | LazyTurnCursorState;

type PaginatedBoundarySnapshot = {
  readonly sourceVisibleTurnIds: readonly string[];
  readonly cursorAfterVisibleTurn: ReadonlyMap<string, string>;
  readonly cursorBeforeSource: string | undefined;
  readonly predecessorByVisibleTurnId: ReadonlyMap<string, string>;
};

type PageSegment = {
  readonly providerCursor: string;
  readonly initialSkip: number;
  readonly nativeTurnIds: readonly string[];
  readonly visibleNativeTurnIds: readonly string[];
  readonly nextProviderCursor: string | null;
  readonly nextSkip?: number;
};

export type CodexPaginatedHistoryPageSource = {
  readonly segments: readonly PageSegment[];
};

export type CodexPaginatedNativePage = {
  readonly thread: CodexThread;
  readonly itemTimestamps: CodexHistoryItemTimestamps;
  readonly source: CodexPaginatedHistoryPageSource;
};

export type CodexPaginatedUserMessageEvidence = {
  readonly matched: boolean;
  readonly duplicate: boolean;
  readonly terminalTurn?: CodexTurn;
  /** A live negative observation, never evidence of terminal non-acceptance. */
  readonly activeSteerTurnId?: string;
};

export type CodexPaginatedCompletedTurnEvidence = {
  readonly turn: CodexTurn;
};

export type CodexPaginatedTurnLocation =
  | { readonly status: "found"; readonly turn: CodexTurn; readonly itemTimestamps: CodexHistoryItemTimestamps }
  | { readonly status: "not_found" }
  | { readonly status: "search_limit_reached" };

export class CodexPaginatedHistoryAdapter {
  readonly #client: CodexSharedClientFacade;
  readonly #thread: CodexThread;
  readonly #generation: number;
  readonly #correlationScope: CodexSubmissionCorrelationScope;
  readonly #cursorKey = randomBytes(32);
  readonly #currentCursorAfterVisibleTurn = new Map<string, string>();
  readonly #predecessorByVisibleTurnId = new Map<string, string>();
  #currentCursorBeforeSource: string | undefined;
  #currentSourceVisibleTurnIds: readonly string[] = [];
  #terminalOldestVisibleTurnDigest: string | undefined;
  #awaitingFirstLiveTerminalTurn = false;

  constructor(input: {
    readonly client: CodexSharedClientFacade;
    readonly thread: CodexThread;
    readonly generation: number;
    readonly correlationScope: CodexSubmissionCorrelationScope;
  }) {
    if (
      input.thread.historyMode !== "paginated" ||
      input.thread.turns.length !== 0
    ) {
      throw protocolError(
        "Codex returned an invalid paginated thread shell.",
        "codex_paginated_thread_shell_invalid",
      );
    }
    this.#client = input.client;
    this.#thread = input.thread;
    this.#generation = input.generation;
    this.#correlationScope = input.correlationScope;
  }

  async bootstrap(
    resume: CodexThreadResumeResponse,
    signal: AbortSignal,
  ): Promise<CodexPaginatedNativePage> {
    return await this.#withAcquisitionDeadline(
      signal,
      async (bounded) => await this.#bootstrapWithinDeadline(resume, bounded),
    );
  }

  async #bootstrapWithinDeadline(
    resume: CodexThreadResumeResponse,
    signal: AbortSignal,
  ): Promise<CodexPaginatedNativePage> {
    if (
      resume.thread.id !== this.#thread.id ||
      resume.thread.historyMode !== "paginated" ||
      resume.thread.turns.length !== 0 ||
      resume.initialTurnsPage === null
    ) {
      throw protocolError(
        "Codex did not return the required paginated resume page.",
        "codex_paginated_initial_page_missing",
      );
    }
    const initial = resume.initialTurnsPage;
    const activeShell =
      this.#thread.status.type === "active" &&
      initial.data[0]?.status === "inProgress"
        ? initial.data[0]
        : undefined;
    if (this.#thread.status.type === "active" && !activeShell) {
      throw reconciliationError(
        "Codex paginated history changed while the active turn was resuming.",
      );
    }
    if (activeShell) {
      const durableHead = await this.#requestTurns(undefined, 1, signal);
      if (durableHead.data[0]?.id !== activeShell.id) {
        throw reconciliationError(
          "The active Codex turn is not yet available from durable paginated history.",
          "codex_paginated_active_overlay_unavailable",
        );
      }
      if (
        durableHead.backwardsCursor !== resume.turnsBackwardsCursor ||
        durableHead.data[0].status !== "inProgress"
      ) {
        throw reconciliationError(
          "Codex paginated history changed while the durable active turn was resuming.",
        );
      }
    }
    const durableShells = initial.data;
    if (
      durableShells.length > 0 &&
      (resume.turnsBackwardsCursor === null ||
        initial.backwardsCursor !== resume.turnsBackwardsCursor)
    ) {
      throw reconciliationError(
        "Codex paginated history changed while its head cursor was resuming.",
        "codex_paginated_head_cursor_invalid",
      );
    }
    const firstSegment =
      durableShells.length === 0
        ? undefined
        : {
            providerCursor: resume.turnsBackwardsCursor!,
            initialSkip: 0,
            nativeTurnIds: durableShells.map(({ id }) => id),
            nextProviderCursor: initial.nextCursor,
          };
    const itemTimestamps = new Map<string, CodexItemLifecycleTimestamps>();
    const hydrated = await this.#hydrateTurnShells(
      initial.data,
      signal,
      resume.itemsBackwardsCursor,
      itemTimestamps,
    );
    const visible = this.#visibleTurns(hydrated);
    let page: CodexPaginatedNativePage = {
      thread: { ...this.#thread, turns: [...visible].reverse() },
      itemTimestamps,
      source: {
        segments: firstSegment
          ? [
              {
                ...firstSegment,
                visibleNativeTurnIds: visible.map(({ id }) => id),
              },
            ]
          : [],
      },
    };
    if (initial.nextCursor !== null) {
      const older = await this.#loadFromState(
        {
          mode: "paginated",
          threadId: this.#thread.id,
          generation: this.#generation,
          sortDirection: "desc",
          itemsView: "notLoaded",
          providerCursor: initial.nextCursor,
          skip: 0,
        },
        Math.max(1, 10 - page.thread.turns.length),
        signal,
      );
      const currentSegments =
        older.thread.turns.length === 0 &&
        older.source.segments.at(-1)?.nextProviderCursor === null
          ? page.source.segments.map((segment, index, segments) =>
              index === segments.length - 1
                ? { ...segment, nextProviderCursor: null }
                : segment,
            )
          : page.source.segments;
      page = {
        thread: {
          ...page.thread,
          turns: older.thread.turns.concat(page.thread.turns),
        },
        itemTimestamps: new Map([...older.itemTimestamps, ...page.itemTimestamps]),
        source: {
          segments: currentSegments.concat(older.source.segments),
        },
      };
    }
    return page;
  }

  async page(
    cursor: string,
    visibleLimit: number,
    signal?: AbortSignal,
  ): Promise<CodexPaginatedNativePage> {
    const state = this.#parseCursor(cursor);
    const callerSignal = signal ?? new AbortController().signal;
    callerSignal.throwIfAborted();
    return await this.#withAcquisitionDeadline(
      callerSignal,
      async (bounded, deadlineAt) =>
        state.mode === "paginated"
          ? await this.#loadFromState(state, visibleLimit, bounded)
          : await this.#loadFromLazyTurn(
              state,
              visibleLimit,
              bounded,
              deadlineAt,
            ),
    );
  }

  async readDetachedHead(
    visibleLimit: number,
    signal: AbortSignal,
  ): Promise<CodexPaginatedNativePage> {
    const itemTimestamps = new Map<string, CodexItemLifecycleTimestamps>();
    return await this.#withAcquisitionDeadline(
      signal,
      async (bounded) =>
        await this.#readDetachedHeadWithinDeadline(visibleLimit, bounded, itemTimestamps),
    );
  }

  async refreshCurrentHead(
    visibleLimit: number,
    signal: AbortSignal,
  ): Promise<CodexPaginatedNativePage> {
    return await this.#withAcquisitionDeadline(
      signal,
      async (bounded) =>
        await this.#refreshCurrentHeadWithinDeadline(visibleLimit, bounded),
      CURRENT_HEAD_REFRESH_TIMEOUT_MILLISECONDS,
    );
  }

  async #refreshCurrentHeadWithinDeadline(
    visibleLimit: number,
    signal: AbortSignal,
  ): Promise<CodexPaginatedNativePage> {
    let cursor: string | undefined;
    const newestFirst: CodexTurn[] = [];
    const itemTimestamps = new Map<string, CodexItemLifecycleTimestamps>();
    const segments: PageSegment[] = [];
    const seenCursors = new RecentCursorCycleDetector();
    let nativeHeadInProgress = false;
    let inspectedNativeHead = false;
    for (;;) {
      const response = await this.#requestTurns(
        cursor,
        Math.min(
          CODEX_C1_MAX_TURNS_PAGE_ITEMS,
          Math.max(1, visibleLimit - newestFirst.length),
        ),
        signal,
      );
      if (!inspectedNativeHead) {
        nativeHeadInProgress = response.data[0]?.status === "inProgress";
        inspectedNativeHead = true;
      }
      const seekingLookahead = newestFirst.length >= visibleLimit;
      const hydrated = seekingLookahead
        ? await this.#hydrateUntilFirstVisibleTurn(response.data, signal, itemTimestamps)
        : await this.#hydrateTurnShells(response.data, signal, undefined, itemTimestamps);
      const visible = this.#visibleTurns(hydrated);
      newestFirst.push(...visible);
      const providerCursor = cursor ?? response.backwardsCursor ?? undefined;
      if (response.data.length > 0 && !providerCursor) {
        throw reconciliationError(
          "Codex paginated head did not expose a stable cursor.",
          "codex_paginated_head_cursor_invalid",
        );
      }
      if (
        providerCursor &&
        (visible.length > 0 || response.nextCursor === null)
      ) {
        segments.push({
          providerCursor,
          initialSkip: 0,
          nativeTurnIds: response.data.map(({ id }) => id),
          visibleNativeTurnIds: visible.map(({ id }) => id),
          nextProviderCursor: response.nextCursor,
        });
      }
      if (
        nativeHeadInProgress ||
        newestFirst.length > visibleLimit ||
        response.nextCursor === null
      ) {
        let settledSegments: readonly PageSegment[] = segments;
        if (response.nextCursor === null) {
          const lastVisibleSegmentIndex = segments.findLastIndex(
            ({ visibleNativeTurnIds }) => visibleNativeTurnIds.length > 0,
          );
          if (
            lastVisibleSegmentIndex >= 0 &&
            segments
              .slice(lastVisibleSegmentIndex + 1)
              .every(
                ({ visibleNativeTurnIds }) => visibleNativeTurnIds.length === 0,
              )
          ) {
            settledSegments = segments
              .slice(0, lastVisibleSegmentIndex + 1)
              .map((segment, index) =>
                index === lastVisibleSegmentIndex
                  ? { ...segment, nextProviderCursor: null }
                  : segment,
              );
          }
        }
        return {
          itemTimestamps,
          thread: {
            ...this.#thread,
            status: nativeHeadInProgress
              ? { type: "active", activeFlags: [] }
              : { type: "idle" },
            turns: newestFirst.slice(0, visibleLimit).reverse(),
          },
          source: {
            segments: settledSegments,
          },
        };
      }
      if (
        response.data.length === 0 ||
        response.nextCursor === cursor ||
        seenCursors.has(response.nextCursor)
      ) {
        throw protocolError(
          "Codex repeated a paginated turn cursor.",
          "codex_paginated_turn_cursor_no_progress",
        );
      }
      seenCursors.add(response.nextCursor);
      cursor = response.nextCursor;
    }
  }

  async findUserMessageByClientId(
    clientId: string,
    signal: AbortSignal,
  ): Promise<CodexPaginatedUserMessageEvidence> {
    return await this.findUserMessageByClientIds([clientId], signal);
  }

  async findUserMessageByClientIds(
    clientIds: readonly string[],
    signal: AbortSignal,
    checkSteerResend = false,
  ): Promise<CodexPaginatedUserMessageEvidence> {
    const expectedClientIds = new Set(clientIds);
    if (expectedClientIds.size !== clientIds.length || clientIds.length === 0) {
      throw new Error("codex_paginated_client_ids_invalid");
    }
    const matches = (item: CodexThreadItem) => item.type === "userMessage" &&
      item.clientId !== null && expectedClientIds.has(item.clientId);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      signal.throwIfAborted();
      const head = await this.#refreshCurrentHeadWithinDeadline(1, signal);
      const terminalTurn = head.thread.turns.at(-1);
      let cursor: string | undefined;
      let matched = false;
      let duplicate = false;
      let firstPageDigest: string | undefined;
      const seenCursors = new RecentCursorCycleDetector();
      const seenItemCoordinates = new Set<string>();
      const observe = (turnId: string, item: CodexThreadItem, seen: Set<string>) => {
        const coordinate = `${turnId}\0${item.id}`;
        if (seen.has(coordinate)) {
          throw protocolError(
            "Codex repeated an item in paginated submission evidence.",
            "codex_paginated_item_duplicate",
          );
        }
        seen.add(coordinate);
        if (matches(item)) {
          if (matched) duplicate = true;
          matched = true;
        }
        return coordinate;
      };
      for (;;) {
        const response = await this.#requestItems(cursor, signal);
        firstPageDigest ??= paginatedEvidenceDigest(response);
        for (const { turnId, item } of response.data) observe(turnId, item, seenItemCoordinates);
        const next = response.nextCursor;
        if (next === null) break;
        if (
          response.data.length === 0 ||
          next === cursor ||
          seenCursors.has(next)
        ) {
          throw protocolError(
            "Codex repeated a paginated item cursor.",
            "codex_paginated_item_cursor_no_progress",
          );
        }
        seenCursors.add(next);
        cursor = next;
      }
      if (matched) {
        const settledHead = await this.#refreshCurrentHeadWithinDeadline(
          1,
          signal,
        );
        const settledFirstPage = await this.#requestItems(undefined, signal);
        if (
          paginatedEvidenceDigest(head) !==
            paginatedEvidenceDigest(settledHead) ||
          firstPageDigest !== paginatedEvidenceDigest(settledFirstPage)
        ) {
          continue;
        }
        return { matched, duplicate, terminalTurn };
      }
      if (checkSteerResend && this.#thread.status.type === "active") {
        // One extra head check after the complete scan. Do not wait for a
        // streaming thread to go quiet or treat a live miss as a withdrawal.
        const current = await this.#requestMetadata(signal);
        if (current.status.type === "active" && !current.status.activeFlags.length &&
            current.cwd === this.#thread.cwd && head.thread.status.type === "active" &&
            terminalTurn?.status === "inProgress" && !terminalTurn.items.some(matches)) {
          const latest = (await this.#requestTurns(undefined, 1, signal)).data[0];
          if (latest?.id === terminalTurn.id && latest.status === "inProgress") {
            // Streaming output changes the page digest. Recheck identities
            // instead, requiring coverage back into the scan or to its end.
            const fresh = await this.#requestItems(undefined, signal);
            const coordinates = new Set<string>();
            let covered = fresh.nextCursor === null;
            for (const { turnId, item } of fresh.data) {
              const coordinate = observe(turnId, item, coordinates);
              covered ||= seenItemCoordinates.has(coordinate);
            }
            if (matched) return { matched, duplicate, terminalTurn };
            const sameHead = fresh.data.length ? fresh.data[0]?.turnId === latest.id : seenItemCoordinates.size === 0;
            if (covered && sameHead) {
              return { matched: false, duplicate: false, activeSteerTurnId: latest.id };
            }
          }
        }
        throw reconciliationError(
          "Codex could not confirm the active Steer target.",
          "codex_paginated_submission_not_quiet",
        );
      }
      const firstCut = await this.#readSubmissionAbsenceCut(signal);
      const secondCut = await this.#readSubmissionAbsenceCut(signal);
      if (
        paginatedEvidenceDigest(head) === firstCut.headDigest &&
        firstPageDigest === firstCut.firstPageDigest &&
        firstCut.digest === secondCut.digest
      ) {
        return { matched, duplicate, terminalTurn };
      }
    }
    throw reconciliationError(
      "Codex paginated submission evidence did not reach a stable head cut.",
      "codex_paginated_submission_not_quiet",
    );
  }

  async #readSubmissionAbsenceCut(signal: AbortSignal): Promise<{
    readonly digest: string;
    readonly headDigest: string;
    readonly firstPageDigest: string;
  }> {
    const metadata = await this.#requestMetadata(signal);
    if (
      metadata.status.type === "active" ||
      metadata.status.type === "systemError"
    ) {
      throw reconciliationError(
        "Codex submission absence is not authoritative while the thread is active or failed.",
        "codex_paginated_submission_absence_unsettled",
      );
    }
    const head = await this.#refreshCurrentHeadWithinDeadline(1, signal);
    const firstPage = await this.#requestItems(undefined, signal);
    const metadataDigest = paginatedEvidenceDigest(metadata);
    const headDigest = paginatedEvidenceDigest(head);
    const firstPageDigest = paginatedEvidenceDigest(firstPage);
    return {
      digest: paginatedEvidenceDigest({
        metadata: metadataDigest,
        head: headDigest,
        firstPage: firstPageDigest,
      }),
      headDigest,
      firstPageDigest,
    };
  }

  async findCompletedTurn(
    backendTurnId: string | undefined,
    signal: AbortSignal,
  ): Promise<CodexPaginatedCompletedTurnEvidence | undefined> {
    signal.throwIfAborted();
    let cursor: string | undefined;
    const seenCursors = new RecentCursorCycleDetector();
    for (;;) {
      const response = await this.#requestTurns(
        cursor,
        CODEX_C1_MAX_TURNS_PAGE_ITEMS,
        signal,
      );
      for (const shell of response.data) {
        if (
          backendTurnId !== undefined &&
          codexBackendTurnId(this.#thread.id, shell.id) !== backendTurnId
        ) {
          continue;
        }
        const [turn] = await this.#hydrateTurnShells([shell], signal);
        if (!turn) continue;
        const visible = this.#visibleTurns([turn]);
        if (visible.length === 0) continue;
        if (backendTurnId === undefined) {
          if (turn.status === "completed") return { turn };
          continue;
        }
        return turn.status === "completed" ? { turn } : undefined;
      }
      if (response.nextCursor === null) return undefined;
      if (
        response.data.length === 0 ||
        response.nextCursor === cursor ||
        seenCursors.has(response.nextCursor)
      ) {
        throw protocolError(
          "Codex repeated a paginated turn cursor.",
          "codex_paginated_turn_cursor_no_progress",
        );
      }
      seenCursors.add(response.nextCursor);
      cursor = response.nextCursor;
    }
  }

  async locateTurn(
    input: {
      readonly matchesBackendTurnId: (backendTurnId: string) => boolean;
      readonly maximumTurnCandidates: number;
      /** Captured durable head for a detached reader's immutable acquisition. */
      readonly headCursor?: string;
    },
    signal: AbortSignal,
  ): Promise<CodexPaginatedTurnLocation> {
    signal.throwIfAborted();
    let cursor: string | undefined = input.headCursor;
    let examined = 0;
    const seenCursors = new RecentCursorCycleDetector();
    for (;;) {
      const remaining = input.maximumTurnCandidates - examined;
      if (remaining <= 0) return { status: "search_limit_reached" };
      const response = await this.#requestTurns(
        cursor,
        Math.min(CODEX_C1_MAX_TURNS_PAGE_ITEMS, remaining),
        signal,
      );
      for (const shell of response.data) {
        examined += 1;
        if (
          !input.matchesBackendTurnId(
            codexBackendTurnId(this.#thread.id, shell.id),
          )
        ) {
          continue;
        }
        const itemTimestamps = new Map<string, CodexItemLifecycleTimestamps>();
        const [turn] = await this.#hydrateTurnShells([shell], signal, undefined, itemTimestamps);
        if (!turn || this.#visibleTurns([turn]).length === 0) {
          return { status: "not_found" };
        }
        return { status: "found", turn, itemTimestamps };
      }
      if (response.nextCursor === null) return { status: "not_found" };
      if (examined >= input.maximumTurnCandidates) {
        return { status: "search_limit_reached" };
      }
      if (
        response.data.length === 0 ||
        response.nextCursor === cursor ||
        seenCursors.has(response.nextCursor)
      ) {
        throw protocolError(
          "Codex repeated a paginated turn cursor.",
          "codex_paginated_turn_cursor_no_progress",
        );
      }
      seenCursors.add(response.nextCursor);
      cursor = response.nextCursor;
    }
  }

  async #readDetachedHeadWithinDeadline(
    visibleLimit: number,
    signal: AbortSignal,
    itemTimestamps: Map<string, CodexItemLifecycleTimestamps>,
  ): Promise<CodexPaginatedNativePage> {
    switch (this.#thread.status.type) {
      case "idle":
      case "notLoaded":
        break;
      case "active":
        throw reconciliationError(
          "An active paginated Codex thread requires an attached subscription for a truthful snapshot.",
          "codex_paginated_detached_active",
        );
      case "systemError":
        throw reconciliationError(
          "Codex reported a system error while reading paginated history.",
          "codex_paginated_detached_system_error",
        );
    }
    let cursor: string | undefined;
    let thread: CodexThread = {
      ...this.#thread,
      status: { type: "idle" },
      turns: [],
    };
    const seenCursors = new RecentCursorCycleDetector();
    const segments: PageSegment[] = [];
    let hiddenPlateau = false;
    const seenTurnIds = new Set<string>();
    for (;;) {
      signal.throwIfAborted();
      const visibleCount = codexNativeHistoryVisibleTurnCount(
        thread,
        this.#correlationScope,
      );
      const response = await this.#requestTurns(
        cursor,
        hiddenPlateau
          ? CODEX_C1_MAX_TURNS_PAGE_ITEMS
          : Math.min(
              CODEX_C1_MAX_TURNS_PAGE_ITEMS,
              Math.max(1, visibleLimit - visibleCount),
            ),
        signal,
      );
      const pageCursor = cursor ?? response.backwardsCursor;
      if (response.data.length > 0 && pageCursor === null) {
        throw protocolError(
          "Codex did not identify the detached history boundary.",
          "codex_paginated_head_cursor_invalid",
        );
      }
      if (cursor !== undefined && response.data.length === 0) {
        throw protocolError(
          response.nextCursor === null
            ? "The Codex paginated history cursor no longer identifies a boundary."
            : "Codex returned a paginated turn page that made no progress.",
          response.nextCursor === null
            ? "codex_paginated_turn_cursor_invalid"
            : "codex_paginated_turn_cursor_no_progress",
        );
      }
      const hydrated = await this.#hydrateTurnShells(response.data, signal, undefined, itemTimestamps);
      const visible = this.#visibleTurns(hydrated);
      hiddenPlateau = visible.length === 0;
      for (const turn of visible) {
        if (seenTurnIds.has(turn.id)) {
          throw protocolError(
            "Codex repeated a turn across paginated history pages.",
            "codex_paginated_turn_duplicate",
          );
        }
        seenTurnIds.add(turn.id);
      }
      thread = {
        ...thread,
        turns: [...visible].reverse().concat(thread.turns),
      };
      if (pageCursor !== null && visible.length > 0) {
        segments.push({
          providerCursor: pageCursor,
          initialSkip: 0,
          nativeTurnIds: response.data.map(({ id }) => id),
          visibleNativeTurnIds: visible.map(({ id }) => id),
          nextProviderCursor: response.nextCursor,
        });
      } else if (response.nextCursor === null) {
        if (segments.length > 0) {
          const last = segments[segments.length - 1]!;
          segments[segments.length - 1] = {
            ...last,
            nextProviderCursor: null,
            nextSkip: undefined,
          };
        } else if (pageCursor !== null) {
          segments.push({
            providerCursor: pageCursor,
            initialSkip: 0,
            nativeTurnIds: response.data.map(({ id }) => id),
            visibleNativeTurnIds: visible.map(({ id }) => id),
            nextProviderCursor: null,
          });
        }
      }
      if (
        codexNativeHistoryVisibleTurnCount(thread, this.#correlationScope) >=
          visibleLimit ||
        response.nextCursor === null
      ) {
        return { thread, itemTimestamps, source: { segments } };
      }
      if (
        response.data.length === 0 ||
        response.nextCursor === cursor ||
        seenCursors.has(response.nextCursor)
      ) {
        throw protocolError(
          "Codex repeated a paginated turn cursor.",
          "codex_paginated_turn_cursor_no_progress",
        );
      }
      seenCursors.add(response.nextCursor);
      cursor = response.nextCursor;
    }
  }

  cursorAfterProjection(
    page: CodexPaginatedNativePage,
    startNativeTurnIndex: number,
  ): string | undefined {
    if (
      !Number.isSafeInteger(startNativeTurnIndex) ||
      startNativeTurnIndex < 0 ||
      startNativeTurnIndex > page.thread.turns.length
    ) {
      throw protocolError(
        "Codex produced an invalid paginated projection boundary.",
        "codex_paginated_projection_boundary_invalid",
      );
    }
    return this.#cursorAfterNewestNativeTurns(
      page.source,
      page.thread.turns.length - startNativeTurnIndex,
    );
  }

  installCurrentBoundary(
    page: CodexPaginatedNativePage,
    startNativeTurnIndex: number,
    visibleNativeTurnIds: ReadonlySet<string>,
  ): void {
    const selectedNativeCount = page.thread.turns.length - startNativeTurnIndex;
    const sourceIds = page.source.segments.flatMap(
      ({ visibleNativeTurnIds }) => visibleNativeTurnIds,
    );
    const selectedSourceIds = sourceIds.slice(0, selectedNativeCount);
    this.#currentCursorAfterVisibleTurn.clear();
    this.#predecessorByVisibleTurnId.clear();
    this.#currentCursorBeforeSource = this.#cursorAfterNewestNativeTurns(
      page.source,
      0,
    );
    this.#currentSourceVisibleTurnIds = selectedSourceIds.filter(
      (nativeTurnId) => visibleNativeTurnIds.has(nativeTurnId),
    );
    for (const nativeTurnId of this.#currentSourceVisibleTurnIds) {
      const nativeCount = selectedSourceIds.indexOf(nativeTurnId) + 1;
      const cursor = this.#cursorAfterNewestNativeTurns(
        page.source,
        nativeCount,
      );
      if (cursor) this.#currentCursorAfterVisibleTurn.set(nativeTurnId, cursor);
    }
    const oldestSourceVisibleTurnId = this.#currentSourceVisibleTurnIds.at(-1);
    if (oldestSourceVisibleTurnId) {
      this.#awaitingFirstLiveTerminalTurn = false;
      this.#terminalOldestVisibleTurnDigest =
        this.#currentCursorAfterVisibleTurn.has(oldestSourceVisibleTurnId)
          ? undefined
          : turnIdDigest(oldestSourceVisibleTurnId);
    } else {
      this.#terminalOldestVisibleTurnDigest = undefined;
      this.#awaitingFirstLiveTerminalTurn =
        this.#currentCursorBeforeSource === undefined;
    }
  }

  noteLiveVisibleTurns(
    orderedVisibleNativeTurnIds: readonly string[],
    retainedNativeTurnIds: ReadonlySet<string>,
  ): void {
    if (
      this.#awaitingFirstLiveTerminalTurn &&
      orderedVisibleNativeTurnIds.length > 0
    ) {
      this.#terminalOldestVisibleTurnDigest = turnIdDigest(
        orderedVisibleNativeTurnIds[0]!,
      );
      this.#awaitingFirstLiveTerminalTurn = false;
    }
    for (let index = 1; index < orderedVisibleNativeTurnIds.length; index += 1) {
      const previous = orderedVisibleNativeTurnIds[index - 1]!;
      const current = orderedVisibleNativeTurnIds[index]!;
      if (previous !== current) {
        this.#predecessorByVisibleTurnId.set(current, previous);
      }
    }
    for (const id of this.#predecessorByVisibleTurnId.keys()) {
      if (!retainedNativeTurnIds.has(id)) {
        this.#predecessorByVisibleTurnId.delete(id);
      }
    }
  }

  captureCurrentCursorResolver(): (
    orderedRetainedNativeTurnIds: readonly string[],
  ) => string | undefined {
    const snapshot: PaginatedBoundarySnapshot = {
      sourceVisibleTurnIds: [...this.#currentSourceVisibleTurnIds],
      cursorAfterVisibleTurn: new Map(this.#currentCursorAfterVisibleTurn),
      cursorBeforeSource: this.#currentCursorBeforeSource,
      predecessorByVisibleTurnId: new Map(this.#predecessorByVisibleTurnId),
    };
    return (orderedRetainedNativeTurnIds) =>
      this.#cursorAfterTurnsFromBoundary(snapshot, orderedRetainedNativeTurnIds);
  }

  cursorAfterCurrentTurns(
    orderedRetainedNativeTurnIds: readonly string[],
  ): string | undefined {
    return this.#cursorAfterTurnsFromBoundary(
      {
        sourceVisibleTurnIds: this.#currentSourceVisibleTurnIds,
        cursorAfterVisibleTurn: this.#currentCursorAfterVisibleTurn,
        cursorBeforeSource: this.#currentCursorBeforeSource,
        predecessorByVisibleTurnId: this.#predecessorByVisibleTurnId,
      },
      orderedRetainedNativeTurnIds,
    );
  }

  #cursorAfterTurnsFromBoundary(
    boundary: PaginatedBoundarySnapshot,
    orderedRetainedNativeTurnIds: readonly string[],
  ): string | undefined {
    const nativeTurnIds = new Set(orderedRetainedNativeTurnIds);
    let lastRetainedSourceTurnId: string | undefined;
    let foundGap = false;
    for (const nativeTurnId of boundary.sourceVisibleTurnIds) {
      if (nativeTurnIds.has(nativeTurnId)) {
        if (foundGap) {
          throw protocolError(
            "Codex current history no longer matches its paginated boundary.",
            "codex_paginated_current_window_invalid",
          );
        }
        lastRetainedSourceTurnId = nativeTurnId;
      } else {
        foundGap = true;
      }
    }
    if (lastRetainedSourceTurnId) {
      return boundary.cursorAfterVisibleTurn.get(lastRetainedSourceTurnId);
    }
    if (
      boundary.sourceVisibleTurnIds.some((nativeTurnId) =>
        nativeTurnIds.has(nativeTurnId),
      )
    ) {
      throw protocolError(
        "Codex current history no longer matches its paginated boundary.",
        "codex_paginated_current_window_invalid",
      );
    }
    const oldestRetainedTurnId = orderedRetainedNativeTurnIds[0];
    if (!oldestRetainedTurnId) {
      return boundary.cursorBeforeSource;
    }
    const predecessorTurnId =
      boundary.predecessorByVisibleTurnId.get(oldestRetainedTurnId);
    if (!predecessorTurnId) {
      return boundary.cursorBeforeSource;
    }
    const sourceIndex =
      boundary.sourceVisibleTurnIds.indexOf(predecessorTurnId);
    if (sourceIndex === 0) {
      return boundary.cursorBeforeSource;
    }
    if (sourceIndex > 0) {
      return boundary.cursorAfterVisibleTurn.get(
        boundary.sourceVisibleTurnIds[sourceIndex - 1]!,
      );
    }
    return this.#issueCursor({
      mode: "paginated_from_turn",
      threadId: this.#thread.id,
      generation: this.#generation,
      sortDirection: "desc",
      itemsView: "notLoaded",
      startNativeTurnIdDigest: turnIdDigest(predecessorTurnId),
    });
  }

  async #loadFromLazyTurn(
    state: LazyTurnCursorState,
    visibleLimit: number,
    signal: AbortSignal,
    deadlineAt: number,
  ): Promise<CodexPaginatedNativePage> {
    let cursor: string | undefined;
    const seenCursors = new BoundedExactCursorSet();
    const seenTurnIds = new BoundedExactTurnIdentitySet();
    for (;;) {
      signal.throwIfAborted();
      const remaining = seenTurnIds.remaining();
      if (remaining <= 0) {
        throw reconciliationError(
          "Codex paginated history scan exceeded its bounded turn safety limit.",
          "codex_history_reconciliation_required",
        );
      }
      const response = await this.#requestTurns(
        cursor,
        Math.min(CODEX_C1_MAX_TURNS_PAGE_ITEMS, remaining),
        signal,
      );
      const pageCursor = cursor ?? response.backwardsCursor;
      const matchIndex = response.data.findIndex(
        ({ id }) => turnIdDigest(id) === state.startNativeTurnIdDigest,
      );
      if (matchIndex >= 0) {
        if (!pageCursor) {
          throw reconciliationError(
            "Codex paginated head did not expose a stable cursor.",
            "codex_paginated_head_cursor_invalid",
          );
        }
        for (let index = 0; index < matchIndex; index += 1) {
          seenTurnIds.addOrThrow(response.data[index]!.id);
        }
        seenCursors.addOrThrow(pageCursor);
        if (response.backwardsCursor && response.backwardsCursor !== pageCursor) {
          seenCursors.addOrThrow(response.backwardsCursor);
        }
        return await this.#loadFromMatchedResponse(
          pageCursor,
          response,
          matchIndex,
          visibleLimit,
          seenCursors,
          seenTurnIds,
          signal,
          deadlineAt,
        );
      }
      for (const shell of response.data) {
        seenTurnIds.addOrThrow(shell.id);
      }
      if (response.nextCursor === null) {
        throw reconciliationError(
          "The Codex paginated history cursor no longer identifies a boundary.",
          "codex_history_reconciliation_required",
        );
      }
      if (pageCursor) {
        seenCursors.addOrThrow(pageCursor);
      }
      if (response.backwardsCursor && response.backwardsCursor !== pageCursor) {
        seenCursors.addOrThrow(response.backwardsCursor);
      }
      if (
        response.data.length === 0 ||
        response.nextCursor === cursor ||
        response.nextCursor === pageCursor ||
        seenCursors.has(response.nextCursor)
      ) {
        throw protocolError(
          "Codex repeated a paginated turn cursor.",
          "codex_paginated_turn_cursor_no_progress",
        );
      }
      cursor = response.nextCursor;
    }
  }

  async #loadFromMatchedResponse(
    pageCursor: string,
    response: CodexThreadTurnsListResponse,
    matchIndex: number,
    visibleLimit: number,
    seenCursors: BoundedExactCursorSet,
    seenTurnIds: BoundedExactTurnIdentitySet,
    signal: AbortSignal,
    deadlineAt: number,
  ): Promise<CodexPaginatedNativePage> {
    if (
      response.nextCursor !== null &&
      (response.nextCursor === pageCursor ||
        seenCursors.has(response.nextCursor))
    ) {
      throw protocolError(
        "Codex repeated a paginated turn cursor.",
        "codex_paginated_turn_cursor_no_progress",
      );
    }
    const itemTimestamps = new Map<string, CodexItemLifecycleTimestamps>();
    let page: CodexPaginatedNativePage = {
      thread: { ...this.#thread, status: { type: "idle" }, turns: [] },
      itemTimestamps,
      source: { segments: [] },
    };
    const consumedShells: CodexTurn[] = [];
    const visibleShellIds: string[] = [];
    let offset = matchIndex;
    while (offset < response.data.length) {
      signal.throwIfAborted();
      const visibleCount = codexNativeHistoryVisibleTurnCount(
        page.thread,
        this.#correlationScope,
      );
      const needed = visibleLimit - visibleCount;
      if (needed <= 0) break;
      let batchEnd = Math.min(response.data.length, offset + needed);
      if (this.#terminalOldestVisibleTurnDigest !== undefined) {
        for (let index = offset; index < batchEnd; index += 1) {
          if (
            turnIdDigest(response.data[index]!.id) ===
            this.#terminalOldestVisibleTurnDigest
          ) {
            batchEnd = index + 1;
            break;
          }
        }
      }
      const batch = response.data.slice(offset, batchEnd);
      for (const shell of batch) {
        seenTurnIds.addOrThrow(shell.id);
      }
      const hydrated = await this.#hydrateTurnShells(
        batch,
        signal,
        undefined,
        itemTimestamps,
      );
      const visible = this.#visibleTurns(hydrated);
      consumedShells.push(...batch);
      visibleShellIds.push(...visible.map(({ id }) => id));
      page = {
        ...page,
        thread: {
          ...page.thread,
          turns: [...visible].reverse().concat(page.thread.turns),
        },
      };
      offset += batch.length;
      if (
        this.#terminalOldestVisibleTurnDigest !== undefined &&
        visible.some(
          ({ id }) => turnIdDigest(id) === this.#terminalOldestVisibleTurnDigest,
        )
      ) {
        break;
      }
    }
    let hasUninspectedRemainder = offset < response.data.length;
    if (hasUninspectedRemainder) {
      const remainderSeen = new Set<string>();
      for (let index = offset; index < response.data.length; index += 1) {
        const digest = turnIdDigest(response.data[index]!.id);
        if (seenTurnIds.hasDigest(digest) || remainderSeen.has(digest)) {
          throw protocolError(
            "Codex repeated a turn across paginated history pages.",
            "codex_paginated_turn_duplicate",
          );
        }
        remainderSeen.add(digest);
      }
    }
    const reachedKnownOldestVisibleTurn =
      this.#terminalOldestVisibleTurnDigest !== undefined &&
      visibleShellIds.some(
        (id) => turnIdDigest(id) === this.#terminalOldestVisibleTurnDigest,
      );
    // When on the final provider page (nextCursor === null) with uninspected
    // tail shells and the oldest visible turn wasn't already known at attach,
    // probe the in-page remainder one shell at a time under a short
    // independent deadline (failing closed on protocol contradictions, failing
    // open on timeouts or transient read errors so the completed page is never
    // discarded).
    const inPageLookaheadBudgetMs = Math.min(
      OPTIONAL_LOOKAHEAD_TIMEOUT_MILLISECONDS,
      deadlineAt -
        performance.now() -
        OPTIONAL_LOOKAHEAD_SAFETY_MARGIN_MILLISECONDS,
    );
    if (
      hasUninspectedRemainder &&
      this.#terminalOldestVisibleTurnDigest === undefined &&
      response.nextCursor === null &&
      visibleShellIds.length > 0 &&
      inPageLookaheadBudgetMs > 0
    ) {
      const lookaheadAbort = new AbortController();
      const lookaheadTimer = setTimeout(
        () => lookaheadAbort.abort(),
        inPageLookaheadBudgetMs,
      );
      const lookaheadSignal = AbortSignal.any([signal, lookaheadAbort.signal]);
      try {
        let probeOffset = offset;
        while (
          probeOffset < response.data.length &&
          seenTurnIds.remaining() > 0 &&
          !lookaheadSignal.aborted
        ) {
          signal.throwIfAborted();
          const candidate = response.data[probeOffset]!;
          const visibility = await this.#probeTurnVisibility(
            candidate,
            lookaheadSignal,
            signal,
            inPageLookaheadBudgetMs,
          );
          if (visibility !== "hidden") {
            break;
          }
          seenTurnIds.addOrThrow(candidate.id);
          consumedShells.push(candidate);
          probeOffset += 1;
        }
        offset = probeOffset;
        hasUninspectedRemainder = offset < response.data.length;
      } finally {
        clearTimeout(lookaheadTimer);
      }
    }
    let nextProviderCursor = reachedKnownOldestVisibleTurn
      ? null
      : hasUninspectedRemainder
        ? pageCursor
        : response.nextCursor;
    let nextSkip =
      !reachedKnownOldestVisibleTurn && hasUninspectedRemainder ? offset : 0;
    const visibleCount = codexNativeHistoryVisibleTurnCount(
      page.thread,
      this.#correlationScope,
    );
    // When a full requested page landed cleanly on the end of a provider page
    // and the oldest visible turn wasn't already known at attach, run a
    // bounded one-page lookahead under a short independent deadline so a
    // hidden-only final provider page does not advertise an empty continuation.
    if (
      !reachedKnownOldestVisibleTurn &&
      !hasUninspectedRemainder &&
      nextProviderCursor !== null &&
      this.#terminalOldestVisibleTurnDigest === undefined &&
      visibleCount === visibleLimit
    ) {
      const probed = await this.#probeNextPageLookahead(
        nextProviderCursor,
        seenCursors,
        seenTurnIds,
        signal,
        deadlineAt,
      );
      nextProviderCursor = probed.nextProviderCursor;
      nextSkip = probed.nextSkip;
    }
    if (visibleShellIds.length > 0 || nextProviderCursor === null) {
      page = {
        ...page,
        source: {
          segments: [
            {
              providerCursor: pageCursor,
              initialSkip: matchIndex,
              nativeTurnIds: consumedShells.map(({ id }) => id),
              visibleNativeTurnIds: visibleShellIds,
              nextProviderCursor,
              ...(nextSkip > 0 ? { nextSkip } : {}),
            },
          ],
        },
      };
    }
    if (
      visibleCount >= visibleLimit ||
      nextProviderCursor === null ||
      (visibleCount > 0 &&
        (seenTurnIds.remaining() <= nextSkip || seenCursors.remaining() === 0))
    ) {
      return page;
    }
    const handoffProgress: { advancedCursor?: string } = {};
    const older = await this.#loadFromState(
      {
        mode: "paginated",
        threadId: this.#thread.id,
        generation: this.#generation,
        sortDirection: "desc",
        itemsView: "notLoaded",
        providerCursor: nextProviderCursor,
        skip: nextSkip,
      },
      visibleLimit - visibleCount,
      signal,
      {
        seenCursors,
        seenTurnIds,
        hasPriorVisibleTurns: visibleCount > 0,
        handoffProgress,
        deadlineAt,
      },
    );
    const currentSegments =
      older.thread.turns.length === 0 &&
      older.source.segments.at(-1)?.nextProviderCursor === null
        ? page.source.segments.map((segment, index, segments) =>
            index === segments.length - 1
              ? { ...segment, nextProviderCursor: null, nextSkip: undefined }
              : segment,
          )
        : older.thread.turns.length === 0 &&
            older.source.segments.length === 0 &&
            handoffProgress.advancedCursor
          ? page.source.segments.map((segment, index, segments) =>
              index === segments.length - 1
                ? {
                    ...segment,
                    nextProviderCursor: handoffProgress.advancedCursor!,
                    nextSkip: undefined,
                  }
                : segment,
            )
          : page.source.segments;
    return {
      thread: {
        ...page.thread,
        turns: older.thread.turns.concat(page.thread.turns),
      },
      itemTimestamps: new Map([...older.itemTimestamps, ...page.itemTimestamps]),
      source: {
        segments: currentSegments.concat(older.source.segments),
      },
    };
  }

  async #loadFromState(
    state: ProviderCursorState,
    visibleLimit: number,
    signal: AbortSignal,
    validation?: {
      readonly seenCursors?: BoundedExactCursorSet;
      readonly seenTurnIds?: BoundedExactTurnIdentitySet;
      readonly hasPriorVisibleTurns?: boolean;
      readonly handoffProgress?: { advancedCursor?: string };
      readonly deadlineAt?: number;
    },
  ): Promise<CodexPaginatedNativePage> {
    let providerCursor: string | null = state.providerCursor;
    let skip = state.skip;
    const itemTimestamps = new Map<string, CodexItemLifecycleTimestamps>();
    let page: CodexPaginatedNativePage = {
      thread: { ...this.#thread, status: { type: "idle" }, turns: [] },
      itemTimestamps,
      source: { segments: [] },
    };
    const seenCursors =
      validation?.seenCursors ?? new BoundedExactCursorSet();
    const seenTurnIds =
      validation?.seenTurnIds ?? new BoundedExactTurnIdentitySet();
    let hiddenPlateau = false;
    for (;;) {
      signal.throwIfAborted();
      if (providerCursor === null || seenCursors.has(providerCursor)) {
        if (providerCursor !== null) {
          throw protocolError(
            "Codex repeated a paginated turn cursor.",
            "codex_paginated_turn_cursor_no_progress",
          );
        }
        return page;
      }
      const visibleCount = codexNativeHistoryVisibleTurnCount(
        page.thread,
        this.#correlationScope,
      );
      const remaining = seenTurnIds.remaining();
      if (remaining <= skip || seenCursors.remaining() === 0) {
        if (visibleCount > 0 || validation?.hasPriorVisibleTurns) {
          if (skip === 0 && providerCursor !== null) {
            if (page.source.segments.length > 0) {
              page = {
                ...page,
                source: {
                  segments: page.source.segments.map((segment, index, segments) =>
                    index === segments.length - 1
                      ? {
                          ...segment,
                          nextProviderCursor: providerCursor,
                          nextSkip: undefined,
                        }
                      : segment,
                  ),
                },
              };
            } else if (validation?.handoffProgress) {
              validation.handoffProgress.advancedCursor = providerCursor;
            }
          }
          return page;
        }
        throw reconciliationError(
          "Codex paginated history scan exceeded its bounded turn safety limit.",
          "codex_history_reconciliation_required",
        );
      }
      seenCursors.addOrThrow(providerCursor);
      const requestedCursor: string = providerCursor;
      const requestedSkip = skip;
      const response = await this.#requestTurns(
        requestedCursor,
        Math.min(
          CODEX_C1_MAX_TURNS_PAGE_ITEMS,
          remaining,
          hiddenPlateau
            ? CODEX_C1_MAX_TURNS_PAGE_ITEMS
            : Math.max(1, skip + visibleLimit - visibleCount),
        ),
        signal,
      );
      if (
        response.backwardsCursor &&
        response.backwardsCursor !== requestedCursor
      ) {
        seenCursors.addOrThrow(response.backwardsCursor);
      }
      if (
        response.nextCursor !== null &&
        (response.nextCursor === requestedCursor ||
          seenCursors.has(response.nextCursor))
      ) {
        throw protocolError(
          "Codex repeated a paginated turn cursor.",
          "codex_paginated_turn_cursor_no_progress",
        );
      }
      if (response.data.length === 0 && response.nextCursor !== null) {
        throw protocolError(
          "Codex returned a paginated turn page that made no progress.",
          "codex_paginated_turn_cursor_no_progress",
        );
      }
      // Record every turn on this page — including prefix shells skipped on a
      // partial-page continuation — so a later page cannot repeat them.
      for (const shell of response.data) {
        seenTurnIds.addOrThrow(shell.id);
      }
      if (skip >= response.data.length) {
        skip -= response.data.length;
        providerCursor = response.nextCursor;
        if (
          response.data.length === 0 ||
          (providerCursor === null && skip > 0)
        ) {
          throw protocolError(
            "The Codex paginated history cursor no longer identifies a boundary.",
            "codex_paginated_turn_cursor_invalid",
          );
        }
        continue;
      }
      const rawShells = response.data.slice(skip);
      const consumedShells: CodexTurn[] = [];
      const visible: CodexTurn[] = [];
      let localOffset = 0;
      let reachedKnownOldestVisibleTurn = false;
      while (localOffset < rawShells.length) {
        signal.throwIfAborted();
        const needed = visibleLimit - (visibleCount + visible.length);
        if (needed <= 0) break;
        let batchEnd = Math.min(rawShells.length, localOffset + needed);
        if (this.#terminalOldestVisibleTurnDigest !== undefined) {
          for (let index = localOffset; index < batchEnd; index += 1) {
            if (
              turnIdDigest(rawShells[index]!.id) ===
              this.#terminalOldestVisibleTurnDigest
            ) {
              batchEnd = index + 1;
              break;
            }
          }
        }
        const batch = rawShells.slice(localOffset, batchEnd);
        const hydratedBatch = await this.#hydrateTurnShells(
          batch,
          signal,
          undefined,
          itemTimestamps,
        );
        const visibleBatch = this.#visibleTurns(hydratedBatch);
        consumedShells.push(...batch);
        visible.push(...visibleBatch);
        localOffset += batch.length;
        if (
          this.#terminalOldestVisibleTurnDigest !== undefined &&
          visibleBatch.some(
            ({ id }) => turnIdDigest(id) === this.#terminalOldestVisibleTurnDigest,
          )
        ) {
          reachedKnownOldestVisibleTurn = true;
          break;
        }
      }
      let hasUninspectedRemainder =
        !reachedKnownOldestVisibleTurn && localOffset < rawShells.length;
      if (
        hasUninspectedRemainder &&
        this.#terminalOldestVisibleTurnDigest === undefined &&
        response.nextCursor === null &&
        validation?.deadlineAt !== undefined &&
        visible.length > 0
      ) {
        const inPageLookaheadBudgetMs = Math.min(
          OPTIONAL_LOOKAHEAD_TIMEOUT_MILLISECONDS,
          validation.deadlineAt -
            performance.now() -
            OPTIONAL_LOOKAHEAD_SAFETY_MARGIN_MILLISECONDS,
        );
        if (inPageLookaheadBudgetMs > 0) {
          const lookaheadAbort = new AbortController();
          const lookaheadTimer = setTimeout(
            () => lookaheadAbort.abort(),
            inPageLookaheadBudgetMs,
          );
          const lookaheadSignal = AbortSignal.any([
            signal,
            lookaheadAbort.signal,
          ]);
          try {
            let probeOffset = localOffset;
            while (
              probeOffset < rawShells.length &&
              !lookaheadSignal.aborted
            ) {
              signal.throwIfAborted();
              const candidate = rawShells[probeOffset]!;
              const visibility = await this.#probeTurnVisibility(
                candidate,
                lookaheadSignal,
                signal,
                inPageLookaheadBudgetMs,
              );
              if (visibility !== "hidden") {
                break;
              }
              consumedShells.push(candidate);
              probeOffset += 1;
            }
            localOffset = probeOffset;
            hasUninspectedRemainder = localOffset < rawShells.length;
          } finally {
            clearTimeout(lookaheadTimer);
          }
        }
      }
      const effectiveNextCursor = reachedKnownOldestVisibleTurn
        ? null
        : hasUninspectedRemainder
          ? requestedCursor
          : response.nextCursor;
      const effectiveNextSkip =
        !reachedKnownOldestVisibleTurn && hasUninspectedRemainder
          ? requestedSkip + localOffset
          : 0;
      hiddenPlateau = visible.length === 0;
      page = {
        itemTimestamps,
        thread: {
          ...page.thread,
          turns: [...visible].reverse().concat(page.thread.turns),
        },
        source: {
          segments:
            visible.length === 0 && effectiveNextCursor !== null
              ? page.source.segments
              : visible.length === 0 &&
                  effectiveNextCursor === null &&
                  page.source.segments.length > 0
                ? page.source.segments.map((segment, index, segments) =>
                    index === segments.length - 1
                      ? {
                          ...segment,
                          nextProviderCursor: null,
                          nextSkip: undefined,
                        }
                      : segment,
                  )
                : [
                    ...page.source.segments,
                    {
                      providerCursor: requestedCursor,
                      initialSkip: requestedSkip,
                      nativeTurnIds: consumedShells.map(({ id }) => id),
                      visibleNativeTurnIds: visible.map(({ id }) => id),
                      nextProviderCursor: effectiveNextCursor,
                      ...(effectiveNextSkip > 0
                        ? { nextSkip: effectiveNextSkip }
                        : {}),
                    },
                  ],
        },
      };
      const updatedVisibleCount = codexNativeHistoryVisibleTurnCount(
        page.thread,
        this.#correlationScope,
      );
      if (updatedVisibleCount >= visibleLimit || effectiveNextCursor === null) {
        if (
          updatedVisibleCount === visibleLimit &&
          !hasUninspectedRemainder &&
          effectiveNextCursor !== null &&
          validation?.deadlineAt !== undefined &&
          this.#terminalOldestVisibleTurnDigest === undefined &&
          page.source.segments.length > 0
        ) {
          const probed = await this.#probeNextPageLookahead(
            effectiveNextCursor,
            seenCursors,
            seenTurnIds,
            signal,
            validation.deadlineAt,
          );
          if (
            probed.nextProviderCursor !== effectiveNextCursor ||
            probed.nextSkip > 0
          ) {
            page = {
              ...page,
              source: {
                segments: page.source.segments.map((segment, index, segments) =>
                  index === segments.length - 1
                    ? {
                        ...segment,
                        nextProviderCursor: probed.nextProviderCursor,
                        ...(probed.nextSkip > 0
                          ? { nextSkip: probed.nextSkip }
                          : { nextSkip: undefined }),
                      }
                    : segment,
                ),
              },
            };
          }
        }
        return page;
      }
      providerCursor = effectiveNextCursor;
      skip = 0;
    }
  }

  async #requestTurns(
    cursor: string | undefined,
    limit: number,
    signal: AbortSignal,
  ) {
    const response = await this.#client.requestWithReceipt(
      codexThreadTurnsListMethod,
      {
        threadId: this.#thread.id,
        ...(cursor ? { cursor } : {}),
        limit,
        sortDirection: "desc",
        itemsView: "notLoaded",
      },
      { timeoutMilliseconds: CODEX_HISTORY_TIMEOUT_MILLISECONDS, signal },
    );
    this.#assertGeneration(response.generation);
    if (response.result.data.length > limit) {
      throw protocolError(
        "Codex returned more paginated turns than requested.",
        "codex_paginated_turn_page_over_limit",
      );
    }
    return response.result;
  }

  async #requestItems(cursor: string | undefined, signal: AbortSignal) {
    const response = await this.#client.requestWithReceipt(
      codexThreadItemsListMethod,
      {
        threadId: this.#thread.id,
        ...(cursor ? { cursor } : {}),
        limit: CODEX_C1_MAX_THREAD_ITEMS_PAGE_ITEMS,
        sortDirection: "desc",
      },
      { timeoutMilliseconds: CODEX_HISTORY_TIMEOUT_MILLISECONDS, signal },
    );
    this.#assertGeneration(response.generation);
    return response.result;
  }

  async #requestMetadata(signal: AbortSignal): Promise<CodexThread> {
    const response = await this.#client.requestWithReceipt(
      codexThreadReadMethod,
      { threadId: this.#thread.id, includeTurns: false },
      { timeoutMilliseconds: CODEX_HISTORY_TIMEOUT_MILLISECONDS, signal },
    );
    this.#assertGeneration(response.generation);
    const thread = response.result.thread;
    if (
      thread.id !== this.#thread.id ||
      thread.historyMode !== "paginated" ||
      thread.turns.length !== 0
    ) {
      throw protocolError(
        "Codex changed paginated thread metadata during evidence acquisition.",
        "codex_history_mode_changed",
      );
    }
    return thread;
  }

  async #hydrateTurnShells(
    shells: readonly CodexTurn[],
    signal: AbortSignal,
    resumeBoundaryCursor?: string | null,
    itemTimestamps = new Map<string, CodexItemLifecycleTimestamps>(),
  ): Promise<CodexTurn[]> {
    signal.throwIfAborted();
    if (resumeBoundaryCursor === null) {
      return shells.map((shell) => ({
        ...shell,
        items: [],
        itemsView: "full",
      }));
    }
    const hydrated: CodexTurn[] = [];
    for (const shell of shells) {
      signal.throwIfAborted();
      const items: CodexThreadItem[] = [];
      const turnItemTimestamps = new Map<string, CodexItemLifecycleTimestamps>();
      const itemIds = new Set<string>();
      const seenCursors = new RecentCursorCycleDetector();
      // Codex item cursors are thread-scoped rollout ordinals; their provider
      // scope intentionally excludes the optional turnId filter. The resume
      // boundary is therefore valid for every shell while preventing any
      // concurrently persisted post-resume item from entering this snapshot.
      let cursor = resumeBoundaryCursor;
      const sortDirection = resumeBoundaryCursor === undefined ? "asc" : "desc";
      for (;;) {
        const response = await this.#client.requestWithReceipt(
          codexThreadItemsListMethod,
          {
            threadId: this.#thread.id,
            turnId: shell.id,
            ...(cursor ? { cursor } : {}),
            limit: CODEX_C1_MAX_THREAD_ITEMS_PAGE_ITEMS,
            sortDirection,
          },
          { timeoutMilliseconds: CODEX_HISTORY_TIMEOUT_MILLISECONDS, signal },
        );
        this.#assertGeneration(response.generation);
        for (const entry of response.result.data) {
          if (entry.turnId !== shell.id || itemIds.has(entry.item.id)) {
            throw protocolError(
              "Codex returned items outside the requested paginated turn.",
              "codex_paginated_item_filter_invalid",
            );
          }
          itemIds.add(entry.item.id);
          items.push(entry.item);
          if (entry.startedAtMs !== null || entry.completedAtMs !== null) {
            turnItemTimestamps.set(codexNativeItemCoordinate(entry.turnId, entry.item.id), {
              startedAtMs: entry.startedAtMs, completedAtMs: entry.completedAtMs,
            });
          }
          if (items.length > CODEX_C1_MAX_ITEMS_PER_TURN) {
            throw protocolError(
              "A Codex paginated turn exceeded the supported item boundary.",
              "history_too_large",
              "unavailable",
            );
          }
        }
        const next = response.result.nextCursor;
        if (next === null) break;
        if (
          response.result.data.length === 0 ||
          next === cursor ||
          seenCursors.has(next)
        ) {
          throw protocolError(
            "Codex repeated a paginated item cursor.",
            "codex_paginated_item_cursor_no_progress",
          );
        }
        seenCursors.add(next);
        cursor = next;
      }
      const hydratedTurn: CodexTurn = {
        ...shell,
        items:
          resumeBoundaryCursor === undefined ? items : [...items].reverse(),
        itemsView: "full",
      };
      hydrated.push(hydratedTurn);
      // Hidden boundary turns must not accumulate metadata during a long seek.
      if (this.#visibleTurns([hydratedTurn]).length > 0) {
        for (const [key, value] of turnItemTimestamps) itemTimestamps.set(key, value);
      }
    }
    return hydrated;
  }

  async #probeNextPageLookahead(
    lookaheadCursor: string,
    seenCursors: BoundedExactCursorSet,
    seenTurnIds: BoundedExactTurnIdentitySet,
    signal: AbortSignal,
    deadlineAt: number,
  ): Promise<{
    readonly nextProviderCursor: string | null;
    readonly nextSkip: number;
  }> {
    const budgetMs = Math.min(
      OPTIONAL_LOOKAHEAD_TIMEOUT_MILLISECONDS,
      deadlineAt -
        performance.now() -
        OPTIONAL_LOOKAHEAD_SAFETY_MARGIN_MILLISECONDS,
    );
    if (
      budgetMs <= 0 ||
      seenTurnIds.remaining() <= 0 ||
      seenCursors.remaining() <= 0
    ) {
      return { nextProviderCursor: lookaheadCursor, nextSkip: 0 };
    }
    const lookaheadAbort = new AbortController();
    const lookaheadTimer = setTimeout(
      () => lookaheadAbort.abort(),
      budgetMs,
    );
    const lookaheadSignal = AbortSignal.any([signal, lookaheadAbort.signal]);
    try {
      const lookahead = await raceWithAbortSignal(
        this.#requestTurns(
          lookaheadCursor,
          Math.min(CODEX_C1_MAX_TURNS_PAGE_ITEMS, seenTurnIds.remaining()),
          lookaheadSignal,
        ),
        lookaheadSignal,
      );
      seenCursors.addOrThrow(lookaheadCursor);
      if (
        lookahead.backwardsCursor &&
        lookahead.backwardsCursor !== lookaheadCursor
      ) {
        seenCursors.addOrThrow(lookahead.backwardsCursor);
      }
      if (
        lookahead.nextCursor !== null &&
        (lookahead.nextCursor === lookaheadCursor ||
          seenCursors.has(lookahead.nextCursor))
      ) {
        throw protocolError(
          "Codex repeated a paginated turn cursor.",
          "codex_paginated_turn_cursor_no_progress",
        );
      }
      if (lookahead.data.length === 0 && lookahead.nextCursor !== null) {
        throw protocolError(
          "Codex returned a paginated turn page that made no progress.",
          "codex_paginated_turn_cursor_no_progress",
        );
      }
      if (lookahead.data.length === 0) {
        throw protocolError(
          "The Codex paginated history cursor no longer identifies a boundary.",
          "codex_paginated_turn_cursor_invalid",
        );
      }
      for (const shell of lookahead.data) {
        seenTurnIds.addOrThrow(shell.id);
      }
      let allHidden = true;
      let firstNonHiddenIndex = 0;
      for (let index = 0; index < lookahead.data.length; index += 1) {
        signal.throwIfAborted();
        const visibility = await this.#probeTurnVisibility(
          lookahead.data[index]!,
          lookaheadSignal,
          signal,
          budgetMs,
        );
        if (visibility !== "hidden") {
          allHidden = false;
          firstNonHiddenIndex = index;
          break;
        }
      }
      return allHidden
        ? { nextProviderCursor: lookahead.nextCursor, nextSkip: 0 }
        : { nextProviderCursor: lookaheadCursor, nextSkip: firstNonHiddenIndex };
    } catch (error) {
      if (signal.aborted) throw error;
      if (mapCodexReadError(error).category === "incompatible_protocol") {
        throw error;
      }
      // Fail open for optional lookahead timeouts or transient errors: keep
      // the already-validated page and its continuation cursor.
      return { nextProviderCursor: lookaheadCursor, nextSkip: 0 };
    } finally {
      clearTimeout(lookaheadTimer);
    }
  }

  async #probeTurnVisibility(
    shell: CodexTurn,
    lookaheadSignal: AbortSignal,
    callerSignal: AbortSignal,
    timeoutMilliseconds: number,
  ): Promise<"visible" | "hidden" | "unknown"> {
    try {
      const response = await raceWithAbortSignal(
        this.#client.requestWithReceipt(
          codexThreadItemsListMethod,
          {
            threadId: this.#thread.id,
            turnId: shell.id,
            limit: CODEX_C1_MAX_THREAD_ITEMS_PAGE_ITEMS,
            sortDirection: "asc",
          },
          {
            timeoutMilliseconds,
            signal: lookaheadSignal,
          },
        ),
        lookaheadSignal,
      );
      this.#assertGeneration(response.generation);
      const items: CodexThreadItem[] = [];
      const itemIds = new Set<string>();
      for (const entry of response.result.data) {
        if (entry.turnId !== shell.id || itemIds.has(entry.item.id)) {
          throw protocolError(
            "Codex returned items outside the requested paginated turn.",
            "codex_paginated_item_filter_invalid",
          );
        }
        itemIds.add(entry.item.id);
        items.push(entry.item);
      }
      if (
        response.result.data.length === 0 &&
        response.result.nextCursor !== null
      ) {
        throw protocolError(
          "Codex returned a paginated item page that made no progress.",
          "codex_paginated_item_cursor_no_progress",
        );
      }
      const hydratedTurn: CodexTurn = {
        ...shell,
        items,
        itemsView: "full",
      };
      if (this.#visibleTurns([hydratedTurn]).length > 0) {
        return "visible";
      }
      return response.result.nextCursor === null ? "hidden" : "unknown";
    } catch (error) {
      if (callerSignal.aborted) throw error;
      if (mapCodexReadError(error).category === "incompatible_protocol") {
        throw error;
      }
      return "unknown";
    }
  }

  async #hydrateUntilFirstVisibleTurn(
    shells: readonly CodexTurn[],
    signal: AbortSignal,
    itemTimestamps: Map<string, CodexItemLifecycleTimestamps>,
  ): Promise<CodexTurn[]> {
    const hydrated: CodexTurn[] = [];
    for (const shell of shells) {
      const turn = (await this.#hydrateTurnShells([shell], signal, undefined, itemTimestamps))[0]!;
      hydrated.push(turn);
      if (this.#visibleTurns([turn]).length > 0) break;
    }
    return hydrated;
  }

  #visibleTurns(turns: readonly CodexTurn[]): CodexTurn[] {
    return turns.filter(
      (turn) =>
        codexNativeHistoryVisibleTurnCount(
          { ...this.#thread, turns: [turn] },
          this.#correlationScope,
        ) === 1,
    );
  }

  #cursorAfterNewestNativeTurns(
    source: CodexPaginatedHistoryPageSource,
    selectedCount: number,
  ): string | undefined {
    let remaining = selectedCount;
    for (const segment of source.segments) {
      const visibleIds = new Set(segment.visibleNativeTurnIds);
      if (remaining === 0 && visibleIds.size === 0) {
        return segment.nextProviderCursor === null
          ? undefined
          : this.#issueCursor({
              mode: "paginated",
              threadId: this.#thread.id,
              generation: this.#generation,
              sortDirection: "desc",
              itemsView: "notLoaded",
              providerCursor: segment.nextProviderCursor,
              skip: segment.nextSkip ?? 0,
            });
      }
      for (let index = 0; index < segment.nativeTurnIds.length; index += 1) {
        if (!visibleIds.has(segment.nativeTurnIds[index]!)) continue;
        if (remaining === 0) {
          return this.#issueCursor({
            mode: "paginated",
            threadId: this.#thread.id,
            generation: this.#generation,
            sortDirection: "desc",
            itemsView: "notLoaded",
            providerCursor: segment.providerCursor,
            skip: segment.initialSkip + index,
          });
        }
        remaining -= 1;
        if (remaining === 0) {
          const consumed = index + 1;
          const hasVisibleRemainder = segment.nativeTurnIds
            .slice(consumed)
            .some((nativeTurnId) => visibleIds.has(nativeTurnId));
          return consumed < segment.nativeTurnIds.length && hasVisibleRemainder
            ? this.#issueCursor({
                mode: "paginated",
                threadId: this.#thread.id,
                generation: this.#generation,
                sortDirection: "desc",
                itemsView: "notLoaded",
                providerCursor: segment.providerCursor,
                skip: segment.initialSkip + consumed,
              })
            : segment.nextProviderCursor === null
              ? undefined
              : this.#issueCursor({
                  mode: "paginated",
                  threadId: this.#thread.id,
                  generation: this.#generation,
                  sortDirection: "desc",
                  itemsView: "notLoaded",
                  providerCursor: segment.nextProviderCursor,
                  skip: segment.nextSkip ?? 0,
                });
        }
      }
    }
    if (remaining !== 0) {
      throw protocolError(
        "Codex produced an invalid paginated cursor boundary.",
        "codex_paginated_projection_boundary_invalid",
      );
    }
    return undefined;
  }

  #issueCursor(state: PaginatedCursorState): string {
    const initializationVector = randomBytes(12);
    const cipher = createCipheriv(
      "aes-256-gcm",
      this.#cursorKey,
      initializationVector,
    );
    const encrypted = Buffer.concat([
      cipher.update(JSON.stringify(state), "utf8"),
      cipher.final(),
    ]);
    const cursor = `${CURSOR_PREFIX}${Buffer.concat([
      initializationVector,
      cipher.getAuthTag(),
      encrypted,
    ]).toString("base64url")}`;
    if (cursor.length > MAXIMUM_NORMALIZED_CURSOR_CHARACTERS) {
      throw protocolError(
        "The Codex provider cursor is too large for normalized history paging.",
        "codex_paginated_cursor_too_large",
        "unavailable",
      );
    }
    return cursor;
  }

  #parseCursor(cursor: string): PaginatedCursorState {
    let state: PaginatedCursorState | undefined;
    try {
      if (!cursor.startsWith(CURSOR_PREFIX))
        throw new Error("cursor_prefix_invalid");
      const encoded = cursor.slice(CURSOR_PREFIX.length);
      const bytes = Buffer.from(encoded, "base64url");
      if (bytes.length < 29) throw new Error("cursor_payload_invalid");
      const decipher = createDecipheriv(
        "aes-256-gcm",
        this.#cursorKey,
        bytes.subarray(0, 12),
      );
      decipher.setAuthTag(bytes.subarray(12, 28));
      const decoded = Buffer.concat([
        decipher.update(bytes.subarray(28)),
        decipher.final(),
      ]).toString("utf8");
      const parsed = JSON.parse(decoded) as unknown;
      if (
        parsed === null ||
        typeof parsed !== "object" ||
        Array.isArray(parsed)
      ) {
        throw new Error("cursor_state_invalid");
      }
      const keys = Object.keys(parsed).sort();
      const serializedKeys = JSON.stringify(keys);
      const isProviderCursor =
        serializedKeys ===
        JSON.stringify([
          "generation",
          "itemsView",
          "mode",
          "providerCursor",
          "skip",
          "sortDirection",
          "threadId",
        ]);
      const isLazyTurnCursor =
        serializedKeys ===
        JSON.stringify([
          "generation",
          "itemsView",
          "mode",
          "sortDirection",
          "startNativeTurnIdDigest",
          "threadId",
        ]);
      if (!isProviderCursor && !isLazyTurnCursor) {
        throw new Error("cursor_state_invalid");
      }
      state = parsed as PaginatedCursorState;
    } catch {
      state = undefined;
    }
    const validCommon =
      state !== undefined &&
      state.threadId === this.#thread.id &&
      state.generation === this.#generation &&
      state.sortDirection === "desc" &&
      state.itemsView === "notLoaded";
    const validSpecific =
      state?.mode === "paginated"
        ? typeof state.providerCursor === "string" &&
          state.providerCursor.length > 0 &&
          Number.isSafeInteger(state.skip) &&
          state.skip >= 0
        : state?.mode === "paginated_from_turn"
          ? typeof state.startNativeTurnIdDigest === "string" &&
            /^[A-Za-z0-9_-]{43}$/u.test(state.startNativeTurnIdDigest)
          : false;
    if (!validCommon || !validSpecific || !state) {
      throw new BackendError({
        category: "rejected",
        retryable: false,
        crossedSubmissionBoundary: false,
        safeMessage: "The Codex paginated history cursor is invalid or stale.",
        backendCode: "codex_history_cursor_invalid",
      });
    }
    return state;
  }

  #assertGeneration(generation: number): void {
    const lifecycle = this.#client.lifecycleSnapshot();
    if (
      generation !== this.#generation ||
      lifecycle.state !== "ready" ||
      lifecycle.generation !== this.#generation
    ) {
      throw new BackendError({
        category: "unavailable",
        retryable: true,
        crossedSubmissionBoundary: false,
        safeMessage:
          "Codex paginated history must be reconciled with the current daemon generation.",
        backendCode: "codex_history_reconciliation_required",
      });
    }
  }

  async #withAcquisitionDeadline<Result>(
    callerSignal: AbortSignal,
    operation: (signal: AbortSignal, deadlineAt: number) => Promise<Result>,
    timeoutMilliseconds = CODEX_HISTORY_TIMEOUT_MILLISECONDS,
  ): Promise<Result> {
    const deadlineAt = performance.now() + timeoutMilliseconds;
    const deadlineController = new AbortController();
    const deadline = setTimeout(
      () =>
        deadlineController.abort(new Error("codex_paginated_history_deadline")),
      timeoutMilliseconds,
    );
    const deadlineSignal = deadlineController.signal;
    const signal = AbortSignal.any([callerSignal, deadlineSignal]);
    let rejectAborted!: (reason?: unknown) => void;
    const aborted = new Promise<never>((_resolve, reject) => {
      rejectAborted = reject;
    });
    const abort = () => rejectAborted(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    try {
      signal.throwIfAborted();
      return await Promise.race([operation(signal, deadlineAt), aborted]);
    } catch (error) {
      if (deadlineSignal.aborted && !callerSignal.aborted) {
        throw reconciliationError(
          "Codex paginated history did not complete within the request deadline.",
          "codex_paginated_history_deadline",
        );
      }
      throw error;
    } finally {
      signal.removeEventListener("abort", abort);
      clearTimeout(deadline);
    }
  }
}

const MAXIMUM_PAGINATED_SCAN_CURSORS = 512;
const MAXIMUM_PAGINATED_SCAN_TURN_IDENTITIES = 4_096;

class RecentCursorCycleDetector {
  readonly #recent: string[] = [];

  has(cursor: string): boolean {
    return this.#recent.includes(cursor);
  }

  add(cursor: string): void {
    this.#recent.push(cursor);
    if (this.#recent.length > RECENT_PROVIDER_CURSOR_WINDOW) {
      this.#recent.shift();
    }
  }
}

class BoundedExactCursorSet {
  readonly #seen = new Set<string>();

  remaining(): number {
    return MAXIMUM_PAGINATED_SCAN_CURSORS - this.#seen.size;
  }

  has(cursor: string): boolean {
    return this.#seen.has(turnIdDigest(cursor));
  }

  addOrThrow(cursor: string): void {
    const digest = turnIdDigest(cursor);
    if (this.#seen.has(digest)) return;
    if (this.#seen.size >= MAXIMUM_PAGINATED_SCAN_CURSORS) {
      throw reconciliationError(
        "Codex paginated history scan exceeded its bounded cursor safety limit.",
        "codex_history_reconciliation_required",
      );
    }
    this.#seen.add(digest);
  }
}

class BoundedExactTurnIdentitySet {
  readonly #seen = new Set<string>();

  remaining(): number {
    return MAXIMUM_PAGINATED_SCAN_TURN_IDENTITIES - this.#seen.size;
  }

  hasDigest(digest: string): boolean {
    return this.#seen.has(digest);
  }

  addOrThrow(nativeTurnId: string): void {
    const digest = turnIdDigest(nativeTurnId);
    if (this.#seen.has(digest)) {
      throw protocolError(
        "Codex repeated a turn across paginated history pages.",
        "codex_paginated_turn_duplicate",
      );
    }
    if (this.#seen.size >= MAXIMUM_PAGINATED_SCAN_TURN_IDENTITIES) {
      throw reconciliationError(
        "Codex paginated history scan exceeded its bounded turn safety limit.",
        "codex_history_reconciliation_required",
      );
    }
    this.#seen.add(digest);
  }
}

function turnIdDigest(nativeTurnId: string): string {
  return createHash("sha256").update(nativeTurnId, "utf8").digest("base64url");
}

function raceWithAbortSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  promise.catch(() => {});
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }
    const onAbort = () =>
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function paginatedEvidenceDigest(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(value), "utf8")
    .digest("base64url");
}

function protocolError(
  safeMessage: string,
  backendCode: string,
  category: BackendError["category"] = "incompatible_protocol",
): BackendError {
  return new BackendError({
    category,
    retryable: false,
    crossedSubmissionBoundary: false,
    safeMessage,
    backendCode,
  });
}

function reconciliationError(
  safeMessage: string,
  backendCode = "codex_history_reconciliation_required",
): BackendError {
  return new BackendError({
    category: "unavailable",
    retryable: true,
    crossedSubmissionBoundary: false,
    safeMessage,
    backendCode,
  });
}
