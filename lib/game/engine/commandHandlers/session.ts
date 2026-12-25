import { closePanels } from "../players";
import { readDebugInfo } from "../snapshot";
import { nextCameraMode } from "../state";
import { relocateToSafety, switchDifficulty, switchGameMode } from "../systems/modeSwitch";
import type { CommandHandlers } from "./types";

export const sessionCommands = {
  toggleAdvancements({ player }) {
    // A read-only progression overlay — available in any mode (even Spectator).
    player.advancementsOpen = !player.advancementsOpen;
    if (player.advancementsOpen) closePanels(player); // mutually exclusive with the inventory panel
  },

  toggleFlight({ player }) {
    // Creative only — Spectator is permanently airborne, survival can't fly.
    if (player.gameMode !== "creative" || player.isDead || player.inventoryOpen) return;
    player.isFlying = !player.isFlying;
  },

  setGameMode({ state, player, surfaceYAt }, command) {
    switchGameMode(state, player, command.mode, surfaceYAt);
  },

  setDifficulty({ state }, command) {
    switchDifficulty(state, command.difficulty);
  },

  unstuck({ state, player, surfaceYAt }) {
    if (player.isDead) return;
    relocateToSafety(state, player, surfaceYAt);
  },

  pause({ state, player, authority }) {
    // A shared world never pauses: on a server the pause menu is a purely
    // client-side overlay, so the command is ignored outright.
    if (authority === "server") return;
    // The inventory panel, death screen, and victory screen own their
    // lock-loss; only plain gameplay lock-loss (or an explicit Escape) opens
    // the pause menu. Sleeping is a brief, atomic freeze — pausing mid-fade
    // would stall the sleep timer (step early-returns on paused before sleep).
    if (player.inventoryOpen || player.advancementsOpen || player.isDead || state.sleepTimer > 0 || state.victory || player.gameOver) return;
    state.paused = true;
    closePanels(player);
  },

  resume({ state }) {
    state.paused = false;
  },

  toggleDebug({ state }) {
    state.debugOpen = !state.debugOpen;
    state.debugInfo = state.debugOpen ? readDebugInfo(state) : null;
  },

  toggleCameraView({ state }) {
    // Render-only, so it works even while dead or paused (like Minecraft F5).
    state.cameraMode = nextCameraMode(state.cameraMode);
  },

  respawn({ player }) {
    // Skip the rest of the countdown; the next step performs the respawn.
    if (player.isDead) player.respawnTimer = 0;
  },

  dismissVictory({ state }) {
    state.victory = false;
  },

  wakeUp({ state, player }) {
    // Out of bed before the fade started (multiplayer: stop waiting on the
    // others). Once the fade runs (sleepTimer > 0) the skip is committed.
    if (state.sleepTimer <= 0) player.sleeping = false;
  }
} satisfies Partial<CommandHandlers>;
