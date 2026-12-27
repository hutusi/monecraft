# Online: accounts, cloud saves, multiplayer

How the online stack fits together, and how to run it. The offline
single-player game needs **none** of this: without an online action, the
client never makes an auth request (the `minecraft_online_v1` localStorage
flag gates even the session check).

## The pieces

```
Browser ──(cookies)── Next.js app          ── Neon/Postgres
   │                   /api/auth/*   better-auth (accounts)
   │                   /api/worlds…  world CRUD, invites, cloud saves
   │                   /api/worlds/:id/ticket   mints 60s HS256 join ticket
   │
   └──(ws + ticket)── Game server (Bun, Fly.io)  ── same Postgres
                       one authoritative GameEngine room per world (phase 4)
```

The web app and the game server never talk to each other at runtime: the
join ticket (`lib/net/tickets.ts`, signed with the shared
`GAME_TICKET_SECRET`) is the only trust link, and both read the same
Postgres.

## Identity: Local Players and accounts

- **Online play is accounts-only** (email/password via better-auth). There is
  no anonymous-guest layer: an invite link, cloud sync, or hosting all start
  with sign-in/register. Logged-out **Local Players** keep any number of
  browser-local profiles and worlds and make **zero** server calls.
- **The logged-out root is a welcome gate**
  (`components/menu/WelcomeScreen.tsx`): exactly two doors — **Sign in**
  (opens the dedicated `AuthScreen`, whose email/password form registers via
  its "I need an account" toggle; the form itself is the shared
  `AccountForm`) and **Play locally** (the browser-local `ProfileSelect`,
  with no account UI on it and a Back to the gate). The gate shows on every
  logged-out launch; a signed-in reload skips it — the shell holds a neutral
  frame until the session probe answers, then lands on the account home.
- When signed in, the menu opens into an **account home**
  (`components/menu/AccountProfileSelect.tsx`) listing that account's
  server-side profiles (create/rename/delete, capped at `MAX_ONLINE_PROFILES`,
  synced across devices); picking one shows its worlds (`OnlineWorldSelect`)
  in two sections: **Online Worlds** (server-hosted mp rooms; the join ticket
  carries the profile's name/skin) and **Singleplayer** (`sp-cloud` worlds —
  full client-side engine, **no game server**, saves synced to the account so
  any signed-in device continues them). Owned worlds of both kinds share the
  `MAX_WORLDS_PER_PROFILE` cap. Worlds joined by invite are account-level
  memberships, so they appear under **every** profile with a "Joined" tag;
  so do singleplayer saves uploaded from the local menus (`profileId` null —
  account-level).
- Local worlds are **hidden but preserved** while signed in — never deleted,
  never auto-uploaded. The account home's quiet **"Local worlds on this
  browser"** footer link opens the local menus without signing out (that's
  also where cloud-save sync lives); "Back to account" returns. Signing out
  lands on the welcome gate.
- Sessions are better-auth cookies; the game server never sees them.
- **A forgotten password is reset by email**: **Forgot password?** on the
  sign-in form (menu and invite page) mails a link to `/reset-password`, where
  the player chooses a new one. That ends every session. See
  [Password reset](#password-reset).
- The compact Account panel (`components/menu/AccountPanel.tsx` — logged out
  it offers **Sign in** and **Create account** side by side, expanding into
  the shared `AccountForm`) now serves **only** the `/join/<token>` invite
  landing page; the main menu routes through the welcome gate instead.

## Worlds, invites, cloud saves

`lib/online/worldsService.ts` owns the rules (membership-gated reads that
present as `not-found` so ids can't be probed; owner-gated rename/delete/
invite; idempotent invite acceptance with expiry/max-uses). The `app/api`
routes are thin HTTP adapters over it.

Single-player cloud saves are gzipped `SaveData` blobs (`lib/game/
cloudSaves.ts` — block diffs compress extremely well) with last-write-wins
concurrency: each device sends the `saveRevision` it last saw
(`x-base-revision`); a mismatch is **409** and the pushing client stops
syncing and warns (rather than clobber the other device), then adopts the
newer save on the next open.

**Two clocks, deliberately.** `worlds.updatedAt` is metadata mtime — "last
touched", what the world list orders by. `worlds.saveRevision` counts **blob
writes and nothing else**: it is the sync cursor devices compare (stored under
its own `minecraft_cloud_rev_<scope>` key — independent keys, not one shared JSON
blob, so two tabs saving different worlds can't clobber each other's cursor) and
the CAS token their uploads race on. The `<scope>` is the **local save instance**
(its IndexedDB key), not the cloud id: one device can hold two local copies of a
single cloud world — the account-mode cache (`cloud:<id>`) and a downloaded local
world linked by `cloudId` — and each tracks its own last-synced revision, so a
stale copy can't borrow the other's base and overwrite cloud progress. A **DB
trigger** (migration
`0005`, `bump_save_revision`) owns the increment
— it bumps `save_revision` on any UPDATE where `save_blob` actually changes — so
neither `putSaveBlob` nor the game server's `storeWorld` sets it, concurrent
writers can't settle on a value read earlier, and a rename (no blob change)
structurally never bumps. Revision `0` means never saved, which is what makes
"first upload" checkable without trusting the client. `updatedAt` and
`saveRevision` must stay separate: while `updatedAt` served as both, **renaming
a world moved every other device's cursor** and 409'd its next push over a save
that hadn't changed — and since a 409 latches `cloudConflictRef`, that silently
disabled sync for the rest of the session. Because revisions are ordered, the
open-time reconcile asks whether the remote is strictly _ahead_ of the cursor
rather than merely different, so a remote that's behind (a restored backup)
leaves newer local progress alone.

**No local copy, no guessing.** The cursor only arbitrates between two saves. With
nothing on the device the cloud save is always adopted, whatever the cursor says —
a browser can drop IndexedDB and keep localStorage, and a surviving cursor would
otherwise vouch for an empty world whose next push replaces the real one. And if
the cloud save can't be fetched or parsed, opening is refused ("This world
couldn't be opened") instead of starting fresh. Only the route's explicit
`404 {"error":"no-save"}` means there is no save yet: a bare `404` is also what a
deleted world, or one this account has lost access to, answers. The same goes for
this device's own copy. If reading it fails, opening ends there; it isn't read a
second time, because a storage hiccup followed by an empty answer would look like
a fresh device, with a cursor that makes the empty world's first push valid. See [save-format.md](save-format.md#unreadable-saves).

**Upgrading off the old timestamp cursor.** Before revisions, the cursor was the
`updatedAt` a device last saw (a shared timestamp map). A device upgrading has a
local save but no revision cursor yet, and the revision alone can't say whether
local descends from the current cloud. So the GET returns `updatedAt` (U) too,
and the reconcile compares it to the legacy timestamp cursor T: **U ≤ T** (the
cloud is unchanged since our last sync → local descends from it) keeps local and
seeds the revision cursor. **U > T** is _ambiguous_ — `updatedAt` also moves on a
**rename** (it's metadata mtime), so a bigger U could be genuinely-newer cloud
content, or an unchanged blob whose row was renamed while this device has newer
offline edits. There is no un-contaminated timestamp to tell them apart, so
auto-picking either way risks clobbering the other. The reconcile returns a
`conflict` and the shell asks the player: **keep this device's version** (seed the
cursor; their next push uploads local, winning) or **load the cloud copy** (write
it, seed the cursor). Both seed the revision cursor — not a false claim, because
the player has resolved which content this device holds. One-time per world (only
when U > T); after it the device is on revision cursors and never prompts again.

Because the trigger — not app code — owns the increment, the web app and the
game server **no longer need to ship from the same SHA** for this column: any
build writes a correct revision. See [deploy.md](deploy.md#updating-a-running-deployment).

**Uploads are queued, not fired.** Six call sites push a cloud-linked world
(autosave, the three unload listeners, hardcore game-over, unmount, manual
save) and several fire together — backgrounding a phone raises both
`visibilitychange` and `pagehide`. So pushes go through a latest-wins queue
(`lib/game/cloudPushQueue.ts`): one upload in flight, the newest snapshot
queued behind it, superseded snapshots dropped. Unqueued, they raced with the
same base revision and the loser's 409 latched sync off — a device switching
off its own sync by conflicting with itself. There is one queue per local copy,
not per mounted game: leaving a world and coming back starts a new game while the
old one's last upload may still be waiting, and that must not go up after a newer
one. An upload counts as failed after `UPLOAD_TIMEOUT_MS` (2 minutes), or as soon as
an open finds that the account has moved past the save it goes on top of, so one
that is never answered doesn't hold up the rest. The snapshot is serialized when a
push is _requested_, not when it runs, so the unload flush uploads the state as
of the unload.

**Every save says where it belongs.** An upload can be stored without this device
hearing of it (a dropped line, a closed tab), and a save can reach the account but
not a full disk. So neither the cursor nor the disk alone can tell which of two saves
is newer, or whether the account's is ours at all. Instead, each save of a linked
world is stamped before it is written anywhere: `origin` holds the local copy's id
and a number that goes up ([save-format.md](save-format.md)). The disk and the
account get the same stamp, and `lib/game/cloudCopy.ts` compares them:

- **Same copy, higher number wins**, wherever it is. If the account has our own
  newer save, because the disk refused it, it is opened rather than overwritten.
- **A save that is no longer the copy's newest isn't uploaded.** A newer save, a
  reset, and taking over the account's save each take a number, so whatever was still
  waiting before them is out of date.
- **A 409 against our own older upload is no conflict.** `push` looks at what the
  account has, and goes on top of it.
- **Numbers only order saves that grew from each other.** Going on from a save that
  isn't the copy's newest (that one never reached the disk, and the account couldn't be
  asked), or from one taken over, starts a new `branch`. When the account has a save of
  another branch that isn't part of what is here, the player is asked, as below.

The copy's id, its newest number, its branch and its last reset are in localStorage
(`minecraft_cloud_copy_<scope>`) next to the cursor. When there is no room for them, the
tab remembers them for as long as it is open. The next tab has only what was stored, plus
the stamps on the saves themselves, and numbers come from the clock so that it doesn't
give one twice. What does get lost with the tab then is a reset or a new branch: the old
world can come back from the account, or an older save pass for a newer one. And
`commitCursor()` has to wait until the local write commits, since a cursor moved past
a failed write would make every later open read the remote as "not ahead".

**Only `getSaveBlob` reads the blob.** Every other query in `worldsService.ts` selects
`worldColumns`, the table's columns minus `saveBlob`: a bare `select()` on `worlds`
would fetch megabytes per row to show a name.

**Save-blob access is `sp-cloud`-only — both verbs.** Both kinds keep their blob
in the same `worlds.saveBlob` column, but they do not share its ownership: an
`sp-cloud` blob **is** the client's upload, while an `mp` blob is the game
server's authoritative persistence (`server/persistence.ts`), which a room
reloads as world state on its next boot. So `putSaveBlob` gates on `kind` —
otherwise membership alone would let an invited player hand the room whatever
world they liked, bypassing the server authority
[protocol.md](protocol.md#trust-model) reserves ("clients cannot invent items or
edits"). `getSaveBlob` gates the same way: an `mp` blob is the whole
authoritative world (every offline player's inventory/coordinates, both
dimensions), far more than a member observes in-game, so membership gates world
access and metadata but **not** a raw blob download. Nothing legitimate touches
an `mp` blob over HTTP: the client never saves an online world itself, mp
worlds carry no `cloudId`, and the game server reads via its own Postgres adapter
(never this route). `mintTicket` makes the mirror-image `mp`-only check, so the
two save paths stay disjoint.

Stored blobs are inflated through a bounded gunzip
(`MAX_DECOMPRESSED_SAVE_BYTES`, `server/persistence.ts`): gzip ratios run
~1000:1 on hostile input, so an unbounded inflate would turn a few MiB of
stored bytes into GiB of heap on the 512 MB VM. With the kind gate above, a
room should only ever read blobs the server itself wrote, so this is depth
rather than a live vector — but it is the seam where stored bytes become engine
state, and it shouldn't trust the row on the far side.

**How it flows through the menu** (all opt-in per world):

- **Create in account mode** — the profile world screen's **New Singleplayer
  World** makes an `sp-cloud` row owned by the profile and opens it directly:
  the engine runs client-side against a device save cache keyed
  `cloud:<world id>` (a fabricated `WorldMeta` with `cloudId` set, so the same
  reconcile/push machinery below applies — no local-manifest entry needed).
- **Upload** — a local world's card gets an "Upload to cloud" action while
  signed in: it creates an `sp-cloud` world row (account-level, no profile),
  links it via `WorldMeta.cloudId` (a local-manifest field, not part of the
  save format), and pushes the current save. The card then reads "☁ Synced".
- **On another device** — your `sp-cloud` saves you haven't downloaded yet
  appear under **Cloud Saves**; **Download** materializes a local world (linked
  by `cloudId`) and opens it, pulling the blob in.
- **Open** — a cloud-linked world reconciles first (`reconcileCloudSave`):
  the remote is adopted only when it advanced past this device's sync cursor,
  so a world you played offline keeps its newer local progress instead of being
  overwritten by an older cloud copy. Reuses GameShell's "Opening…" gate.
  With no local save at all, the cloud's is adopted whatever the cursor says.
  A remote with this copy's own stamp is compared by its number instead, so an upload
  whose answer never arrived isn't taken for another device's save. If neither save
  contains the other, or nothing can tell, the player chooses.
- **Page reload** — a local world being played resumes from this device's save without
  asking the account, but only if that is the copy's newest (`canResume`). If the disk
  refused a later one, the account may have the only copy of it, so the world opens
  like from the menu.
- **Reset** — deletes the local save; the cloud keeps the old world until the new
  one's first upload. So that reopening in between doesn't bring the old one back,
  the reset takes a number too (`markReset`), and until the account has a save with a
  higher one, the world opens as if it had a local save: fresh, also offline, unless
  another device has saved since. An upload of the old world that was already under way
  has a lower number, so the reset stands whenever its answer comes, or if it never
  does, and one that hadn't left yet is dropped. If the local save can't be deleted,
  the number is taken back and everything is as before, also when the player has left
  the world by then; a save whose upload was dropped meanwhile is uploaded again.
- **Save** — `lib/game/play/persistence.ts` mirrors each local autosave/quit up to the
  cloud when the world is `cloudId`-linked and the player is signed in
  (fire-and-forget so the fetch survives the unmount).

## Playing online (client)

The account's per-profile world list (`OnlineWorldSelect`) shows owned and
joined online worlds plus the profile's singleplayer ones, creates new worlds
of either kind (same form as local worlds — the row lives in Postgres; the
game server hosts only the mp kind), and mints invite links (`/join/<token>`
— the landing page previews the world's name, asks the visitor to sign in or
register if they aren't, then accepts the membership; the world appears in
their account's world list). Playing an **online** one runs
`joinOnlineWorld`: `POST /api/worlds/:id/ticket` →
`connectNetworkSession(gameServerUrl, ticket)` → mount the game on the
session's replica engine. (A **singleplayer** world instead runs
`GameShell.playCloud` — the cloud-save reconcile above and a full local
engine, no ticket, no socket.) The connection lifecycle (chat, ping badge,
disconnect modal, leave) lives in the session + three HUD components
(`ChatPanel`, `ConnectionStatus`, `RosterPanel`); the architecture of the
replica/routing/interpolation stack is in
[architecture.md](architecture.md#multiplayer-client-libnet).

**Owner controls.** The `welcome` carries the recipient's `role` (from the
join ticket), exposed as `session.role`. `RosterPanel` lists everyone in the
world (top-right HUD) and, for the **owner** only, shows a Kick button per
other player — it sends a `kick` message that the server re-checks against the
sender's ticket role (a member's kick is dropped), reusing the same in-process
`Room.kick` as the admin endpoint. It renders above the pause overlay, so the
owner frees the cursor (Escape) and ejects a griefer without leaving. No
web→game admin bridge: the protocol path keeps the game server independent of
the web app (its only trust input is the signed ticket) — though the server
itself is stateful: live rooms exist only in its process memory (see
[Game server operations](#game-server-operations)).

Boarding works online (protocol v2): a mounted rider's position is
server-owned and streamed on the `SelfDelta` (`mountedVehicleId` + `x/y/z`),
so the replica stops predicting its own motion while mounted rather than
rubber-banding against the boat. Vehicles and in-flight arrows replicate on
their own tick channels (`vp`/`prj`), mirroring the mob-pose skeleton.

**The Nether works online (protocol v4).** A room simulates an engine per
active dimension ("shards"): the overworld always; the nether boots lazily on
the first portal travel (or a join whose save slice says nether) and is
persisted + dropped after `NETHER_SHARD_LINGER_MS` (default 60 s) once empty —
so the second engine's ~40 MB is the price of an _occupied_ nether, not a
visited-once one. Ignition is an ordinary networked `placeBlock`; dwell runs
server-side, and travel hands the player between shards, sending the traveler
`dim` + a fresh worldSync while everyone else gets `playerDim` (the roster's
"· Nether" tag, and a toast). The client rebuilds its replica and renderer
around the SAME live socket — no reconnect. Every tick channel is scoped to
the recipient's dimension; chat and the roster stay global. Mobs (pets
included) and vehicles are dimension state and stay behind; a mounted player
can't dwell; sleep skips the night when every **overworld** player is in bed.
Full wire details: [protocol.md](protocol.md), engine/room architecture:
[architecture.md](architecture.md#dimensions-swap-on-travel).

Progression is per-player: each player earns their own advancements/stats
(the engine attributes an emitted event to whoever's step/dispatch is running,
so a co-op room scores every player independently) and gets credit for their
own kills — melee, arrow, spear, or a pet's bite, tracked on the mob as
`lastHitByPlayer` so even a delayed sweep death (burn, explosion) credits the
right player. The `SelfDelta` syncs each client's advancement set and
event-driven stats (the two continuous display stats — play time, distance —
accrue client-side). Advancement toasts are tagged with the earning player, so
you only see your own. Pets follow **their owner**, not the nearest player.

## Password reset

better-auth makes and checks the tokens (single-use, valid for an hour, stored
in `verification`). `lib/auth/passwordReset.ts` adds our rules, and
`lib/auth/mail.ts` sends the mail through [Resend](https://resend.com). It is one
HTTP call, so changing provider means changing that file.

- **The answer never says whether an address has an account.** The mail goes out
  after the response (`after()`), so timing doesn't tell either.
- **The token sits after the `#` in the link.** Browsers don't send that part to
  servers, so it stays out of access logs.
- **At most `RESET_MAILS_PER_HOUR` (3) mails per account per hour**, counted in
  the database: each mail leaves a `reset-mail:<user id>` row in `verification`
  for an hour, and requests for one account take turns. better-auth's own limit
  (3 requests a minute per address) lives in one server's memory, which isn't
  enough on serverless. Refused requests and failed mails don't count, so nobody
  can lock the owner out by asking over and over. A mail that is still being sent
  counts for a minute only, so a server that dies halfway costs nothing.
- **A finished reset ends every session and every other link** of that account.
  A device that is in an online world at that moment stays until it leaves: the
  game server checks a player's ticket when they join and never sees sessions.
  Getting back in takes the new password, except with a ticket minted in the
  last 60 seconds.
- **The mail never contains the player's name.** Addresses aren't verified at
  sign-up, so a stranger may have registered yours and picked the name.

With `RESEND_API_KEY` and `MAIL_FROM` set, mail is really sent, on a development
machine too. Without both, a development server prints it to its console; in
production the API answers `RESET_PASSWORD_DISABLED` and the form says reset
isn't available. A player who
signed up with an address they can't read has no way to reset.

## Environment & local development

See `.env.example` for every variable (web: `DATABASE_URL`,
`BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `GAME_TICKET_SECRET`,
`NEXT_PUBLIC_GAME_SERVER_URL`, and optionally `RESEND_API_KEY` + `MAIL_FROM` for
password reset; game server adds `PORT`, `PERSISTENCE`,
`ADMIN_TOKEN`).

```bash
docker compose up -d          # local Postgres (dev only — tests use PGlite)
bun run db:migrate            # apply db/migrations once
bun run dev                   # web app with accounts + API
bun run server                # game server (ws://localhost:8080)
```

Full co-op on localhost: run all three, open two browser windows (one
normal, one private — each registers its own account), create an online
world in the first, and paste its invite link into the second.

**No Docker at all**: `DATABASE_URL=pglite://memory` runs the web app on an
ephemeral in-process Postgres (`db/index.ts` applies the schema from
`db/ddl.ts` at boot; data lives as long as the process). Outside production
an **unset** `DATABASE_URL` falls back to exactly that (with a one-time
console notice), so a bare `bun run dev` boots the whole web/auth/cloud-save
stack with zero env config — better-auth accepts its built-in dev secret, so
`BETTER_AUTH_*` may stay unset too. Pair it with the game server's
`PERSISTENCE=memory` and the whole online stack is two commands with zero
services — exactly how the Playwright multiplayer suite boots it
(`playwright.config.ts`).

Schema lives in `db/schema.ts` (drizzle); migrations are generated with
`bunx drizzle-kit generate` and committed under `db/migrations/`. The PGlite
fixture (`db/testDb.ts`) applies the same DDL in-memory so `bun test` needs
no daemon; the auth integration test (`lib/auth/auth.test.ts`) runs the real
better-auth wiring against it, which keeps the fixture DDL, the schema
module, and the adapter honest against each other.

## Production

**[deploy.md](deploy.md) is the step-by-step first-time deploy runbook** (Neon
schema → Fly game server → Vercel web app, with a verify checklist and
troubleshooting). In short:

- **Vercel**: set the web env vars; point `DATABASE_URL` at Neon. The auth
  mount builds lazily, so `next build` needs no env.
- **Fly.io** (game server): shares `DATABASE_URL` and `GAME_TICKET_SECRET`
  with the web app (a mismatch on the latter = every join fails with close
  code 4000).

## Game server operations

`server/index.ts` (Bun, no build step — `bun server/index.ts`). One process
hosts up to `MAX_ROOMS` worlds; each room is an authoritative `GameEngine`
on the drift-corrected 20 Hz ticker. Rooms load from Postgres on first join,
persist every 60 s **while occupied** (and when an empty room still owes a
write), on last-leave, and on SIGTERM (deploys drain, ≤60 s loss crash-safe);
five idle minutes evicts a room from memory. See [protocol.md](protocol.md)
for the wire format.

Presence is the persist trigger, not the dirty flag. The flag is set by five
things — travel, nether-shard evict, join, leave, block-edit events — while a
live session also moves inventory, health, hunger, effects, XP, statistics,
advancements, mobs, containers and position, marking none of them; gating the
interval on it meant a crash could roll back a long session that happened to
involve no block edit. So the flag now only answers "does an EMPTY room still
owe a write". Stores **coalesce** — one in flight, at most one follow-up queued
— because composing and gzipping a world is expensive and `storeWorld` has no
version guard, so overlapping writes race and the older can land last. The flag
clears against the snapshot actually composed (a mutation mid-write stays
dirty), and a failed write re-marks the room rather than dropping the state.

**One failure stays one failure.** Every room shares the process and its timer
thread, and an unhandled rejection or a throw out of a timer exits it, so nothing
may escape its own socket or its own room:

- `server/socketHandlers.ts` owns a socket's phases (`new → joining → joined →
closed`). An error while joining or handling a frame is logged and closes that
  socket with a retryable `1011` — so a database outage delays joins instead of
  ending every session. A socket that closes at any point of the join leaves the
  room again; otherwise the player would stay seated with no connection, and the
  room would never go idle or give its `MAX_ROOMS` slot back.
- A tick that throws costs that room one tick, and bars every store until one
  works again: the state may be half-way through a change, and the save it would
  replace is known to be good. That holds for queued stores and for `shutdown()`
  too, which first tries one more tick so that a passing error doesn't cost
  everyone the last minute. A refused store is owed, and so is an interval store
  whose own tick failed (it is noted before anything can throw): the next good
  tick makes up for it. After `MAX_FAILED_TICKS` in a row
  the registry **retires** the room: closed with `4006` and deliberately not
  persisted, so the next join loads the last good save (≤60 s old) rather than
  the state that broke it. If that save is still being written, the join waits
  for it: loading past it would read the older world, whose next persist would
  then replace the newer one.
- A stored save that exists but can't be read refuses the join with `4006`. It
  never loads as "no save", because the fresh room would persist over it.

**Single instance, by design.** Rooms live in the process's memory
(`server/roomRegistry.ts`) with no cross-instance coordination — Postgres holds
world _saves_, not live rooms. Run **exactly one** game-server instance:
behind a load balancer, a second instance loads its own independent copy of a
world on first join, silently splitting that world's players across copies
(each connects fine and sees "Players (1)"). On Fly that means
`fly scale count 1` — `fly launch` defaults to a two-machine HA pair, and
`min_machines_running = 1` is a floor, not a cap (see
[deploy.md](deploy.md#step-2--game-server-flyio)). Scaling _up_ means a bigger
machine or real room affinity (route by world id), not replicas.

All admin endpoints require `Authorization: Bearer $ADMIN_TOKEN` (absent
`ADMIN_TOKEN` = always 403):

- `GET /health` — liveness (Fly checks hit this); unauthenticated.
- `GET /rooms` — per-room diagnostics: players, tick, `slowestTickMs`
  (against the 50 ms budget), and `kbOutPerSec` (downstream bandwidth). Watch
  these to set `MAX_ROOMS`.
- `GET /rooms/:id/log` — the room's rolling replay log (recent commands with
  their claimed eye pose + per-second pose anchors, `COMMAND_LOG_SIZE`
  entries). Feed a dump to `bun scripts/replay.ts dump.json` to reconstruct
  the command-driven state offline (edits/inventory/movement — mobs aren't
  reproduced; the live RNG is unseeded).
- `POST /rooms/:id/kick/:playerId` — eject a player (fatal `4003`, no retry).

`PERSISTENCE=memory` runs with no database — local iteration, the Playwright
multiplayer spec, and the two CLI clients: `bun scripts/netProbe.ts` (one
client, joins/walks/tallies) and `bun scripts/loadSim.ts <url> <world> <N>
<seconds>` (N synthetic clients → server tick p95 + bandwidth, for capacity
tuning). Both mint their own ticket, so `GAME_TICKET_SECRET` must match; give
`loadSim` `ADMIN_TOKEN` too for the server-side stats.

### Runbook

- **A player is stuck / griefing.** The world owner revokes shared invite
  links from the menu ("Revoke links" on the world card — kills every
  outstanding link at once; existing members keep access). To force a live
  player out, `POST /rooms/:id/kick/:playerId`.
- **A redeploy.** SIGTERM drains every room (persist + close with `4005`);
  clients reconnect on the ladder to the new instance and re-sync. Loss is
  bounded to the last 60 s (the persist interval) even on a hard crash.
- **"How did this happen?"** Pull `/rooms/:id/log`, then `bun scripts/replay.ts`
  to replay the command stream against a fresh engine and diff the outcome.
- **Latency feels bad.** From a browser console, `window.__monecraft.net`
  `.setSimulatedLatency(ms, jitterMs?)` injects delay (± jitter) to reproduce;
  set `NEXT_PUBLIC_NET_SIM_LATENCY_MS` / `NEXT_PUBLIC_NET_SIM_JITTER_MS` to
  bake it into a dev build. The F3 overlay shows live net stats.
- **Capacity.** Run `loadSim` at the target player count and watch
  `slowestTickMs`/`kbOutPerSec` in `/rooms`; keep p95 well under 50 ms and set
  `MAX_ROOMS` so peak memory fits the machine: ~40 MB per dimension engine
  (headless engines skip the renderer-only light cache), so a room is ~40 MB
  with an idle nether and ~80 MB while one is occupied (the empty-shard
  linger-evict returns the difference). Net constants
  (deadbands, keyframe/persist intervals, reconnect ladder) live in
  [tuning.md](tuning.md#multiplayer-networking).

Deploy: `server/Dockerfile` + `server/fly.toml` (see file comments). The
container is platform-neutral — anything that runs a long-lived container
with WebSocket ingress works.
