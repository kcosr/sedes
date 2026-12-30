import type { ThreadPlaybackOverride, ThreadPlaybackOverrides } from "../../../shared/protocol/thread-playback.js";
import type { ConversationCreationTransaction } from "../../backends/saved-agent-adapter.js";
import { prepareCached } from "../prepared-statements.js";
import { isDeepStrictEqual } from "node:util";
import { notificationSourceId } from "../../domain/notification-identity.js";
import type Database from "better-sqlite3";
import {
  notificationSettingsSchema,
  defaultNotificationDelivery,
  type NotificationSettings,
  type UpdateNotificationSettingsRequest,
} from "../../../shared/protocol/notification.js";
import { DomainError } from "../../domain/errors.js";
import type { RequestScope } from "../../identity/identity-provider.js";

export const DEFAULT_NOTIFICATION_SETTINGS: Readonly<NotificationSettings> =
  Object.freeze({
    enabled: false,
    recipientThreadId: null,
    allowRecipientVoice: false,
    defaultReplyView: "full",
    assistantResultPhases: ["final", "unclassified"],
    scriptPath: "",
    arguments: [],
    timeoutSeconds: 30,
    delivery: defaultNotificationDelivery(),
    silenced: false,
    revision: 0,
  } satisfies NotificationSettings);
const MAX_CONSUMPTION_MARKERS = 10_000;
type Row = {
  configJson: string;
  silenced: number;
  revision: number;
  dispatchGeneration: number;
  eventStartAt: number;
  dedupBefore: number;
};
export type NotificationDispatchSettings = {
  readonly settings: NotificationSettings;
  readonly generation: number;
};

type Consumption = "recipient_only" | "all";

type NotificationClaim = NotificationDispatchSettings & {
  /** An accepted completion may promote a provider claim without admitting its recipient again. */
  readonly recipientClaimed: boolean;
  readonly occurredAt: number;
};

type PlaybackRow = { readAloud: ThreadPlaybackOverride["readAloud"]; announce: number };
const playbackValue = (row: PlaybackRow): ThreadPlaybackOverride =>
  ({ readAloud: row.readAloud, announceEvents: row.announce === 1 });

function advancePlaybackRevision(database: Database.Database, scope: RequestScope): number {
  const row = prepareCached(database, `UPDATE principals SET thread_playback_revision = thread_playback_revision + 1
    WHERE tenant_id = ? AND id = ? RETURNING thread_playback_revision AS revision`)
    .get(scope.tenantId, scope.principalId) as { revision: number } | undefined;
  if (!row) throw new DomainError("not_found", "Thread playback settings are unavailable.");
  return row.revision;
}

/** Seed an ordinary, resettable override only while creating the delegated draft. */
export function initializeDelegatedThreadPlayback(
  transaction: ConversationCreationTransaction, scope: RequestScope, threadId: string,
): number {
  transaction.assertActive();
  prepareCached(transaction.database, `INSERT INTO thread_playback_overrides
    (tenant_id, owner_principal_id, thread_id, read_aloud, announce_events) VALUES (?, ?, ?, 'none', 0)`)
    .run(scope.tenantId, scope.principalId, threadId);
  return advancePlaybackRevision(transaction.database, scope);
}

export class NotificationRepository {
  constructor(readonly database: Database.Database) {
    // A previous process's policy must never authorize a new native interaction.
    prepareCached(database, "UPDATE principal_notification_settings SET dispatch_generation = dispatch_generation + 1").run();
  }

  assertScope(scope: RequestScope): void {
    if (
      !prepareCached(this.database, "SELECT 1 FROM principals WHERE tenant_id = ? AND id = ?")
        .get(scope.tenantId, scope.principalId)
    ) {
      throw new DomainError(
        "not_found",
        "Notification settings are unavailable.",
      );
    }
  }

  read(scope: RequestScope): NotificationSettings {
    this.assertScope(scope);
    return this.#settings(this.#row(scope));
  }

  /** Only a known source without a membership counts as ungrouped. */
  isMainOrUngrouped(scope: RequestScope, threadId: string): boolean {
    return !!prepareCached(this.database, `
      SELECT 1 FROM thread_principal_state AS state
      LEFT JOIN thread_group_memberships AS membership USING (tenant_id, principal_id, thread_id)
      WHERE state.tenant_id = ? AND state.principal_id = ? AND state.thread_id = ?
        AND (membership.thread_id IS NULL OR membership.is_main = 1)
    `).get(scope.tenantId, scope.principalId, threadId);
  }

  readThreadPlayback(scope: RequestScope, threadId: string): ThreadPlaybackOverride | undefined {
    const row = prepareCached(this.database, `SELECT read_aloud AS readAloud, announce_events AS announce
      FROM thread_playback_overrides WHERE tenant_id = ? AND owner_principal_id = ? AND thread_id = ?`)
      .get(scope.tenantId, scope.principalId, threadId) as PlaybackRow | undefined;
    return row && playbackValue(row);
  }

  readThreadPlaybackOverrides(scope: RequestScope): ThreadPlaybackOverrides {
    return this.database.transaction(() => this.#playbackSnapshot(scope, this.#playbackRevision(scope)))();
  }

  mutateThreadPlayback(scope: RequestScope, expectedRevision: number,
    change: { threadId: string; override: ThreadPlaybackOverride | null } | null): ThreadPlaybackOverrides {
    return this.database.transaction(() => {
      const revision = this.#playbackRevision(scope);
      if (revision !== expectedRevision) throw new DomainError("conflict", "Thread playback settings changed. Reload and try again.");
      const owner = [scope.tenantId, scope.principalId] as const;
      let changed: number;
      if (change === null) {
        changed = prepareCached(this.database, "DELETE FROM thread_playback_overrides WHERE tenant_id = ? AND owner_principal_id = ?")
          .run(...owner).changes;
      } else {
        if (!prepareCached(this.database, "SELECT 1 FROM application_threads WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?")
          .get(...owner, change.threadId)) throw new DomainError("not_found", "The thread was not found.");
        const key = [...owner, change.threadId];
        if (change.override === null) {
          changed = prepareCached(this.database, "DELETE FROM thread_playback_overrides WHERE tenant_id = ? AND owner_principal_id = ? AND thread_id = ?")
            .run(...key).changes;
        } else {
          changed = prepareCached(this.database, `INSERT INTO thread_playback_overrides
            (tenant_id, owner_principal_id, thread_id, read_aloud, announce_events) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (tenant_id, owner_principal_id, thread_id) DO UPDATE
              SET read_aloud = excluded.read_aloud, announce_events = excluded.announce_events
              WHERE read_aloud <> excluded.read_aloud OR announce_events <> excluded.announce_events`)
            .run(...key, change.override.readAloud, Number(change.override.announceEvents)).changes;
        }
      }
      return this.#playbackSnapshot(scope, changed ? advancePlaybackRevision(this.database, scope) : revision);
    }).immediate();
  }

  #playbackRevision(scope: RequestScope): number {
    const row = prepareCached(this.database, "SELECT thread_playback_revision AS revision FROM principals WHERE tenant_id = ? AND id = ?")
      .get(scope.tenantId, scope.principalId) as { revision: number } | undefined;
    if (!row) throw new DomainError("not_found", "Thread playback settings are unavailable.");
    return row.revision;
  }

  #playbackSnapshot(scope: RequestScope, revision: number): ThreadPlaybackOverrides {
    const rows = this.database.prepare(`SELECT thread_id AS id, read_aloud AS readAloud, announce_events AS announce
      FROM thread_playback_overrides WHERE tenant_id = ? AND owner_principal_id = ?`)
      .iterate(scope.tenantId, scope.principalId) as Iterable<PlaybackRow & { id: string }>;
    const overrides: Record<string, ThreadPlaybackOverride> = {};
    for (const row of rows) overrides[row.id] = playbackValue(row);
    return { revision, overrides };
  }

  readDispatch(scope: RequestScope): NotificationDispatchSettings {
    this.assertScope(scope);
    const row = this.#row(scope);
    return {
      settings: this.#settings(row),
      generation: row?.dispatchGeneration ?? 0,
    };
  }

  update(
    scope: RequestScope,
    input: UpdateNotificationSettingsRequest,
    now: number,
  ): { settings: NotificationSettings; dispatchChanged: boolean } {
    return this.database.transaction(() => {
      const current = this.read(scope);
      if (current.revision !== input.expectedRevision) {
        throw new DomainError(
          "conflict",
          "Notification settings changed before this update.",
        );
      }
      if (input.recipientThreadId && input.recipientThreadId !== current.recipientThreadId) {
        const recipient = prepareCached(this.database,
          "SELECT 1 FROM application_threads WHERE tenant_id = ? AND owner_principal_id = ? AND id = ?",
        ).get(scope.tenantId, scope.principalId, input.recipientThreadId);
        if (!recipient) throw new DomainError("not_found", "The recipient thread was not found.");
      }
      const { expectedRevision: _expectedRevision, ...config } = input;
      const { revision: _revision, silenced: _silenced, ...oldConfig } = current;
      const viewOnly = config.defaultReplyView !== oldConfig.defaultReplyView &&
        isDeepStrictEqual({ ...config, defaultReplyView: oldConfig.defaultReplyView }, oldConfig);
      const increment = viewOnly ? 0 : 1;
      this.#ensure(scope, now);
      prepareCached(this.database,
          `UPDATE principal_notification_settings
        SET config_json = ?, revision = revision + 1,
            dispatch_generation = dispatch_generation + ?, event_start_at = CASE WHEN ? THEN max(event_start_at, ?) ELSE event_start_at END
        WHERE tenant_id = ? AND owner_principal_id = ?`,
        )
        .run(JSON.stringify(config), increment, increment, now, scope.tenantId, scope.principalId);
      return { settings: this.read(scope), dispatchChanged: !viewOnly };
    })();
  }

  setSilenced(
    scope: RequestScope,
    silenced: boolean,
    now: number,
  ): NotificationSettings {
    return this.database.transaction(() => {
      const current = this.read(scope);
      if (current.silenced === silenced) return current;
      this.#ensure(scope, now);
      prepareCached(this.database,
          `UPDATE principal_notification_settings
        SET silenced = ?, dispatch_generation = dispatch_generation + 1,
            event_start_at = max(event_start_at, ?)
        WHERE tenant_id = ? AND owner_principal_id = ?`,
        )
        .run(silenced ? 1 : 0, now, scope.tenantId, scope.principalId);
      return this.read(scope);
    })();
  }

  /** Claim once, including muted/unselected events. No execution outcome is retained. */
  consume(
    scope: RequestScope,
    eventKey: string,
    occurredAt: number,
    channels: Consumption = "all",
  ): NotificationClaim | null {
    return this.database.transaction(() => {
      this.assertScope(scope);
      const row = this.#row(scope);
      // A future configuration establishes a timestamp floor, so no unconfigured backlog is kept.
      if (
        !row ||
        occurredAt < row.eventStartAt ||
        occurredAt <= row.dedupBefore
      )
        return null;
      const hash = notificationSourceId(eventKey);
      const owner = [scope.tenantId, scope.principalId, hash] as const;
      const claimed = prepareCached(this.database, `
        INSERT INTO notification_event_consumption
          (tenant_id, owner_principal_id, event_key, occurred_at, consumed_channels)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT (tenant_id, owner_principal_id, event_key) DO NOTHING
      `).run(...owner, occurredAt, channels);
      if (claimed.changes === 0) {
        if (channels !== "all") return null;
        // Promotion doesn't add a marker or advance its time. Check the original
        // timestamp as well: a later acceptance cannot cross a configuration floor.
        const previous = prepareCached(this.database, `
          UPDATE notification_event_consumption SET consumed_channels = 'all'
          WHERE tenant_id = ? AND owner_principal_id = ? AND event_key = ?
            AND consumed_channels = 'recipient_only' AND occurred_at >= ? AND occurred_at > ?
          RETURNING occurred_at AS occurredAt
        `).get(...owner, row.eventStartAt, row.dedupBefore) as { occurredAt: number } | undefined;
        return previous ? {
          settings: this.#settings(row), generation: row.dispatchGeneration,
          recipientClaimed: false, occurredAt: previous.occurredAt,
        } : null;
      }

      // Keep a bounded set and advance a timestamp floor before discarding old keys.
      // Very late observations below that floor are intentionally suppressed, never replayed.
      const cutoff = prepareCached(this.database,
          `SELECT occurred_at AS cutoff
        FROM notification_event_consumption WHERE tenant_id = ? AND owner_principal_id = ?
        ORDER BY occurred_at DESC LIMIT 1 OFFSET ?`,
        )
        .get(scope.tenantId, scope.principalId, MAX_CONSUMPTION_MARKERS) as
        { cutoff: number } | undefined;
      if (cutoff) {
        prepareCached(this.database,
            `UPDATE principal_notification_settings SET dedup_before = max(dedup_before, ?)
          WHERE tenant_id = ? AND owner_principal_id = ?`,
          )
          .run(cutoff.cutoff, scope.tenantId, scope.principalId);
        prepareCached(this.database,
            `DELETE FROM notification_event_consumption
          WHERE tenant_id = ? AND owner_principal_id = ? AND occurred_at <= ?`,
          )
          .run(scope.tenantId, scope.principalId, cutoff.cutoff);
      }
      return {
        settings: this.#settings(row),
        generation: row.dispatchGeneration,
        recipientClaimed: true,
        occurredAt,
      };
    }).immediate();
  }

  #row(scope: RequestScope): Row | undefined {
    return prepareCached(this.database,
        `SELECT config_json AS configJson, silenced, revision,
      dispatch_generation AS dispatchGeneration, event_start_at AS eventStartAt,
      dedup_before AS dedupBefore FROM principal_notification_settings
      WHERE tenant_id = ? AND owner_principal_id = ?`,
      )
      .get(scope.tenantId, scope.principalId) as Row | undefined;
  }

  #settings(row: Row | undefined): NotificationSettings {
    return notificationSettingsSchema.parse(
      row
        ? {
            ...JSON.parse(row.configJson),
            silenced: row.silenced === 1,
            revision: row.revision,
          }
        : DEFAULT_NOTIFICATION_SETTINGS,
    );
  }

  #ensure(scope: RequestScope, now: number): void {
    const {
      silenced: _silenced,
      revision: _revision,
      ...config
    } = DEFAULT_NOTIFICATION_SETTINGS;
    prepareCached(this.database,
        `INSERT OR IGNORE INTO principal_notification_settings
      (tenant_id, owner_principal_id, config_json, silenced, revision, dispatch_generation, event_start_at)
      VALUES (?, ?, ?, 0, 0, 0, ?)`,
      )
      .run(scope.tenantId, scope.principalId, JSON.stringify(config), now);
  }
}
