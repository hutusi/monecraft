"use client";

import { useState } from "react";
import MenuScreen from "@/components/menu/MenuScreen";
import type { UnreadableReason } from "@/lib/game/save";

type WorldUnreadableProps = {
  worldName: string;
  reason: UnreadableReason;
  onRetry: () => void;
  onBack: () => void;
  /** Present when a cloud copy could stand in for a damaged local one. Rejects if it couldn't be loaded. */
  onLoadCloud?: () => Promise<void>;
};

const EXPLANATION: Record<UnreadableReason, (world: string) => string> = {
  newer: (world) => `${world} was saved by a newer version of Monecraft. Reload the page to update, then open it again.`,
  corrupt: (world) => `The save data of ${world} is damaged.`,
  unavailable: (world) => `The save of ${world} couldn't be reached. Check your connection and that your browser allows this site to store data.`
};

/**
 * Shown instead of the game when a world exists but can't be read. Its whole job
 * is to be a dead end for writes: nothing mounts behind it, so no autosave can
 * replace the save we failed to open.
 */
export default function WorldUnreadable({ worldName, reason, onRetry, onBack, onLoadCloud }: WorldUnreadableProps) {
  const [cloudLoad, setCloudLoad] = useState<"idle" | "loading" | "failed">("idle");
  const loading = cloudLoad === "loading";

  return (
    <MenuScreen title="This world couldn't be opened">
      <div role="alert">
        <p className="menu-note">{EXPLANATION[reason](`“${worldName}”`)}</p>
        <p className="menu-note">Nothing has been changed or deleted.</p>
        {cloudLoad === "failed" && <p className="menu-note">The cloud copy couldn&apos;t be loaded. Check your connection and try again.</p>}
      </div>
      <button type="button" className="mc-button" disabled={loading} onClick={onRetry}>
        Try again
      </button>
      {onLoadCloud && (
        <button
          type="button"
          className="mc-button"
          disabled={loading}
          onClick={() => {
            setCloudLoad("loading");
            onLoadCloud().catch(() => setCloudLoad("failed")); // on success the shell remounts the world over this screen
          }}
        >
          {loading ? "Loading cloud copy…" : "Load cloud copy"}
        </button>
      )}
      <button type="button" className="mc-button" disabled={loading} onClick={onBack}>
        Back to worlds
      </button>
    </MenuScreen>
  );
}
