"use client";

import { Suspense, useCallback, useEffect, useState, type ReactNode } from "react";

/** A background tab never paints, so never runs the frames we wait for: mount anyway after this long. */
const PAINT_FALLBACK_MS = 150;

type LoadingCoverProps = {
  worldName: string;
  /** Renders the game once there is something to render; it must call `onReady` when its first frame is on screen. */
  children: ((onReady: () => void) => ReactNode) | null;
};

/**
 * The loading screen between picking a world and seeing it. Mounting the game
 * generates and lights a world in one long task during which the page can't
 * draw, so the cover has to be on screen BEFORE that starts: the game mounts
 * only after a frame with the cover in it was painted. The cover then stays —
 * the same element, so its animation (compositor-only, see menu.css) keeps
 * running through the long task — until the game reports its first frame.
 */
export default function LoadingCover({ worldName, children }: LoadingCoverProps) {
  const [painted, setPainted] = useState(false);
  const [ready, setReady] = useState(false);
  const onReady = useCallback(() => setReady(true), []);

  useEffect(() => {
    // The first callback runs just before the paint that shows the cover, the second after it.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => setPainted(true));
    });
    const fallback = setTimeout(() => setPainted(true), PAINT_FALLBACK_MS);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(fallback);
    };
  }, []);

  return (
    <>
      {/* The game is a lazy download: while it is still on its way, the cover is all there is to show. */}
      {painted && children ? <Suspense fallback={null}>{children(onReady)}</Suspense> : null}
      {ready ? null : (
        <div className="world-loading" role="status">
          <div className="world-loading-name">{worldName}</div>
          <div className="world-loading-bar" aria-hidden="true" />
          <div>Loading world…</div>
        </div>
      )}
    </>
  );
}
