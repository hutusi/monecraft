"use client";

import { useEffect } from "react";
import MenuScreen from "@/components/menu/MenuScreen";
import { writeSessionPointer } from "@/lib/game/activeSession";

/** The last resort when the page itself failed to render (app/error.tsx, app/global-error.tsx). */
export default function ErrorScreen({ error }: { error: Error }) {
  useEffect(() => {
    console.error("the page failed:", error);
  }, [error]);

  // The game is fetched separately from the menu (gameBundle.ts), so a dropped
  // connection, or a new version published meanwhile, can surface here.
  const download = error.name === "ChunkLoadError";

  return (
    <MenuScreen title={download ? "The game couldn't be downloaded" : "Something went wrong"}>
      <p className="menu-note" role="alert">
        {download ? "Check your connection, then try again." : "Monecraft ran into a problem it couldn't recover from."} Your saved worlds are not affected.
      </p>
      {/* Full page loads, not in-app navigation: whatever broke shouldn't survive into the next try. */}
      <button type="button" className="mc-button" onClick={() => window.location.reload()}>
        Try again
      </button>
      <button
        type="button"
        className="mc-button"
        onClick={() => {
          // Otherwise the menu would resume the very world that may have caused this.
          writeSessionPointer(null);
          window.location.assign("/");
        }}
      >
        Back to the menu
      </button>
    </MenuScreen>
  );
}
