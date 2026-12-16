"use client";

import {
  type ReactNode,
  type UIEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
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
  { container: string; dot: string; badge: string; summary: string }
> = {
  green: {
    container: "border-emerald-500/30 bg-emerald-950/35",
    dot: "bg-emerald-400",
    badge: "border-emerald-500/30 bg-emerald-500/15 text-emerald-200",
    summary: "text-emerald-200",
  },
  gray: {
    container: "border-slate-800 bg-slate-950/50",
    dot: "bg-slate-500",
    badge: "border-slate-700 bg-slate-800 text-slate-300",
    summary: "text-slate-200",
  },
  amber: {
    container: "border-amber-500/25 bg-amber-950/25",
    dot: "bg-amber-400",
    badge: "border-amber-500/30 bg-amber-500/15 text-amber-200",
    summary: "text-amber-200",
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

function toIsoTimestamp(timestampMs: number): string | undefined {
  return Number.isFinite(timestampMs)
    ? new Date(timestampMs).toISOString()
    : undefined;
}

function formatLocalTimestamp(timestampMs: number): string {
  if (!Number.isFinite(timestampMs)) {
    return "unknown time";
  }
  const date = new Date(timestampMs);
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  }).format(date);
}

function formatNotificationLabel(state: NotificationState): string {
  switch (state) {
    case "sent":
      return "email sent";
    case "partial":
      return "partial send";
    case "failed":
      return "email failed";
    case "not_needed":
      return "notify pending";
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

function formatCheckRowSummary(entry: CheckLogView): string {
  switch (entry.outcome) {
    case "in_stock":
      return `in stock · ${formatNotificationLabel(entry.notificationState)}`;
    case "out_of_stock":
      return "out of stock";
    case "check_failed":
      return "check failed";
    case "rate_limited":
      return "rate limited";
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

function formatDrawerCount(panel: CheckLogPanelState): string {
  switch (panel.kind) {
    case "collapsed":
      return "";
    case "expanded_loading":
      return "loading...";
    case "expanded_error":
      return "error";
    case "expanded": {
      const count = panel.items.length;
      if (count === 0) {
        return "0 checks";
      }
      if (panel.hasMore) {
        return `loaded ${count}`;
      }
      return `${count} ${count === 1 ? "check" : "checks"}`;
    }
    default: {
      const _exhaustive: never = panel;
      return _exhaustive;
    }
  }
}

function ChevronIcon({ direction }: { direction: "up" | "down" }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      fill="none"
      className="h-4 w-4 shrink-0"
    >
      <path
        d={direction === "up" ? "M4 10L8 6L12 10" : "M4 6L8 10L12 6"}
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ExternalLinkIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      fill="none"
      className="h-3 w-3 shrink-0"
    >
      <path
        d="M6 3.5H12.5V10M12.5 3.5L5.5 10.5M10.5 12.5H3.5V5.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function StatusHero({
  status,
  refreshError,
}: {
  status: StatusResponse;
  refreshError: string | null;
}) {
  return (
    <section
      aria-label="Restock status"
      className="flex flex-col items-center text-center"
    >
      <h1 className="text-sm font-medium tracking-wide text-slate-400">
        aerie gingerbread pants bot
      </h1>

      <div className="mt-3 flex items-center justify-center gap-2.5">
        {status.available ? (
          <span className="relative flex h-2.5 w-2.5" aria-hidden="true">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-60 motion-reduce:hidden" />
            <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-emerald-400" />
          </span>
        ) : (
          <span
            aria-hidden="true"
            className="h-2 w-2 rounded-full bg-slate-600"
          />
        )}
        <p className="text-2xl font-semibold tracking-tight text-slate-100 sm:text-3xl">
          <span className="font-normal text-slate-400">status: </span>
          <span
            className={
              status.available ? "text-emerald-400" : "text-slate-200"
            }
          >
            {status.available ? "AVAILABLE" : "UNAVAILABLE"}
          </span>
        </p>
      </div>

      {status.available ? (
        <div className="mt-4 inline-flex flex-col items-center gap-2 rounded-xl border border-emerald-500/25 bg-emerald-950/35 px-4 py-3">
          <div className="flex flex-wrap items-center justify-center gap-1.5">
            <span className="text-xs text-emerald-300/80">restocked</span>
            {status.restockedSizes.length > 0 ? (
              status.restockedSizes.map((size) => (
                <span
                  key={size}
                  className="rounded-md border border-emerald-500/30 bg-emerald-500/15 px-2 py-0.5 font-mono text-xs font-semibold text-emerald-200"
                >
                  {size}
                </span>
              ))
            ) : (
              <span className="text-xs font-medium text-emerald-200">
                target size
              </span>
            )}
          </div>
          <p className="font-mono text-xs text-emerald-300/75 tabular-nums">
            {status.restockedAt !== null
              ? formatLocalTimestamp(status.restockedAt)
              : "just detected"}
          </p>
        </div>
      ) : null}

      <div className="mt-5 flex flex-col items-center gap-1.5">
        <div
          aria-label="Watched sizes"
          className="flex flex-wrap items-center justify-center gap-1.5"
        >
          <span className="text-xs text-slate-500">sizes</span>
          {status.targetSizes.length > 0 ? (
            status.targetSizes.map((size) => (
              <span
                key={size}
                className="rounded-md border border-slate-800 bg-slate-900 px-2 py-0.5 font-mono text-xs font-medium text-slate-300"
              >
                {size}
              </span>
            ))
          ) : (
            <span className="text-xs text-slate-500">none</span>
          )}
        </div>

        <a
          href={PRODUCT_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-[44px] items-center gap-1.5 px-2 text-xs text-slate-400 underline decoration-slate-700 underline-offset-4 transition-colors hover:text-slate-200 hover:decoration-slate-400"
        >
          <span>aerie real soft piping pj pant · twine</span>
          <ExternalLinkIcon />
        </a>
      </div>

      {refreshError !== null ? (
        <p
          role="status"
          className="mt-2 rounded-lg border border-amber-500/25 bg-amber-950/35 px-3 py-1.5 text-xs text-amber-300"
        >
          refresh failed ({refreshError}) · showing last known state
        </p>
      ) : null}
    </section>
  );
}

function CountdownStrip({
  status,
  remainingSeconds,
}: {
  status: StatusResponse;
  remainingSeconds: number | null;
}) {
  let content: ReactNode;

  if (status.status !== "monitoring") {
    content = "monitoring stopped";
  } else if (status.nextCheckAt === null || remainingSeconds === null) {
    content = "waiting for first check";
  } else if (remainingSeconds > 0) {
    content = (
      <>
        <span>checking again in </span>
        <span className="inline-block min-w-[5ch] text-center font-mono font-medium text-slate-200 tabular-nums">
          {formatCountdown(remainingSeconds)}
        </span>
      </>
    );
  } else {
    content = "checking now...";
  }

  return (
    <div className="border-b border-slate-800/80 px-4 py-2 text-center">
      <p
        aria-live="polite"
        className="min-h-[1.25rem] text-xs leading-5 text-slate-400"
      >
        {content}
      </p>
    </div>
  );
}

function CheckLogRow({ entry }: { entry: CheckLogView }) {
  const styles = LOG_ROW_STYLES[entry.color];
  const summary = formatCheckRowSummary(entry);
  const isoTimestamp = toIsoTimestamp(entry.createdAt);
  const fullTimestamp = isoTimestamp
    ? new Date(entry.createdAt).toLocaleString()
    : undefined;

  return (
    <div
      className={`flex flex-col gap-1.5 rounded-xl border px-3.5 py-2.5 text-sm ${styles.container}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <div className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden="true"
            className={`h-2 w-2 shrink-0 rounded-full ${styles.dot}`}
          />
          <span className={`text-xs font-medium ${styles.summary}`}>
            {summary}
          </span>
        </div>
        <time
          dateTime={isoTimestamp}
          title={fullTimestamp}
          className="shrink-0 font-mono text-[11px] text-slate-400 tabular-nums"
        >
          {formatLocalTimestamp(entry.createdAt)}
        </time>
      </div>

      {entry.matchedSizes.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 pl-4">
          <span className="text-[11px] text-slate-400">sizes</span>
          {entry.matchedSizes.map((size) => (
            <span
              key={size}
              className={`rounded border px-1.5 py-0.5 font-mono text-[11px] font-medium ${styles.badge}`}
            >
              {size}
            </span>
          ))}
        </div>
      ) : null}

      {entry.detail.trim().length > 0 ? (
        <p className="pl-4 text-xs leading-relaxed break-words text-slate-400">
          {entry.detail}
        </p>
      ) : null}
    </div>
  );
}

function CollapsedLatestPreview({
  latestCheck,
}: {
  latestCheck: CheckLogView | null;
}) {
  if (latestCheck === null) {
    return (
      <span className="mt-1 block text-xs text-slate-400">
        no checks recorded yet
      </span>
    );
  }

  const styles = LOG_ROW_STYLES[latestCheck.color];
  const summary = formatCheckRowSummary(latestCheck);
  const isoTimestamp = toIsoTimestamp(latestCheck.createdAt);

  return (
    <span className="mt-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
      <span className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span
          aria-hidden="true"
          className={`h-2 w-2 shrink-0 rounded-full ${styles.dot}`}
        />
        <span className={`truncate text-xs font-medium ${styles.summary}`}>
          {summary}
        </span>
        {latestCheck.matchedSizes.map((size) => (
          <span
            key={size}
            className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium leading-none ${styles.badge}`}
          >
            {size}
          </span>
        ))}
      </span>
      <time
        dateTime={isoTimestamp}
        className="shrink-0 font-mono text-[11px] text-slate-400 tabular-nums"
      >
        {formatLocalTimestamp(latestCheck.createdAt)}
      </time>
    </span>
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
  const drawerToggleRef = useRef<HTMLButtonElement | null>(null);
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

  const closeChecksDrawer = useCallback(() => {
    checksControllerRef.current?.abort();
    checksControllerRef.current = null;
    syncTopControllerRef.current?.abort();
    syncTopControllerRef.current = null;
    loadMoreInFlightRef.current = false;
    setCheckLogPanel({ kind: "collapsed" });
  }, []);

  const handleToggleChecks = useCallback(() => {
    if (checkLogPanelRef.current.kind === "collapsed") {
      void loadFirstChecksPage();
      return;
    }
    closeChecksDrawer();
  }, [closeChecksDrawer, loadFirstChecksPage]);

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

  const isExpanded = checkLogPanel.kind !== "collapsed";

  useEffect(() => {
    if (!isExpanded) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        closeChecksDrawer();
        drawerToggleRef.current?.focus();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [isExpanded, closeChecksDrawer]);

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
      <section
        aria-label="Monitor status loading"
        className="flex flex-col items-center text-center"
      >
        <h1 className="text-sm font-medium tracking-wide text-slate-400">
          aerie gingerbread pants bot
        </h1>
        <p className="mt-4 text-sm text-slate-500">loading status...</p>
      </section>
    );
  }

  if (monitorState.kind === "error") {
    return (
      <section
        aria-label="Monitor status error"
        className="flex flex-col items-center text-center"
      >
        <h1 className="text-sm font-medium tracking-wide text-slate-400">
          aerie gingerbread pants bot
        </h1>
        <div className="mt-5 w-full rounded-xl border border-amber-500/25 bg-slate-900 px-5 py-4">
          <p className="text-sm font-medium text-amber-200">
            unable to load monitor status
          </p>
          <p className="mt-1 text-xs text-slate-400">{monitorState.message}</p>
          <button
            type="button"
            onClick={() => void refreshStatus({ force: true })}
            className="mt-4 inline-flex min-h-[44px] items-center justify-center rounded-lg border border-slate-700 bg-slate-800 px-5 text-xs font-medium text-slate-100 transition-colors hover:bg-slate-700"
          >
            retry
          </button>
        </div>
      </section>
    );
  }

  const { status, remainingSeconds, refreshError } = monitorState;
  const drawerCount = formatDrawerCount(checkLogPanel);

  return (
    <>
      <StatusHero status={status} refreshError={refreshError} />

      {isExpanded ? (
        <div
          aria-hidden="true"
          onClick={closeChecksDrawer}
          className="fixed inset-0 z-30 touch-none bg-slate-950/60 backdrop-blur-[1px] transition-opacity"
        />
      ) : null}

      <section
        aria-label="Check history and countdown"
        className="fixed inset-x-0 bottom-0 z-40 mx-auto flex max-h-[56dvh] w-full max-w-lg flex-col rounded-t-2xl border-t border-slate-800 bg-slate-900/95 pb-[env(safe-area-inset-bottom)] shadow-[0_-16px_48px_rgba(2,6,23,0.8)] backdrop-blur-md sm:border-x"
      >
        <div className="shrink-0">
          <div className="flex justify-center pt-2.5 pb-1" aria-hidden="true">
            <span className="h-1 w-9 rounded-full bg-slate-700" />
          </div>

          <CountdownStrip status={status} remainingSeconds={remainingSeconds} />

          <button
            ref={drawerToggleRef}
            type="button"
            onClick={handleToggleChecks}
            aria-expanded={isExpanded}
            aria-controls="check-history-panel"
            className={`w-full min-h-[44px] px-4 py-3 text-left transition-colors hover:bg-slate-800/40 active:bg-slate-800/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-slate-400 ${
              isExpanded ? "border-b border-slate-800/80" : ""
            }`}
          >
            {isExpanded ? (
              <span className="flex items-center justify-between gap-3">
                <span className="flex items-center gap-2">
                  <span className="text-xs font-medium text-slate-200">
                    history
                  </span>
                  <span className="font-mono text-[11px] text-slate-400 tabular-nums">
                    {drawerCount}
                  </span>
                </span>
                <span className="inline-flex items-center gap-1 text-xs text-slate-400">
                  <span>close</span>
                  <ChevronIcon direction="down" />
                </span>
              </span>
            ) : (
              <span className="block">
                <span className="flex items-center justify-between gap-3">
                  <span className="text-[11px] font-medium tracking-wide text-slate-500">
                    last checked
                  </span>
                  <span className="inline-flex items-center gap-1 text-xs text-slate-400">
                    <span>history</span>
                    <ChevronIcon direction="up" />
                  </span>
                </span>
                <CollapsedLatestPreview latestCheck={status.latestCheck} />
              </span>
            )}
          </button>
        </div>

        <div
          id="check-history-panel"
          aria-hidden={!isExpanded}
          className={`grid flex-initial min-h-0 transition-[grid-template-rows,opacity] duration-250 ease-out motion-reduce:transition-none ${
            isExpanded
              ? "grid-rows-[1fr] opacity-100"
              : "pointer-events-none grid-rows-[0fr] opacity-0"
          }`}
        >
          <div className="flex max-h-[calc(56dvh-8rem)] min-h-0 flex-col overflow-hidden">
            {checkLogPanel.kind === "expanded_loading" ? (
              <p className="px-4 py-8 text-center text-xs text-slate-400">
                loading check history...
              </p>
            ) : checkLogPanel.kind === "expanded_error" ? (
              <div className="p-4">
                <div className="rounded-xl border border-amber-500/25 bg-amber-950/25 p-4 text-center">
                  <p className="text-xs text-amber-200">
                    {checkLogPanel.message}
                  </p>
                  <button
                    type="button"
                    onClick={() => void loadFirstChecksPage()}
                    className="mt-3 inline-flex min-h-[44px] items-center justify-center rounded-lg border border-slate-700 bg-slate-800 px-4 text-xs font-medium text-slate-100 transition-colors hover:bg-slate-700"
                  >
                    retry
                  </button>
                </div>
              </div>
            ) : checkLogPanel.kind === "expanded" ? (
              checkLogPanel.items.length === 0 ? (
                <p className="px-4 py-8 text-center text-xs text-slate-400">
                  no checks recorded yet
                </p>
              ) : (
                <ul
                  onScroll={handleChecksScroll}
                  className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain px-4 py-3"
                >
                  {checkLogPanel.items.map((entry) => (
                    <li key={entry.id}>
                      <CheckLogRow entry={entry} />
                    </li>
                  ))}
                  <li className="pt-1">
                    {checkLogPanel.hasMore &&
                    checkLogPanel.nextCursor !== null ? (
                      <div className="flex flex-col items-center gap-2">
                        {checkLogPanel.loadMoreState.kind === "error" ? (
                          <p className="text-xs text-amber-300">
                            {checkLogPanel.loadMoreState.message}
                          </p>
                        ) : null}
                        <button
                          type="button"
                          disabled={
                            checkLogPanel.loadMoreState.kind === "loading"
                          }
                          onClick={() => void loadOlderChecks()}
                          className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl border border-slate-800 bg-slate-950/60 px-4 text-xs font-medium text-slate-300 transition-colors hover:border-slate-700 hover:bg-slate-800/80 hover:text-slate-100 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {checkLogPanel.loadMoreState.kind === "loading"
                            ? "loading older..."
                            : "load older"}
                        </button>
                      </div>
                    ) : (
                      <p className="py-2 text-center text-[11px] text-slate-500">
                        end of history
                      </p>
                    )}
                  </li>
                </ul>
              )
            ) : null}
          </div>
        </div>
      </section>
    </>
  );
}
