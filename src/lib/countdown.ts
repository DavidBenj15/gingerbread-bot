export interface ClockOffsetInput {
  serverNow: number;
  clientRequestStartMs: number;
  clientResponseEndMs: number;
}

export interface RemainingSecondsInput {
  nextCheckAt: number;
  nowMs: number;
  clockOffsetMs: number;
  previousRemainingSeconds: number | null;
  sameCycle: boolean;
}

export function computeClockOffsetMs({
  serverNow,
  clientRequestStartMs,
  clientResponseEndMs,
}: ClockOffsetInput): number {
  return serverNow - (clientRequestStartMs + clientResponseEndMs) / 2;
}

export function computeRemainingSeconds({
  nextCheckAt,
  nowMs,
  clockOffsetMs,
  previousRemainingSeconds,
  sameCycle,
}: RemainingSecondsInput): number {
  const rawSeconds = Math.max(
    0,
    Math.ceil((nextCheckAt - (nowMs + clockOffsetMs)) / 1000),
  );
  if (sameCycle && previousRemainingSeconds !== null) {
    return Math.max(0, Math.min(previousRemainingSeconds, rawSeconds));
  }
  return rawSeconds;
}

export function formatCountdown(totalSeconds: number): string {
  const safeSeconds = Number.isFinite(totalSeconds)
    ? Math.max(0, Math.floor(totalSeconds))
    : 0;
  const minutes = Math.floor(safeSeconds / 60);
  const seconds = safeSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}
