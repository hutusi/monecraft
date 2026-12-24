"use client";

import { useEffect, useState, type ReactNode } from "react";
import LoadingCover from "@/components/LoadingCover";
import WorldUnreadable from "@/components/menu/WorldUnreadable";
import { type UnreadableReason, UnreadableSaveError } from "@/lib/game/save";
import { worldSaves } from "@/lib/game/saveStore";
import type { SaveData } from "@/lib/game/types";

/** Why opening stopped before the gate, and which copy of the save was the problem. */
export type BlockedOpen = { reason: UnreadableReason; copy: "local" | "cloud" };

type WorldSaveGateProps = {
  worldId: string;
  worldName: string;
  /** Set when opening already failed upstream: don't read, just say so. A second read can't be trusted to repeat the first one's answer. */
  blocked?: BlockedOpen;
  onRetry: () => void;
  onBack: () => void;
  /** Replaces a damaged local copy with the account's; only passed for cloud-linked worlds. */
  onLoadCloud?: () => Promise<void>;
  /** `onReady` lifts the loading screen; call it once the world is on screen. */
  children: (save: SaveData | null, onReady: () => void) => ReactNode;
};

type GateState = { kind: "loading" } | { kind: "loaded"; save: SaveData | null } | { kind: "unreadable"; reason: UnreadableReason };

/**
 * Preloads a world's SaveData so the engine boot inside useMinecraftGame stays
 * synchronous (IndexedDB reads are async; the mount callback can't await).
 * Callers key this by world id + reload nonce: a Load/Reset remount re-runs
 * the read, which the save store orders after the previous mount's enqueued
 * write (read-your-writes).
 *
 * The children mount ONLY on a definite answer — a save, or null for "no save
 * exists". A failed read used to count as null, which booted a fresh world whose
 * first autosave overwrote the one we couldn't read.
 */
export default function WorldSaveGate({ worldId, worldName, blocked, onRetry, onBack, onLoadCloud, children }: WorldSaveGateProps) {
  const [state, setState] = useState<GateState>(blocked ? { kind: "unreadable", reason: blocked.reason } : { kind: "loading" });
  useEffect(() => {
    if (blocked) return;
    let cancelled = false; // StrictMode double-invoke / fast-unmount guard
    worldSaves.read(worldId).then(
      (save) => {
        if (!cancelled) setState({ kind: "loaded", save });
      },
      (error: unknown) => {
        console.error(`world ${worldId} could not be read:`, error);
        if (!cancelled) setState({ kind: "unreadable", reason: error instanceof UnreadableSaveError ? error.reason : "unavailable" });
      }
    );
    return () => {
      cancelled = true;
    };
  }, [worldId, blocked]);

  if (state.kind === "unreadable") {
    return (
      <WorldUnreadable
        worldName={worldName}
        reason={state.reason}
        onRetry={onRetry}
        onBack={onBack}
        // Only for a damaged LOCAL copy: a newer or unreachable one is still
        // intact, and the cloud can't stand in for itself.
        onLoadCloud={blocked?.copy !== "cloud" && state.reason === "corrupt" ? onLoadCloud : undefined}
      />
    );
  }
  return <LoadingCover worldName={worldName}>{state.kind === "loaded" ? (onReady) => children(state.save, onReady) : null}</LoadingCover>;
}
