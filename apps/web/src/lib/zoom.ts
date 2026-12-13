import { type PointerEvent as ReactPointerEvent, type RefObject, type WheelEvent as ReactWheelEvent, useCallback, useRef, useState } from "react";

export interface ZoomState {
  scale: number;
  x: number;
  y: number;
}

const MAX_SCALE = 8;
const IDENTITY: ZoomState = { scale: 1, x: 0, y: 0 };

/** Keeps the zoomed content covering the stage (no panning past the edges). */
export function clampZoom(z: ZoomState, width: number, height: number): ZoomState {
  const scale = Math.min(MAX_SCALE, Math.max(1, z.scale));
  const clamp = (v: number, size: number) => Math.min(0, Math.max(size - size * scale, v));
  return { scale, x: clamp(z.x, width), y: clamp(z.y, height) };
}

/** Zoom to `scale` keeping the stage point (px, py) under the same spot. */
export function zoomAt(z: ZoomState, scale: number, px: number, py: number): ZoomState {
  const k = scale / z.scale;
  return { scale, x: px - (px - z.x) * k, y: py - (py - z.y) * k };
}

/**
 * Pinch-to-zoom and pan for the video stage (pointer events, so touch, pen and mouse; wheel zooms on desktop).
 * `rotated`: the stage is turned 90° clockwise by CSS (landscape fallback), so screen moves are mapped into it.
 */
export function useZoomPan(stage: RefObject<HTMLElement | null>, rotated: boolean) {
  const [zoom, setZoom] = useState<ZoomState>(IDENTITY);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ d: number; m: { x: number; y: number }; z: ZoomState } | null>(null);
  const moved = useRef(false);

  /** Screen point -> stage-local point (and the stage's own width/height). */
  const local = useCallback(
    (clientX: number, clientY: number) => {
      const r = stage.current!.getBoundingClientRect();
      return rotated
        ? { x: clientY - r.top, y: r.right - clientX, w: r.height, h: r.width }
        : { x: clientX - r.left, y: clientY - r.top, w: r.width, h: r.height };
    },
    [stage, rotated],
  );

  const startPinch = (z: ZoomState) => {
    const [a, b] = [...pointers.current.values()];
    if (!a || !b) return;
    const pa = local(a.x, a.y);
    const pb = local(b.x, b.y);
    pinch.current = { d: Math.hypot(pa.x - pb.x, pa.y - pb.y) || 1, m: { x: (pa.x + pb.x) / 2, y: (pa.y + pb.y) / 2 }, z };
  };

  const onPointerDown = (e: ReactPointerEvent) => {
    if (!stage.current) return;
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 1) moved.current = false;
    if (pointers.current.size === 2) startPinch(zoom);
  };

  const onPointerMove = (e: ReactPointerEvent) => {
    const prev = pointers.current.get(e.pointerId);
    if (!prev || !stage.current) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size >= 2 && pinch.current) {
      const [a, b] = [...pointers.current.values()];
      const pa = local(a!.x, a!.y);
      const pb = local(b!.x, b!.y);
      const p = pinch.current;
      const scale = Math.min(MAX_SCALE, Math.max(1, (p.z.scale * Math.hypot(pa.x - pb.x, pa.y - pb.y)) / p.d));
      const m = { x: (pa.x + pb.x) / 2, y: (pa.y + pb.y) / 2 };
      const k = scale / p.z.scale;
      // Zoom about the starting midpoint, then follow the midpoint (two-finger pan).
      const next = { scale, x: m.x - (p.m.x - p.z.x) * k, y: m.y - (p.m.y - p.z.y) * k };
      moved.current = true;
      setZoom(clampZoom(next, pa.w, pa.h));
      return;
    }
    if (zoom.scale > 1) {
      const a = local(prev.x, prev.y);
      const b = local(e.clientX, e.clientY);
      if (Math.abs(b.x - a.x) + Math.abs(b.y - a.y) > 0) moved.current = true;
      setZoom((z) => clampZoom({ ...z, x: z.x + b.x - a.x, y: z.y + b.y - a.y }, b.w, b.h));
    }
  };

  const onPointerUp = (e: ReactPointerEvent) => {
    pointers.current.delete(e.pointerId);
    if (pointers.current.size === 2) startPinch(zoom);
    else pinch.current = null;
  };

  const onWheel = (e: ReactWheelEvent) => {
    if (!stage.current) return;
    const p = local(e.clientX, e.clientY);
    const scale = Math.min(MAX_SCALE, Math.max(1, zoom.scale * Math.exp(-e.deltaY / 400)));
    setZoom(clampZoom(zoomAt(zoom, scale, p.x, p.y), p.w, p.h));
  };

  // Stable identity: the page resets the zoom from an effect when the layout changes.
  const reset = useCallback(() => setZoom(IDENTITY), []);

  return {
    zoom,
    reset,
    /** True right after a drag/pinch, so the tap handler can ignore the click that ends it. */
    consumeMoved: () => {
      const m = moved.current;
      moved.current = false;
      return m;
    },
    handlers: { onPointerDown, onPointerMove, onPointerUp, onPointerCancel: onPointerUp, onWheel },
  };
}
