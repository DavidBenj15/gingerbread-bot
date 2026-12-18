import { createClient, type Client, type InStatement, type Row } from "@libsql/client";
import { z } from "zod";
import {
  toCheckLogView,
  type CheckLogEntry,
  type CheckOutcome,
  type ChecksPageResponse,
  type MonitorState,
  type NotificationState,
  type StatusResponse,
} from "./types";

const DEFAULT_LEASE_DURATION_MS = 90_000;

const monitorStatusSchema = z.enum([
  "monitoring",
  "restocked_retrying",
  "completed",
]);

const checkOutcomeSchema = z.enum([
  "out_of_stock",
  "in_stock",
  "check_failed",
  "rate_limited",
]);

const notificationStateSchema = z.enum([
  "not_needed",
  "sent",
  "partial",
  "failed",
]);

const stringArraySchema = z.array(z.string());

const monitorStateRowSchema = z.object({
  status: monitorStatusSchema,
  monitoring_started_at: z.number(),
  restocked_at: z.number().nullable(),
  restocked_sizes_json: z.string(),
  found_sizes_json: z.string(),
  recipient_1_sent_at: z.number().nullable(),
  recipient_2_sent_at: z.number().nullable(),
  notify_attempts: z.number(),
  last_checked_at: z.number().nullable(),
  last_success_at: z.number().nullable(),
  consecutive_failures: z.number(),
  outage_alert_sent_at: z.number().nullable(),
  lease_until: z.number().nullable(),
});

const checkLogRowSchema = z.object({
  id: z.number(),
  created_at: z.number(),
  outcome: checkOutcomeSchema,
  notification_state: notificationStateSchema,
  matched_sizes_json: z.string(),
  detail: z.string(),
});

export type CheckLogMutation =
  | {
      kind: "append";
      createdAt: number;
      outcome: CheckOutcome;
      notificationState: NotificationState;
      matchedSizes: readonly string[];
      detail: string;
    }
  | {
      kind: "update_latest_in_stock";
      notificationState: NotificationState;
      detail: string;
    };

export interface MonitorTransitionInput {
  state: Omit<MonitorState, "leaseUntil">;
  logMutation: CheckLogMutation | null;
}

const cachedClients = new Map<string, Client>();

function parseStringArrayJson(raw: string): string[] {
  const decoded: unknown = JSON.parse(raw);
  return stringArraySchema.parse(decoded);
}

function parseMonitorStateRow(row: Row): MonitorState {
  const parsed = monitorStateRowSchema.parse(row);
  return {
    status: parsed.status,
    monitoringStartedAt: parsed.monitoring_started_at,
    restockedAt: parsed.restocked_at,
    restockedSizes: parseStringArrayJson(parsed.restocked_sizes_json),
    foundSizes: parseStringArrayJson(parsed.found_sizes_json),
    recipient1SentAt: parsed.recipient_1_sent_at,
    recipient2SentAt: parsed.recipient_2_sent_at,
    notifyAttempts: parsed.notify_attempts,
    lastCheckedAt: parsed.last_checked_at,
    lastSuccessAt: parsed.last_success_at,
    consecutiveFailures: parsed.consecutive_failures,
    outageAlertSentAt: parsed.outage_alert_sent_at,
    leaseUntil: parsed.lease_until,
  };
}

function parseCheckLogRow(row: Row): CheckLogEntry {
  const parsed = checkLogRowSchema.parse(row);
  return {
    id: parsed.id,
    createdAt: parsed.created_at,
    outcome: parsed.outcome,
    notificationState: parsed.notification_state,
    matchedSizes: parseStringArrayJson(parsed.matched_sizes_json),
    detail: parsed.detail,
  };
}

/**
 * Creates a fresh libSQL database client without caching.
 */
export function createDbClient(url: string, authToken?: string): Client {
  return createClient(authToken ? { url, authToken } : { url });
}

/**
 * Returns a cached libSQL client keyed by database URL and auth token.
 */
export function getDbClient(url: string, authToken?: string): Client {
  const cacheKey = `${url}\0${authToken ?? ""}`;
  const existing = cachedClients.get(cacheKey);
  if (existing && !existing.closed) {
    return existing;
  }
  const client = createDbClient(url, authToken);
  cachedClients.set(cacheKey, client);
  return client;
}

/**
 * Initializes monitor_state, check_logs, and indexes idempotently.
 */
export async function ensureSchema(
  client: Client,
  nowMs: number = Date.now(),
): Promise<void> {
  await client.batch(
    [
      `CREATE TABLE IF NOT EXISTS monitor_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        status TEXT NOT NULL CHECK (status IN ('monitoring', 'restocked_retrying', 'completed')),
        monitoring_started_at INTEGER NOT NULL,
        restocked_at INTEGER,
        restocked_sizes_json TEXT NOT NULL DEFAULT '[]',
        found_sizes_json TEXT NOT NULL DEFAULT '[]',
        recipient_1_sent_at INTEGER,
        recipient_2_sent_at INTEGER,
        notify_attempts INTEGER NOT NULL DEFAULT 0,
        last_checked_at INTEGER,
        last_success_at INTEGER,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        outage_alert_sent_at INTEGER,
        lease_until INTEGER
      )`,
      `CREATE TABLE IF NOT EXISTS check_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at INTEGER NOT NULL,
        outcome TEXT NOT NULL CHECK (outcome IN ('out_of_stock', 'in_stock', 'check_failed', 'rate_limited')),
        notification_state TEXT NOT NULL CHECK (notification_state IN ('not_needed', 'sent', 'partial', 'failed')),
        matched_sizes_json TEXT NOT NULL DEFAULT '[]',
        detail TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_check_logs_id_desc ON check_logs (id DESC)`,
      {
        sql: `INSERT OR IGNORE INTO monitor_state (
          id,
          status,
          monitoring_started_at,
          restocked_sizes_json,
          notify_attempts,
          consecutive_failures
        ) VALUES (1, 'monitoring', ?, '[]', 0, 0)`,
        args: [nowMs],
      },
    ],
    "write",
  );
  await addFoundSizesColumn(client);
}

async function addFoundSizesColumn(client: Client): Promise<void> {
  const columns = await client.execute("PRAGMA table_info(monitor_state)");
  if (columns.rows.some((row) => row.name === "found_sizes_json")) {
    return;
  }
  try {
    await client.batch(
      [
        `ALTER TABLE monitor_state ADD COLUMN found_sizes_json TEXT NOT NULL DEFAULT '[]'`,
        `UPDATE monitor_state SET found_sizes_json = restocked_sizes_json WHERE status <> 'monitoring'`,
      ],
      "write",
    );
  } catch (error) {
    if (!(error instanceof Error && /duplicate column/i.test(error.message))) {
      throw error;
    }
  }
}

/**
 * Attempts to atomically claim the singleton monitor lease until nowMs + leaseDurationMs.
 */
export async function claimLease(
  client: Client,
  nowMs: number,
  leaseDurationMs: number = DEFAULT_LEASE_DURATION_MS,
): Promise<boolean> {
  const result = await client.execute({
    sql: `UPDATE monitor_state
          SET lease_until = ?
          WHERE id = 1 AND (lease_until IS NULL OR lease_until <= ?)`,
    args: [nowMs + leaseDurationMs, nowMs],
  });
  return result.rowsAffected === 1;
}

/**
 * Releases the singleton monitor lease, optionally matching the expected lease expiration.
 */
export async function releaseLease(
  client: Client,
  expectedLeaseUntil?: number,
): Promise<void> {
  if (expectedLeaseUntil !== undefined) {
    await client.execute({
      sql: `UPDATE monitor_state
            SET lease_until = NULL
            WHERE id = 1 AND lease_until = ?`,
      args: [expectedLeaseUntil],
    });
    return;
  }

  await client.execute(
    `UPDATE monitor_state SET lease_until = NULL WHERE id = 1`,
  );
}

/**
 * Reads and validates the singleton monitor_state row.
 */
export async function readMonitorState(client: Client): Promise<MonitorState> {
  const result = await client.execute(
    `SELECT
      status,
      monitoring_started_at,
      restocked_at,
      restocked_sizes_json,
      found_sizes_json,
      recipient_1_sent_at,
      recipient_2_sent_at,
      notify_attempts,
      last_checked_at,
      last_success_at,
      consecutive_failures,
      outage_alert_sent_at,
      lease_until
    FROM monitor_state
    WHERE id = 1`,
  );
  const row = result.rows[0];
  if (!row) {
    throw new Error("monitor_state row not found; call ensureSchema first");
  }
  return parseMonitorStateRow(row);
}

/**
 * Atomically updates monitor_state and applies the associated check_logs mutation.
 */
export async function commitMonitorTransition(
  client: Client,
  transition: MonitorTransitionInput,
): Promise<void> {
  const { state, logMutation } = transition;
  const updateStateStmt: InStatement = {
    sql: `UPDATE monitor_state SET
      status = ?,
      monitoring_started_at = ?,
      restocked_at = ?,
      restocked_sizes_json = ?,
      found_sizes_json = ?,
      recipient_1_sent_at = ?,
      recipient_2_sent_at = ?,
      notify_attempts = ?,
      last_checked_at = ?,
      last_success_at = ?,
      consecutive_failures = ?,
      outage_alert_sent_at = ?
    WHERE id = 1`,
    args: [
      state.status,
      state.monitoringStartedAt,
      state.restockedAt,
      JSON.stringify(state.restockedSizes),
      JSON.stringify(state.foundSizes),
      state.recipient1SentAt,
      state.recipient2SentAt,
      state.notifyAttempts,
      state.lastCheckedAt,
      state.lastSuccessAt,
      state.consecutiveFailures,
      state.outageAlertSentAt,
    ],
  };

  if (logMutation === null) {
    await client.batch([updateStateStmt], "write");
    return;
  }

  let logStmt: InStatement;
  switch (logMutation.kind) {
    case "append":
      logStmt = {
        sql: `INSERT INTO check_logs (
          created_at,
          outcome,
          notification_state,
          matched_sizes_json,
          detail
        ) VALUES (?, ?, ?, ?, ?)`,
        args: [
          logMutation.createdAt,
          logMutation.outcome,
          logMutation.notificationState,
          JSON.stringify(logMutation.matchedSizes),
          logMutation.detail,
        ],
      };
      break;
    case "update_latest_in_stock":
      logStmt = {
        sql: `UPDATE check_logs
              SET notification_state = ?, detail = ?
              WHERE id = (
                SELECT id FROM check_logs
                WHERE outcome = 'in_stock'
                ORDER BY id DESC
                LIMIT 1
              )`,
        args: [logMutation.notificationState, logMutation.detail],
      };
      break;
    default: {
      const _exhaustive: never = logMutation;
      return _exhaustive;
    }
  }

  await client.batch([updateStateStmt, logStmt], "write");
}

/**
 * Resets the singleton monitor_state back to active monitoring.
 */
export async function resetMonitorState(
  client: Client,
  nowMs: number = Date.now(),
): Promise<void> {
  await client.batch(
    [
      {
        sql: `INSERT INTO monitor_state (
          id,
          status,
          monitoring_started_at,
          restocked_at,
          restocked_sizes_json,
          recipient_1_sent_at,
          recipient_2_sent_at,
          notify_attempts,
          last_checked_at,
          last_success_at,
          consecutive_failures,
          outage_alert_sent_at,
          lease_until
        ) VALUES (1, 'monitoring', ?, NULL, '[]', NULL, NULL, 0, NULL, NULL, 0, NULL, NULL)
        ON CONFLICT(id) DO UPDATE SET
          status = 'monitoring',
          monitoring_started_at = excluded.monitoring_started_at,
          restocked_at = NULL,
          restocked_sizes_json = '[]',
          found_sizes_json = '[]',
          recipient_1_sent_at = NULL,
          recipient_2_sent_at = NULL,
          notify_attempts = 0,
          last_checked_at = NULL,
          last_success_at = NULL,
          consecutive_failures = 0,
          outage_alert_sent_at = NULL,
          lease_until = NULL`,
        args: [nowMs],
      },
      `DELETE FROM check_logs`,
    ],
    "write",
  );
}

/**
 * Reads a consistent dashboard status snapshot from monitor_state and the latest check log.
 */
export async function getStatusSnapshot(
  client: Client,
  options: {
    targetSizes: readonly string[];
    checkIntervalSeconds: number;
  },
  nowMs: number = Date.now(),
): Promise<StatusResponse> {
  const [stateResult, latestLogResult] = await client.batch(
    [
      `SELECT
        status,
        monitoring_started_at,
        restocked_at,
        restocked_sizes_json,
        found_sizes_json,
        recipient_1_sent_at,
        recipient_2_sent_at,
        notify_attempts,
        last_checked_at,
        last_success_at,
        consecutive_failures,
        outage_alert_sent_at,
        lease_until
      FROM monitor_state
      WHERE id = 1`,
      `SELECT
        id,
        created_at,
        outcome,
        notification_state,
        matched_sizes_json,
        detail
      FROM check_logs
      ORDER BY id DESC
      LIMIT 1`,
    ],
    "read",
  );

  const stateRow = stateResult?.rows[0];
  if (!stateRow) {
    throw new Error("monitor_state row not found; call ensureSchema first");
  }
  const state = parseMonitorStateRow(stateRow);
  const latestRow = latestLogResult?.rows[0];
  const latestCheck = latestRow ? toCheckLogView(parseCheckLogRow(latestRow)) : null;

  const available =
    state.foundSizes.length > 0 || state.status !== "monitoring";
  const nextCheckAt =
    state.status === "monitoring" && state.lastCheckedAt !== null
      ? state.lastCheckedAt + options.checkIntervalSeconds * 1000
      : null;

  return {
    serverNow: nowMs,
    status: state.status,
    available,
    intervalSeconds: options.checkIntervalSeconds,
    targetSizes: options.targetSizes,
    lastCheckedAt: state.lastCheckedAt,
    nextCheckAt,
    restockedAt: state.restockedAt,
    restockedSizes:
      state.foundSizes.length > 0 ? state.foundSizes : state.restockedSizes,
    consecutiveFailures: state.consecutiveFailures,
    latestCheck,
  };
}

/**
 * Fetches a descending keyset-paginated slice of check_logs rows.
 */
export async function getCheckLogsPage(
  client: Client,
  cursor: number | null,
  limit: number,
): Promise<ChecksPageResponse> {
  const normalizedLimit = Math.max(1, Math.min(100, Math.floor(limit)));
  const fetchLimit = normalizedLimit + 1;

  const result =
    cursor === null
      ? await client.execute({
          sql: `SELECT id, created_at, outcome, notification_state, matched_sizes_json, detail
                FROM check_logs
                ORDER BY id DESC
                LIMIT ?`,
          args: [fetchLimit],
        })
      : await client.execute({
          sql: `SELECT id, created_at, outcome, notification_state, matched_sizes_json, detail
                FROM check_logs
                WHERE id < ?
                ORDER BY id DESC
                LIMIT ?`,
          args: [cursor, fetchLimit],
        });

  const hasMore = result.rows.length > normalizedLimit;
  const pageRows = hasMore
    ? result.rows.slice(0, normalizedLimit)
    : result.rows;
  const items = pageRows.map((row) => toCheckLogView(parseCheckLogRow(row)));
  const lastItem = items.at(-1);
  const nextCursor = hasMore && lastItem ? lastItem.id : null;

  return {
    items,
    nextCursor,
    hasMore,
  };
}
