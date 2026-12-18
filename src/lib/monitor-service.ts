import type { Client } from "@libsql/client";
import { parseAeProductPage } from "./ae-parser";
import {
  claimLease,
  commitMonitorTransition,
  ensureSchema,
  readMonitorState,
  releaseLease,
  type CheckLogMutation,
} from "./db";
import {
  buildNotificationFailureEmail,
  buildOutageEmail,
  buildRecoveryEmail,
  buildRestockEmail,
  type EmailMessage,
  type EmailSendResult,
  type EmailSender,
} from "./mailer";
import type {
  AeFetchResult,
  AppConfig,
  CronTickResult,
  EmailAddress,
  MonitorState,
  MonitorStatus,
  NotificationState,
} from "./types";

const LEASE_DURATION_MS = 90_000;
const MS_PER_HOUR = 3_600_000;

export interface RunMonitorTickParams {
  db: Client;
  config: AppConfig;
  fetchProduct: (url: string) => Promise<AeFetchResult>;
  sendEmail: EmailSender;
  nowMs?: number;
}

interface FailedRecipient {
  recipientIndex: 1 | 2;
  email: EmailAddress;
  error: string;
}

interface DeliveryRoundOutcome {
  recipient1SentAt: number | null;
  recipient2SentAt: number | null;
  notificationState: NotificationState;
  failedRecipients: readonly FailedRecipient[];
}

async function safeSendEmail(
  sendEmail: EmailSender,
  message: EmailMessage,
): Promise<EmailSendResult> {
  try {
    return await sendEmail(message);
  } catch (err) {
    return {
      kind: "failed",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function sizeKey(size: string): string {
  return size.trim().toLowerCase();
}

function sizesNotIn(
  sizes: readonly string[],
  excluded: readonly string[],
): string[] {
  const excludedKeys = new Set(excluded.map(sizeKey));
  return sizes.filter((size) => !excludedKeys.has(sizeKey(size)));
}

function mergeSizes(
  existing: readonly string[],
  added: readonly string[],
): string[] {
  return [...existing, ...sizesNotIn(added, existing)];
}

function statusAfterDelivery(
  config: AppConfig,
  foundSizes: readonly string[],
): MonitorStatus {
  return sizesNotIn(config.targetSizes, foundSizes).length === 0
    ? "completed"
    : "monitoring";
}

function computeNotificationState(
  recipient1SentAt: number | null,
  recipient2SentAt: number | null,
): NotificationState {
  if (recipient1SentAt !== null && recipient2SentAt !== null) {
    return "sent";
  }
  if (recipient1SentAt !== null || recipient2SentAt !== null) {
    return "partial";
  }
  return "failed";
}

function formatDeliveryDetail(params: {
  sizes: readonly string[];
  notificationState: NotificationState;
  attempt: number;
  maxAttempts: number;
  failedRecipients: readonly FailedRecipient[];
  stillWatching: readonly string[];
}): string {
  const base = `In stock: ${params.sizes.join(", ")}; notifications: ${params.notificationState} (attempt ${params.attempt}/${params.maxAttempts})`;
  const watching =
    params.stillWatching.length > 0
      ? `; still watching: ${params.stillWatching.join(", ")}`
      : "";
  if (params.failedRecipients.length === 0) {
    return `${base}${watching}`;
  }
  const failures = params.failedRecipients
    .map((entry) => `recipient ${entry.recipientIndex}: ${entry.error}`)
    .join("; ");
  return `${base}${watching}; failed: ${failures}`;
}

async function deliverUnsentRestockEmails(params: {
  config: AppConfig;
  sendEmail: EmailSender;
  sizes: readonly string[];
  detectedAtMs: number;
  nowMs: number;
  recipient1SentAt: number | null;
  recipient2SentAt: number | null;
}): Promise<DeliveryRoundOutcome> {
  const [recipient1, recipient2] = params.config.alertEmails;
  let nextR1 = params.recipient1SentAt;
  let nextR2 = params.recipient2SentAt;
  const failedRecipients: FailedRecipient[] = [];

  if (nextR1 === null) {
    const res1 = await safeSendEmail(
      params.sendEmail,
      buildRestockEmail({
        to: recipient1,
        productUrl: params.config.aeProductUrl,
        productId: params.config.aeProductId,
        sizes: params.sizes,
        detectedAtMs: params.detectedAtMs,
      }),
    );
    if (res1.kind === "sent") {
      nextR1 = params.nowMs;
    } else {
      failedRecipients.push({
        recipientIndex: 1,
        email: recipient1,
        error: res1.error,
      });
    }
  }

  if (nextR2 === null) {
    const res2 = await safeSendEmail(
      params.sendEmail,
      buildRestockEmail({
        to: recipient2,
        productUrl: params.config.aeProductUrl,
        productId: params.config.aeProductId,
        sizes: params.sizes,
        detectedAtMs: params.detectedAtMs,
      }),
    );
    if (res2.kind === "sent") {
      nextR2 = params.nowMs;
    } else {
      failedRecipients.push({
        recipientIndex: 2,
        email: recipient2,
        error: res2.error,
      });
    }
  }

  return {
    recipient1SentAt: nextR1,
    recipient2SentAt: nextR2,
    notificationState: computeNotificationState(nextR1, nextR2),
    failedRecipients,
  };
}

function adminNeedsDualWrite(config: AppConfig): boolean {
  const adminLower = config.adminEmail.toLowerCase();
  return (
    adminLower !== config.alertEmails[0].toLowerCase() &&
    adminLower !== config.alertEmails[1].toLowerCase()
  );
}

async function handleFailureOutcome(params: {
  db: Client;
  config: AppConfig;
  state: MonitorState;
  sendEmail: EmailSender;
  nowMs: number;
  outcome: "rate_limited" | "check_failed";
  reason: string;
}): Promise<CronTickResult> {
  const { db, config, state, sendEmail, nowMs, outcome, reason } = params;
  const consecutiveFailures = state.consecutiveFailures + 1;
  const referenceMs = state.lastSuccessAt ?? state.monitoringStartedAt;
  const outageThresholdMs = config.outageAlertHours * MS_PER_HOUR;

  let outageAlertSentAt = state.outageAlertSentAt;
  let detail = reason;

  if (
    outageAlertSentAt === null &&
    nowMs - referenceMs >= outageThresholdMs
  ) {
    const alertResult = await safeSendEmail(
      sendEmail,
      buildOutageEmail({
        to: config.adminEmail,
        productUrl: config.aeProductUrl,
        productId: config.aeProductId,
        outageHours: config.outageAlertHours,
        consecutiveFailures,
        lastSuccessAtMs: state.lastSuccessAt,
        lastError: reason,
        detectedAtMs: nowMs,
      }),
    );
    if (alertResult.kind === "sent") {
      outageAlertSentAt = nowMs;
      detail = `${reason}; outage alert sent`;
    } else {
      detail = `${reason}; outage alert failed: ${alertResult.error}`;
    }
  }

  await commitMonitorTransition(db, {
    state: {
      status: "monitoring",
      monitoringStartedAt: state.monitoringStartedAt,
      restockedAt: state.restockedAt,
      restockedSizes: state.restockedSizes,
      foundSizes: state.foundSizes,
      recipient1SentAt: null,
      recipient2SentAt: null,
      notifyAttempts: 0,
      lastCheckedAt: nowMs,
      lastSuccessAt: state.lastSuccessAt,
      consecutiveFailures,
      outageAlertSentAt,
    },
    logMutation: {
      kind: "append",
      createdAt: nowMs,
      outcome,
      notificationState: "not_needed",
      matchedSizes: [],
      detail,
    },
  });

  return {
    kind: "checked",
    outcome,
    status: "monitoring",
    notificationState: "not_needed",
    matchedSizes: [],
    detail,
  };
}

async function handleMonitoringTick(params: {
  db: Client;
  config: AppConfig;
  state: MonitorState;
  fetchProduct: (url: string) => Promise<AeFetchResult>;
  sendEmail: EmailSender;
  nowMs: number;
}): Promise<CronTickResult> {
  const { db, config, state, fetchProduct, sendEmail, nowMs } = params;
  const fetchResult = await fetchProduct(config.aeProductUrl);

  switch (fetchResult.kind) {
    case "rate_limited":
      return handleFailureOutcome({
        db,
        config,
        state,
        sendEmail,
        nowMs,
        outcome: "rate_limited",
        reason: fetchResult.reason,
      });
    case "error":
      return handleFailureOutcome({
        db,
        config,
        state,
        sendEmail,
        nowMs,
        outcome: "check_failed",
        reason: fetchResult.reason,
      });
    case "html":
      break;
    default: {
      const _exhaustive: never = fetchResult;
      return _exhaustive;
    }
  }

  const parseResult = parseAeProductPage(
    fetchResult.html,
    config.aeProductId,
    config.targetSizes,
  );

  switch (parseResult.kind) {
    case "blocked":
      return handleFailureOutcome({
        db,
        config,
        state,
        sendEmail,
        nowMs,
        outcome: "rate_limited",
        reason: parseResult.reason,
      });
    case "parse_error":
      return handleFailureOutcome({
        db,
        config,
        state,
        sendEmail,
        nowMs,
        outcome: "check_failed",
        reason: parseResult.reason,
      });
    case "ok":
      break;
    default: {
      const _exhaustive: never = parseResult;
      return _exhaustive;
    }
  }

  const newSizes = sizesNotIn(parseResult.inStockSizes, state.foundSizes);

  if (newSizes.length === 0) {
    let recoverySuffix = "";
    if (state.outageAlertSentAt !== null) {
      const recoveryResult = await safeSendEmail(
        sendEmail,
        buildRecoveryEmail({
          to: config.adminEmail,
          productUrl: config.aeProductUrl,
          productId: config.aeProductId,
          recoveredAtMs: nowMs,
        }),
      );
      recoverySuffix =
        recoveryResult.kind === "sent"
          ? "; recovery alert sent"
          : `; recovery alert failed: ${recoveryResult.error}`;
    }

    const foundKeys = new Set(state.foundSizes.map(sizeKey));
    const sizeSummary = parseResult.checkedSizes
      .filter((sku) => !foundKeys.has(sizeKey(sku.sizeName)))
      .map((sku) => `${sku.sizeName} (level ${sku.level})`)
      .join(", ");
    const alreadyFound =
      state.foundSizes.length > 0
        ? `; already found: ${state.foundSizes.join(", ")}`
        : "";
    const detail = `Out of stock: ${sizeSummary}${alreadyFound}${recoverySuffix}`;

    await commitMonitorTransition(db, {
      state: {
        status: "monitoring",
        monitoringStartedAt: state.monitoringStartedAt,
        restockedAt: state.restockedAt,
        restockedSizes: state.restockedSizes,
        foundSizes: state.foundSizes,
        recipient1SentAt: null,
        recipient2SentAt: null,
        notifyAttempts: 0,
        lastCheckedAt: nowMs,
        lastSuccessAt: nowMs,
        consecutiveFailures: 0,
        outageAlertSentAt: null,
      },
      logMutation: {
        kind: "append",
        createdAt: nowMs,
        outcome: "out_of_stock",
        notificationState: "not_needed",
        matchedSizes: [],
        detail,
      },
    });

    return {
      kind: "checked",
      outcome: "out_of_stock",
      status: "monitoring",
      notificationState: "not_needed",
      matchedSizes: [],
      detail,
    };
  }

  const foundSizes = mergeSizes(state.foundSizes, newSizes);
  const stillWatching = sizesNotIn(config.targetSizes, foundSizes);

  const delivery = await deliverUnsentRestockEmails({
    config,
    sendEmail,
    sizes: newSizes,
    detectedAtMs: nowMs,
    nowMs,
    recipient1SentAt: null,
    recipient2SentAt: null,
  });

  if (adminNeedsDualWrite(config)) {
    await safeSendEmail(
      sendEmail,
      buildRestockEmail({
        to: config.adminEmail,
        productUrl: config.aeProductUrl,
        productId: config.aeProductId,
        sizes: newSizes,
        detectedAtMs: nowMs,
      }),
    );
  }

  const notifyAttempts = 1;
  const finalAttempt = notifyAttempts >= config.maxNotifyRetries;
  const nextStatus: MonitorStatus =
    delivery.notificationState === "sent" || finalAttempt
      ? statusAfterDelivery(config, foundSizes)
      : "restocked_retrying";

  if (delivery.failedRecipients.length > 0) {
    await safeSendEmail(
      sendEmail,
      buildNotificationFailureEmail({
        to: config.adminEmail,
        productUrl: config.aeProductUrl,
        productId: config.aeProductId,
        sizes: newSizes,
        failedRecipients: delivery.failedRecipients,
        attempt: notifyAttempts,
        maxAttempts: config.maxNotifyRetries,
        finalAttempt,
      }),
    );
  }

  const detail = formatDeliveryDetail({
    sizes: newSizes,
    notificationState: delivery.notificationState,
    attempt: notifyAttempts,
    maxAttempts: config.maxNotifyRetries,
    failedRecipients: delivery.failedRecipients,
    stillWatching,
  });

  await commitMonitorTransition(db, {
    state: {
      status: nextStatus,
      monitoringStartedAt: state.monitoringStartedAt,
      restockedAt: nowMs,
      restockedSizes: newSizes,
      foundSizes,
      recipient1SentAt: delivery.recipient1SentAt,
      recipient2SentAt: delivery.recipient2SentAt,
      notifyAttempts,
      lastCheckedAt: nowMs,
      lastSuccessAt: nowMs,
      consecutiveFailures: 0,
      outageAlertSentAt: null,
    },
    logMutation: {
      kind: "append",
      createdAt: nowMs,
      outcome: "in_stock",
      notificationState: delivery.notificationState,
      matchedSizes: newSizes,
      detail,
    },
  });

  return {
    kind: "checked",
    outcome: "in_stock",
    status: nextStatus,
    notificationState: delivery.notificationState,
    matchedSizes: newSizes,
    detail,
  };
}

async function handleRetryTick(params: {
  db: Client;
  config: AppConfig;
  state: MonitorState;
  sendEmail: EmailSender;
  nowMs: number;
}): Promise<CronTickResult> {
  const { db, config, state, sendEmail, nowMs } = params;
  const sizes =
    state.restockedSizes.length > 0 ? state.restockedSizes : config.targetSizes;
  const prevNotificationState = computeNotificationState(
    state.recipient1SentAt,
    state.recipient2SentAt,
  );

  const delivery = await deliverUnsentRestockEmails({
    config,
    sendEmail,
    sizes,
    detectedAtMs: state.restockedAt ?? nowMs,
    nowMs,
    recipient1SentAt: state.recipient1SentAt,
    recipient2SentAt: state.recipient2SentAt,
  });

  const notifyAttempts = state.notifyAttempts + 1;
  const finalAttempt = notifyAttempts >= config.maxNotifyRetries;
  const nextStatus: MonitorStatus =
    delivery.notificationState === "sent" || finalAttempt
      ? statusAfterDelivery(config, state.foundSizes)
      : "restocked_retrying";

  if (delivery.failedRecipients.length > 0 && finalAttempt) {
    await safeSendEmail(
      sendEmail,
      buildNotificationFailureEmail({
        to: config.adminEmail,
        productUrl: config.aeProductUrl,
        productId: config.aeProductId,
        sizes,
        failedRecipients: delivery.failedRecipients,
        attempt: notifyAttempts,
        maxAttempts: config.maxNotifyRetries,
        finalAttempt: true,
      }),
    );
  }

  const detail = formatDeliveryDetail({
    sizes,
    notificationState: delivery.notificationState,
    attempt: notifyAttempts,
    maxAttempts: config.maxNotifyRetries,
    failedRecipients: delivery.failedRecipients,
    stillWatching: sizesNotIn(config.targetSizes, state.foundSizes),
  });

  const deliveryImproved = delivery.notificationState !== prevNotificationState;
  const logMutation: CheckLogMutation | null =
    deliveryImproved || nextStatus !== "restocked_retrying"
      ? {
          kind: "update_latest_in_stock",
          notificationState: delivery.notificationState,
          detail,
        }
      : null;

  await commitMonitorTransition(db, {
    state: {
      status: nextStatus,
      monitoringStartedAt: state.monitoringStartedAt,
      restockedAt: state.restockedAt,
      restockedSizes: state.restockedSizes,
      foundSizes: state.foundSizes,
      recipient1SentAt: delivery.recipient1SentAt,
      recipient2SentAt: delivery.recipient2SentAt,
      notifyAttempts,
      lastCheckedAt: state.lastCheckedAt,
      lastSuccessAt: state.lastSuccessAt,
      consecutiveFailures: state.consecutiveFailures,
      outageAlertSentAt: state.outageAlertSentAt,
    },
    logMutation,
  });

  return {
    kind: "retried_notifications",
    status: nextStatus,
    notificationState: delivery.notificationState,
    detail,
  };
}

/**
 * Executes a single lease-protected monitor tick (AE check or pending notification retry).
 */
export async function runMonitorTick(
  params: RunMonitorTickParams,
): Promise<CronTickResult> {
  const nowMs = params.nowMs ?? Date.now();
  await ensureSchema(params.db, nowMs);

  const claimed = await claimLease(params.db, nowMs, LEASE_DURATION_MS);
  if (!claimed) {
    return { kind: "skipped", reason: "leased" };
  }

  const expectedLeaseUntil = nowMs + LEASE_DURATION_MS;
  try {
    const state = await readMonitorState(params.db);
    switch (state.status) {
      case "completed":
        return { kind: "skipped", reason: "completed" };
      case "monitoring":
        return await handleMonitoringTick({
          db: params.db,
          config: params.config,
          state,
          fetchProduct: params.fetchProduct,
          sendEmail: params.sendEmail,
          nowMs,
        });
      case "restocked_retrying":
        return await handleRetryTick({
          db: params.db,
          config: params.config,
          state,
          sendEmail: params.sendEmail,
          nowMs,
        });
      default: {
        const _exhaustive: never = state.status;
        return _exhaustive;
      }
    }
  } finally {
    await releaseLease(params.db, expectedLeaseUntil);
  }
}
