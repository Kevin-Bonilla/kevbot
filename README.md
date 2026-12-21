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
| `/died`, `/deathcounter`, `/deathleaderboard` | none |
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

`/died <name>`, `/deathcounter <name>`, and `/deathleaderboard` are covered in
the table above. Counts are stored per character in `data/kevbot.db`, a SQLite
database using Node's built-in `node:sqlite`. That means no database server on
the host and no native module to compile in the alpine image. The file is
created on first use and lives in the `data/` volume, so back it up (ideally
with the bot stopped) along with the other `data/` files.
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

The host stays awake with the lid closed. `/etc/systemd/logind.conf.d/99-lid.conf`
sets `HandleLidSwitch=ignore`, `HandleLidSwitchExternalPower=ignore`,
`HandleLidSwitchDocked=ignore`, and `IdleAction=ignore`. The `sleep.target`,
`suspend.target`, `hibernate.target`, and `hybrid-sleep.target` units are
masked. Keep the MacBook on the charger.

### Deploy

Deploy from another machine on the same LAN over SSH. GitHub Actions cannot
reach the home-LAN address, so the repo has no deploy workflow.

```bash
ssh kevdev@192.168.50.211 'cd /opt/kevbot && bash deploy/setup-vm.sh'
```

`deploy/setup-vm.sh` is idempotent. On first run it clones the repo to
`/opt/kevbot`, and later runs pull `main`. It creates `data/` and `logs/`,
builds the image, installs `deploy/kevbot.service`, and starts the bot with
`Restart=always`. Operate the service with `systemctl status kevbot`,
`journalctl -u kevbot -f`, and `sudo systemctl restart kevbot`.

On a fresh host, the first run stops after copying `.env.example` to
`/opt/kevbot/.env`. Fill in `DISCORD_TOKEN` and the purge role, then run the
same command again.

Secrets and the user lists are gitignored, so they exist only on the host:
`.env` (token, purge role), `data/whitelisted_users.json`, and
`data/blacklisted_users.json`. Copy them onto a new machine by hand. The
death-counter database (`data/kevbot.db`) is also host-only state. Back it up
with the lists, since it holds the only copy of the counts.

### Deploy announcements

The bot announces deploys in kevins-ai-chamber:

- `Kevbot is going sleep 💤. He has a deployment happening rn` — on SIGTERM,
  which is what `docker stop` sends, and therefore what
  `systemctl restart kevbot` (and `deploy/setup-vm.sh`) triggers.
- `Kevbot is updated and awake! ☀️` — on the next startup, once the gateway is
  ready.

The shutdown writes `data/deploy-pending.json`; the next start only announces
when that marker exists and is less than 15 minutes old. That is what keeps a
crash restart (`Restart=always`) or a deploy that never came back from posting
a misleading "awake", and it means the hand-off survives the container being
replaced. SIGINT is quiet (a local Ctrl-C is not a deploy), and so is every run
that is not `NODE_ENV=production` — the image sets that, `npm run dev` does not,
so a dev restart never posts.

`/status` reports the uptime, the commit the image was built from
(`KEVBOT_COMMIT`, stamped by `setup-vm.sh`), guild counts, gateway ping, and
memory. See [src/commands/commands.md](src/commands/commands.md).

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
