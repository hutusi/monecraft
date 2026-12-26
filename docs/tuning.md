# Tuning & Balance

Every gameplay tunable lives in one place: [`lib/game/config.ts`](../lib/game/config.ts).
Each constant there carries a one-line comment; this guide is the companion that
groups them by **what they affect**, names the **system that reads each**, and
flags the **balance trade-offs** and the few that are **save-sensitive**.

To rebalance, edit `config.ts` — not the systems. Item-level numbers (a pickaxe's
power, a sword's damage, a food's hunger) are **not** here; they live with the
content in [`items.ts`](../lib/game/items.ts) (see the [reference](reference.md)).
Worldgen constants live in the frozen `GEN` object in
[`generation.ts`](../lib/world/generation.ts) and are pinned by hash tests — see
[testing.md](testing.md).

## Player feel — physics & movement

`GRAVITY`, `JUMP_VELOCITY`, `WALK_SPEED`, `SPRINT_SPEED`, `CROUCH_SPEED`,
`STEP_UP_HEIGHT`, `PLAYER_HEIGHT`, `PLAYER_HALF_WIDTH`, `EYE_HEIGHT`,
`WORLD_BORDER_PADDING`.

Read by `systems/playerMotion.ts`. These set the moment-to-moment feel.
`JUMP_VELOCITY` vs `GRAVITY` together fix jump height (currently a ~1-block hop);
raise gravity for a snappier, heavier fall. `SPRINT_SPEED` is deliberately far
above `WALK_SPEED` so sprinting feels like a meaningful choice (and it's what burns
hunger fastest). `PLAYER_HALF_WIDTH`/`PLAYER_HEIGHT` are also the collision box, so
changing them affects which gaps the player fits through. `STEP_UP_HEIGHT` (0.55)
is how tall a rise grounded walking climbs without a jump — 0.5 shapes (slabs,
stairs) step, full blocks don't; push it to 1.0+ and jumping stops mattering on
land at all, which changes the whole terrain game.

## Touch feel

`TOUCH_LOOK_SENSITIVITY`, `TOUCH_TAP_MAX_MS`, `TOUCH_TAP_SLOP_PX`,
`TOUCH_HOLD_MINE_MS`, `TOUCH_JOYSTICK_RADIUS_PX`, `TOUCH_JOYSTICK_DEADZONE`,
`TOUCH_SPRINT_DOUBLE_TAP_MS`, `TOUCH_LONGPRESS_TOOLTIP_MS`.

Read by `lib/game/input/touchInputController.ts` (and the tooltip constant by
`components/game/ItemTooltip.tsx`). These are deliberately config-side so
on-device tuning is a one-line change with no system edits — they shipped as
educated guesses pending the real-device pass. `TOUCH_LOOK_SENSITIVITY` (0.0042,
~2× the mouse) trades thumb travel against precision. `TOUCH_TAP_SLOP_PX` (12)
is the tap/drag boundary: raise it and camera nudges start counting as attacks;
lower it and honest taps on a bumpy bus become drags. `TOUCH_HOLD_MINE_MS`
deliberately equals `TOUCH_TAP_MAX_MS` (220) so there is no ambiguous gap where
a lift is neither tap nor mine. `TOUCH_JOYSTICK_DEADZONE` (0.18) absorbs resting
thumb tremor; too high and small corrections stop registering.

## Vehicles

`VEHICLE_BOARD_REACH`, `VEHICLE_TURN_RATE`, `VEHICLE_DISMOUNT_RADIUS`,
`RAFT_SPEED`, `RAFT_HALF_WIDTH`, `RAFT_HALF_LENGTH`, `SHIP_SPEED`,
`SHIP_HALF_WIDTH`, `SHIP_HALF_LENGTH`, `MINECART_SPEED`, `MINECART_BOOST_SPEED`,
`MINECART_ACCEL`, `MINECART_FRICTION`, `MINECART_BRAKE_DECEL`,
`MINECART_HALF_WIDTH`, `MINECART_HALF_LENGTH`, `MINECART_RIDE_HEIGHT`,
`MAX_VEHICLES`.

Read by `systems/vehicles.ts`. Rafts are intentionally compact and slow; ships
are larger and faster. The half-width/half-length values are both gameplay
footprints and water-support checks, so raising them makes a vehicle feel larger
but also requires more open water to place and move. `VEHICLE_TURN_RATE` controls
steering responsiveness while mounted, and `VEHICLE_DISMOUNT_RADIUS` is the search
radius for a safe crouch dismount beside the vehicle. `MAX_VEHICLES` (64) caps how
many placed vehicles a world can hold — placement is refused (with a denial
cue) at the cap, which bounds save size since creative placement never consumes
the item.

The minecart is rail-guided, so its dials shape acceleration, not steering.
`MINECART_SPEED` (6) is the rider-throttled cruise cap on plain rail and
`MINECART_BOOST_SPEED` (11) the cap while a lit powered rail drives the cart —
widening that gap makes powered track feel more worth building. `MINECART_ACCEL`
(8/s²) is how fast either cap is approached, `MINECART_FRICTION` (1.5/s²) how
quickly a coasting cart bleeds off (lower = longer unpowered launcher runs), and
`MINECART_BRAKE_DECEL` (14/s²) both the rider's brake and the unpowered
powered-rail stopper — keep it well above `MINECART_ACCEL` or "brakes" feel
mushy. `MINECART_RIDE_HEIGHT` (0.1) floats the cart just above the 0.09-tall
rail shape.

## Game modes — flight

`FLY_SPEED`, `FLY_DOUBLE_TAP_WINDOW_SECONDS`.

Used by the flight path in `systems/playerMotion.ts` and the double-tap detector
in `input/inputController.ts`. `FLY_SPEED` is the vertical climb/descend speed
while flying (Creative and Spectator); horizontal speed still comes from
`WALK_SPEED`/`SPRINT_SPEED`. `FLY_DOUBLE_TAP_WINDOW_SECONDS` is how close two
`Space` presses must be to toggle flight — raise it if a double-tap feels hard to
trigger, lower it if flight toggles by accident while bunny-hopping. (The modes
themselves and their gates live in `lib/game/gameModes.ts`, not `config.ts`.)

## Survival pressure — the main difficulty dial

`MAX_HEARTS`, `MAX_HUNGER`, `RESPAWN_SECONDS`, `HEALTH_REGEN_INTERVAL_SECONDS`,
`REGEN_MIN_HUNGER`, `SPRINT_MIN_HUNGER`, `SPRINT_BLOCKS_PER_HUNGER`,
`WALK_BLOCKS_PER_HUNGER`, `JUMPS_PER_HUNGER`, `STARVATION_INTERVAL_SECONDS`,
`STARVATION_HP`, `WATER_DAMAGE_DELAY_SECONDS`, `WATER_DAMAGE_INTERVAL_SECONDS`,
`WATER_DAMAGE_HP`.

Read by `systems/playerStats.ts` (drain + regen) and `systems/playerLife.ts`
(respawn). This group is where "how hard is it to stay alive" is set. The
`*_PER_HUNGER` budgets control how fast activity drains food — lower numbers = more
eating. The two gates are the key feedback loop: you must stay above
`REGEN_MIN_HUNGER` (12) to heal and above `SPRINT_MIN_HUNGER` (6) to sprint, so
hunger pressure indirectly throttles both combat recovery and escape speed. Keep
`REGEN_MIN_HUNGER > SPRINT_MIN_HUNGER` so there's a "can run but can't heal" band.
Water exposure is continuous body-midpoint immersion: leaving water resets both
timers. After `WATER_DAMAGE_DELAY_SECONDS` (60), environmental damage bypasses
armor every `WATER_DAMAGE_INTERVAL_SECONDS` (1) for `WATER_DAMAGE_HP` (3 HP = 1.5
hearts). These counters are transient and reset on reload/respawn.
**Starvation** is the consequence of a fully-empty hunger bar: once `hunger` hits
0, `STARVATION_HP` (1 HP) is lost every `STARVATION_INTERVAL_SECONDS` (4) down to a
**difficulty-scaled floor** (see below) — these two constants are the cadence; the
floor is the per-level dial.

## Difficulty — Peaceful / Easy / Normal / Hard

The per-level multipliers live in `lib/game/difficulties.ts` (accessor functions,
not `config.ts` constants — the _base_ values they bend stay in `config.ts`). It is
an axis orthogonal to game mode, picked at world creation and switchable in the
pause menu; the spawn directors and mob AI read `state.difficulty` every tick.

| Dial (accessor)                       | Peaceful | Easy | Normal | Hard |
| ------------------------------------- | -------- | ---- | ------ | ---- |
| `hostilesSpawn`                       | no       | yes  | yes    | yes  |
| `mobDamageMultiplier` (×hit)          | —        | 0.5  | 1      | 1.5  |
| `hostileSpawnIntervalScale`           | —        | 1.5  | 1      | 0.6  |
| `hostileCapScale` (×`HOSTILE_CAP` 16) | 0        | 8    | 16     | 24   |
| `regenIntervalScale` (×regen)         | 0.5      | 1    | 1      | 1    |
| `starvationFloorHp` (HP floor)        | never    | 10   | 1      | 0    |

Read by `systems/spawnDirector.ts` (the spawn gate + cadence/cap scales),
`systems/mobAI.ts` (the per-hit damage scale, applied at the strike — templates are
never mutated), and `systems/playerStats.ts` (faster Peaceful regen + the
starvation floor). **Peaceful** also despawns existing hostiles the moment you
switch to it (`switchDifficulty` in `systems/modeSwitch.ts`). Note these dials are independent of
game mode: Peaceful stops hostile _spawns_ regardless of mode, while damage/threat
still gate on the mode (Creative is invulnerable at any difficulty). The **Hardcore**
flag (a per-world boolean, not a tunable) forces this dial to Hard and locks it — see
`docs/architecture.md` for the permadeath/game-over flow.

## Cave hazards — lava & drowning

`LAVA_DAMAGE_INTERVAL_SECONDS`, `LAVA_DAMAGE_HP`, `LAVA_BURN_SECONDS`,
`MAX_OXYGEN`, `OXYGEN_HOLD_SECONDS`, `OXYGEN_REFILL_SECONDS`,
`OXYGEN_DROWN_INTERVAL_SECONDS`, `OXYGEN_DROWN_HP`.

Read by `systems/playerStats.ts` (`tickLavaExposure`, `tickOxygen`), both on the
armor-bypassing damage path. **Lava** burns the instant you touch it (no grace
period, unlike water) for `LAVA_DAMAGE_HP` (6 = 3 hearts) every
`LAVA_DAMAGE_INTERVAL_SECONDS` (0.5) and keeps burning `LAVA_BURN_SECONDS` (3)
after you escape — the deep-cave death trap. Lava is solid, so contact is checked
underfoot/at the body, not by immersion. **Drowning** keys on the head: the
bubble meter drains over `OXYGEN_HOLD_SECONDS` (15) while the eye cell is
underwater, then deals `OXYGEN_DROWN_HP` (2) every `OXYGEN_DROWN_INTERVAL_SECONDS`
(1); surfacing refills it over `OXYGEN_REFILL_SECONDS` (1.5). This is separate
from the body-keyed 60 s water-exposure timer above — wading chest-deep never
drowns you. All these counters are transient (reset on reload/respawn).

Lighting itself has no `config.ts` tunables: the per-voxel light propagation is
in [`lib/world/lighting.ts`](../lib/world/lighting.ts) (block opacity/emission and
the 0–15 levels), and the cave-darkness floor + torch tint are shader constants in
[`GameRenderer.ts`](../lib/game/render/GameRenderer.ts) (`SKY_LIGHT_FLOOR`,
`TORCH_TINT`).

## Status effects & potions

`EFFECT_SPEED_DURATION`/`EFFECT_SPEED_MULTIPLIER`,
`EFFECT_STRENGTH_DURATION`/`EFFECT_STRENGTH_BONUS`,
`EFFECT_REGEN_DURATION`/`EFFECT_REGEN_INTERVAL`/`EFFECT_REGEN_HP`,
`EFFECT_FIRE_RESIST_DURATION`, `EFFECT_WATER_BREATHING_DURATION`,
`EFFECT_HASTE_DURATION`/`EFFECT_HASTE_MULTIPLIER`,
`EFFECT_RESISTANCE_DURATION`/`EFFECT_RESISTANCE_MULTIPLIER`,
`EFFECT_JUMP_BOOST_DURATION`/`EFFECT_JUMP_BOOST_VELOCITY`,
`POISON_DURATION`/`POISON_INTERVAL`/`POISON_HP`/`POISON_FLOOR_HP`,
`ROTTEN_FLESH_POISON_CHANCE`.

Read by `systems/statusEffects.ts` (and the seams it feeds: `playerMotion.ts`
for speed and jump-boost, the `attack` handler in `commandHandlers/world.ts` for strength,
`mining.ts` for haste, `playerLife.ts` for resistance, and the gated
`tickLavaExposure`/`tickOxygen` for fire-resist/water-breathing). The
`*_DURATION` values are how long a drunk potion lasts (default Minecraft-ish:
buffs 3:00, Regeneration 0:45). **Strength** adds `EFFECT_STRENGTH_BONUS` (3) flat
melee damage; **Speed** multiplies movement by `EFFECT_SPEED_MULTIPLIER` (1.2);
**Haste** multiplies mining speed by `EFFECT_HASTE_MULTIPLIER` (1.4);
**Resistance** scales incoming armor-mitigated _combat_ damage by
`EFFECT_RESISTANCE_MULTIPLIER` (0.8) — environmental/poison damage is untouched;
**Jump Boost** adds `EFFECT_JUMP_BOOST_VELOCITY` (2.0) to the jump launch (chosen
to stay under the fall-damage threshold on flat ground);
**Regeneration** heals `EFFECT_REGEN_HP` (1) every `EFFECT_REGEN_INTERVAL` (1.5 s)
on its **own** accumulator, ignoring the hunger gate. **Poison** ticks `POISON_HP`
(1) every `POISON_INTERVAL` (1.25 s) but floors at `POISON_FLOOR_HP` (1) so it can
never kill; eating rotten flesh inflicts it with probability
`ROTTEN_FLESH_POISON_CHANCE` (0.8) for `POISON_DURATION` (8 s). Brewing reagent
costs are balanced in `recipes.ts`, not here. Lengthen the buffs or cut the poison
odds to make the system gentler; the reagent map is the economic dial.

## XP & enchanting

`XP_PER_LEVEL`, `FISHING_XP`, `ENCHANT_MAX_LEVEL`, `ENCHANT_COST_LEVELS`,
`SHARPNESS_DAMAGE_PER_LEVEL`, `POWER_DAMAGE_PER_LEVEL`, `PUNCH_KNOCKBACK_PER_LEVEL`,
`KNOCKBACK_PER_LEVEL`, `LOOTING_BONUS_PER_LEVEL`, `PROTECTION_DEFENSE_PER_LEVEL`,
`FEATHER_FALLING_REDUCE_PER_LEVEL`, `FEATHER_FALLING_MAX_REDUCTION`,
`EFFICIENCY_SPEED_PER_LEVEL`, `FORTUNE_BONUS_PER_LEVEL`,
`UNBREAKING_SKIP_PER_LEVEL`, `MENDING_MAX_LEVEL`, `MENDING_REPAIR_PER_XP`.

XP banks as points; `XP_PER_LEVEL` (10) points make one level. The per-mob and
per-ore XP tables live in `mobXp.ts` / `systems/xp.ts` (not here, like
`mobLoot.ts`); `FISHING_XP` (2) is the per-catch reward. Enchanting costs
`ENCHANT_COST_LEVELS` (3) levels per application, up to `ENCHANT_MAX_LEVEL` (3).
Each enchant is a flat per-level modifier read at one seam:
Sharpness `+SHARPNESS_DAMAGE_PER_LEVEL` (2) melee damage (`combat.ts` dispatch),
Power `+POWER_DAMAGE_PER_LEVEL` (2) and Punch `+PUNCH_KNOCKBACK_PER_LEVEL` (0.25)
on a fired arrow (bow-only via the enchant's `itemIds`, read in `tryFireBow`),
Knockback `+KNOCKBACK_PER_LEVEL` (0.4) on the melee shove (added to
`MELEE_KNOCKBACK_IMPULSE` in `tryAttackMob`), Looting up to
`LOOTING_BONUS_PER_LEVEL` (1) extra of each mob drop per level (rolled in
`rollMobDrops`; the killing **melee** weapon's level is forwarded through the
kill callback, so indirect kills — arrows, thrown spears, explosions — apply
none), Protection
`+PROTECTION_DEFENSE_PER_LEVEL` (2) defense (`equippedDefense` →
`armorReduction`), Feather Falling `−FEATHER_FALLING_REDUCE_PER_LEVEL` (0.15)
fall damage per level on worn boots, capped at `FEATHER_FALLING_MAX_REDUCTION`
(0.8) (read in `tickPlayerMotion`), Efficiency
`×(1 + EFFICIENCY_SPEED_PER_LEVEL × level)` mining speed (`miningSpeed`),
Fortune up to `FORTUNE_BONUS_PER_LEVEL` (1) extra ore per level on an ore mined
(rolled in `rollBlockDrops`), Unbreaking a `UNBREAKING_SKIP_PER_LEVEL` (0.2)
skip-chance per level (`consumeToolDurability`/`consumeEquippedArmorDurability`),
and Mending (`MENDING_MAX_LEVEL` 1, binary) diverting gained XP to repair
`MENDING_REPAIR_PER_XP` (2) durability per point on the held/worn item (`mendXp`,
read once in `awardXp`). Lower the costs or raise the magnitudes for faster
progression; the XP-source tables are the earning dial.

## Anvil & grindstone

`ANVIL_COMBINE_COST_LEVELS`, `ANVIL_REPAIR_COST_LEVELS`, `ANVIL_RENAME_COST_LEVELS`,
`ANVIL_REPAIR_BONUS_PCT`, `ANVIL_MATERIAL_REPAIR_PCT`, `CUSTOM_NAME_MAX_LEN`,
`GRINDSTONE_REFUND_XP_PER_LEVEL`.

The anvil spends XP levels to maintain gear (`lib/game/anvil.ts`, applied in
`engine/commandHandlers/stations.ts`): **combine** a duplicate for `ANVIL_COMBINE_COST_LEVELS` (4) —
the two durabilities add together plus a `ANVIL_REPAIR_BONUS_PCT` (0.12 × max) bonus,
and enchantments merge at the higher level; **material repair** for
`ANVIL_REPAIR_COST_LEVELS` (1) restores `ANVIL_MATERIAL_REPAIR_PCT` (0.25 × max)
durability per material unit; **rename** for `ANVIL_RENAME_COST_LEVELS` (1) sets a
custom name capped at `CUSTOM_NAME_MAX_LEN` (32). The grindstone is the inverse — it
**strips** all enchantments and refunds `GRINDSTONE_REFUND_XP_PER_LEVEL` (5) XP points
per level removed (`lib/game/grindstone.ts`). Raise the repair percentages or lower
the costs to make upkeep cheaper; raise the grindstone refund to make disenchanting
more rewarding. The repair-material map (which material mends which gear) lives in
`REPAIR_MATERIAL_BY_ITEM` in `items.ts`.

## Danger — day-night & the mob director

`DAY_CYCLE_SECONDS`, `HOSTILE_SPAWN_BELOW_DAYLIGHT`, `SPIDER_AGGRO_BELOW_DAYLIGHT`,
`HOSTILE_BURN_ABOVE_DAYLIGHT`, `HOSTILE_SPAWN_INTERVAL_SECONDS`, `HOSTILE_CAP`,
`HOSTILE_SPAWN_MIN_RADIUS`, `SPAWNER_INTERVAL_SECONDS`, `SPAWNER_ACTIVATION_RADIUS`,
`SPAWNER_LOCAL_CAP`.

Read by `systems/dayNight.ts`, `systems/spawnDirector.ts`, and `systems/mobAI.ts`.
`DAY_CYCLE_SECONDS` (240) sets the whole rhythm — a shorter day means more frequent
nights and more pressure. The three daylight thresholds are a **documented engine
invariant** (daylight ranges 0.04–1.0; see architecture.md): hostiles spawn below
0.28, spiders turn hostile below 0.42, and exposed hostiles burn above 0.72. Keep
them ordered `spawn ≤ spider_aggro` and `burn` well above both, or mobs will spawn
into instant sunlight. `HOSTILE_CAP` × `HOSTILE_SPAWN_INTERVAL_SECONDS` bounds how
crowded a night gets — but both are **scaled by difficulty** (`hostileCapScale` /
`hostileSpawnIntervalScale`; Peaceful disables hostile spawning outright — see the
Difficulty section). `HOSTILE_SPAWN_MIN_RADIUS` (16) is the standoff every hostile
spawn (initial + night trickle) keeps from the player, so nothing — least of all a
creeper — can appear point-blank. Tests aim daylight explicitly (a `calmDaytime`
helper) to avoid first-night aggro.

**Dungeon spawners** are a separate, time-independent danger source: while the
player is within `SPAWNER_ACTIVATION_RADIUS` (16) of an intact spawner, it drips
one hostile every `SPAWNER_INTERVAL_SECONDS` (8) up to `SPAWNER_LOCAL_CAP` (6)
clustered nearby — all still under the shared `HOSTILE_CAP`. Lower the interval or
raise the local cap to make dungeons nastier. The dungeon count itself is a
worldgen constant (`GEN.dungeonCount`, see below).

## Weather (cosmetic)

`WEATHER_CYCLE_SECONDS`, `WEATHER_RAIN_FRACTION`.

Read by `systems/weather.ts`. Purely visual/audio — weather **does not** touch
spawning, daylight, or any balance dial. Time is split into `WEATHER_CYCLE_SECONDS`
(180) windows, and a seeded hash of the window index makes `WEATHER_RAIN_FRACTION`
(~0.35, so roughly one window in three) precipitate, with the player's biome
choosing the form (snow in the mountains, clear in desert/ocean, rain elsewhere).
`state.weather` is transient — never saved. Raise the fraction for a wetter world;
shorten the cycle for more frequent, briefer showers.

## Progression — mining & combat reach

`MINE_REACH`, `MINING_RATE`, `BARE_HAND_MINE_POWER`, `FIST_DAMAGE`, `ATTACK_REACH`,
`ATTACK_AIM_DOT`, `MELEE_KNOCKBACK_IMPULSE`, `MELEE_REWIND_MAX_MS`, `SPEAR_MELEE_REACH`,
`SPEAR_THROW_SPEED`, `SPEAR_THROW_GRAVITY`, `SPEAR_THROW_LIFETIME_SECONDS`,
`SPEAR_STUCK_SECONDS`, `SPEAR_THROW_COOLDOWN_SECONDS`, `SPEAR_HIT_RADIUS`.

Read by `systems/mining.ts`, `systems/combat.ts`, and `systems/spears.ts`.
`MINING_RATE` × a tool's
`minePower` (from `items.ts`) ÷ block hardness = break time, so this constant scales
_all_ mining globally while item tiers scale it per-tool. Note the deliberate
asymmetry: `MINE_REACH` (7) is longer than `ATTACK_REACH` (4.5) — you can dig
farther than you can punch. `ATTACK_AIM_DOT` (0.89) is how precisely the crosshair
must point at a mob to hit it — lower is more forgiving. `MELEE_KNOCKBACK_IMPULSE`
(0.75) is the base horizontal shove a melee hit gives a mob — the Knockback
enchantment adds to it. The per-ore **tool-tier
gate** itself lives in `systems/mining.ts` (`canMineBlock`), not config. Spears
override only melee reach; their projectile speed, gravity, lifetime, cooldown,
terrain embed duration, and collision radius are global, while tier
damage/durability live in `items.ts`.

`MELEE_REWIND_MAX_MS` (900, **online only**) is how far back the game server may
rewind melee target selection toward a high-ping attacker's stamped view of the
world — the max interpolation delay (450 ms) plus a generous half-RTT budget.
Raising it forgives more lag; lowering it makes laggy players whiff on moving
mobs again. The trade-off is the ghost-hit window: other players can see a mob
struck up to this long after it visibly moved away. Single-player never rewinds.
The server's history ring depth derives from it (`server/mobHistory.ts`), and a
related room constant, `MELEE_ATTACKS_PER_SECOND` (12, `server/room.ts`), caps
attack spam so the rewind window can't be trawled with varied stamps.

## Ranged combat & endgame

Arrows: `ARROW_SPEED`, `ARROW_GRAVITY`, `ARROW_TTL`, `ARROW_HIT_RADIUS`,
`ARROW_MAX_SUBSTEPS`, `ARROW_MAX_SEGMENT`.
Bow: `BOW_ARROW_DAMAGE`, `BOW_KNOCKBACK`, `BOW_COOLDOWN_SECONDS`, `BOW_DURABILITY_PER_SHOT`.
Ranged mobs: `SKELETON_STANDOFF_MIN/MAX`, `SKELETON_ARROW_DAMAGE`, `SKELETON_ARROW_SPEED`,
`SKELETON_FIRE_VGAP`, `SKELETON_LEAD_FACTOR`, `MOB_ARROW_KNOCKBACK`.
Hostile health: `HOSTILE_MOB_HP` (shared by zombie, skeleton, spider, and
creeper). Boss: `BOSS_HP`, `BOSS_MELEE_REACH`,
`BOSS_MELEE_DAMAGE`, `BOSS_ARROW_DAMAGE`,
`BOSS_ARROW_SPEED`, `BOSS_SPREAD`, `BOSS_SUMMON_RADIUS`, `BOSS_MINION_CAP`,
`BOSS_SUMMON_INTERVAL_SECONDS`.

Read by `systems/projectileAI.ts`, `systems/combat.ts`, and `systems/mobAI.ts`.
`ARROW_GRAVITY` (14) is below the player's `GRAVITY` (26) so arrows fly flatter and
read clearly; `ARROW_MAX_SEGMENT`/`ARROW_MAX_SUBSTEPS` bound the per-frame anti-tunnel
substepping (raise the substep cap only if very fast arrows ever slip past thin mobs).
`BOW_COOLDOWN_SECONDS` is the fire rate; bow/Dragon-Sword durability and damage live in
`items.ts`. The skeleton standoff band is the kite distance — widen it to make archers
harder to corner. `HOSTILE_MOB_HP` (100) sets ordinary hostile durability, while
`BOSS_HP` (1000) makes the boss a sustained fight. `BOSS_MINION_CAP` and the shared
`HOSTILE_CAP` together bound how crowded it gets (the
boss summon itself bypasses the spawn-director cap so the fight always starts).

## Explosions, creepers & TNT

Explosion: `EXPLOSION_DAMAGE_PER_POWER`.
Creeper: `CREEPER_EXPLOSION_POWER`, `CREEPER_FUSE_SECONDS`, `CREEPER_FUSE_RANGE`,
`CREEPER_ABORT_RANGE`.
TNT: `TNT_EXPLOSION_POWER`, `TNT_FUSE_SECONDS`, `TNT_CHAIN_FUSE_MIN_SECONDS`,
`TNT_CHAIN_FUSE_MAX_SECONDS`.

Read by `systems/explosion.ts` and `systems/mobAI.ts`. A blast's **power** is its
block-destruction radius; it also damages out to **twice** that radius. Peak
(point-blank) damage is `power × EXPLOSION_DAMAGE_PER_POWER` (6), tapering linearly
to the edge — so raising a power both widens the crater and hits harder. Per-block
`blastResistance` (which blocks survive a given strength) and the unbreakable set
(bedrock/spawner/lava) live in `explosion.ts`, not config. `CREEPER_FUSE_RANGE`
arms the fuse; `CREEPER_ABORT_RANGE` (larger) defuses it when you flee. `TNT_*`
fuses gate the lit delay and the randomized chain delay that ripples one blast into
the next. Damage uses the armor-aware path, so armor still mitigates a blast.

## Farming & breeding pace

Farming: `RANDOM_TICK_INTERVAL_SECONDS`, `RANDOM_TICK_SAMPLES`, `RANDOM_TICK_RADIUS`,
`CROP_GROWTH_CHANCE`, `GRASS_SEED_DROP_CHANCE`.
Living world: `SAPLING_GROWTH_CHANCE`, `LEAVES_SAPLING_DROP_CHANCE`,
`GRASS_SPREAD_CHANCE`, `BONE_MEAL_PER_BONE`, `BONE_MEAL_CROP_STAGES_MAX`.
Breeding: `BREED_FED_WINDOW_SECONDS`, `BREED_PARTNER_RADIUS`,
`BREED_CHECK_INTERVAL_SECONDS`, `BABY_GROW_SECONDS`, `BABY_SCALE`, `PASSIVE_CAP`.

Read by `systems/randomTicks.ts` and `systems/breeding.ts`. The random-tick group
controls crop growth statistically: each interval samples `RANDOM_TICK_SAMPLES`
columns within `RANDOM_TICK_RADIUS` of the player and advances eligible crops with
`CROP_GROWTH_CHANCE` probability — together ≈ 50 s/stage (~2.5 min to mature). More
samples or a larger radius means crops far from the player keep growing, at more
per-tick work. Breeding is bounded by `PASSIVE_CAP` (24) plus the crop cost of
feeding, so animals can't explode in number.

The same sampler drives the **living world** (read by `systems/randomTicks.ts`
and `systems/treeGrowth.ts`). `SAPLING_GROWTH_CHANCE` (0.12) is deliberately
below `CROP_GROWTH_CHANCE` so a tree is a slower, bigger event than a wheat
stage; a sapling only matures while it sits on grass/dirt/farmland.
`LEAVES_SAPLING_DROP_CHANCE` (0.08) is the per-break odds a leaf block yields a
sapling — its only drop, so the rate sets how renewable wood is. `GRASS_SPREAD_CHANCE`
(0.18) is the per-tick odds exposed dirt re-grasses when a face-neighbour column's
top block is grass — raise it to heal terrain faster, lower it to leave scars
longer. Bone meal short-circuits the wait: `BONE_MEAL_PER_BONE` (3) is the grind
yield, and one application advances a crop a random `1..BONE_MEAL_CROP_STAGES_MAX`
(2) stages or grows a sapling instantly.

## Companions & mob allegiance

Taming: `TAME_CHANCE`, `PET_TAMED_HP`, `PET_FIGHT_RANGE`, `PET_FOLLOW_MAX`, `PET_TELEPORT_DISTANCE`.
Mob-vs-mob: `MOB_RETARGET_SECONDS`, `MOB_VS_MOB_REACH`, `MOB_VS_MOB_KNOCKBACK`, `VILLAGER_FLEE_RANGE`.

Read by `systems/interact.ts` (taming) and `systems/mobAI.ts` (allegiance & the ally
state machine). `TAME_CHANCE` (1/3) is the per-feed odds a wild wolf/cat tames — the
treat is consumed either way, so a lower value just costs more bones/fish. A tamed
pet's `PET_TAMED_HP` (20) makes it tankier than its wild template (8), and
`PET_FIGHT_RANGE` (12) is how far it spots hostiles to engage. `PET_FOLLOW_MAX` (10)
and `PET_TELEPORT_DISTANCE` (24) shape its leash: it roams freely within the first,
jogs to catch up beyond it, and is recalled (teleported next to you) past the second
— raise the teleport distance to let it wander farther before snapping back.

`MOB_RETARGET_SECONDS` (0.6) throttles how often a "fighter" (hostile/ally/raider)
re-scans for the nearest enemy mob; it's the lever that keeps the per-frame mob tick
O(N) as the population grows — raise it for cheaper scans at the cost of slower target
switching. `MOB_VS_MOB_REACH` (1.6) / `MOB_VS_MOB_KNOCKBACK` (0.28) are the melee
reach and shove when one mob bites another (using the mob's raw `attackDamage` —
difficulty's `mobDamageMultiplier` scales hits on the **player** only). `VILLAGER_FLEE_RANGE`
(8) is how close a hostile/raider must get before a villager bolts.

## Villages & raids

Villages (in `lib/world/generation.ts`, under `GEN`): `villageCount` (12 placement
attempts), `villageHouseCount` (5 houses each), `villagersPerVillage` (4 residents),
`villageMinSpawnDistance` (30, clear of spawn), `villageFlatnessTolerance` (2, how
uneven the footprint may be — raise it for more but uglier villages, lower it for
rarer, flatter ones). Yield is naturally low (most random points are ocean or
rough), so `villageCount` is high to make a village or two reliable; a village-less
seed falls back to a few wandering villagers near spawn.

Raids (`systems/raid.ts`): `RAID_WAVE_COUNT` (3), `RAID_WAVE_SIZE` (4 raiders/wave),
`RAID_WAVE_DELAY_SECONDS` (4, the lull between cleared waves), `RAID_RADIUS` (24, the
raider spawn ring and the resident-presence radius that decides "village fell"),
`RAID_TRIGGER_DISTANCE` (48, how near a village the Ominous Horn must be sounded),
and the win payout `RAID_REWARD_EMERALDS` (5) / `RAID_REWARD_XP` (50). Raiders are
`hostile`, so they count against `HOSTILE_CAP` and Peaceful clears (and cancels) a
raid; bump the wave size/count for a harder siege.

## Fishing

`FISHING_REACH`, `FISHING_BITE_MIN_SECONDS`, `FISHING_BITE_MAX_SECONDS`,
`FISHING_BITE_WINDOW_SECONDS`, `FISHING_TETHER_DISTANCE`, `FISHING_ROD_DURABILITY`.

Read by `systems/fishing.ts`. `FISHING_REACH` (7) is how far water can be to cast,
matching mining reach. The wait before a bite is a uniform random in
`[FISHING_BITE_MIN_SECONDS, FISHING_BITE_MAX_SECONDS]` (2–5 s) — widen it for a
slower, more patient rhythm. Note the wait is also the throttle on the whole catch
table, so shortening it raises the rate of the rare treasure too; drop the emerald
weight in `FISHING_LOOT` if you make bites much faster. `FISHING_BITE_WINDOW_SECONDS` (1.2) is the reaction
window to reel in once the bobber dips: lower it to demand sharper timing, raise it
to be forgiving. `FISHING_TETHER_DISTANCE` (12) auto-cancels a cast if the player
strays past it. `FISHING_ROD_DURABILITY` (64, in `items.ts` via this constant) is
how many catches a rod lands before breaking — only a successful reel wears it.
The catch odds live in the weighted `FISHING_LOOT` table in `lib/game/fishingLoot.ts`,
not here.

## Fish & the ocean

`FISH_FLEE_RANGE`, `FISH_SUFFOCATION_HP_PER_SECOND`, `AQUATIC_CAP`,
`AQUATIC_SPAWN_INTERVAL_SECONDS`, `KELP_GROWTH_CHANCE`, `DROWNED_CAP`,
`DROWNED_MELEE_REACH`, `DROWNED_PURSUE_SPEED_MULTIPLIER`,
`DROWNED_SPAWN_MIN_RADIUS`.

Read by the aquatic branch in `systems/mobAI.ts` and the aquatic spawn director
in `systems/spawnDirector.ts`. `FISH_FLEE_RANGE` (5) is the 3D radius inside
which a cod/salmon bolts away from the player — raise it for skittish fish that
are hard to melee, lower it to make hand-fishing viable.
`FISH_SUFFOCATION_HP_PER_SECOND` (2) drains a beached fish; at cod's 3 HP that's
~1.5 s to die on land. `AQUATIC_CAP` (24) bounds the live fish population and
`AQUATIC_SPAWN_INTERVAL_SECONDS` (8) is the director's top-up cadence — together
they set how quickly a sailed-to ocean fills with fish (the sampler fails closed
without nearby deep water, so these cost nothing on dry worlds).
`KELP_GROWTH_CHANCE` (0.2) is the per-sampled-tick odds a kelp stalk grows one
block (the same sampler as crops — see Farming above); height and surface
clearance are worldgen invariants in `GEN.oceanFlora`, not tunables here.

The drowned dials shape how dangerous night water feels. `DROWNED_CAP` (6)
bounds the population separately from the fish budget (and inside the shared
difficulty-scaled hostile cap) — raise it and night diving becomes a running
battle. `DROWNED_PURSUE_SPEED_MULTIPLIER` (1.6) is its chase boost over
template speed; players outswim it in open water, so it threatens confined
dives (wrecks, kelp forests), not surface crossings. `DROWNED_MELEE_REACH`
(1.9) is the 3D strike distance and `DROWNED_SPAWN_MIN_RADIUS` (10) the
standoff that stops one materializing directly under a swimmer.

## Beds & sleep

`SLEEP_ALLOWED_BELOW_DAYLIGHT`, `SLEEP_HOSTILE_RADIUS`, `SLEEP_FADE_SECONDS`,
`WAKE_DAY_PHASE`.

Read by the sleep path in `systems/interact.ts` / `GameEngine`. Sleeping is gated
to night (matching `HOSTILE_SPAWN_BELOW_DAYLIGHT`) and refused if a hostile is
within `SLEEP_HOSTILE_RADIUS`. `WAKE_DAY_PHASE` is where the day clock lands on
waking (a fresh dawn).

## Inventory

`HOTBAR_SLOTS`, `INVENTORY_SLOTS`, `MAX_STACK_SIZE`. **Save-sensitive** — see below.

`CHEST_SLOTS` (27) is the storage capacity of a placed chest, read by the interact,
mining, and save paths (`lib/game/engine/systems/interact.ts`, `…/mining.ts`,
`lib/game/save.ts`) and the inventory panel grid. It is **soft** save-sensitive:
shrinking it after chests have been saved with items past the new limit would drop
those overflow slots on load (`readContainers` rebuilds a `CHEST_SLOTS`-length array).

## Persistence & rendering

`AUTOSAVE_INTERVAL_MS`, `WORLDGEN_VERSION`, `SAVE_KEY` (legacy), `STUCK_RESET_SECONDS`,
`RENDER_RADIUS`, `CHUNK_BUILD_BUDGET_MS`, `THIRD_PERSON_DISTANCE`, `THIRD_PERSON_MARGIN`.

## Redstone

`REDSTONE_TICK_SECONDS` (0.1), `REDSTONE_WIRE_RANGE` (15), `REDSTONE_BUTTON_PRESS_SECONDS` (1.0).

`REDSTONE_TICK_SECONDS` is the fixed power-pass cadence and the main dial: lower
makes circuits snappier but multiplies the remesh/relight (and, online, network
delta) cost of oscillating contraptions — a torch clock blinks with a period of
exactly 2x this value, and a stable circuit costs nothing regardless.
`REDSTONE_WIRE_RANGE` is how many wire cells a signal survives ("the wire runs
out"); raising it grows the per-pass BFS over large builds.
`REDSTONE_BUTTON_PRESS_SECONDS` is the button's pulse width — long enough to
walk through a button-driven door.

`RENDER_RADIUS` is the biggest **performance** lever: every 16×16 chunk within this
distance of the player is meshed and drawn, so larger values draw more terrain at
higher memory and first-frame cost (the fog in `dimensionProfiles.ts` is what players
see end the view, so raise them together). `CHUNK_BUILD_BUDGET_MS` (5) is how much of
each frame goes to building chunk meshes, at about 1 ms a chunk on a fast computer:
higher fills in new terrain sooner while running, lower keeps frames steadier on slow
devices. `STUCK_RESET_SECONDS` is how long an overlap is
tolerated before the auto-unstuck teleport fires.

## Multiplayer networking

Server-side constants live in `server/room.ts` unless noted, and in
`lib/net/protocol.ts` (not `config.ts` — they shape the wire and the room
budget, not gameplay balance).
None affect single-player, and none are save-sensitive.

- **`ROOM_CAPACITY`** (`8`, protocol.ts) — max players per world. The v1 co-op
  scale the whole design assumes; raising it grows the per-tick pose/self fan-out
  quadratically, so re-measure with `loadSim` before nudging it.
- **`MAX_ROOMS`** (env, default `6`, `index.ts`) — worlds one process hosts
  (memory: ~40 MB each; the per-voxel light cache is renderer-only, so headless
  room engines never allocate it). Joins beyond it are refused at the door, not thrashed.
  Tune from `/rooms` p95 tick + peak memory.
- **Tick rate** — `TICK_SECONDS` (`0.05` = 20 Hz, `tickDriver.ts`) is the room
  sim + pose-stream cadence. The whole latency budget hangs off it; not a
  casual dial.
- **Replication cadence** — `KEYFRAME_INTERVAL_TICKS` (`100` = 5 s, full mob
  keyframe / drift correction), mob delta frames at **10 Hz** (half tick rate)
  with `MOB_DEADBAND_SQ` (`0.05²`, `dimensionShard.ts` — smaller = more mob updates, more bandwidth),
  `DAY_INTERVAL_TICKS` (`20` = 1 s day-clock sync), `POSE_CHECKPOINT_TICKS`
  (`20` = 1 s replay-log pose anchors).
- **Interpolation delay (adaptive)** — how far in the past remote entities
  render, sized from measured tick-arrival jitter (`lib/net/interpolation.ts`):
  `INTERPOLATION_DELAY_MIN_MS` (`125`, the clean-link floor),
  `INTERPOLATION_DELAY_MAX_MS` (`450`), `INTERPOLATION_JITTER_MULT` (`2` ×
  the p90 arrival deviation), `DELAY_SLEW_MS_PER_SEC` (`60` — how fast the
  delay may drift, so remote timelines never visibly warp). Larger delays
  absorb more jitter at the cost of visible lag.
- **Prediction** (`lib/net/prediction.ts`) — optimistic block edits revert if
  the server's journal neither confirms nor overrides within
  `max(2×RTT+200 ms, PREDICTION_TIMEOUT_MIN_MS)` capped at
  `PREDICTION_TIMEOUT_MAX_MS` (`1000`/`5000`); own-echo suppression outlives
  the entry by `ECHO_SUPPRESS_EXTRA_MS` (`3000`) because the echo rides the
  confirming tick. Raising the floor hides slow-server rejects longer;
  lowering it flickers honest placements on RTT spikes. Breaking predicts
  too (`tickMining` `authority: "predict"` — chests excepted); drops/XP
  stay server-owned, so pickup feedback is delta-bound (~RTT).
- **Clock sync** (`lib/net/clock.ts`) — `OFFSET_WINDOW_SIZE` (`16` pongs
  considered for the NTP-style min-RTT offset pick), `OFFSET_SLEW_MS_PER_SEC`
  (`40`), `OFFSET_SNAP_MS` (`250` — bigger errors snap). A reconnect starts over.
  The client pings at `PING_INTERVAL_MS` (`1000`, `NetworkSession.ts`).
- **Wire size** — replicated poses quantize before serialization (`qPos` 2
  decimals for positions/velocities, `qAng` 3 for angles — `lib/net/codec.ts`;
  margins sit well inside every movement clamp and deadband) and the server offers **permessage-deflate**
  (`server/index.ts`, dedicated 16 KB windows — ~1 MB across a full house).
  Caveat: `/rooms`' `kbOutPerSec` counts pre-compression bytes, so it shows
  the quantization win only; verify deflate via DevTools
  (`Sec-WebSocket-Extensions` on the 101 response) or Fly egress metrics.
- **Backpressure** — `BACKPRESSURE_SOFT_BYTES` (256 KB → shed `pp`/`mp`),
  `BACKPRESSURE_KICK_BYTES` (1 MB) + `BACKPRESSURE_KICK_STRIKES` (~5 s sustained
  → `4008` kick).
- **Persistence** — `PERSIST_INTERVAL_TICKS` (`1200` = 60 s dirty-persist; also
  the crash-loss bound), idle-evict at 5 min (`roomRegistry.ts`).
- **Fault tolerance** — `MAX_FAILED_TICKS` (`20` = 1 s, `room.ts`): consecutive
  throwing ticks before a room is dropped without saving. Lower gives up on
  worlds that would have recovered; higher keeps players in a frozen one longer.
- **Nether shard linger** — `NETHER_SHARD_LINGER_MS` (env, default `60000`,
  `dimensionShards.ts`): how long a room keeps its EMPTY nether engine before
  persisting and dropping it (~40 MB back). Longer = snappier there-and-back
  trips (no worldgen re-boot); shorter = less memory held by abandoned nethers.
  The shard reboots transparently on the next travel or nether-side rejoin.
- **Reconnect** — `RECONNECT_DELAYS_MS` (`[1,2,4,8,8] s`, protocol.ts) is the
  client back-off ladder; the join ticket TTL is `TICKET_TTL_SECONDS` (`60`,
  `tickets.ts`).
- **Replay log** — `COMMAND_LOG_SIZE` (env, default `4096`) bounds each room's
  in-memory command ring dumped by `/rooms/:id/log`.
- **Latency sim** — `NEXT_PUBLIC_NET_SIM_LATENCY_MS` / `NEXT_PUBLIC_NET_SIM_JITTER_MS`
  (env, default `0`, `NetworkSession.ts`) seed the client's artificial one-way
  delay and per-message jitter; `window.__monecraft.net.setSimulatedLatency(ms, jitterMs?)` overrides
  both live (delivery stays FIFO, like TCP). The F3 overlay shows the live
  RTT/jitter/interp-delay and in/out KB/s while online.

## Online accounts

Server-side quotas that bound per-account storage on the shared database. Live
in `config.ts` and are enforced in `lib/online/worldsService.ts` (the UI only
surfaces a friendly "limit reached"); they don't affect single-player.

- **`MAX_ONLINE_PROFILES`** (`5`) — profiles one signed-in account may create.
  A profile is a cross-device identity (name + skin) that owns online worlds.
  Raising it grows the profile list and the
  worlds an account can accumulate (`MAX_ONLINE_PROFILES × MAX_WORLDS_PER_PROFILE`).
- **`MAX_WORLDS_PER_PROFILE`** (`10`) — worlds one profile may own, counting
  online (mp) and synced singleplayer (sp-cloud) worlds together. The 11th
  create of either kind is refused server-side. Bounds save-blob storage per
  profile.

## Save- and worldgen-sensitive tunables

Change these only with care:

- **`WORLDGEN_VERSION`** (`12`) is the worldgen baseline each world records at
  creation. When a deliberate terrain change invalidates old block-diffs, bump this:
  every world whose recorded version differs discards its stale diffs and reboots from
  its seed — per-world, without renaming any key (see [save-format.md](save-format.md)).
  This replaced the old whole-store `SAVE_KEY` bump, which reset _every_ world at once.
  It's versioned independently of the save **schema** (currently v18); don't bump it to
  express a schema change — add a migration instead.
- **`SAVE_KEY`** (`"minecraft_save_v7"`) is now **legacy**: each world has its own
  `minecraft_world_save_<id>` key, and `SAVE_KEY` is read only once by the one-time
  migration. Leave it alone.
- **`INVENTORY_SLOTS` / `HOTBAR_SLOTS` / `MAX_STACK_SIZE`** affect the saved
  inventory layout. `save.ts` already migrates the v1 (40-slot) → v2 (36-slot)
  change; altering these again needs a matching migration or old saves break.
- **Daylight thresholds and `WAKE_DAY_PHASE`** shape the persisted `dayClock`'s
  meaning but are not save-format-breaking on their own.
- **Worldgen is not tuned here.** Terrain/ore/structure constants live in the
  frozen `GEN` object in `generation.ts` and are a byte-identical save contract
  pinned by hash tests — changing them requires the re-baseline policy in
  [testing.md](testing.md). This includes **`GEN.dungeonCount`** (28, how many
  dungeon rooms are attempted), **`GEN.coalConfig`** (coal vein attempts/depth/size —
  coal is placed on its own PRNG in `placeCoal`, so retuning it shifts only coal,
  not the rest of the terrain), **`GEN.oceanFlora`** (kelp/coral density, stalk
  height cap, and the surface-clearance invariant), **`GEN.shipwreckCount`** (45
  attempts), **`GEN.buriedTreasureCount`** (90 attempts) and
  **`GEN.redstoneOreConfig`** (12000 attempts in the explicit deep band Y 2–24,
  vein size 4–8 — stone-only replacement because the pass runs last, after the
  structure passes) — each on its own decoupled PRNG, so retuning one shifts
  only that pass — and the worldgen-chest loot tables / tier odds in
  `lib/game/dungeonLoot.ts` / `shipwreckLoot.ts` / `buriedTreasureLoot.ts` /
  `fortressLoot.ts` (loot is pure logic, not a worldgen byte contract, but
  changing the _placement_ count or geometry is).
- **World types** (Default / Superflat / Amplified / Islands) are terrain-config
  variations of `GEN` in **`terrainConfigFor`** (`generation.ts`) — they change
  only sea level and per-biome surface height (base + noise amplitude). `"default"`
  returns the GEN values verbatim, so it stays byte-identical; each non-default
  type has its own pinned hash. Tuning a type's numbers (e.g. the Islands sea level,
  or Amplified's amplitude multiplier) is a deliberate re-baseline for that type
  and bumps `WORLDGEN_VERSION` (which discards stale worlds of every type). Islands
  values are constrained by spawn: keep land biomes gently sloped so
  `findSpawnOnLand` still lands the player on dry ground.

## The Nether & portals

- **`PORTAL_DWELL_SECONDS`** (3) — how long a player stands in a portal surface
  before travel fires. Shorter feels snappier but makes an accidental brush
  through a portal a trip; longer makes escaping into a portal under fire a
  real gamble. The dwell latches after firing — no re-fire until you step out.
- **`PORTAL_MIN_INTERIOR` / `PORTAL_MAX_INTERIOR`** (2×3 / 4×4) — the interior
  sizes `findPortalFrame` accepts (obsidian border, corners required). Raising
  the max makes grand gates possible but costs more obsidian and widens the
  frame-validation scan bounds.
- **`PORTAL_SEARCH_RADIUS`** (24) — how far around the mapped 1:1 arrival point
  an existing portal is reused instead of building a new one. Too small and
  paired portals drift apart into portal farms; too large and a deliberately
  separate second portal gets hijacked as an arrival.
- **`NETHER_DAYLIGHT`** (0.22) — the nether's pinned daylight. It must sit
  below `HOSTILE_SPAWN_BELOW_DAYLIGHT` (0.28, keeps spawns perpetual) and below
  `HOSTILE_BURN_ABOVE_DAYLIGHT` (0.72, nothing combusts); it also sits below
  the sleep threshold, which is why beds carry an explicit dimension refusal.
  Nudging it changes nothing visually (the renderer's nether profile drives the
  look) — it is purely the gameplay-gates dial.
- **`FIREBALL_DAMAGE` / `FIREBALL_SPEED`** (6 / 16) — the scorcher's shot:
  slower than a skeleton arrow (27) so strafing dodges it, harder-hitting so
  ignoring it doesn't pay. Difficulty scales the damage like every mob hit.
- **Nether worldgen** lives in the frozen `NETHER_GEN` (`netherGeneration.ts`):
  `lavaSeaLevel` (32), worm/sea-chamber/vein counts (scaled by world area), the
  per-cell `glowstoneChance`, and `blaziteMaxY` (40) — plus the fortress dials:
  `fortressCount` (10 area-scaled attempts, floored at 10 so tiny worlds still
  usually hold one), `fortressMinSeparation` (72 — two fortresses' longest
  opposing arms reach 2 × 35 = 70, so 72 keeps builds from ever touching; lower
  it and one fortress can overwrite another's chests) and `fortressBaseY` (40,
  lava sea level + 8, so bridges span open sea chambers). Any change is a
  deliberate worldgen re-baseline: bump `WORLDGEN_VERSION` and re-pin the
  nether hashes — the one stamp discards BOTH dimensions' saved diffs (see
  docs/save-format.md).
- The nether's _look_ (sky, fog, the raised sky-light floor that is its ambient
  glow) is the renderer's `DIMENSION_PROFILES.nether`
  (`lib/game/render/dimensionProfiles.ts`) — visual-only, no save impact.
