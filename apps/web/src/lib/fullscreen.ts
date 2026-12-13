import { useCallback, useEffect, useState } from "react";

type FsDocument = Document & { webkitFullscreenElement?: Element | null; webkitExitFullscreen?: () => Promise<void> | void };
type FsElement = HTMLElement & { webkitRequestFullscreen?: () => Promise<void> | void };
type LockableOrientation = ScreenOrientation & { lock?: (o: "landscape" | "portrait") => Promise<void> };

const fsElement = () => document.fullscreenElement ?? (document as FsDocument).webkitFullscreenElement ?? null;

function viewportPortrait() {
  return window.innerHeight > window.innerWidth;
}

/**
 * Full screen for the viewer, locked to landscape for landscape sources where the Screen Orientation API allows it
 * (Android Chrome). Elsewhere (iPhone, desktop without lock) a CSS fallback: `rotate` tells the page to turn the
 * stage 90° while the phone is held upright, so a landscape picture still fills the screen.
 */
export function useViewerFullscreen(root: () => HTMLElement | null, landscapeSource: boolean) {
  const [active, setActive] = useState(false);
  const [portrait, setPortrait] = useState(viewportPortrait);
  const [size, setSize] = useState({ w: window.innerWidth, h: window.innerHeight });

  useEffect(() => {
    const onResize = () => {
      setPortrait(viewportPortrait());
      setSize({ w: window.innerWidth, h: window.innerHeight });
    };
    const onChange = () => {
      if (!fsElement()) {
        setActive(false);
        (screen.orientation as LockableOrientation | undefined)?.unlock?.();
      }
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("orientationchange", onResize);
    document.addEventListener("fullscreenchange", onChange);
    document.addEventListener("webkitfullscreenchange", onChange);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("orientationchange", onResize);
      document.removeEventListener("fullscreenchange", onChange);
      document.removeEventListener("webkitfullscreenchange", onChange);
    };
  }, []);

  const enter = useCallback(async () => {
    setActive(true);
    const el = root() as FsElement | null;
    try {
      if (el?.requestFullscreen) await el.requestFullscreen({ navigationUI: "hide" });
      else if (el?.webkitRequestFullscreen) await el.webkitRequestFullscreen();
    } catch {
      // Not allowed here: the CSS fallback still applies.
    }
    if (landscapeSource) {
      try {
        await (screen.orientation as LockableOrientation | undefined)?.lock?.("landscape");
      } catch {
        // No orientation lock (iOS, desktop): rotate with CSS instead.
      }
    }
  }, [root, landscapeSource]);

  const exit = useCallback(async () => {
    setActive(false);
    (screen.orientation as LockableOrientation | undefined)?.unlock?.();
    if (fsElement()) {
      const d = document as FsDocument;
      try {
        await (d.exitFullscreen ? d.exitFullscreen() : d.webkitExitFullscreen?.());
      } catch {
        // already left
      }
    }
  }, []);

  return { active, enter, exit, rotate: active && landscapeSource && portrait, size };
}
