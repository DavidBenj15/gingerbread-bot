export type EmailAddress = string & { readonly __brand: "EmailAddress" };

export type MonitorStatus = "monitoring" | "restocked_retrying" | "completed";

export type CheckOutcome =
  | "out_of_stock"
  | "in_stock"
  | "check_failed"
  | "rate_limited";

export type LogColor = "green" | "gray" | "amber";

export type NotificationState =
  | "not_needed"
  | "sent"
  | "partial"
  | "failed";

export interface MonitorState {
  status: MonitorStatus;
  monitoringStartedAt: number;
  restockedAt: number | null;
  restockedSizes: readonly string[];
  foundSizes: readonly string[];
  recipient1SentAt: number | null;
  recipient2SentAt: number | null;
  notifyAttempts: number;
  lastCheckedAt: number | null;
  lastSuccessAt: number | null;
  consecutiveFailures: number;
  outageAlertSentAt: number | null;
  leaseUntil: number | null;
}

export interface CheckLogEntry {
  id: number;
  createdAt: number;
  outcome: CheckOutcome;
  notificationState: NotificationState;
  matchedSizes: readonly string[];
  detail: string;
}

export interface CheckLogView extends CheckLogEntry {
  color: LogColor;
}

export interface StatusResponse {
  serverNow: number;
  status: MonitorStatus;
  available: boolean;
  intervalSeconds: number;
  targetSizes: readonly string[];
  lastCheckedAt: number | null;
  nextCheckAt: number | null;
  restockedAt: number | null;
  restockedSizes: readonly string[];
  consecutiveFailures: number;
  latestCheck: CheckLogView | null;
}

export interface ChecksPageResponse {
  items: readonly CheckLogView[];
  nextCursor: number | null;
  hasMore: boolean;
}

export interface CheckedSku {
  skuId: string;
  sizeName: string;
  level: number;
  available: boolean;
}

export type AeParseResult =
  | {
      kind: "ok";
      inStockSizes: readonly string[];
      checkedSizes: readonly CheckedSku[];
      hasInventory: boolean;
    }
  | {
      kind: "blocked";
      reason: string;
    }
  | {
      kind: "parse_error";
      reason: string;
    };

export type AeFetchResult =
  | {
      kind: "html";
      status: number;
      html: string;
    }
  | {
      kind: "rate_limited";
      status: number;
      reason: string;
    }
  | {
      kind: "error";
      status?: number;
      reason: string;
    };

export type CronTickResult =
  | {
      kind: "skipped";
      reason: "completed" | "leased";
    }
  | {
      kind: "checked";
      outcome: CheckOutcome;
      status: MonitorStatus;
      notificationState: NotificationState;
      matchedSizes: readonly string[];
      detail: string;
    }
  | {
      kind: "retried_notifications";
      status: MonitorStatus;
      notificationState: NotificationState;
      detail: string;
    };

export interface AppConfig {
  aeProductUrl: string;
  aeProductId: string;
  targetSizes: readonly [string, ...string[]];
  checkIntervalSeconds: number;
  alertEmails: readonly [EmailAddress, EmailAddress];
  adminEmail: EmailAddress;
  outageAlertHours: number;
  maxNotifyRetries: number;
  cronSecret: string;
  adminSecret: string;
  tursoDatabaseUrl: string;
  tursoAuthToken?: string;
  gmailUser: string;
  gmailAppPassword: string;
}

export function outcomeToColor(outcome: CheckOutcome): LogColor {
  switch (outcome) {
    case "in_stock":
      return "green";
    case "out_of_stock":
      return "gray";
    case "check_failed":
    case "rate_limited":
      return "amber";
    default: {
      const _exhaustive: never = outcome;
      return _exhaustive;
    }
  }
}

export function toCheckLogView(entry: CheckLogEntry): CheckLogView {
  return {
    ...entry,
    color: outcomeToColor(entry.outcome),
  };
}
