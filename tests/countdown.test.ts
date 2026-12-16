import { describe, expect, it } from "vitest";
import {
  computeClockOffsetMs,
  computeRemainingSeconds,
  formatCountdown,
} from "@/lib/countdown";

describe("computeClockOffsetMs", () => {
  it("returns zero when serverNow matches the request midpoint", () => {
    expect(
      computeClockOffsetMs({
        serverNow: 1_050,
        clientRequestStartMs: 1_000,
        clientResponseEndMs: 1_100,
      }),
    ).toBe(0);
  });

  it("returns a positive offset when the server clock is ahead of the client", () => {
    expect(
      computeClockOffsetMs({
        serverNow: 6_050,
        clientRequestStartMs: 1_000,
        clientResponseEndMs: 1_100,
      }),
    ).toBe(5_000);
  });

  it("returns a negative offset when the server clock is behind the client", () => {
    expect(
      computeClockOffsetMs({
        serverNow: 1_000,
        clientRequestStartMs: 3_980,
        clientResponseEndMs: 4_020,
      }),
    ).toBe(-3_000);
  });

  it("computes exact midpoint offsets for odd round-trip latencies", () => {
    expect(
      computeClockOffsetMs({
        serverNow: 1_000,
        clientRequestStartMs: 900,
        clientResponseEndMs: 905,
      }),
    ).toBe(97.5);
  });
});

describe("computeRemainingSeconds", () => {
  it("rounds remaining milliseconds up to whole seconds", () => {
    expect(
      computeRemainingSeconds({
        nextCheckAt: 10_000,
        nowMs: 9_900,
        clockOffsetMs: 0,
        previousRemainingSeconds: null,
        sameCycle: false,
      }),
    ).toBe(1);

    expect(
      computeRemainingSeconds({
        nextCheckAt: 10_000,
        nowMs: 8_999,
        clockOffsetMs: 0,
        previousRemainingSeconds: null,
        sameCycle: false,
      }),
    ).toBe(2);
  });

  it("accounts for positive and negative clock offsets", () => {
    expect(
      computeRemainingSeconds({
        nextCheckAt: 10_000,
        nowMs: 5_000,
        clockOffsetMs: 2_000,
        previousRemainingSeconds: null,
        sameCycle: false,
      }),
    ).toBe(3);

    expect(
      computeRemainingSeconds({
        nextCheckAt: 10_000,
        nowMs: 5_000,
        clockOffsetMs: -2_000,
        previousRemainingSeconds: null,
        sameCycle: false,
      }),
    ).toBe(7);
  });

  it("clamps overdue or exact check timestamps to zero", () => {
    expect(
      computeRemainingSeconds({
        nextCheckAt: 10_000,
        nowMs: 10_000,
        clockOffsetMs: 0,
        previousRemainingSeconds: null,
        sameCycle: false,
      }),
    ).toBe(0);

    expect(
      computeRemainingSeconds({
        nextCheckAt: 10_000,
        nowMs: 12_500,
        clockOffsetMs: 0,
        previousRemainingSeconds: null,
        sameCycle: false,
      }),
    ).toBe(0);
  });

  it("never ticks backwards within the same cycle when clock offset shifts upwards", () => {
    expect(
      computeRemainingSeconds({
        nextCheckAt: 300_000,
        nowMs: 253_000,
        clockOffsetMs: 0,
        previousRemainingSeconds: 45,
        sameCycle: true,
      }),
    ).toBe(45);
  });

  it("stays at zero within the same cycle even if offset recalibration adds milliseconds", () => {
    expect(
      computeRemainingSeconds({
        nextCheckAt: 300_000,
        nowMs: 299_800,
        clockOffsetMs: 0,
        previousRemainingSeconds: 0,
        sameCycle: true,
      }),
    ).toBe(0);
  });

  it("advances downward normally within the same cycle", () => {
    expect(
      computeRemainingSeconds({
        nextCheckAt: 300_000,
        nowMs: 258_000,
        clockOffsetMs: 0,
        previousRemainingSeconds: 45,
        sameCycle: true,
      }),
    ).toBe(42);
  });

  it("resets without clamping when a new cycle begins", () => {
    expect(
      computeRemainingSeconds({
        nextCheckAt: 600_000,
        nowMs: 300_000,
        clockOffsetMs: 0,
        previousRemainingSeconds: 0,
        sameCycle: false,
      }),
    ).toBe(300);
  });
});

describe("formatCountdown", () => {
  it("formats zero and single-digit seconds with zero padding", () => {
    expect(formatCountdown(0)).toBe("00:00");
    expect(formatCountdown(5)).toBe("00:05");
    expect(formatCountdown(59)).toBe("00:59");
  });

  it("formats minutes and seconds as MM:SS", () => {
    expect(formatCountdown(60)).toBe("01:00");
    expect(formatCountdown(299)).toBe("04:59");
    expect(formatCountdown(300)).toBe("05:00");
    expect(formatCountdown(3_661)).toBe("61:01");
  });

  it("clamps negative or non-finite values to 00:00", () => {
    expect(formatCountdown(-15)).toBe("00:00");
    expect(formatCountdown(Number.NaN)).toBe("00:00");
    expect(formatCountdown(Number.POSITIVE_INFINITY)).toBe("00:00");
  });
});
