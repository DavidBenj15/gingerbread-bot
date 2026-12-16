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
  { row: string; status: string; badge: string }
> = {
  green: {
    row: "border-b-[#1b4738] bg-[#0b231b]",
    status: "text-[#96dfc2]",
    badge: "border-[#1b4738] bg-[#0f2e24] text-[#96dfc2]",
  },
  gray: {
    row: "border-b-[#191e26] bg-[#0a0c10]",
    status: "text-[#9aa5b5]",
    badge: "border-[#2d3543] bg-[#0f131a] text-[#9aa5b5]",
  },
  amber: {
    row: "border-b-[#463218] bg-[#1f160a]",
    status: "text-[#dfb982]",
    badge: "border-[#463218] bg-[#2a1f0f] text-[#dfb982]",
  },
};

const EASTERN_TIME_ZONE = "America/New_York";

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

function getEasternYear(date: Date): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: EASTERN_TIME_ZONE,
    year: "numeric",
  }).format(date);
}

function formatEasternTimestamp(timestampMs: number): string {
  if (!Number.isFinite(timestampMs)) {
    return "unknown time";
  }
  const date = new Date(timestampMs);
  const sameYear = getEasternYear(date) === getEasternYear(new Date());
  return new Intl.DateTimeFormat("en-US", {
    timeZone: EASTERN_TIME_ZONE,
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  }).format(date);
}

function formatEasternCompactTimestamp(timestampMs: number): string {
  if (!Number.isFinite(timestampMs)) {
    return "--:--:--";
  }
  return new Intl.DateTimeFormat("en-US", {
    timeZone: EASTERN_TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    hourCycle: "h23",
  }).format(new Date(timestampMs));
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

function ChevronIcon({ rotated }: { rotated: boolean }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 12 12"
      fill="none"
      className={`h-3 w-3 shrink-0 transition-transform duration-200 motion-reduce:transition-none ${
        rotated ? "rotate-180" : ""
      }`}
    >
      <path
        d="M2.5 7.5L6 4L9.5 7.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="square"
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
        strokeLinecap="square"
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
      className="flex w-full flex-col items-center text-center"
    >
      <h1 className="font-mono text-xs font-medium tracking-[0.16em] uppercase text-[#8b96a8]">
        gingerbread pants monitor
      </h1>

      <div
        className={`mt-[18px] w-full max-w-[420px] rounded-none border px-6 py-3.5 ${
          status.available
            ? "border-[#1d4d3e] bg-[#081d17]"
            : "border-[#2d3543] bg-[#0a0c10]"
        }`}
      >
        <p className="m-0 leading-[1.2]">
          <span className="mb-1.5 block font-mono text-sm font-normal tracking-[0.08em] uppercase text-[#8b96a8]">
            status
          </span>
          <span
            className={`font-mono text-2xl font-semibold tracking-[0.04em] sm:text-[30px] ${
              status.available ? "text-[#96dfc2]" : "text-[#eef2f6]"
            }`}
          >
            {status.available ? "AVAILABLE" : "UNAVAILABLE"}
          </span>
        </p>

        {status.available ? (
          <div className="mt-2.5 border-t border-[#1d4d3e] pt-2.5 font-mono text-[11px] tracking-[0.04em] text-[#96dfc2] tabular-nums">
            <span>
              RESTOCK DETECTED:{" "}
              {status.restockedSizes.length > 0
                ? status.restockedSizes.join(", ")
                : "TARGET SIZE"}
            </span>
            <span aria-hidden="true"> · </span>
            <span>
              {status.restockedAt !== null
                ? `${formatEasternTimestamp(status.restockedAt)} ET`
                : "JUST DETECTED"}
            </span>
          </div>
        ) : null}
      </div>

      <div className="mt-[18px] w-full max-w-[420px] rounded-none border border-[#1d222b] bg-[#0a0c10]">
        <div className="flex items-center justify-between gap-3 border-b border-[#1d222b] px-3.5 py-2.5">
          <span className="shrink-0 font-mono text-[10px] tracking-[0.12em] uppercase text-[#556070]">
            sizes tracked
          </span>
          <div
            aria-label="Tracked sizes"
            className="flex flex-wrap justify-end gap-1.5"
          >
            {status.targetSizes.length > 0 ? (
              status.targetSizes.map((size) => (
                <span
                  key={size}
                  className="rounded-none border border-[#2d3543] bg-[#0f131a] px-2 py-0.5 font-mono text-[11px] font-medium text-[#eef2f6]"
                >
                  {size}
                </span>
              ))
            ) : (
              <span className="font-mono text-[11px] text-[#556070]">none</span>
            )}
          </div>
        </div>

        <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
          <span className="shrink-0 font-mono text-[10px] tracking-[0.12em] uppercase text-[#556070]">
            target
          </span>
          <a
            href={PRODUCT_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-[24px] items-center justify-end gap-1.5 border-b border-[#2d3543] pb-px text-right font-mono text-[11px] text-[#8b96a8] transition-colors hover:border-[#eef2f6] hover:text-[#eef2f6]"
          >
            <span>aerie real soft piping pj pant · gingerbread</span>
            <ExternalLinkIcon />
          </a>
        </div>
      </div>

      {refreshError !== null ? (
        <p
          role="status"
          className="mt-3 w-full max-w-[420px] rounded-none border border-[#4a3519] bg-[#1c150b] px-3 py-1.5 font-mono text-[11px] text-[#dfb982]"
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
    content = "MONITORING STOPPED";
  } else if (status.nextCheckAt === null || remainingSeconds === null) {
    content = "WAITING FOR FIRST CHECK";
  } else if (remainingSeconds > 0) {
    content = (
      <>
        <span>CHECKING AGAIN IN </span>
        <span className="inline-block min-w-[5ch] font-semibold text-[#eef2f6] tabular-nums">
          {formatCountdown(remainingSeconds)}
        </span>
      </>
    );
  } else {
    content = "CHECKING NOW...";
  }

  return (
    <div className="border-b border-[#1d222b] px-4 py-2.5">
      <p
        aria-live="polite"
        className="min-h-[1.25rem] font-mono text-[11px] leading-5 tracking-[0.05em] uppercase text-[#8b96a8]"
      >
        {content}
      </p>
    </div>
  );
}

function LogColumnHeader() {
  return (
    <div className="grid grid-cols-[112px_1fr] gap-x-4 border-b border-[#252b36] bg-[#07080b] px-4 py-2 font-mono text-[10px] font-medium tracking-[0.12em] uppercase text-[#556070] sm:grid-cols-[190px_1fr]">
      <span>TIME (ET)</span>
      <span>STATUS</span>
    </div>
  );
}

function CheckLogRow({ entry }: { entry: CheckLogView }) {
  const styles = LOG_ROW_STYLES[entry.color];
  const summary = formatCheckRowSummary(entry);
  const isoTimestamp = toIsoTimestamp(entry.createdAt);
  const fullTimestamp = isoTimestamp
    ? `${formatEasternTimestamp(entry.createdAt)} ET`
    : undefined;

  return (
    <div
      className={`grid grid-cols-[112px_1fr] items-center gap-x-4 border-b px-4 py-3 sm:grid-cols-[190px_1fr] ${styles.row}`}
    >
      <time
        dateTime={isoTimestamp}
        title={fullTimestamp}
        className="font-mono text-[11px] whitespace-nowrap text-[#8b96a8] tabular-nums"
      >
        <span className="sm:hidden">
          {formatEasternCompactTimestamp(entry.createdAt)}
        </span>
        <span className="hidden sm:inline">
          {formatEasternTimestamp(entry.createdAt)}
        </span>
      </time>

      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span
          className={`font-mono text-[11px] font-semibold tracking-[0.04em] uppercase ${styles.status}`}
        >
          {summary}
        </span>
        {entry.matchedSizes.map((size) => (
          <span
            key={size}
            className={`rounded-none border px-1.5 py-0.5 font-mono text-[10px] font-medium leading-none ${styles.badge}`}
          >
            {size}
          </span>
        ))}
      </div>
    </div>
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
  const drawerRef = useRef<HTMLElement | null>(null);
  const drawerHeaderRef = useRef<HTMLDivElement | null>(null);
  const firstRowRef = useRef<HTMLLIElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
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
    if (listRef.current !== null) {
      listRef.current.scrollTop = 0;
    }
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
  const statusLatestCheckId =
    monitorState.kind === "ready"
      ? (monitorState.status.latestCheck?.id ?? null)
      : null;
  const firstRowKey =
    checkLogPanel.kind === "expanded"
      ? `expanded:${checkLogPanel.items[0]?.id ?? "empty"}`
      : `peek:${statusLatestCheckId ?? "empty"}`;

  useEffect(() => {
    const drawerEl = drawerRef.current;
    const headerEl = drawerHeaderRef.current;
    const firstRowEl = firstRowRef.current;
    if (drawerEl === null || headerEl === null || firstRowEl === null) {
      return;
    }
    const updatePeek = () => {
      const peekHeight = Math.ceil(
        drawerEl.clientTop + headerEl.offsetHeight + firstRowEl.offsetHeight,
      );
      drawerEl.style.setProperty("--drawer-peek", `${peekHeight}px`);
    };
    updatePeek();
    if (typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(updatePeek);
    observer.observe(headerEl);
    observer.observe(firstRowEl);
    return () => {
      observer.disconnect();
    };
  }, [firstRowKey, monitorState.kind]);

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
        className="flex w-full flex-col items-center text-center"
      >
        <h1 className="font-mono text-xs font-medium tracking-[0.16em] uppercase text-[#8b96a8]">
          gingerbread pants monitor
        </h1>
        <p className="mt-5 font-mono text-xs tracking-[0.06em] uppercase text-[#556070]">
          loading status...
        </p>
      </section>
    );
  }

  if (monitorState.kind === "error") {
    return (
      <section
        aria-label="Monitor status error"
        className="flex w-full flex-col items-center text-center"
      >
        <h1 className="font-mono text-xs font-medium tracking-[0.16em] uppercase text-[#8b96a8]">
          gingerbread pants monitor
        </h1>
        <div className="mt-[18px] w-full max-w-[420px] rounded-none border border-[#4a3519] bg-[#1c150b] px-5 py-4">
          <p className="font-mono text-xs font-semibold tracking-[0.06em] uppercase text-[#dfb982]">
            unable to load monitor status
          </p>
          <p className="mt-1.5 font-mono text-[11px] text-[#8b96a8]">
            {monitorState.message}
          </p>
          <button
            type="button"
            onClick={() => void refreshStatus({ force: true })}
            className="mt-4 inline-flex min-h-[44px] cursor-pointer items-center justify-center rounded-none border border-[#2d3543] bg-[#0f131a] px-5 font-mono text-[11px] font-medium tracking-[0.1em] uppercase text-[#eef2f6] transition-colors hover:border-[#8b96a8] hover:bg-[#161c26]"
          >
            retry
          </button>
        </div>
      </section>
    );
  }

  const { status, remainingSeconds, refreshError } = monitorState;

  return (
    <>
      <StatusHero status={status} refreshError={refreshError} />

      <div
        aria-hidden="true"
        onClick={closeChecksDrawer}
        className={`fixed inset-0 z-30 bg-black/80 transition-opacity duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${
          isExpanded
            ? "pointer-events-auto touch-none opacity-100"
            : "pointer-events-none opacity-0"
        }`}
      />

      <div className="pointer-events-none fixed inset-x-0 bottom-0 z-40 flex justify-center">
        <section
          ref={drawerRef}
          aria-label="Check log drawer"
          className={`pointer-events-auto relative flex h-[76dvh] w-full flex-col rounded-none border-t border-[#2d3543] bg-[#0a0c10] pb-[env(safe-area-inset-bottom)] transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none md:h-[60dvh] md:max-w-[720px] md:border-x ${
            isExpanded
              ? "translate-y-0"
              : "translate-y-[calc(100%_-_var(--drawer-peek,122px)_-_env(safe-area-inset-bottom))]"
          }`}
        >
          <button
            ref={drawerToggleRef}
            type="button"
            onClick={handleToggleChecks}
            aria-expanded={isExpanded}
            aria-controls="check-history-panel"
            className="group absolute bottom-full left-1/2 -mb-px inline-flex h-[34px] w-[112px] -translate-x-1/2 cursor-pointer items-center justify-center gap-2 font-mono text-[10px] font-medium tracking-[0.14em] uppercase text-[#8b96a8] transition-colors hover:text-[#eef2f6] focus-visible:text-[#eef2f6] focus-visible:outline-none"
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 112 34"
              className="pointer-events-none absolute inset-0 h-full w-full"
            >
              <polygon
                points="0.5,34 0.5,9.5 9.5,0.5 102.5,0.5 111.5,9.5 111.5,34"
                className="fill-[#0a0c10] transition-colors duration-150 group-hover:fill-[#11151d] group-focus-visible:fill-[#11151d]"
              />
              <path
                d="M0.5 34V9.5L9.5 0.5H102.5L111.5 9.5V34"
                fill="none"
                strokeWidth="1"
                className="stroke-[#2d3543] transition-colors duration-150 group-hover:stroke-[#475366] group-focus-visible:stroke-[#8b96a8]"
              />
            </svg>
            <span className="relative z-10">LOG</span>
            <span className="relative z-10 inline-flex">
              <ChevronIcon rotated={isExpanded} />
            </span>
          </button>

          <div ref={drawerHeaderRef} className="shrink-0">
            <CountdownStrip
              status={status}
              remainingSeconds={remainingSeconds}
            />
            <LogColumnHeader />
          </div>

          <ul
            ref={listRef}
            id="check-history-panel"
            onScroll={isExpanded ? handleChecksScroll : undefined}
            className={`min-h-0 flex-1 space-y-0 ${
              isExpanded ? "overflow-y-auto overscroll-contain" : "overflow-hidden"
            }`}
          >
            {checkLogPanel.kind === "expanded" ? (
              checkLogPanel.items.length === 0 ? (
                <li
                  ref={firstRowRef}
                  className="border-b border-[#191e26] bg-[#0a0c10] px-4 py-8 text-center font-mono text-[11px] text-[#556070]"
                >
                  no checks recorded yet
                </li>
              ) : (
                <>
                  {checkLogPanel.items.map((entry, index) => (
                    <li key={entry.id} ref={index === 0 ? firstRowRef : undefined}>
                      <CheckLogRow entry={entry} />
                    </li>
                  ))}
                  <li className="px-4 py-3">
                    {checkLogPanel.hasMore &&
                    checkLogPanel.nextCursor !== null ? (
                      <div className="flex flex-col items-center gap-2">
                        {checkLogPanel.loadMoreState.kind === "error" ? (
                          <p className="font-mono text-[11px] text-[#dfb982]">
                            {checkLogPanel.loadMoreState.message}
                          </p>
                        ) : null}
                        <button
                          type="button"
                          disabled={
                            checkLogPanel.loadMoreState.kind === "loading"
                          }
                          onClick={() => void loadOlderChecks()}
                          className="inline-flex min-h-[44px] w-full cursor-pointer items-center justify-center rounded-none border border-[#2d3543] bg-[#0f131a] px-4 font-mono text-[11px] font-medium tracking-[0.08em] uppercase text-[#8b96a8] transition-colors hover:border-[#8b96a8] hover:bg-[#161c26] hover:text-[#eef2f6] disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {checkLogPanel.loadMoreState.kind === "loading"
                            ? "loading older..."
                            : "load older"}
                        </button>
                      </div>
                    ) : (
                      <p className="py-1 text-center font-mono text-[10px] tracking-[0.1em] uppercase text-[#556070]">
                        end of history
                      </p>
                    )}
                  </li>
                </>
              )
            ) : (
              <>
                {status.latestCheck !== null ? (
                  <li key={status.latestCheck.id} ref={firstRowRef}>
                    <CheckLogRow entry={status.latestCheck} />
                  </li>
                ) : (
                  <li
                    ref={firstRowRef}
                    className="border-b border-[#191e26] bg-[#0a0c10] px-4 py-3 font-mono text-[11px] text-[#556070]"
                  >
                    no checks recorded yet
                  </li>
                )}

                {checkLogPanel.kind === "expanded_loading" ? (
                  <li className="px-4 py-8 text-center font-mono text-[11px] tracking-[0.06em] uppercase text-[#8b96a8]">
                    loading check history...
                  </li>
                ) : checkLogPanel.kind === "expanded_error" ? (
                  <li className="p-4">
                    <div className="rounded-none border border-[#4a3519] bg-[#1c150b] p-4 text-center">
                      <p className="font-mono text-[11px] text-[#dfb982]">
                        {checkLogPanel.message}
                      </p>
                      <button
                        type="button"
                        onClick={() => void loadFirstChecksPage()}
                        className="mt-3 inline-flex min-h-[44px] cursor-pointer items-center justify-center rounded-none border border-[#2d3543] bg-[#0f131a] px-4 font-mono text-[11px] font-medium tracking-[0.1em] uppercase text-[#eef2f6] transition-colors hover:border-[#8b96a8] hover:bg-[#161c26]"
                      >
                        retry
                      </button>
                    </div>
                  </li>
                ) : null}
              </>
            )}
          </ul>
        </section>
      </div>
    </>
  );
}
