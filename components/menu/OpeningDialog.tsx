/** What stands between choosing a world and playing it. One at a time. */
export type Opening =
  | { kind: "opening"; worldName: string }
  | { kind: "failed"; reason: string }
  /** Neither the local nor the cloud save is known to be newer: the player picks. */
  | { kind: "conflict"; worldName: string; choose: (takeCloud: boolean) => void };

/** Shown over whichever menu the world was opened from. */
export default function OpeningDialog({ opening, onDismiss }: { opening: Opening | null; onDismiss: () => void }) {
  if (!opening) return null;
  switch (opening.kind) {
    case "opening":
      return (
        <div className="net-modal" role="status">
          <div className="net-modal-box">Opening “{opening.worldName}”…</div>
        </div>
      );
    case "failed":
      return (
        <div className="net-modal" role="alertdialog" aria-label="Connection failed">
          <div className="net-modal-box">
            <p>Couldn&apos;t join: {opening.reason}</p>
            <button type="button" className="mc-button" onClick={onDismiss}>
              OK
            </button>
          </div>
        </div>
      );
    case "conflict":
      return (
        <div className="net-modal" role="alertdialog" aria-label="Cloud save conflict">
          <div className="net-modal-box">
            <p>
              “{opening.worldName}” may have changed on another device since this one last synced, and we can&apos;t tell which is newer. Keep this
              device&apos;s version, or load the cloud copy?
            </p>
            <div className="menu-confirm-actions">
              <button type="button" className="mc-button" onClick={() => opening.choose(false)}>
                Keep this device
              </button>
              <button type="button" className="mc-button" onClick={() => opening.choose(true)}>
                Load cloud copy
              </button>
            </div>
          </div>
        </div>
      );
  }
}
