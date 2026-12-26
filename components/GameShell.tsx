"use client";

import { lazy, useCallback, useEffect, useRef, useState } from "react";
import LoadingCover from "@/components/LoadingCover";
import { loadGame, preloadGame, whenIdle } from "@/components/gameBundle";
import { joinOnlineWorld } from "@/components/joinOnlineWorld";
import { useAccount } from "@/components/useAccount";
import { useSessionLifetime } from "@/components/useSessionLifetime";
import WorldSaveGate from "@/components/WorldSaveGate";
import AccountProfileSelect from "@/components/menu/AccountProfileSelect";
import AuthScreen from "@/components/menu/AuthScreen";
import OnlineWorldSelect from "@/components/menu/OnlineWorldSelect";
import OpeningDialog, { type Opening } from "@/components/menu/OpeningDialog";
import ProfileSelect from "@/components/menu/ProfileSelect";
import WelcomeScreen from "@/components/menu/WelcomeScreen";
import WorldSelect from "@/components/menu/WorldSelect";
import { readSessionPointer, writeSessionPointer } from "@/lib/game/activeSession";
import { reconcileCloudSave, replaceWithCloudCopy, type BlockedOpen } from "@/lib/game/cloudReconcile";
import { migrateLegacySave } from "@/lib/game/legacyMigration";
import { getProfile, setActiveProfile } from "@/lib/game/profiles";
import { createWorld, deleteWorld, getWorld, readWorlds, touchWorld } from "@/lib/game/worlds";
import { requestPersistentStorage, worldSaves } from "@/lib/game/saveStore";
import { deleteOnlineWorld, type OnlineWorld } from "@/lib/online/onlineClient";
import { cloudCacheKey, cloudWorldMeta, onlineWorldMeta, profileFromOnline } from "@/lib/online/playable";
import type { OnlineProfile } from "@/lib/online/profilesClient";
import type { NetworkSession } from "@/lib/net/NetworkSession";
import { installUiTiles } from "@/lib/ui/chromeTiles";

/**
 * Top-level menu shell. Owns the screen state machine — logged out it roots at
 * the welcome gate (sign in via the dedicated auth screen, or play locally:
 * welcome -> auth | profile-select -> world-select -> play), while a signed-in
 * session skips the gate straight to the account home — and boots the legacy
 * migration once on mount. The play screen mounts MinecraftGame keyed by world
 * id + a reload nonce, so switching worlds (or Load/Reset) remounts the
 * subtree — the game effect's cleanup disposes the old engine/renderer and a
 * fresh mount boots the next world, with no page reload.
 */
type Screen =
  // The logged-out root: choose an online account or local (browser) play.
  | { name: "welcome" }
  // The dedicated sign-in / register screen behind the gate's "Sign in".
  | { name: "auth" }
  | { name: "profile-select" }
  | { name: "world-select"; profileId: string }
  | { name: "online-worlds"; profile: OnlineProfile }
  // `blocked`: opening failed before the save gate — this device's copy can't be
  // read, or there is none and the cloud one is out of reach — so there is
  // nothing safe to boot from.
  | { name: "play"; profileId: string; worldId: string; blocked?: BlockedOpen }
  // An account profile's singleplayer (sp-cloud) world: full local engine, no
  // game server — the save syncs to the account as a cloud blob.
  | { name: "play-cloud"; profile: OnlineProfile; world: OnlineWorld; blocked?: BlockedOpen }
  | { name: "play-online"; profile: OnlineProfile; world: OnlineWorld; session: NetworkSession };

/** Downloaded separately from the menu (gameBundle.ts). Rendered inside a LoadingCover, which shows until it is here and running. */
const MinecraftGame = lazy(loadGame);

export default function GameShell() {
  const [ready, setReady] = useState(false);
  const [screen, setScreen] = useState<Screen>({ name: "welcome" });
  const [reloadNonce, setReloadNonce] = useState(0);
  // Bumped on every ONLINE dimension travel: keys the play-online mount so the
  // game (engine consumers + renderer, whose dimension profile is
  // construction-time) rebuilds around the session's freshly-swapped replica.
  // The session itself — and its socket — live OUTSIDE the mount and survive.
  const [dimensionNonce, setDimensionNonce] = useState(0);
  const [opening, setOpening] = useState<Opening | null>(null);
  const { user: onlineUser, probed: authProbed, browsingLocal, setBrowsingLocal, refresh: refreshOnlineUser, signedOut } = useAccount();

  // One world is opened at a time: a second click would leak a socket, or create
  // the downloaded world twice. A ref, so that it holds within the same render.
  const busyRef = useRef(false);
  const exclusively = async (open: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    try {
      await open();
    } finally {
      busyRef.current = false;
    }
  };

  /** Settles which save a cloud-linked world opens with, behind the "Opening…" gate. */
  const reconcile = useCallback(async (localKey: string, cloudId: string, worldName: string): Promise<BlockedOpen | undefined> => {
    const gate: Opening = { kind: "opening", worldName };
    setOpening(gate);
    try {
      return await reconcileCloudSave(localKey, cloudId, async () => {
        const takeCloud = await new Promise<boolean>((choose) => setOpening({ kind: "conflict", worldName, choose }));
        setOpening(gate); // the save still has to be written: don't flash the menu
        return takeCloud;
      });
    } finally {
      setOpening(null);
    }
  }, []);

  /**
   * Open a world for play. A cloud-linked one (WorldMeta.cloudId) reconciles
   * first, then boots from disk like any other world. Not `exclusively` by
   * itself: downloading a world has to hold that from before it creates one.
   */
  const openWorld = useCallback(
    async (profileId: string, worldId: string) => {
      const world = getWorld(worldId);
      touchWorld(worldId);
      writeSessionPointer({ profileId, worldId });
      const blocked = world?.cloudId ? await reconcile(worldId, world.cloudId, world.name) : undefined;
      setReloadNonce((nonce) => nonce + 1); // "Try again" re-opens the world already on screen: remount its gate
      setScreen({ name: "play", profileId, worldId, blocked });
    },
    [reconcile]
  );

  const loadCloudCopy = async (localKey: string, cloudId: string) => {
    await replaceWithCloudCopy(localKey, cloudId);
    setScreen((current) => (current.name === "play" || current.name === "play-cloud" ? { ...current, blocked: undefined } : current));
    setReloadNonce((nonce) => nonce + 1);
  };

  const playLocal = (profileId: string, worldId: string) => exclusively(() => openWorld(profileId, worldId));

  /**
   * Open an account singleplayer world: reconcile this device's save cache
   * with the cloud blob (adopt the remote only when it advanced past our
   * cursor), then boot the full local engine — no game server involved.
   * Unlike local worlds there is no manifest entry and no session-resume
   * pointer; a reload lands back on the menu (like play-online).
   */
  const playCloud = (profile: OnlineProfile, world: OnlineWorld) =>
    exclusively(async () => {
      const blocked = await reconcile(cloudCacheKey(world), world.id, world.name);
      setReloadNonce((nonce) => nonce + 1); // see openWorld
      setScreen({ name: "play-cloud", profile, world, blocked });
    });

  /** Materialize a cloud save as a local world (linked by cloudId), then open it — the pull-on-open fills it in. */
  const downloadCloud = (profileId: string, world: OnlineWorld) =>
    exclusively(async () => {
      const { worldType, gameMode, difficulty, hardcore, worldgenVersion } = world;
      const local = createWorld(profileId, world.name, String(world.seed), { worldType, gameMode, difficulty, hardcore, worldgenVersion, cloudId: world.id });
      await openWorld(profileId, local.id);
    });

  const playOnline = (onlineProfile: OnlineProfile, world: OnlineWorld) =>
    exclusively(async () => {
      setOpening({ kind: "opening", worldName: world.name });
      try {
        // Server-initiated travel: the session has already swapped its replica;
        // remount the game around it so the renderer is rebuilt too.
        const session = await joinOnlineWorld(world, onlineProfile.id, () => setDimensionNonce((nonce) => nonce + 1));
        setScreen({ name: "play-online", profile: onlineProfile, world, session });
        setOpening(null);
      } catch (error) {
        setOpening({ kind: "failed", reason: error instanceof Error ? error.message : "connection failed" });
      }
    });

  useEffect(() => {
    installUiTiles(); // the menu chrome shares the in-game noise tiles
    migrateLegacySave();
    // Sweep any legacy localStorage save blobs into IndexedDB (idempotent,
    // copy-then-delete; picks up what migrateLegacySave just wrote too), and
    // ask for eviction protection — but only for returning players, so a
    // first-time visitor never sees Firefox's permission prompt.
    void worldSaves.migrateAll().catch(() => {});
    if (readWorlds().worlds.length > 0) requestPersistentStorage();
    // Resume the tab's world if one was being played and still exists.
    const pointer = readSessionPointer();
    const world = pointer && getProfile(pointer.profileId) ? getWorld(pointer.worldId) : null;
    const resume = async () => {
      if (!pointer || !world) return;
      // A resumed local world means the player came through the local menus —
      // quitting should walk back out through them, even for a signed-in
      // account, not jump abruptly to the account home.
      setBrowsingLocal(true);
      // Normally a reload trusts what's on this device. But a cloud-linked world
      // with nothing here (its download never landed), or nothing readable, has
      // its save in the account, so it must go through the reconcile instead of
      // booting empty.
      const missing = world.cloudId !== undefined && (await worldSaves.read(world.id).catch(() => null)) === null;
      if (missing) await openWorld(pointer.profileId, pointer.worldId);
      else setScreen({ name: "play", profileId: pointer.profileId, worldId: pointer.worldId });
    };
    // Microtask hop keeps this off the synchronous effect path (cascading-render lint).
    queueMicrotask(() => void resume().finally(() => setReady(true)));
  }, [openWorld, setBrowsingLocal]);

  useSessionLifetime(screen.name === "play-online" ? screen.session : null);

  // Fetch the game while the player is still choosing a world.
  useEffect(() => whenIdle(() => void preloadGame()), []);

  const openingDialog = <OpeningDialog opening={opening} onDismiss={() => setOpening(null)} />;

  // localStorage is read below; hold the neutral frame until we're client-side.
  if (!ready) {
    return (
      <>
        <div className="menu-screen" />
        {openingDialog}
      </>
    );
  }

  if (screen.name === "play") {
    const profile = getProfile(screen.profileId);
    const world = getWorld(screen.worldId);
    // Both exist in normal flow; a cross-tab delete drops us back to a menu.
    if (profile && world) {
      const { cloudId } = world;
      const quitToWorlds = () => {
        writeSessionPointer(null);
        setScreen({ name: "world-select", profileId: profile.id });
      };
      return (
        <>
          <WorldSaveGate
            key={`${world.id}:${reloadNonce}`}
            worldId={world.id}
            worldName={world.name}
            blocked={screen.blocked}
            onRetry={() => void playLocal(profile.id, world.id)}
            onBack={quitToWorlds}
            onLoadCloud={cloudId ? () => loadCloudCopy(world.id, cloudId) : undefined}
          >
            {(save, onReady) => (
              <MinecraftGame
                world={world}
                profile={profile}
                initialSave={save}
                onQuitToWorlds={quitToWorlds}
                onDeleteWorld={() => {
                  deleteWorld(world.id); // hardcore Game Over: erase the dead world and leave
                  quitToWorlds();
                }}
                onReloadWorld={() => setReloadNonce((nonce) => nonce + 1)}
                onFirstFrame={onReady}
              />
            )}
          </WorldSaveGate>
          {openingDialog}
        </>
      );
    }
  }

  if (screen.name === "play-cloud") {
    const backToWorlds: Screen = { name: "online-worlds", profile: screen.profile };
    const localKey = cloudCacheKey(screen.world);
    return (
      <>
        <WorldSaveGate
          key={`${localKey}:${reloadNonce}`}
          worldId={localKey}
          worldName={screen.world.name}
          blocked={screen.blocked}
          onRetry={() => void playCloud(screen.profile, screen.world)}
          onBack={() => setScreen(backToWorlds)}
          onLoadCloud={() => loadCloudCopy(localKey, screen.world.id)}
        >
          {(save, onReady) => (
            <MinecraftGame
              world={cloudWorldMeta(screen.world, screen.profile.id)}
              profile={profileFromOnline(screen.profile)}
              initialSave={save}
              onQuitToWorlds={() => setScreen(backToWorlds)}
              onDeleteWorld={() => {
                // Hardcore game-over: delete the cloud world (row + blob), then this
                // device's save cache — only after the server confirmed, so a failed
                // delete (offline) leaves a still-playable world in the list rather
                // than a hollow one that re-downloads its own game-over.
                void deleteOnlineWorld(screen.world.id).then((deleted) => {
                  if (deleted) void worldSaves.remove(localKey).catch(() => {});
                });
                setScreen(backToWorlds);
              }}
              onReloadWorld={() => setReloadNonce((nonce) => nonce + 1)}
              onFirstFrame={onReady}
            />
          )}
        </WorldSaveGate>
        {openingDialog}
      </>
    );
  }

  if (screen.name === "play-online") {
    // Quit returns to the account profile's online worlds. The shell owns the
    // session's lifetime (dimension travel remounts the game around the SAME
    // live socket): useSessionLifetime ends it once this screen is left.
    const backToWorlds: Screen = { name: "online-worlds", profile: screen.profile };
    return (
      <LoadingCover key={`online:${screen.world.id}:${dimensionNonce}`} worldName={screen.world.name}>
        {(onReady) => (
          <MinecraftGame
            world={onlineWorldMeta(screen.world, screen.profile.id)}
            profile={profileFromOnline(screen.profile)}
            initialSave={null} // the server owns the world; nothing is read locally
            online={screen.session}
            onQuitToWorlds={() => setScreen(backToWorlds)}
            onDeleteWorld={() => {
              // Hardcore game-over: actually delete the shared world on the server
              // (owner-gated; a member just leaves), then return to the list.
              void deleteOnlineWorld(screen.world.id);
              setScreen(backToWorlds);
            }}
            onReloadWorld={() => setScreen(backToWorlds)}
            onFirstFrame={onReady}
          />
        )}
      </LoadingCover>
    );
  }

  if (screen.name === "world-select") {
    const profile = getProfile(screen.profileId);
    if (profile) {
      return (
        <>
          <WorldSelect
            profile={profile}
            onPlay={(worldId) => void playLocal(profile.id, worldId)}
            onDownloadCloud={(world) => void downloadCloud(profile.id, world)}
            cloudEnabled={onlineUser !== null}
            onBack={() => setScreen({ name: "profile-select" })}
          />
          {openingDialog}
        </>
      );
    }
  }

  if (screen.name === "online-worlds") {
    return (
      <>
        <OnlineWorldSelect
          profile={screen.profile}
          onPlayOnline={(world) => void playOnline(screen.profile, world)}
          onPlayCloud={(world) => void playCloud(screen.profile, world)}
          onBack={() => setScreen({ name: "profile-select" })}
        />
        {openingDialog}
      </>
    );
  }

  // The root menus are auth-aware: a signed-in account gets its account home
  // (unless it stepped through the local-worlds door), a logged-out visitor
  // roots at the welcome gate — sign in on the dedicated screen, or browse the
  // local (browser) profiles.
  const accountMode = onlineUser !== null;
  if (accountMode && !browsingLocal) {
    return (
      <AccountProfileSelect
        user={onlineUser}
        onPlay={(profile) => setScreen({ name: "online-worlds", profile })}
        onPlayLocally={() => {
          // Set the screen too: it may still read "welcome"/"auth", which
          // would bounce the door back to the gate instead of the local list.
          setBrowsingLocal(true);
          setScreen({ name: "profile-select" });
        }}
        onSignedOut={() => {
          signedOut();
          setScreen({ name: "welcome" }); // sign-out lands on the gate
        }}
      />
    );
  }

  if (screen.name === "auth") {
    return <AuthScreen onAuthChange={refreshOnlineUser} onBack={() => setScreen({ name: "welcome" })} />;
  }

  if (screen.name === "welcome") {
    // Hold the neutral frame until the session probe answers — a signed-in
    // reload goes straight to the account home above, never a gate flash.
    if (!authProbed) return <div className="menu-screen" />;
    return <WelcomeScreen onSignIn={() => setScreen({ name: "auth" })} onPlayLocally={() => setScreen({ name: "profile-select" })} />;
  }

  return (
    <ProfileSelect
      onPlay={(profileId) => {
        setActiveProfile(profileId);
        setScreen({ name: "world-select", profileId });
      }}
      onBackToAccount={accountMode ? () => setBrowsingLocal(false) : undefined}
      onBackToWelcome={accountMode ? undefined : () => setScreen({ name: "welcome" })}
    />
  );
}
