"use client";

import { useEffect, useRef } from "react";

type Flake = {
  baseX: number;
  y: number;
  radius: number;
  fallSpeed: number;
  swayAmplitude: number;
  swayFrequency: number;
  swayPhase: number;
  opacity: number;
};

type Shelter = {
  centerX: number;
  centerY: number;
  radiusX: number;
  radiusY: number;
};

const SHELTER_SELECTOR = "[data-snow-shelter]";
const AREA_PER_FLAKE = 6500;
const MIN_FLAKES = 40;
const MAX_FLAKES = 160;
const WIND_PX_PER_SECOND = 6;
const MAX_FRAME_SECONDS = 0.05;
const MAX_PIXEL_RATIO = 2;
const SHELTER_REFRESH_FRAMES = 20;
const STATIC_REFRESH_MS = 1000;
const SHELTER_SCALE_X = 1.35;
const SHELTER_SCALE_Y = 1.6;
const MELT_START = 1;
const MELT_END = 0.55;
const SPRITE_SIZE = 64;
const SPRITE_TO_DOT_RATIO = 3.3;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function smoothstep(edge0: number, edge1: number, value: number): number {
  const t = clamp((value - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function createFlake(
  width: number,
  height: number,
  placement: "anywhere" | "above",
): Flake {
  const radius = 0.9 + Math.random() ** 2 * 2.4;
  return {
    baseX: Math.random() * width,
    y:
      placement === "anywhere"
        ? Math.random() * height
        : -radius * SPRITE_TO_DOT_RATIO - Math.random() * 40,
    radius,
    fallSpeed: 16 + radius * 13 + Math.random() * 8,
    swayAmplitude: 6 + Math.random() * 16,
    swayFrequency: 0.35 + Math.random() * 0.7,
    swayPhase: Math.random() * Math.PI * 2,
    opacity: 0.3 + (radius / 3.3) * 0.5,
  };
}

function createFlakeSprite(): HTMLCanvasElement | null {
  const sprite = document.createElement("canvas");
  sprite.width = SPRITE_SIZE;
  sprite.height = SPRITE_SIZE;
  const context = sprite.getContext("2d");
  if (context === null) {
    return null;
  }
  const half = SPRITE_SIZE / 2;
  const gradient = context.createRadialGradient(half, half, 0, half, half, half);
  gradient.addColorStop(0, "rgba(255, 255, 255, 1)");
  gradient.addColorStop(0.45, "rgba(240, 245, 252, 0.95)");
  gradient.addColorStop(0.7, "rgba(225, 234, 246, 0.35)");
  gradient.addColorStop(1, "rgba(225, 234, 246, 0)");
  context.fillStyle = gradient;
  context.fillRect(0, 0, SPRITE_SIZE, SPRITE_SIZE);
  return sprite;
}

function readShelter(): Shelter | null {
  const element = document.querySelector(SHELTER_SELECTOR);
  if (!(element instanceof HTMLElement)) {
    return null;
  }
  const rect = element.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) {
    return null;
  }
  return {
    centerX: rect.left + rect.width / 2,
    centerY: rect.top + rect.height / 2,
    radiusX: (rect.width / 2) * SHELTER_SCALE_X,
    radiusY: (rect.height / 2) * SHELTER_SCALE_Y,
  };
}

function createGlow(
  context: CanvasRenderingContext2D,
  radius: number,
): CanvasGradient {
  const gradient = context.createRadialGradient(0, 0, 0, 0, 0, radius);
  gradient.addColorStop(0, "rgba(255, 228, 196, 0.13)");
  gradient.addColorStop(0.5, "rgba(255, 214, 170, 0.06)");
  gradient.addColorStop(1, "rgba(255, 214, 170, 0)");
  return gradient;
}

function drawGlow(
  context: CanvasRenderingContext2D,
  shelter: Shelter,
  glow: CanvasGradient,
): void {
  context.save();
  context.translate(shelter.centerX, shelter.centerY);
  context.scale(1, shelter.radiusY / shelter.radiusX);
  context.fillStyle = glow;
  context.beginPath();
  context.arc(0, 0, shelter.radiusX, 0, Math.PI * 2);
  context.fill();
  context.restore();
}

function meltFactor(x: number, y: number, shelter: Shelter | null): number {
  if (shelter === null) {
    return 1;
  }
  const distance = Math.hypot(
    (x - shelter.centerX) / shelter.radiusX,
    (y - shelter.centerY) / shelter.radiusY,
  );
  return smoothstep(MELT_END, MELT_START, distance);
}

export function Snowfall() {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d") ?? null;
    const sprite = createFlakeSprite();
    if (canvas === null || context === null || sprite === null) {
      return;
    }

    const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    let width = 0;
    let height = 0;
    let flakes: Flake[] = [];
    let shelter: Shelter | null = null;
    let glow: CanvasGradient | null = null;
    let frameId: number | null = null;
    let staticTimerId: number | null = null;
    let lastFrameMs: number | null = null;
    let framesSinceShelterRead = 0;

    const refreshShelter = () => {
      shelter = readShelter();
      glow = shelter === null ? null : createGlow(context, shelter.radiusX);
      framesSinceShelterRead = 0;
    };

    const resize = () => {
      const pixelRatio = Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO);
      width = window.innerWidth;
      height = window.innerHeight;
      canvas.width = Math.round(width * pixelRatio);
      canvas.height = Math.round(height * pixelRatio);
      context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);

      const targetCount = clamp(
        Math.round((width * height) / AREA_PER_FLAKE),
        MIN_FLAKES,
        MAX_FLAKES,
      );
      flakes = flakes.slice(0, targetCount);
      while (flakes.length < targetCount) {
        flakes.push(createFlake(width, height, "anywhere"));
      }
      refreshShelter();
    };

    const paintBackground = () => {
      context.clearRect(0, 0, width, height);
      if (shelter !== null && glow !== null) {
        drawGlow(context, shelter, glow);
      }
    };

    const paintFrame = (nowMs: number) => {
      const elapsedSeconds =
        lastFrameMs === null
          ? 0
          : Math.min((nowMs - lastFrameMs) / 1000, MAX_FRAME_SECONDS);
      lastFrameMs = nowMs;

      framesSinceShelterRead += 1;
      if (framesSinceShelterRead >= SHELTER_REFRESH_FRAMES) {
        refreshShelter();
      }

      paintBackground();
      const timeSeconds = nowMs / 1000;

      for (let index = 0; index < flakes.length; index += 1) {
        const flake = flakes[index];
        if (flake === undefined) {
          continue;
        }
        flake.y += flake.fallSpeed * elapsedSeconds;
        flake.baseX += WIND_PX_PER_SECOND * elapsedSeconds;

        const size = flake.radius * SPRITE_TO_DOT_RATIO;
        if (flake.y - size > height) {
          flakes[index] = createFlake(width, height, "above");
          continue;
        }
        if (flake.baseX - flake.swayAmplitude > width + size) {
          flake.baseX -= width + flake.swayAmplitude * 2 + size * 2;
        }

        const x =
          flake.baseX +
          Math.sin(timeSeconds * flake.swayFrequency + flake.swayPhase) *
            flake.swayAmplitude;
        const alpha = flake.opacity * meltFactor(x, flake.y, shelter);
        if (alpha < 0.01) {
          continue;
        }
        context.globalAlpha = alpha;
        context.drawImage(sprite, x - size / 2, flake.y - size / 2, size, size);
      }
      context.globalAlpha = 1;

      frameId = window.requestAnimationFrame(paintFrame);
    };

    const paintStatic = () => {
      refreshShelter();
      paintBackground();
    };

    const stop = () => {
      if (frameId !== null) {
        window.cancelAnimationFrame(frameId);
        frameId = null;
      }
      if (staticTimerId !== null) {
        window.clearInterval(staticTimerId);
        staticTimerId = null;
      }
      lastFrameMs = null;
    };

    const start = () => {
      stop();
      if (motionQuery.matches) {
        paintStatic();
        staticTimerId = window.setInterval(paintStatic, STATIC_REFRESH_MS);
        return;
      }
      frameId = window.requestAnimationFrame(paintFrame);
    };

    const handleResize = () => {
      resize();
      if (motionQuery.matches) {
        paintStatic();
      }
    };

    resize();
    start();
    window.addEventListener("resize", handleResize);
    motionQuery.addEventListener("change", start);

    return () => {
      stop();
      window.removeEventListener("resize", handleResize);
      motionQuery.removeEventListener("change", start);
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-0 h-full w-full"
    />
  );
}
