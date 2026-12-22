# Kevbot

A Discord bot built with Node.js and TypeScript.

## Setup Instructions
1. Clone the repository.
2. Install dependencies: `npm install`.
3. Create a `.env` file with your `DISCORD_TOKEN`.
4. Run the bot: `npm run dev`.

## Development Commands
- `npm run dev`: Starts the bot in watch mode for development.
- `npm run build`: Compiles the TypeScript source code into JavaScript.
- `npm run start`: Runs the compiled production build.

## Commands

Kevbot is slash-only: every command is a Discord application command,
registered on startup (guild-scoped, so a redeploy updates them immediately).
The old `!message` commands are gone, and with them the `messageCreate`
handler, the privileged **MessageContent** intent, and the `GuildMessages`
intent. Discord intercepts a leading `/` client-side, so a literal `/died`
message never reaches the bot.

| Command | Restrictions |
| --- | --- |
| `/died`, `/undied`, `/deathcounter`, `/deathleaderboard` | none |
| `/oopsie`, `/oopsiecounter` | kevins-ai-chamber only |
| `/purge dry-run`, `/purge preview` + Confirm/Cancel | kevins-ai-chamber only + purge role |
| `/debug` | kevins-ai-chamber only |
| `/status` | none |
| `/github` | none |

The channel and role restrictions are deliberate and enforced in code (channel
in `src/index.ts`, role in `src/services/role-gate.service.ts`);
`tests/commands/registration.test.ts` pins the set so one cannot be dropped by
accident. If commands do not appear in Discord, re-invite the bot with the
`applications.commands` scope. The full reference, including the purge
workflow and the whitelist/blacklist rules, is in
[src/commands/commands.md](src/commands/commands.md).

## Death counters

`/died <name>`, `/undied <name>`, `/deathcounter <name>`, and
`/deathleaderboard` are covered in the table above. `/undied` subtracts one
death for corrections. At zero the character is deleted, so `/deathcounter`
reports no deaths and `/deathleaderboard` omits them; an unknown name is left
untouched. Like `/died`, it is unrestricted. Counts are stored per character
in `data/kevbot.db`, a SQLite database using Node's built-in `node:sqlite`.
That means no database server on the host and no native module to compile in
the alpine image. The file is created on first use and lives in the `data/`
volume, so back it up (ideally with the bot stopped) along with the other
`data/` files.
Node **22.13 or newer** is required for unflagged `node:sqlite`; the
Dockerfile's `node:22-alpine` satisfies this, and CI verifies the module loads
in the built image. Node still prints an `ExperimentalWarning` for
`node:sqlite` at startup — that is expected until the module is marked stable.

## Deployment (always-on)

Production runs on an old MacBook Pro (`MacBookPro12,1`) on the home LAN, with
Ubuntu 26.10 (kernel 7.3.0-15-generic, x86_64), Docker 29.10.2, and git
installed. The hostname is `kevbot` and the deploy user is `kevdev`. The repo
is at `/opt/kevbot`, state is in `/opt/kevbot/data`, logs are in
`/opt/kevbot/logs`, and the systemd unit is
`/etc/systemd/system/kevbot.service`.

The host's LAN IP is `192.168.50.211/24` on Ethernet interface
`enx00e04c371c48` (DHCP, gateway `192.168.50.1`), so the lease can change. If
it does, check the router or run `ip -4 -br addr show enx00e04c371c48` at the
host console and use the new address below. The built-in Wi-Fi interface
`wlp3s0` is unconfigured and down.

The host stays awake with the lid closed. `deploy/host-prep.sh` captures those
host-only tweaks so a replacement host does not depend on memory: it writes
`/etc/systemd/logind.conf.d/99-lid.conf` (`HandleLidSwitch=ignore`,
`HandleLidSwitchExternalPower=ignore`, `HandleLidSwitchDocked=ignore`, and
`IdleAction=ignore`) and masks `sleep.target`, `suspend.target`,
`hibernate.target`, and `hybrid-sleep.target`. `deploy/setup-vm.sh` runs it on
each deploy; check the persisted state on the host with
`bash deploy/host-prep.sh --check` or apply it by hand with
`sudo bash deploy/host-prep.sh`. A fresh host needs one reboot for
systemd-logind to adopt the lid settings; `--check` reads the persisted file
and masks, so it can pass before that reboot. The script does not restart
logind or reboot on its own. Keep the MacBook on the charger.

### Deploy

Deploying is deliberate. Merging to `main` does not deploy anything. Use either
the manual **Deploy** workflow or the LAN SSH command.

From GitHub, open **Actions → Deploy → Run workflow**, select `main`, and type
`DEPLOY` in the confirmation field. The workflow runs `deploy/setup-vm.sh` on the
MacBook's self-hosted runner, labelled `kevbot`; GitHub-hosted runners cannot
reach the home-LAN address. With the `gh` CLI the same dispatch is:

```bash
gh workflow run deploy.yml --ref main -f confirm=DEPLOY
```

From another machine on the LAN, run the same script over SSH:

```bash
ssh kevdev@192.168.50.211 'cd /opt/kevbot && bash deploy/setup-vm.sh'
```

On an empty host `/opt/kevbot` does not exist, so bootstrap from a local
checkout over SSH instead. The script clones the repo and applies host power
settings, then stops after copying `.env.example` to `/opt/kevbot/.env`:

```bash
ssh kevdev@192.168.50.211 'bash -s' < deploy/setup-vm.sh
```

Fill in `DISCORD_TOKEN` and a purge role or `PURGE_ADMIN_IDS` in
`/opt/kevbot/.env`, then run the first command again. Later deploys pull
`main`.

A fresh host needs:

- hostname `kevbot`, and a user `kevdev` with uid 1000 and SSH key access;
- passwordless sudo for `kevdev`, e.g. `/etc/sudoers.d/90-kevdev-nopasswd`
  (mode 0440) containing `kevdev ALL=(ALL) NOPASSWD:ALL`;
- Docker Engine and git installed, and `kevdev` in the `docker` group (log in
  again for that to take effect);
- the self-hosted GitHub Actions runner, installed as described in
  [Deploy runner](#deploy-runner);
- the host-only secrets and data copied over by hand (see below).

`deploy/setup-vm.sh` is idempotent. It creates `data/` and `logs/`, runs
`deploy/host-prep.sh`, builds the image stamped with the checkout's commit,
installs `deploy/kevbot.service`, and restarts the bot with `Restart=always`.
After the restart it asserts the unit is active and that the running
container's `KEVBOT_COMMIT` matches the rebuilt commit, so a failed deploy
exits nonzero instead of looking green. Operate the service with
`systemctl status kevbot`, `journalctl -u kevbot -f`, and
`sudo systemctl restart kevbot`.

Secrets and the user lists are gitignored, so they exist only on the host:
`.env` (token, purge role), `data/whitelisted_users.json`, and
`data/blacklisted_users.json`. Copy them onto a new machine by hand. The
death-counter database (`data/kevbot.db`) is also host-only state. Back it up
with the lists, since it holds the only copy of the counts.

### Deploy runner

The `Deploy` workflow targets a repo-level self-hosted runner named
`kevbot-macbook` with the custom label `kevbot`. It runs as `kevdev` from
`/opt/actions-runner` under the enabled systemd unit
`actions.runner.Kevin-Bonilla-kevbot.kevbot-macbook.service`. Check it with
`systemctl status actions.runner.Kevin-Bonilla-kevbot.kevbot-macbook.service`,
or **Settings → Actions → Runners** on GitHub.

To replace the runner on a fresh host:

1. Download the latest Linux x64 `actions/runner` release from
   <https://github.com/actions/runner/releases> and extract it into
   `/opt/actions-runner`.
2. On Ubuntu 26.10 install `libssl3t64`. The runner's .NET 8 runtime needs
   `libssl.so.3` alongside the system's `libssl4`.
3. Create a registration token at **Settings → Actions → Runners → New
   self-hosted runner**, then register it and install the service:

   ```bash
   cd /opt/actions-runner
   ./config.sh --unattended --url https://github.com/Kevin-Bonilla/kevbot \
     --token <registration-token> --name kevbot-macbook --labels kevbot \
     --work _work --replace
   sudo ./svc.sh install kevdev
   sudo ./svc.sh start
   ```

4. Confirm the runner shows as online under **Settings → Actions → Runners**.

Because the repository is public, keep fork workflow approval restricted and do
not approve untrusted workflow runs while the runner is online. The deploy job
is main-only and manual; it never runs on `pull_request` or `push`.

### Deploy announcements

The bot announces deploys in kevins-ai-chamber:

- `Kevbot is going sleep 💤. He has a deployment happening rn` — on SIGTERM,
  which is what `docker stop` sends, and therefore what
  `systemctl restart kevbot` (and `deploy/setup-vm.sh`) triggers.
- `Kevbot is updated and awake! ☀️` — on the next startup, once the gateway is
  ready.

A reboot stops the unit the same way and posts the same pair.

The shutdown writes `data/deploy-pending.json`; the next start only announces
when that marker exists and is less than 15 minutes old. That is what keeps a
crash restart (`Restart=always`) or a deploy that never came back from posting
a misleading "awake", and it means the hand-off survives the container being
replaced. SIGINT is quiet (a local Ctrl-C is not a deploy), and so is every run
that is not `NODE_ENV=production` — the image sets that, `npm run dev` does not,
so a dev restart never posts.

`/status` reports the uptime, the commit the image was built from
(`KEVBOT_COMMIT`, stamped by `setup-vm.sh`), guild counts, gateway ping,
memory, battery percentage and charging state, and network link type. The
battery and network readings are live. Each command reads
`/sys/class/power_supply/BAT*` and the lowest-metric default route in
`/proc/net/route` (then `/sys/class/net/<iface>`). The container uses
`--network host`, so the route and interfaces it sees are the host's rather
than the Docker bridge's virtual `eth0`. Missing battery data shows
`N/A (no battery)` or `N/A (unavailable)`, and an unclassified link shows
`unknown`; the rest of the status still renders. See
[src/commands/commands.md](src/commands/commands.md).

The bot handles `SIGTERM`/`SIGINT` for a clean gateway shutdown, and logs
disconnects and unhandled rejections so a dead connection is visible in the
journal instead of silent.

### Logs

Logs stay on the host in two places: the systemd journal
(`journalctl -u kevbot`) and `/opt/kevbot/logs/kevbot.log`, written through
the container's `/app/logs` bind mount. Nothing ships logs off the host.

`LOG_FORMAT=json` writes the log file as one JSON object per line for local
structured-log tools. The console and journal stay text, and `LOG_FORMAT`
defaults to `text`.

## Environment
Copy `.env.example` to `.env`. Key variables:
- `DISCORD_TOKEN` — bot token (required).
- `PURGE_ROLE_ID` / `PURGE_ROLE_NAME` — role gate for `/purge dry-run` and
  `/purge preview`. If neither resolves to a real guild role, the purge stays
  disabled. `PURGE_ADMIN_IDS` (comma-separated user IDs) authorizes the same
  commands without a role. See `src/services/role-gate.service.ts`.
- `LOG_LEVEL` — `debug | info | warn | error` (default `info`).
- `LOG_FILE` — app log file, appended (default `logs/kevbot.log`, which is
  `/opt/kevbot/logs/kevbot.log` on the host).
- `LOG_FORMAT` — `text | json`, serialization of the **log file** (default
  `text`; the console stays text). `json` writes one JSON object per line for
  local structured-log tools.
- `KEVBOT_COMMIT` — not a `.env` value: the commit is passed as a Docker build
  arg by `deploy/setup-vm.sh` and shown by `/status` as the running build. It
  is `unknown` for local and CI builds.

Logging is app-wide: `import { log } from './logging/logger'` and call
`log.debug/info/warn/error(msg, ...extra)`. Every line goes to the console
and is appended to the log file; `.gitignore` already excludes `*.log`.
