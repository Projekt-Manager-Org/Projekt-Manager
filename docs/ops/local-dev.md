# Local Development

No Caddy, no TLS, plain HTTP on loopback. `http://localhost` is a W3C secure context -- session cookies work without `Secure` flag in dev.

## Prerequisites

- **Node** (version pinned in `.nvmrc`) -- `nvm install` reads it. npm refuses to run on any other version (`devEngines` in `package.json`) -- see [§ Common pitfalls](#common-pitfalls) when a bump lands
- **Docker Engine + Compose plugin**, pinned version ([ADR-0009](../adr/0009-pin-docker-versions-across-environments.md)) -- see [Installing Docker](#installing-docker) below
- **`age`** -- see [CONTRIBUTING.md § Runtime Requirements](../../CONTRIBUTING.md#runtime-requirements). Required by `scripts/setup-checkout.sh`, which writes the dev key (ADR-0024).
- **`shellcheck`** -- see [CONTRIBUTING.md § Runtime Requirements](../../CONTRIBUTING.md#runtime-requirements). Checked by `.husky/pre-push` (local, warns if missing) and CI's `lint` job (hard fail).
- **`python3-boto3`** -- see [CONTRIBUTING.md § Runtime Requirements](../../CONTRIBUTING.md#runtime-requirements). Required by `npm test` and [sync-vps-to-dev.md](sync-vps-to-dev.md).
- **`jq`** -- Required by `npm test` and the operator scripts.
- **`flock`** -- see [CONTRIBUTING.md § Runtime Requirements](../../CONTRIBUTING.md#runtime-requirements). Required by the [test queue](#test-queue) and by `npm run dev` in a worktree.
- Free ports: `3000` (Fastify), `5173` (Vite), `5432` (Postgres), `9000`/`9001` (storage emulator); in worktrees also `3010` and `5183` -- see [§ Parallel checkouts](#parallel-checkouts)
- **Claude Code tooling** (only if developing with Claude Code) -- machine-level, not project dependencies:
  - `npx playwright install chrome` -- Chrome binary for the Playwright MCP browser tool. Separate from the project's own `chromium` E2E binary (see [§ Tests](#tests)); needs its own install. Needs root and only runs on Debian/Ubuntu (checks `/etc/os-release`'s `ID` literally) -- on a derivative like Linux Mint it refuses outright. There, install Google Chrome manually from [google.com/chrome](https://www.google.com/chrome/) instead; the MCP tool finds it at the same `/opt/google/chrome/chrome` path either way.
  - `npm install -g typescript-language-server` -- lets the LSP tool do go-to-definition/references/hover. Resolves this project's local `typescript` automatically, no project-side config needed.

### Installing Docker

The pinned-version flow is apt-based and assumes a **Debian/Ubuntu-family workstation** (matching the VPS):

1. Add Docker's apt repo: [server-setup.md Phase 4](server-setup.md#phase-4----docker) step 1.
2. From the repo root: `sudo scripts/ops/docker-converge.sh` -- installs and holds the pins in [`docker/host-versions.txt`](../../docker/host-versions.txt).
3. `sudo usermod -aG docker $USER` (log out/in to apply).

A dev host needs the containerd image store too; a fresh Engine 29+ install has it. On an older install upgraded in place, `--check` reports overlay2 -- enable the store per [Docker's docs](https://docs.docker.com/engine/storage/containerd/).

`.husky/pre-push` warns when the host drifts from the pins (`scripts/ops/docker-converge.sh --check`). Upgrades: [server-setup.md § Upgrading pinned versions](server-setup.md#upgrading-pinned-versions).

On any other platform (macOS, Windows, non-Debian Linux), install Docker Engine + Compose plugin from [Docker's official install docs](https://docs.docker.com/engine/install/) -- Docker Desktop on macOS/Windows, your distro's own packages on other Linux. Off apt, match the pinned major versions in `docker/host-versions.txt` best-effort.

## First-time setup

```bash
nvm install && nvm alias default "$(cat .nvmrc)"
npm install
scripts/setup-checkout.sh  # writes .env, incl. a dev age key kept on disk: no paste on each start
```

The `.env.example` defaults are dev-ready: `NODE_ENV=development`, `SEED=true`, `DOMAIN=localhost`. No Cloudflare token or bootstrap vars needed.

## Parallel checkouts

Work in parallel happens in git worktrees. A worktree owns its files and its branch, nothing else; everything it shares with the others has a queue or refuses. No run silently uses or changes what belongs to another checkout.

```
main checkout                        worktrees, one at a time
Vite 5173 -> Fastify 3000            Vite 5183 -> Fastify 3010
             |- projekt_manager                  |- projekt_manager_worktree
             |                                   |
             `------- one stack: Postgres 5432, storage 9000 -------'
```

| Work                                           | Data                                                               | If it is in use                                                |
| ---------------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------- |
| Vitest, Playwright                             | Temporary, or recreated for each run                               | See [§ Test queue](#test-queue)                                |
| `npm run dev` in the main checkout             | The dev database                                                   | Its own ports; worktrees never use them                        |
| `npm run dev` in a worktree (`scripts/dev.sh`) | One database for all worktrees, recreated and seeded at each start | Refuses; names the holder and the command to stop it           |
| `npm run dev:server` alone in a worktree       | None                                                               | Refuses                                                        |
| `docker compose` in a worktree                 | None                                                               | Refuses; the stack is started and stopped in the main checkout |

Each new worktree runs `npm ci` and `scripts/setup-checkout.sh`, which writes its `.env`. The dev and e2e servers refuse to start on any other stack than the main checkout's (`scripts/assert-dev-stack.mjs`).

How Claude sessions behave:

- Stop your own dev server when you are done with it.
- Never stop another session's server. Report the message; the user decides.
- Run what may wait in the background, see [§ Test queue](#test-queue).

What only the main checkout can do:

- `docker compose down`: it stops the stack for every checkout.
- `scripts/sync-*.sh` and `scripts/clean-bucket-orphans.sh`.
- Test a branch that changes the compose files or `docker/`: check it out there.

A separate clone is a main checkout of its own, on the same ports: only one clone's stack can run at a time.

### Cleanup

`git pull` on `main` removes merged branches with their worktree, through `.husky/post-merge`, but only when it brings something new. `scripts/clean-worktrees.sh` also removes branches without commits, and says what it keeps and why. Both need a logged-in `gh`, since only GitHub knows which squash-merged branches are done.

Uncommitted or unmerged work, notes in `docs/wip/`, a locked worktree and one with a program running in it (dev server, shell) are kept. An idle Claude session does not count as running. Other files git ignores go with the worktree.

## Daily workflow

```bash
# Start backing services (Postgres + storage emulator), in the main checkout
docker compose up -d

# Run Vite (HMR) + Fastify (tsx watch)
npm run dev
```

Open `http://localhost:5173` (`VITE_DEV_PORT`). Vite proxies `/api/*` to `http://localhost:3000` (`PORT`). Both listen on `127.0.0.1` only, never on the LAN (#826). So does every port compose publishes; CI enforces it (#838).

`COMPOSE_FILE` in `.env.example` declares the dev overlay triple (`docker-compose.yml:docker-compose.storage-emulator.yml:docker-compose.dev.yml`), so bare `docker compose` commands pick up the right file set without `-f` flags. The dev overlay's `app` service is profile-gated (`containerised-app`) — bare `up` starts only `db`, `storage`, `storage-init` because the app runs on the host via `npm run dev`. To exercise the prod-shaped Dockerfile build locally, opt in with `docker compose --profile containerised-app up -d`. It runs in production mode, so it refuses to start until `.env` has the backup values and a `POSTGRES_PASSWORD` other than `changeme`; Postgres takes a new one only when it creates its volume.

### Seed users

| Username      | Role              | Password   |
| ------------- | ----------------- | ---------- |
| `inhaber`     | owner             | `changeme` |
| `buero`       | office            | `changeme` |
| `arbeiter1`   | worker            | `changeme` |
| `arbeiter2`   | worker            | `changeme` |
| `buchhalter`  | bookkeeper        | `changeme` |
| `deaktiviert` | worker (inactive) | `changeme` |

### Connecting the DB in WebStorm

Data Source → PostgreSQL: host `localhost`, port `5432`, user `pm`, password `changeme`, database `projekt_manager` (matches `DATABASE_URL` in `.env.example`).

The DB is empty until seeded. `npm run dev` seeds it automatically on first run (`SEED=true` is the `.env.example` default — see [§ Seed users](#seed-users) above), so run it once before browsing tables. To pull real data instead, see [sync-vps-to-dev.md](sync-vps-to-dev.md).

## Stop / reset

```bash
# Stop containers, keep data
docker compose down

# Wipe everything (fresh start, seed re-runs on next start)
docker compose down -v
```

## Re-seed without volume wipe

Set `SEED=force` in `.env`, restart `npm run dev`. Does `TRUNCATE ... CASCADE` before re-inserting. `SEED=true` skips seeding when users exist.

## Tests

```bash
npm test                  # unit + component + integration (db + storage must be running)
npm run test:coverage     # with coverage
npm run test:watch        # watch mode
npm run test:e2e          # Playwright E2E
```

Before merging a change to the streamed download (`src/sw/streamDownload*`), run its e2e on Firefox too, locally only (`npx playwright install firefox` once): `PLAYWRIGHT_RUN_FIREFOX=1 npx playwright test --project=firefox`.

Integration tests wipe and re-seed per file -- do not run against a database you care about.

### UI mode

`npx playwright test --ui` starts with only `setup` ticked; `--project` does not change that. Run `setup` first in each session, because every Playwright run starts with a new database and earlier logins are gone. Then tick the project:

| Project             | Specs                            |
| ------------------- | -------------------------------- |
| `chromium`          | Read-only                        |
| `chromium-mutating` | Serial, change the database      |
| `smoke`             | Boot check without a saved login |

### Test queue

Heavy runs of all worktrees take turns (`scripts/hold-test-queue.sh`): side by side they are hardly faster, and tests fail on timeouts.

| Run                                                                             | Queue       |
| ------------------------------------------------------------------------------- | ----------- |
| Full vitest run, also with `--coverage` or `--project`                          | Waits       |
| Any Playwright run, also a single spec; `--ui` holds the queue while it is open | Waits       |
| Vitest with a file or directory filter, watch mode                              | Never waits |

`npx vitest run src/server` is most of the suite: run it without the filter, so that it waits.

Never start two Playwright runs in one checkout: the waiting one deletes the `test-results/` of the running one, whose tests then fail.

A waiting run prints which checkout it waits for. A Claude session runs the waiting kinds in the background: its foreground commands are cut off after 10 minutes.

## Common pitfalls

| Symptom                                                             | Fix                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Port `5432` already in use                                          | Stop system Postgres (`sudo systemctl stop postgresql`), or the stack of another clone                                                                                                                                                                                                                                           |
| `Refusing to start in …`                                            | The stack does not run, or `.env` is old or copied from another checkout. Follow the message                                                                                                                                                                                                                                     |
| Logging in to one checkout logs the other one out                   | Browsers share the session cookie across ports. Open one of them as `http://second.localhost:<port>`                                                                                                                                                                                                                             |
| `storage-init` exits 1: `storage emulator not ready`                | Compose recreated a changed dev network and reattached `storage` and `db` without their service names; another `up -d` does not repair it. Run `docker compose down` once, then `docker compose up -d` (volumes are kept).                                                                                                       |
| E2E fails at random, trace shows `net::ERR_NETWORK_CHANGED`         | Docker networks changed during the run, e.g. by `docker compose up` or `down`, and Chromium failed its queued requests. Rerun; start and stop the stack only between e2e runs.                                                                                                                                                   |
| `getaddrinfo EAI_AGAIN storage`                                     | Verify `.env` has `STORAGE_ENDPOINT=http://localhost:9000` (the default in `.env.example`). If you copied from `.env.production.example`, this var is missing — use `.env.example` for dev.                                                                                                                                      |
| Login fails on fresh DB                                             | Check `npm run dev` output for seed errors; try `SEED=force`                                                                                                                                                                                                                                                                     |
| Do NOT run `docker-compose.yml` with `DOMAIN=<prod-domain>` locally | Caddy will mint a real LE cert, burning rate-limit slots uselessly                                                                                                                                                                                                                                                               |
| `npm error EBADDEVENGINES` … `does not match` for `"runtime"`       | `.nvmrc` moved (a Renovate Node bump) and this shell runs another Node. `nvm install && nvm alias default "$(cat .nvmrc)"` — the alias, because `nvm install` switches only the current shell and new ones (IDE, hooks, agent tooling) start on the default. Restart already-running tools.                                      |
| `git push` fails with `.husky/pre-push: npm: not found` (nvm users) | Hooks run under non-interactive `sh`, which reads neither `~/.bashrc` (guarded to interactive shells) nor `~/.zshrc`. Put the nvm block in `~/.config/husky/init.sh` — husky sources it before every hook ([husky docs](https://typicode.github.io/husky/how-to.html)). Per-workstation, not in this repo.                       |
| `node`/`npm`/`npx` missing in IDE terminals, cron, or agent tooling | Same root cause, different shell: non-interactive zsh reads only `~/.zshenv`, never `~/.zshrc`. Put the nvm block there too (~60ms per spawn; re-sourcing it in `~/.zshrc` is harmless — nvm does not duplicate PATH entries). Already-running shells and tools keep their old environment — restart them after adding the file. |

## Deploying to a VPS

Local development does not require a VPS. When ready to deploy, see the [production quick start](../../README.md#run-in-production).
