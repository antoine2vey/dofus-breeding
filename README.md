# Élevage Dofus

Raises, breeds and clones mounts (dragodinde, muldo, volkorne) in Dofus 3 by itself, and shows what
it is doing. It reads the herd in the running game, decides the next step, carries it out in the
game, and starts again.

There are two ways to run it:

- **The desktop app** (Windows), on the PC where the game runs. One window that does everything.
- **The hosted version** (Docker), with Discord sign-in: the herd, the planner and the alerts, fed
  by a companion running on the PC with the game.

## The desktop app

Install `packages/desktop/src-tauri/target/release/bundle/nsis/Elevage Dofus_*_x64-setup.exe` and
start it. Then start Dofus and open the breeding window. The app:

- loads the bridge into the game once it has been up for 90 s, and again after a crash or restart;
- runs the engine and the companion, and restarts them if they die;
- stays in the tray when its window is closed. **Quitter** in the tray menu stops everything, after
  the action under way in the game.

Quit it from the tray before installing a new version.

The first screen says one thing: the worst problem there is, with the button that answers it, or that
all is well and when the next enclos is ready. *Reprendre* starts the breeding, and the first time
lets the app act in the game and refill the enclos.

From there:

- the line at the bottom gives the colours obtained and when the herd as it stands should have them
  all. It opens *Couleurs*, with what is missing, the parents of each colour, and a way to mark a
  colour already obtained in the game;
- the next enclos opens *Enclos*: the phase of each one and when it is ready;
- the wheel opens *Réglages*: the species, the kamas fuel may cost a day (0: nothing is bought), the
  kamas always kept, the fuel steps, the Discord alerts, the log, and *Arrêter l’élevage*.

### Where the data is

Everything is in `%LOCALAPPDATA%\dofus-breeding`:

| | |
|---|---|
| `live.db` | the database |
| `backups\live-<date>-<time, UTC>.db` | copies: at every start and every 6 h, each one checked. All are kept 3 days, then one a day for 30 days |
| `config.json` | the options, the port, and the key the window and companion use to reach the engine |
| `logs\` | engine and companion logs |

The engine only listens on `127.0.0.1`, and only answers with that key. It refuses to start on a
damaged database.

**To restore a copy:** quit the app, delete `live.db-wal` and `live.db-shm`, replace `live.db` with
the copy (renamed to `live.db`), and start the app.

### Build it

Needs Node 24, Rust with the MSVC toolchain (the app) and the GNU one (the bridge), and WebView2.

```bash
npm install
(cd packages/bridge && cargo build --release)   # the DLL that runs inside the game
npm run app:build                               # page + engine + companion + installer
```

`DD_DATA_DIR` points the app at another data folder, to try a build on a copy of the database.

## How it decides

```
raise a wave (calm → endurance + maturité → sérénité + → amour)
  → breed the féconde mounts → clone the stériles → raise the next wave → …
```

- The next wave starts while the crosses and clonings are still being made: it stays open, in calm,
  and takes in the newborns and clones as they come. Not while a step is held for approval; the steps
  then follow one another.
- Every decision is made on what the last read showed. A move or a bar change is confirmed in the
  game before the next one, and one that keeps failing is set aside for 15 min.
- With nothing left to cross, clone or raise it waits, and goes on by itself after a capture.
- Problems (game lost, autopilot stopped, actions that keep failing, extracts missing) show on the
  first screen, the worst one first, and go to Discord if a webhook is set. So do a colour born for
  the first time, the end of a round of births, and a recap of the last 24 h at 9:00. Each message is
  sent once, app restarts included (`discord_outbox`).
- Every 6 h the engine plays the herd's coming weeks eight times over, with the same planner and
  the real cross odds, a few milliseconds at a time. Nothing comes into the herd in those games, so
  they end with every colour owned or, more often, with nothing left to cross.

## The hosted version

```bash
cp .env.example .env
docker compose up --build -d      # http://localhost:3000
docker compose run --rm migrate   # sign-in tables, app stopped
```

Data is in the `dragodinde-data` volume; `docker compose down -v` deletes it. The companion on the
game's PC feeds it with a token from *Réglages › Agent*:

```bash
npm run live:build
DD_LIVE_BACKEND=<url> DD_LIVE_TOKEN=<token> node packages/live/dist/cli.js --bridge --species muldo
```

Without `--execute` it only reads. The options are listed at the top of `packages/live/src/cli.ts`.

| Variable | Default | |
|---|---|---|
| `HOST` | `127.0.0.1` (`0.0.0.0` in Docker) | address to listen on |
| `PORT` | `3000` | |
| `DATABASE_FILE` | `data.db` | SQLite file |
| `BACKUP_DIR` | — | copies of the database go there; none when unset |
| `DISCORD_WEBHOOK_URL` | — | default webhook, the one set in the app wins |
| `DD_LIVE_LOG_DIR` | — | log folder shown under *Réglages › Journal* |

## Development

```bash
npm run dev          # engine on :3000
npm run web:dev      # page on :5173, proxies /api
npm test
npm run typecheck
npm run format       # CI refuses unformatted code
```

`scripts/live-stack.ps1` runs engine, page and companion from the sources, against the game.

```
src/                 the engine
  Engine.ts          one read of the game → what is stored, then one step of each part
  Cycle.ts           the autopilot; Pipeline.ts the wave; Breeding.ts, Cloning.ts the runs
  Repo.ts, repo/     the store (SQLite): schema, herd, queue, live, runs, settings
  LiveFeed.ts        what the page shows; Bus.ts tells it when to look again
  Forecast.ts        the coming weeks, played in the background
  News.ts            the good news for Discord; Outbox.ts sends each message once
  Alerts.ts, Backup.ts, Discord.ts, Http.ts
packages/core/       the rules, pure: planning, odds, waves, reconciling (tested on their own)
packages/protocol/   the game's colour ids
packages/live/       the companion: reads the game and carries out the queue
packages/bridge/     Rust: the DLL inside the game, its injector, a command-line host
packages/desktop/    Rust + Tauri: window, tray, supervision, injection
web/                 the page (React), shared by both versions
  src/verdict.ts     what the first screen says, and what is worse than what
  src/pages/         one file per page
  src/icons/, public/mounts/  the game's pictures, made by scripts/game-pictures.py
```
