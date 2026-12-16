"use client";

import { type CSSProperties, useState } from "react";

type SnowPhase = "resting" | "scattering" | "settling";

type Clump = {
  style: CSSProperties;
};

const LEDGE_CLUMP_COUNT = 64;
const LEDGE_FIRST_PERCENT = 1.5;
const LEDGE_LAST_PERCENT = 98.5;
const LEDGE_MIN_DIAMETER_PX = 13;
const LEDGE_DIAMETER_RANGE_PX = 7;
const LEDGE_SINK_RATIO = 0.55;
const LEDGE_WAVE_MS_PER_PERCENT = 4;
const LEDGE_WAVE_START_MS = 40;

const TAB_CLUMPS = [
  { x: 16, r: 6, dx: -8, up: -30, spin: -50, delay: 40 },
  { x: 27, r: 8.5, dx: -6, up: -42, spin: -30, delay: 10 },
  { x: 41, r: 10, dx: -4, up: -52, spin: -18, delay: 60 },
  { x: 56, r: 11.5, dx: 0, up: -60, spin: 12, delay: 0 },
  { x: 71, r: 10, dx: 5, up: -48, spin: 24, delay: 50 },
  { x: 85, r: 8.5, dx: 7, up: -38, spin: 36, delay: 20 },
  { x: 96, r: 6, dx: 9, up: -28, spin: 55, delay: 70 },
];

function createSeededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

function animationVars({
  dx,
  up,
  spin,
  delay,
  fall,
  duration,
}: {
  dx: number;
  up: number;
  spin: number;
  delay: number;
  fall: number;
  duration: number;
}): CSSProperties {
  return {
    "--dx": `${round(dx)}px`,
    "--up": `${round(up)}px`,
    "--spin": `${round(spin)}deg`,
    "--delay": `${Math.round(delay)}ms`,
    "--fall": `${fall}px`,
    "--duration": `${duration}ms`,
  };
}

const TAB_PILE: Clump[] = TAB_CLUMPS.map((clump) => ({
  style: {
    left: `${clump.x - clump.r}px`,
    top: `${3 - clump.r}px`,
    width: `${clump.r * 2}px`,
    height: `${clump.r * 2}px`,
    ...animationVars({ ...clump, fall: 52, duration: 720 }),
  },
}));

function buildLedge(): Clump[] {
  const random = createSeededRandom(1225);
  const step = (LEDGE_LAST_PERCENT - LEDGE_FIRST_PERCENT) / (LEDGE_CLUMP_COUNT - 1);

  return Array.from({ length: LEDGE_CLUMP_COUNT }, (_, index) => {
    const center = LEDGE_FIRST_PERCENT + index * step + (random() - 0.5) * step * 0.5;
    const diameter = round(LEDGE_MIN_DIAMETER_PX + random() * LEDGE_DIAMETER_RANGE_PX);
    const offsetFromMiddle = center - 50;
    const outward = Math.sign(offsetFromMiddle) || 1;
    return {
      style: {
        left: `calc(${round(center)}% - ${round(diameter / 2)}px)`,
        bottom: `${round(-diameter * LEDGE_SINK_RATIO)}px`,
        width: `${diameter}px`,
        height: `${diameter}px`,
        ...animationVars({
          dx: outward * (3 + random() * 7),
          up: -(16 + random() * 26),
          spin: outward * (15 + random() * 30),
          delay:
            LEDGE_WAVE_START_MS +
            Math.abs(offsetFromMiddle) * LEDGE_WAVE_MS_PER_PERCENT,
          fall: 34,
          duration: 620,
        }),
      },
    };
  });
}

const LEDGE_PILE = buildLedge();

function useSnowPhase(open: boolean): SnowPhase {
  const [initialOpen] = useState(open);
  const [hasToggled, setHasToggled] = useState(false);
  if (!hasToggled && open !== initialOpen) {
    setHasToggled(true);
  }
  if (!hasToggled) {
    return "resting";
  }
  return open ? "scattering" : "settling";
}

function SnowPile({
  clumps,
  phase,
  className,
}: {
  clumps: Clump[];
  phase: SnowPhase;
  className: string;
}) {
  return (
    <span aria-hidden="true" data-phase={phase} className={className}>
      {clumps.map((clump, index) => (
        <span key={index} className="snow-clump" style={clump.style} />
      ))}
    </span>
  );
}

export function TabSnowPile({ open }: { open: boolean }) {
  const phase = useSnowPhase(open);
  return <SnowPile clumps={TAB_PILE} phase={phase} className="snow-pile snow-pile-tab" />;
}

export function LedgeSnowPile({ open }: { open: boolean }) {
  const phase = useSnowPhase(open);
  return <SnowPile clumps={LEDGE_PILE} phase={phase} className="snow-pile snow-pile-ledge" />;
}
