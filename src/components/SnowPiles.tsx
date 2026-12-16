"use client";

import { type CSSProperties, type ReactNode, useState } from "react";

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
const LEDGE_WAVE_MS_PER_PERCENT = 2.5;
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

const BANK_VIEWBOX_WIDTH = 1000;
const BANK_HEIGHT_PX = 18;
const BANK_POINT_COUNT = 23;
const BANK_END_Y = 13;

function buildBankPath(): string {
  const random = createSeededRandom(2412);
  const points = Array.from({ length: BANK_POINT_COUNT }, (_, index) => {
    const x = (index / (BANK_POINT_COUNT - 1)) * BANK_VIEWBOX_WIDTH;
    const swell = Math.sin(index * 0.9 + 0.6) * 2.6;
    const y = Math.min(11, Math.max(1, 5.6 + swell + (random() - 0.5) * 4.2));
    const isEnd = index === 0 || index === BANK_POINT_COUNT - 1;
    return { x, y: isEnd ? BANK_END_Y : y };
  });

  const at = (index: number) =>
    points[Math.min(points.length - 1, Math.max(0, index))] ?? { x: 0, y: 0 };

  const first = at(0);
  const segments = points.slice(0, -1).map((_, index) => {
    const before = at(index - 1);
    const start = at(index);
    const end = at(index + 1);
    const after = at(index + 2);
    const control1 = {
      x: start.x + (end.x - before.x) / 6,
      y: start.y + (end.y - before.y) / 6,
    };
    const control2 = {
      x: end.x - (after.x - start.x) / 6,
      y: end.y - (after.y - start.y) / 6,
    };
    return `C${round(control1.x)} ${round(control1.y)} ${round(control2.x)} ${round(control2.y)} ${round(end.x)} ${round(end.y)}`;
  });

  return `M0 ${BANK_HEIGHT_PX} L0 ${round(first.y)} ${segments.join(" ")} L${BANK_VIEWBOX_WIDTH} ${BANK_HEIGHT_PX} Z`;
}

const BANK_PATH = buildBankPath();

const MOUND_PATH =
  "M9 8 C9 2.5 13 0.5 18 -1.5 C23 -3.6 27 -5.2 33 -5.6 C39 -6 43 -8.6 50 -9.4 C57 -10.2 61 -8.2 66 -7.6 C72 -7 76 -6.6 82 -4.8 C88 -3 94 -1.2 98 0.4 C102 2 103 4.5 103 8 Z";

function SnowMound() {
  return (
    <svg viewBox="0 -12 112 20" className="snow-base snow-mound">
      <defs>
        <linearGradient id="snow-mound-fill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#f4f7fb" />
          <stop offset="0.55" stopColor="#e1e8f1" />
          <stop offset="1" stopColor="#b9c6d8" />
        </linearGradient>
      </defs>
      <path d={MOUND_PATH} fill="url(#snow-mound-fill)" />
    </svg>
  );
}

function SnowBank() {
  return (
    <svg
      viewBox={`0 0 ${BANK_VIEWBOX_WIDTH} ${BANK_HEIGHT_PX}`}
      preserveAspectRatio="none"
      className="snow-base snow-bank"
    >
      <defs>
        <linearGradient id="snow-bank-fill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#f4f7fb" />
          <stop offset="0.55" stopColor="#e1e8f1" />
          <stop offset="1" stopColor="#b9c6d8" />
        </linearGradient>
      </defs>
      <path d={BANK_PATH} fill="url(#snow-bank-fill)" />
    </svg>
  );
}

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
  base,
}: {
  clumps: Clump[];
  phase: SnowPhase;
  className: string;
  base?: ReactNode;
}) {
  return (
    <span aria-hidden="true" data-phase={phase} className={className}>
      {base}
      {clumps.map((clump, index) => (
        <span key={index} className="snow-clump" style={clump.style} />
      ))}
    </span>
  );
}

export function TabSnowPile({ open }: { open: boolean }) {
  const phase = useSnowPhase(open);
  return (
    <SnowPile
      clumps={TAB_PILE}
      phase={phase}
      className="snow-pile snow-pile-smooth snow-pile-tab"
      base={<SnowMound />}
    />
  );
}

export function LedgeSnowPile({ open }: { open: boolean }) {
  const phase = useSnowPhase(open);
  return (
    <SnowPile
      clumps={LEDGE_PILE}
      phase={phase}
      className="snow-pile snow-pile-smooth snow-pile-ledge"
      base={<SnowBank />}
    />
  );
}

const SNOWMEN_FLING_DELAY_MS = 170;

type SnowmanAccessory = "top-hat" | "scarf";

function TopHat({
  centerX,
  headY,
  headRadius,
}: {
  centerX: number;
  headY: number;
  headRadius: number;
}) {
  const brimY = headY - headRadius + 0.8;
  const brimWidth = headRadius * 2.15;
  const crownWidth = headRadius * 1.35;
  const crownHeight = headRadius * 1.3;
  const bandHeight = 1.1;
  return (
    <g transform={`rotate(-9 ${centerX} ${brimY})`}>
      <rect
        x={centerX - crownWidth / 2}
        y={brimY - crownHeight}
        width={crownWidth}
        height={crownHeight}
        rx={0.4}
        fill="#16181d"
      />
      <rect
        x={centerX - crownWidth / 2}
        y={brimY - bandHeight - 0.2}
        width={crownWidth}
        height={bandHeight}
        fill="#6e2a2c"
      />
      <rect
        x={centerX - brimWidth / 2}
        y={brimY - 0.5}
        width={brimWidth}
        height={1.4}
        rx={0.7}
        fill="#16181d"
      />
    </g>
  );
}

function Scarf({
  centerX,
  headY,
  headRadius,
  facing,
}: {
  centerX: number;
  headY: number;
  headRadius: number;
  facing: 1 | -1;
}) {
  const neckY = headY + headRadius - 0.4;
  const wrapWidth = headRadius * 1.95;
  const tailX = centerX - facing * headRadius * 0.45;
  return (
    <g stroke="#4f545c" strokeWidth={0.3}>
      <rect
        x={tailX - 1.15}
        y={neckY}
        width={2.3}
        height={6.2}
        rx={0.6}
        fill="#6b7078"
        transform={`rotate(${facing * 14} ${tailX} ${neckY})`}
      />
      <rect
        x={centerX - wrapWidth / 2}
        y={neckY - 1.5}
        width={wrapWidth}
        height={3}
        rx={1.5}
        fill="#7f848c"
      />
    </g>
  );
}

function Snowman({
  centerX,
  groundY,
  bodyRadius,
  middleRadius,
  headRadius,
  facing,
  buttons,
  accessory,
}: {
  centerX: number;
  groundY: number;
  bodyRadius: number;
  middleRadius: number;
  headRadius: number;
  facing: 1 | -1;
  buttons: number;
  accessory: SnowmanAccessory;
}) {
  const bodyY = groundY - bodyRadius;
  const middleY = bodyY - bodyRadius - middleRadius + 2.5;
  const headY = middleY - middleRadius - headRadius + 2;
  const eyeY = headY - headRadius * 0.2;
  const eyeSpread = headRadius * 0.34;
  const noseBaseX = centerX + facing * headRadius * 0.12;
  const noseY = headY + headRadius * 0.12;
  const buttonGap =
    (middleRadius * (accessory === "scarf" ? 0.8 : 1.15)) /
    Math.max(1, buttons - 1);
  const firstButtonY =
    accessory === "scarf"
      ? headY + headRadius + 2.4
      : middleY - (buttonGap * (buttons - 1)) / 2;

  return (
    <g>
      <circle cx={centerX} cy={bodyY} r={bodyRadius} fill="url(#snowman-snow)" />
      <circle cx={centerX} cy={middleY} r={middleRadius} fill="url(#snowman-snow)" />
      <circle cx={centerX} cy={headY} r={headRadius} fill="url(#snowman-snow)" />
      <circle cx={centerX - eyeSpread} cy={eyeY} r={0.8} fill="#1a1d22" />
      <circle cx={centerX + eyeSpread} cy={eyeY} r={0.8} fill="#1a1d22" />
      <polygon
        points={`${noseBaseX},${noseY - 0.8} ${noseBaseX},${noseY + 0.8} ${noseBaseX + facing * headRadius * 0.95},${noseY + 0.35}`}
        fill="#d9773f"
      />
      {Array.from({ length: buttons }, (_, index) => (
        <circle
          key={index}
          cx={centerX}
          cy={firstButtonY + index * buttonGap}
          r={0.85}
          fill="#1a1d22"
        />
      ))}
      {accessory === "top-hat" ? (
        <TopHat centerX={centerX} headY={headY} headRadius={headRadius} />
      ) : (
        <Scarf
          centerX={centerX}
          headY={headY}
          headRadius={headRadius}
          facing={facing}
        />
      )}
    </g>
  );
}

const SNOWMEN_NAMES: readonly {
  text: string;
  x: number;
  bottom: number;
  tilt: number;
  delay: number;
  kind: "name" | "heart";
}[] = [
  { text: "david", x: 36, bottom: 96, tilt: -7, delay: 0, kind: "name" },
  { text: "<3", x: 61, bottom: 84, tilt: 0, delay: 160, kind: "heart" },
  { text: "angela", x: 86.4, bottom: 69, tilt: 7, delay: 80, kind: "name" },
];

function SnowmenNames({ greeting }: { greeting: number }) {
  if (greeting === 0) {
    return null;
  }

  return (
    <span key={greeting} className="snowmen-names">
      {SNOWMEN_NAMES.map((label) => (
        <span
          key={label.text}
          className={`snowmen-name snowmen-name-${label.kind}`}
          style={{
            "--x": `${label.x}px`,
            "--bottom": `${label.bottom}px`,
            "--tilt": `${label.tilt}deg`,
            "--delay": `${label.delay}ms`,
          }}
        >
          {label.text}
        </span>
      ))}
    </span>
  );
}

export function SnowmenOnLedge({ open }: { open: boolean }) {
  const phase = useSnowPhase(open);
  const [greeting, setGreeting] = useState(0);
  const greet = () => setGreeting((count) => count + 1);

  return (
    <span
      aria-hidden="true"
      data-phase={phase}
      className="snow-pile snow-pile-ledge snow-pile-snowmen"
    >
      <span
        className="snowmen"
        style={{ "--delay": `${SNOWMEN_FLING_DELAY_MS}ms` }}
      >
        <span
          className="snowmen-hit"
          onPointerEnter={(event) => {
            if (event.pointerType === "mouse") {
              greet();
            }
          }}
          onClick={greet}
        />
        <SnowmenNames greeting={greeting} />
        <svg viewBox="0 0 70 52" className="block h-full w-full overflow-visible">
          <defs>
            <radialGradient id="snowman-snow" cx="0.4" cy="0.3" r="0.75">
              <stop offset="0" stopColor="#f4f7fb" />
              <stop offset="0.55" stopColor="#dfe6ef" />
              <stop offset="1" stopColor="#aebbcc" />
            </radialGradient>
          </defs>
          <g
            fill="none"
            stroke="#6b4a32"
            strokeWidth="1.3"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M14 26 L5.5 33.5 M8 31.3 L4.8 30.6" />
            <path
              d="M42 31.8 L34.1 29.7 M34.1 29.7 L32.7 28.8 M34.1 29.7 L32.8 30.9"
              stroke="#563a26"
            />
            <path d="M26 27.4 L34.9 30.3 M34.9 30.3 L36.4 29.3 M34.9 30.3 L36.4 31.4" />
            <path d="M53.5 30 L61.5 37.5 M59.3 35.4 L62.5 34.9" />
          </g>
          <Snowman
            centerX={20}
            groundY={52}
            bodyRadius={10}
            middleRadius={7.5}
            headRadius={5.5}
            facing={1}
            buttons={3}
            accessory="top-hat"
          />
          <Snowman
            centerX={48}
            groundY={52}
            bodyRadius={8.5}
            middleRadius={6.3}
            headRadius={4.8}
            facing={-1}
            buttons={2}
            accessory="scarf"
          />
        </svg>
      </span>
    </span>
  );
}
