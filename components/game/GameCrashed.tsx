import { AUTOSAVE_INTERVAL_MS } from "@/lib/game/config";

type GameCrashedProps = {
  /** True when the simulation itself failed: what it left in memory can't be trusted, so the last save stands. */
  rewinds: boolean;
  /** Absent for online worlds, which live on the server and are re-entered from the world list. */
  onReload?: () => void;
  onQuitToWorlds: () => void;
};

/** Replaces the game after an unexpected error in its loop, which used to freeze the picture without a word. */
export default function GameCrashed({ rewinds, onReload, onQuitToWorlds }: GameCrashedProps) {
  return (
    <div className="game-root">
      <div className="renderer-error" role="alert">
        <h2>The game stopped unexpectedly</h2>
        {!onReload ? (
          <p>Your world is safe on the server. You can join it again from the world list.</p>
        ) : rewinds ? (
          <p>To keep your world safe, it will reopen from its last save, at most {AUTOSAVE_INTERVAL_MS / 1000} seconds earlier.</p>
        ) : (
          <p>Reload the world to pick up where you left off.</p>
        )}
        <div className="menu-confirm-actions">
          {onReload && (
            <button type="button" className="mc-button" onClick={onReload}>
              Reload world
            </button>
          )}
          <button type="button" className="mc-button" onClick={onQuitToWorlds}>
            Back to worlds
          </button>
        </div>
      </div>
    </div>
  );
}
