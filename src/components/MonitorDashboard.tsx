"use client";

import { type ReactNode, type UIEvent, useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import {
  computeClockOffsetMs,
  computeRemainingSeconds,
  formatCountdown,
} from "@/lib/countdown";
import type {
  CheckLogView,
  CheckOutcome,
  ChecksPageResponse,
  LogColor,
  MonitorStatus,
  NotificationState,
  StatusResponse,
} from "@/lib/types";

const PRODUCT_URL =
  "https://www.ae.com/us/en/p/aerie/pajamas/aerie-real-soft-piping-pj-pant/0496_1770_201";
const PRODUCT_ID = "0496_1770_201";
const CHECKS_PAGE_LIMIT = 25;
const OVERDUE_POLL_MS = 3_000;
const OVERDUE_DELAYED_POLL_MS = 15_000;
const OVERDUE_FAST_WINDOW_MS = 60_000;
const WAITING_FIRST_POLL_MS = 5_000;
const BACKGROUND_POLL_MS = 30_000;
const RETRYING_POLL_MS = 15_000;
const COUNTDOWN_TICK_MS = 250;
const SCROLL_LOAD_THRESHOLD_PX = 80;

const monitorStatusSchema = z.enum([
  "monitoring",
  "restocked_retrying",
  "completed",
]) satisfies z.ZodType<MonitorStatus>;

const checkOutcomeSchema = z.enum([
  "out_of_stock",
  "in_stock",
  "check_failed",
  "rate_limited",
]) satisfies z.ZodType<CheckOutcome>;

const notificationStateSchema = z.enum([
  "not_needed",
  "sent",
  "partial",
  "failed",
]) satisfies z.ZodType<NotificationState>;

const logColorSchema = z.enum([
  "green",
  "gray",
  "amber",
]) satisfies z.ZodType<LogColor>;

const checkLogViewSchema: z.ZodType<CheckLogView> = z.object({
  id: z.number(),
  createdAt: z.number(),
  outcome: checkOutcomeSchema,
  notificationState: notificationStateSchema,
  matchedSizes: z.array(z.string()).readonly(),
  detail: z.string(),
  color: logColorSchema,
});

const statusResponseSchema: z.ZodType<StatusResponse> = z.object({
  serverNow: z.number(),
  status: monitorStatusSchema,
  available: z.boolean(),
  intervalSeconds: z.number(),
  targetSizes: z.array(z.string()).readonly(),
  lastCheckedAt: z.number().nullable(),
  nextCheckAt: z.number().nullable(),
  restockedAt: z.number().nullable(),
  restockedSizes: z.array(z.string()).readonly(),
  consecutiveFailures: z.number(),
  latestCheck: checkLogViewSchema.nullable(),
});

const checksPageResponseSchema: z.ZodType<ChecksPageResponse> = z.object({
  items: z.array(checkLogViewSchema).readonly(),
  nextCursor: z.number().nullable(),
  hasMore: z.boolean(),
});

const apiErrorSchema = z.object({
  error: z.string(),
});

type MonitorLoadState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | {
      kind: "ready";
      status: StatusResponse;
      clockOffsetMs: number;
      remainingSeconds: number | null;
      refreshError: string | null;
    };

type LoadMoreState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "error"; message: string };

type CheckLogPanelState =
  | { kind: "collapsed" }
  | { kind: "expanded_loading" }
  | { kind: "expanded_error"; message: string }
  | {
      kind: "expanded";
      items: readonly CheckLogView[];
      nextCursor: number | null;
      hasMore: boolean;
      loadMoreState: LoadMoreState;
    };

type PollMode =
  | "none"
  | "overdue"
  | "overdue_delayed"
  | "waiting_first"
  | "background"
  | "retrying";

const POLL_INTERVAL_BY_MODE: Record<Exclude<PollMode, "none">, number> = {
  overdue: OVERDUE_POLL_MS,
  overdue_delayed: OVERDUE_DELAYED_POLL_MS,
  waiting_first: WAITING_FIRST_POLL_MS,
  background: BACKGROUND_POLL_MS,
  retrying: RETRYING_POLL_MS,
};

const LOG_ROW_STYLES: Record<
  LogColor,
  { container: string; dot: string; badge: string }
> = {
  green: {
    container: "border-emerald-200 bg-emerald-50/70 text-emerald-950",
    dot: "bg-emerald-600",
    badge: "bg-emerald-100 text-emerald-900",
  },
  gray: {
    container: "border-stone-200 bg-stone-50/80 text-stone-900",
    dot: "bg-stone-400",
    badge: "bg-stone-200/80 text-stone-800",
  },
  amber: {
    container: "border-amber-200 bg-amber-50/80 text-amber-950",
    dot: "bg-amber-500",
    badge: "bg-amber-100 text-amber-900",
  },
};

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return "Unexpected network error";
}

async function readErrorMessage(response: Response): Promise<string> {
  try {
    const raw: unknown = await response.json();
    const parsed = apiErrorSchema.safeParse(raw);
    if (parsed.success && parsed.data.error.trim().length > 0) {
      return parsed.data.error;
    }
  } catch {
  }
  return `Request failed (${response.status})`;
}

async function fetchStatusWithTiming(signal: AbortSignal): Promise<{
  status: StatusResponse;
  clientRequestStartMs: number;
  clientResponseEndMs: number;
}> {
  const clientRequestStartMs = Date.now();
  const response = await fetch("/api/status", {
    cache: "no-store",
    signal,
  });
  const clientResponseEndMs = Date.now();
  if (!response.ok) {
    throw new Error(await readErrorMessage(response));
  }
  const raw: unknown = await response.json();
  const status = statusResponseSchema.parse(raw);
  return {
    status,
    clientRequestStartMs,
    clientResponseEndMs,
  };
}

async function fetchChecksPage({
  cursor,
  limit,
  signal,
}: {
  cursor: number | null;
  limit: number;
  signal: AbortSignal;
}): Promise<ChecksPageResponse> {
  const params = new URLSearchParams({ limit: String(limit) });
  if (cursor !== null) {
    params.set("cursor", String(cursor));
  }
  const response = await fetch(`/api/checks?${params.toString()}`, {
    cache: "no-store",
    signal,
  });
  if (!response.ok) {
    throw new Error(await readErrorMessage(response));
  }
  const raw: unknown = await response.json();
  return checksPageResponseSchema.parse(raw);
}

function mergeUniqueChecks({
  existing,
  incoming,
  mode,
}: {
  existing: readonly CheckLogView[];
  incoming: readonly CheckLogView[];
  mode: "prepend" | "append";
}): readonly CheckLogView[] {
  if (incoming.length === 0) {
    return existing;
  }
  const incomingById = new Map(incoming.map((item) => [item.id, item]));
  const refreshedExisting = existing.map(
    (item) => incomingById.get(item.id) ?? item,
  );
  const existingIds = new Set(existing.map((item) => item.id));
  const unseen = incoming.filter((item) => !existingIds.has(item.id));
  if (unseen.length === 0) {
    return refreshedExisting;
  }
  return mode === "prepend"
    ? [...unseen, ...refreshedExisting]
    : [...refreshedExisting, ...unseen];
}

function formatLocalTimestamp(timestampMs: number): string {
  if (!Number.isFinite(timestampMs)) {
    return "Unknown time";
  }
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  }).format(new Date(timestampMs));
}

function formatNotificationLabel(state: NotificationState): string {
  switch (state) {
    case "sent":
      return "Email sent";
    case "partial":
      return "Partial send";
    case "failed":
      return "Email failed";
    case "not_needed":
      return "Notification pending";
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

function formatCheckRowSummary(entry: CheckLogView): string {
  switch (entry.outcome) {
    case "in_stock":
      return `In stock · ${formatNotificationLabel(entry.notificationState)}`;
    case "out_of_stock":
      return "Out of stock";
    case "check_failed":
      return "Check failed";
    case "rate_limited":
      return "Rate limited";
    default: {
      const _exhaustive: never = entry.outcome;
      return _exhaustive;
    }
  }
}

function derivePollMode(state: MonitorLoadState): PollMode {
  if (state.kind !== "ready") {
    return "none";
  }
  switch (state.status.status) {
    case "completed":
      return "none";
    case "restocked_retrying":
      return "retrying";
    case "monitoring":
      if (state.status.nextCheckAt === null || state.remainingSeconds === null) {
        return "waiting_first";
      }
      if (state.remainingSeconds > 0) {
        return "background";
      }
      return Date.now() + state.clockOffsetMs - state.status.nextCheckAt <
        OVERDUE_FAST_WINDOW_MS
        ? "overdue"
        : "overdue_delayed";
    default: {
      const _exhaustive: never = state.status.status;
      return _exhaustive;
    }
  }
}

function computeStatusRemainingSeconds({
  prev,
  nextStatus,
  clockOffsetMs,
  nowMs,
}: {
  prev: MonitorLoadState;
  nextStatus: StatusResponse;
  clockOffsetMs: number;
  nowMs: number;
}): number | null {
  if (nextStatus.status !== "monitoring" || nextStatus.nextCheckAt === null) {
    return null;
  }
  const previousRemainingSeconds =
    prev.kind === "ready" ? prev.remainingSeconds : null;
  const sameCycle =
    prev.kind === "ready" &&
    prev.status.lastCheckedAt === nextStatus.lastCheckedAt &&
    prev.status.nextCheckAt === nextStatus.nextCheckAt;

  return computeRemainingSeconds({
    nextCheckAt: nextStatus.nextCheckAt,
    nowMs,
    clockOffsetMs,
    previousRemainingSeconds,
    sameCycle,
  });
}

function formatChecksIndicator({
  panel,
  latestCheck,
}: {
  panel: CheckLogPanelState;
  latestCheck: CheckLogView | null;
}): string {
  switch (panel.kind) {
    case "collapsed":
      return latestCheck !== null
        ? "Showing most recent check"
        : "No checks recorded yet";
    case "expanded_loading":
      return "Loading check history...";
    case "expanded_error":
      return "Could not load check history";
    case "expanded": {
      const count = panel.items.length;
      if (count === 0) {
        return "No checks recorded yet";
      }
      const noun = count === 1 ? "check" : "checks";
      return panel.hasMore
        ? `Showing ${count} loaded ${noun}`
        : `Showing all ${count} ${noun}`;
    }
    default: {
      const _exhaustive: never = panel;
      return _exhaustive;
    }
  }
}

function StatusCard({
  status,
  refreshError,
}: {
  status: StatusResponse;
  refreshError: string | null;
}) {
  const headline = status.available
    ? "Gingerbread pants are: AVAILABLE"
    : "Gingerbread pants are: UNAVAILABLE";

  const cardSurface = status.available
    ? "border-emerald-300 bg-emerald-50/70"
    : "border-stone-200 bg-white";

  const statusPill = status.available
    ? "bg-emerald-600 text-white"
    : "bg-stone-200 text-stone-800";

  return (
    <section
      aria-label="Restock status"
      className={`rounded-2xl border p-6 shadow-sm transition-colors ${cardSurface}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium tracking-wide text-stone-500 uppercase">
          Aerie Restock Monitor · {PRODUCT_ID}
        </span>
        <span
          className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold ${statusPill}`}
        >
          {status.available ? "In stock" : "Unavailable"}
        </span>
      </div>

      <h1 className="mt-3 text-2xl font-bold tracking-tight text-stone-950 sm:text-3xl">
        {headline}
      </h1>

      <div className="mt-4 flex flex-col gap-3 text-sm text-stone-700">
        <div>
          <span className="font-medium text-stone-500">Product: </span>
          <a
            href={PRODUCT_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-stone-900 underline decoration-stone-400 underline-offset-4 hover:decoration-stone-900"
          >
            Aerie Real Soft Piping PJ Pant (Twine)
          </a>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-stone-500">Watching sizes:</span>
          {status.targetSizes.length > 0 ? (
            status.targetSizes.map((size) => (
              <span
                key={size}
                className="rounded-md border border-stone-200 bg-white/80 px-2 py-0.5 font-mono text-xs font-medium text-stone-800"
              >
                {size}
              </span>
            ))
          ) : (
            <span className="text-stone-500">None configured</span>
          )}
        </div>

        {status.available ? (
          <div className="mt-1 rounded-xl border border-emerald-200 bg-white/80 p-3.5 text-emerald-950">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-emerald-800">
                Restocked sizes:
              </span>
              {status.restockedSizes.length > 0 ? (
                status.restockedSizes.map((size) => (
                  <span
                    key={size}
                    className="rounded-md bg-emerald-100 px-2 py-0.5 font-mono text-xs font-semibold text-emerald-900"
                  >
                    {size}
                  </span>
                ))
              ) : (
                <span className="text-sm font-medium">Target size in stock</span>
              )}
            </div>
            <p className="mt-1.5 text-xs text-emerald-800">
              Restocked at{" "}
              {status.restockedAt !== null
                ? formatLocalTimestamp(status.restockedAt)
                : "Just detected"}
            </p>
          </div>
        ) : null}

        {refreshError !== null ? (
          <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
            Status refresh failed ({refreshError}). Showing last known state.
          </p>
        ) : null}
      </div>
    </section>
  );
}

function CheckLogRow({
  entry,
  label,
}: {
  entry: CheckLogView;
  label?: string;
}) {
  const styles = LOG_ROW_STYLES[entry.color];
  const summary = formatCheckRowSummary(entry);

  return (
    <div
      className={`flex flex-col gap-1.5 rounded-xl border px-3.5 py-3 text-sm ${styles.container}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span
            aria-hidden="true"
            className={`h-2.5 w-2.5 shrink-0 rounded-full ${styles.dot}`}
          />
          {label ? (
            <span className="text-xs font-medium text-stone-500">{label}</span>
          ) : null}
          <span className="font-semibold">{summary}</span>
        </div>
        <time
          dateTime={new Date(entry.createdAt).toISOString()}
          className="font-mono text-xs text-stone-600 tabular-nums"
        >
          {formatLocalTimestamp(entry.createdAt)}
        </time>
      </div>

      {entry.matchedSizes.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 pl-4">
          <span className="text-xs font-medium opacity-75">In-stock sizes:</span>
          {entry.matchedSizes.map((size) => (
            <span
              key={size}
              className={`rounded px-1.5 py-0.5 font-mono text-xs font-medium ${styles.badge}`}
            >
              {size}
            </span>
          ))}
        </div>
      ) : null}

      {entry.detail.trim().length > 0 ? (
        <p className="pl-4 text-xs opacity-80">{entry.detail}</p>
      ) : null}
    </div>
  );
}

function CountdownBar({
  status,
  remainingSeconds,
}: {
  status: StatusResponse;
  remainingSeconds: number | null;
}) {
  let content: ReactNode;

  if (status.status !== "monitoring") {
    content =
      status.restockedAt !== null
        ? `Monitoring stopped after restock at ${formatLocalTimestamp(status.restockedAt)}`
        : "Monitoring stopped after restock";
  } else if (status.nextCheckAt === null || remainingSeconds === null) {
    content = "Waiting for first check";
  } else if (remainingSeconds > 0) {
    content = (
      <>
        <span>checking again in </span>
        <span className="inline-block min-w-[5ch] text-center font-mono font-semibold text-stone-900 tabular-nums">
          {formatCountdown(remainingSeconds)}
        </span>
      </>
    );
  } else {
    content = "Checking now...";
  }

  return (
    <section
      aria-label="Next check countdown"
      className="rounded-2xl border border-stone-200 bg-white px-5 py-3.5 shadow-sm"
    >
      <p
        aria-live="polite"
        className="min-h-[1.75rem] text-sm leading-7 text-stone-600"
      >
        {content}
      </p>
    </section>
  );
}

export function MonitorDashboard() {
  const [monitorState, setMonitorState] = useState<MonitorLoadState>({
    kind: "loading",
  });
  const [checkLogPanel, setCheckLogPanel] = useState<CheckLogPanelState>({
    kind: "collapsed",
  });

  const statusControllerRef = useRef<AbortController | null>(null);
  const statusRequestSeqRef = useRef(0);
  const checksControllerRef = useRef<AbortController | null>(null);
  const syncTopControllerRef = useRef<AbortController | null>(null);
  const loadMoreInFlightRef = useRef(false);
  const checkLogPanelRef = useRef<CheckLogPanelState>(checkLogPanel);
  checkLogPanelRef.current = checkLogPanel;

  const hasLoadedStatusRef = useRef(false);
  const lastKnownCheckedAtRef = useRef<number | null>(null);
  const lastKnownCheckIdRef = useRef<number | null>(null);
  const lastKnownNotifyStateRef = useRef<NotificationState | null>(null);

  const syncExpandedTopPage = useCallback(async () => {
    if (checkLogPanelRef.current.kind !== "expanded") {
      return;
    }
    const controller = new AbortController();
    syncTopControllerRef.current?.abort();
    syncTopControllerRef.current = controller;
    try {
      const page = await fetchChecksPage({
        cursor: null,
        limit: CHECKS_PAGE_LIMIT,
        signal: controller.signal,
      });
      if (controller.signal.aborted) {
        return;
      }
      setCheckLogPanel((prev) => {
        if (prev.kind !== "expanded") {
          return prev;
        }
        if (prev.items.length === 0) {
          return {
            kind: "expanded",
            items: page.items,
            nextCursor: page.nextCursor,
            hasMore: page.hasMore,
            loadMoreState: prev.loadMoreState,
          };
        }
        return {
          ...prev,
          items: mergeUniqueChecks({
            existing: prev.items,
            incoming: page.items,
            mode: "prepend",
          }),
        };
      });
    } catch {
    } finally {
      if (syncTopControllerRef.current === controller) {
        syncTopControllerRef.current = null;
      }
    }
  }, []);

  const refreshStatus = useCallback(
    async (options?: { force?: boolean }) => {
      if (statusControllerRef.current !== null) {
        if (!options?.force) {
          return;
        }
        statusControllerRef.current.abort();
      }

      const controller = new AbortController();
      statusControllerRef.current = controller;
      const requestSeq = ++statusRequestSeqRef.current;

      try {
        const { status, clientRequestStartMs, clientResponseEndMs } =
          await fetchStatusWithTiming(controller.signal);

        if (
          controller.signal.aborted ||
          requestSeq !== statusRequestSeqRef.current
        ) {
          return;
        }

        const clockOffsetMs = computeClockOffsetMs({
          serverNow: status.serverNow,
          clientRequestStartMs,
          clientResponseEndMs,
        });

        const wasReady = hasLoadedStatusRef.current;
        const prevCheckedAt = lastKnownCheckedAtRef.current;
        const prevCheckId = lastKnownCheckIdRef.current;
        const prevNotifyState = lastKnownNotifyStateRef.current;
        const nextCheckId = status.latestCheck?.id ?? null;
        const nextNotifyState = status.latestCheck?.notificationState ?? null;
        const checkAdvanced =
          wasReady &&
          (prevCheckedAt !== status.lastCheckedAt ||
            prevCheckId !== nextCheckId ||
            prevNotifyState !== nextNotifyState);

        hasLoadedStatusRef.current = true;
        lastKnownCheckedAtRef.current = status.lastCheckedAt;
        lastKnownCheckIdRef.current = nextCheckId;
        lastKnownNotifyStateRef.current = nextNotifyState;

        setMonitorState((prev) => ({
          kind: "ready",
          status,
          clockOffsetMs,
          remainingSeconds: computeStatusRemainingSeconds({
            prev,
            nextStatus: status,
            clockOffsetMs,
            nowMs: clientResponseEndMs,
          }),
          refreshError: null,
        }));

        if (checkAdvanced && checkLogPanelRef.current.kind === "expanded") {
          void syncExpandedTopPage();
        }
      } catch (error) {
        if (isAbortError(error) || controller.signal.aborted) {
          return;
        }
        const message = getErrorMessage(error);
        setMonitorState((prev) => {
          if (prev.kind === "ready") {
            return {
              ...prev,
              refreshError: message,
            };
          }
          return {
            kind: "error",
            message,
          };
        });
      } finally {
        if (statusControllerRef.current === controller) {
          statusControllerRef.current = null;
        }
      }
    },
    [syncExpandedTopPage],
  );

  const loadFirstChecksPage = useCallback(async () => {
    checksControllerRef.current?.abort();
    syncTopControllerRef.current?.abort();
    syncTopControllerRef.current = null;
    const controller = new AbortController();
    checksControllerRef.current = controller;
    loadMoreInFlightRef.current = false;
    setCheckLogPanel({ kind: "expanded_loading" });

    try {
      const page = await fetchChecksPage({
        cursor: null,
        limit: CHECKS_PAGE_LIMIT,
        signal: controller.signal,
      });
      if (controller.signal.aborted) {
        return;
      }
      setCheckLogPanel({
        kind: "expanded",
        items: page.items,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
        loadMoreState: { kind: "idle" },
      });
    } catch (error) {
      if (isAbortError(error) || controller.signal.aborted) {
        return;
      }
      setCheckLogPanel({
        kind: "expanded_error",
        message: getErrorMessage(error),
      });
    } finally {
      if (checksControllerRef.current === controller) {
        checksControllerRef.current = null;
      }
    }
  }, []);

  const loadOlderChecks = useCallback(async () => {
    const current = checkLogPanelRef.current;
    if (
      current.kind !== "expanded" ||
      !current.hasMore ||
      current.nextCursor === null ||
      loadMoreInFlightRef.current
    ) {
      return;
    }

    const cursor = current.nextCursor;
    loadMoreInFlightRef.current = true;
    const controller = new AbortController();
    checksControllerRef.current?.abort();
    checksControllerRef.current = controller;

    setCheckLogPanel((prev) =>
      prev.kind === "expanded"
        ? { ...prev, loadMoreState: { kind: "loading" } }
        : prev,
    );

    try {
      const page = await fetchChecksPage({
        cursor,
        limit: CHECKS_PAGE_LIMIT,
        signal: controller.signal,
      });
      if (controller.signal.aborted) {
        return;
      }
      setCheckLogPanel((prev) => {
        if (prev.kind !== "expanded") {
          return prev;
        }
        return {
          kind: "expanded",
          items: mergeUniqueChecks({
            existing: prev.items,
            incoming: page.items,
            mode: "append",
          }),
          nextCursor: page.nextCursor,
          hasMore: page.hasMore,
          loadMoreState: { kind: "idle" },
        };
      });
    } catch (error) {
      if (isAbortError(error) || controller.signal.aborted) {
        return;
      }
      const message = getErrorMessage(error);
      setCheckLogPanel((prev) =>
        prev.kind === "expanded"
          ? { ...prev, loadMoreState: { kind: "error", message } }
          : prev,
      );
    } finally {
      loadMoreInFlightRef.current = false;
      if (checksControllerRef.current === controller) {
        checksControllerRef.current = null;
      }
    }
  }, []);

  const handleToggleChecks = useCallback(() => {
    if (checkLogPanelRef.current.kind === "collapsed") {
      void loadFirstChecksPage();
      return;
    }
    checksControllerRef.current?.abort();
    checksControllerRef.current = null;
    syncTopControllerRef.current?.abort();
    syncTopControllerRef.current = null;
    loadMoreInFlightRef.current = false;
    setCheckLogPanel({ kind: "collapsed" });
  }, [loadFirstChecksPage]);

  const handleChecksScroll = useCallback(
    (event: UIEvent<HTMLUListElement>) => {
      const element = event.currentTarget;
      const distanceToBottom =
        element.scrollHeight - element.scrollTop - element.clientHeight;
      if (distanceToBottom < SCROLL_LOAD_THRESHOLD_PX) {
        void loadOlderChecks();
      }
    },
    [loadOlderChecks],
  );

  useEffect(() => {
    void refreshStatus({ force: true });
    return () => {
      statusControllerRef.current?.abort();
      statusControllerRef.current = null;
      checksControllerRef.current?.abort();
      checksControllerRef.current = null;
      syncTopControllerRef.current?.abort();
      syncTopControllerRef.current = null;
    };
  }, [refreshStatus]);

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void refreshStatus();
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [refreshStatus]);

  const pollMode = derivePollMode(monitorState);

  useEffect(() => {
    if (pollMode === "none") {
      return;
    }
    const intervalMs = POLL_INTERVAL_BY_MODE[pollMode];
    const intervalId = window.setInterval(() => {
      void refreshStatus();
    }, intervalMs);
    return () => {
      window.clearInterval(intervalId);
    };
  }, [pollMode, refreshStatus]);

  const shouldTickCountdown =
    monitorState.kind === "ready" &&
    monitorState.status.status === "monitoring" &&
    monitorState.status.nextCheckAt !== null &&
    (monitorState.remainingSeconds ?? 0) > 0;

  useEffect(() => {
    if (!shouldTickCountdown) {
      return;
    }
    const intervalId = window.setInterval(() => {
      const nowMs = Date.now();
      setMonitorState((prev) => {
        if (
          prev.kind !== "ready" ||
          prev.status.status !== "monitoring" ||
          prev.status.nextCheckAt === null
        ) {
          return prev;
        }
        const nextRemaining = computeRemainingSeconds({
          nextCheckAt: prev.status.nextCheckAt,
          nowMs,
          clockOffsetMs: prev.clockOffsetMs,
          previousRemainingSeconds: prev.remainingSeconds,
          sameCycle: true,
        });
        if (nextRemaining === prev.remainingSeconds) {
          return prev;
        }
        return {
          ...prev,
          remainingSeconds: nextRemaining,
        };
      });
    }, COUNTDOWN_TICK_MS);

    return () => {
      window.clearInterval(intervalId);
    };
  }, [shouldTickCountdown]);

  if (monitorState.kind === "loading") {
    return (
      <div className="flex flex-col gap-5">
        <section className="rounded-2xl border border-stone-200 bg-white p-6 shadow-sm">
          <p className="text-xs font-medium tracking-wide text-stone-400 uppercase">
            Aerie Restock Monitor · {PRODUCT_ID}
          </p>
          <p className="mt-3 text-lg font-medium text-stone-600">
            Loading monitor status...
          </p>
        </section>
      </div>
    );
  }

  if (monitorState.kind === "error") {
    return (
      <div className="flex flex-col gap-5">
        <section className="rounded-2xl border border-amber-200 bg-amber-50 p-6 shadow-sm">
          <h1 className="text-xl font-semibold text-amber-950">
            Unable to load monitor status
          </h1>
          <p className="mt-2 text-sm text-amber-900">{monitorState.message}</p>
          <button
            type="button"
            onClick={() => void refreshStatus({ force: true })}
            className="mt-4 rounded-lg bg-stone-900 px-3.5 py-2 text-sm font-medium text-white hover:bg-stone-800"
          >
            Retry
          </button>
        </section>
      </div>
    );
  }

  const { status, remainingSeconds, refreshError } = monitorState;
  const isCollapsed = checkLogPanel.kind === "collapsed";
  const indicatorText = formatChecksIndicator({
    panel: checkLogPanel,
    latestCheck: status.latestCheck,
  });

  return (
    <div className="flex flex-col gap-5">
      <StatusCard status={status} refreshError={refreshError} />

      <section
        aria-label="Check log"
        className="rounded-2xl border border-stone-200 bg-white p-6 shadow-sm"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-stone-950">Check Log</h2>
            <p className="mt-0.5 text-xs text-stone-500">{indicatorText}</p>
          </div>

          <button
            type="button"
            onClick={handleToggleChecks}
            aria-expanded={!isCollapsed}
            className="rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-medium text-stone-800 transition-colors hover:bg-stone-100"
          >
            {isCollapsed ? "Show all checks" : "Collapse to last checked"}
          </button>
        </div>

        <div className="mt-4">
          {checkLogPanel.kind === "collapsed" ? (
            status.latestCheck !== null ? (
              <CheckLogRow entry={status.latestCheck} label="Last checked" />
            ) : (
              <p className="rounded-xl border border-dashed border-stone-200 bg-stone-50 px-4 py-6 text-center text-sm text-stone-500">
                No checks recorded yet
              </p>
            )
          ) : checkLogPanel.kind === "expanded_loading" ? (
            <p className="rounded-xl border border-stone-200 bg-stone-50 px-4 py-6 text-center text-sm text-stone-500">
              Loading checks...
            </p>
          ) : checkLogPanel.kind === "expanded_error" ? (
            <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
              <p>{checkLogPanel.message}</p>
              <button
                type="button"
                onClick={() => void loadFirstChecksPage()}
                className="mt-3 rounded-lg bg-stone-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-stone-800"
              >
                Retry
              </button>
            </div>
          ) : checkLogPanel.items.length === 0 ? (
            <p className="rounded-xl border border-dashed border-stone-200 bg-stone-50 px-4 py-6 text-center text-sm text-stone-500">
              No checks recorded yet
            </p>
          ) : (
            <div className="flex flex-col gap-3">
              <ul
                onScroll={handleChecksScroll}
                className="max-h-96 space-y-2 overflow-y-auto pr-1"
              >
                {checkLogPanel.items.map((entry) => (
                  <li key={entry.id}>
                    <CheckLogRow entry={entry} />
                  </li>
                ))}
              </ul>

              {checkLogPanel.hasMore && checkLogPanel.nextCursor !== null ? (
                <div className="flex flex-col items-center gap-2 pt-1">
                  {checkLogPanel.loadMoreState.kind === "error" ? (
                    <p className="text-xs text-amber-800">
                      {checkLogPanel.loadMoreState.message}
                    </p>
                  ) : null}
                  <button
                    type="button"
                    disabled={checkLogPanel.loadMoreState.kind === "loading"}
                    onClick={() => void loadOlderChecks()}
                    className="rounded-lg border border-stone-300 bg-white px-3.5 py-1.5 text-xs font-medium text-stone-800 transition-colors hover:bg-stone-100 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {checkLogPanel.loadMoreState.kind === "loading"
                      ? "Loading older checks..."
                      : "Load older checks"}
                  </button>
                </div>
              ) : (
                <p className="text-center text-xs text-stone-400">
                  End of check history
                </p>
              )}
            </div>
          )}
        </div>
      </section>

      <CountdownBar status={status} remainingSeconds={remainingSeconds} />
    </div>
  );
}
