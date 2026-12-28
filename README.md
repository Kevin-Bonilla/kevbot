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
| `/wordle-reminder enabled:<boolean>` | none |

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
untouched. Like `/died`, it is unrestricted. Death counts are stored per character
in `data/kevbot.db`, the same SQLite database that holds the Oopsie counter
behind `/oopsie` and `/oopsiecounter`, using Node's built-in `node:sqlite`.
That means no database server on the host and no native module to compile in
the alpine image. On first use against a database with no Oopsie row, the bot
seeds that counter once from the tracked `data/counter.json` and uses SQLite
from then on. Both counters are stored in `data/kevbot.db`, which is created
on first use and lives in the `data/` volume, so back it up (ideally with the
bot stopped) along with the other `data/` files.
Node **22.13 or newer** is required for unflagged `node:sqlite`; the
Dockerfile's `node:22-alpine` satisfies this, and CI verifies the module loads
in the built image. Node still prints an `ExperimentalWarning` for
`node:sqlite` at startup — that is expected until the module is marked stable.

## Wordle reminders

`/wordle-reminder enabled:<true|false>` opts a user in or out of daily Wordle
nudges. The command is unrestricted and replies ephemerally:
`You're opted in to daily Wordle reminders.` or
`You're opted out of daily Wordle reminders.` Subscriptions and run records
live in `data/kevbot.db` (`wordle_reminder_subscribers` and
`wordle_reminder_runs`).

In production the bot schedules reminders at each comma-separated 24-hour
`HH:MM` time in `WORDLE_REMINDER_TIMES` (default `20:00,22:00`) in
`WORDLE_TIMEZONE` (IANA name, default `America/Chicago`). The 22:00 check pings
anyone who still has not finished today's Wordle, including people who were
already pinged at 20:00 and ignored it. The scheduler uses a single re-armed
timer, so a run cannot overlap the next one, and a process that starts after a
slot's time waits for the next slot instead of sending late. An invalid entry
or timezone logs a warning and disables reminders; it does not crash the bot.
Reminders only run when `NODE_ENV=production`, like the deploy announcements,
so `npm run dev` never posts.

When the timer fires, the bot checks `wordle_reminder_runs` for the local
`YYYY-MM-DD` day and `HH:MM` slot and skips if that slot already ran. Otherwise
it scans recent
`#general` messages through Discord's REST API for play notices from the
official Discord Wordle Activity bot (`1211781489931452447`), stops once
messages are older than the start of the local day (capped at 10 pages of 100),
and resolves the notice display names against the guild's member display names.
The app's Message Content privileged intent must stay enabled in the Developer
Portal so REST responses include message content; the bot still does not
request it on the gateway or subscribe to message events. Subscribers not seen
playing get one message in `#general`:
`Wordle reminder: <@id> ... you haven't played today's Wordle yet!`
(mention list split only if it would exceed Discord's 2000-character limit).
If there are no subscribers or everyone already played, nothing is sent. The
day and slot are recorded after a successful send or a no-send run; a failed
scan or send logs an error and leaves the slot unrecorded. The service logs use
the `wordle-reminder` scope.

Limitations:

- Only plays of the Discord Wordle Activity announced by its bot in `#general`
  are detected. Playing on nytimes.com or in another channel is not seen, and
  the reminder will still ping that subscriber.
- Truncated notices (`Name and N others ... playing`) identify only the first
  named user; the other players are not credited.
- Display names must be unique and current. Unknown or duplicated display names
  are ignored, so a subscriber with a duplicate name can be reminded even after
  playing, and a rename between playing and the reminder may miss the play.
- Subscribers who are no longer guild members are skipped when reminders go
  out.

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
`IdleAction=ignore`), masks `sleep.target`, `suspend.target`,
`hibernate.target`, and `hybrid-sleep.target`, and installs the log retention
settings (see [Logs](#logs)): `/etc/systemd/journald.conf.d/99-kevbot.conf` and
`/etc/logrotate.d/kevbot`. `deploy/setup-vm.sh` runs it on each deploy; check
the persisted state on the host with `bash deploy/host-prep.sh --check` or
apply it by hand with `sudo bash deploy/host-prep.sh`. A fresh host needs one
reboot for systemd-logind to adopt the lid settings; `--check` reads the
persisted files and masks, so it can pass before that reboot. The script does
not restart logind or reboot on its own; it restarts `systemd-journald` only
when the journald drop-in changes. Keep the MacBook on the charger.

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
counters database (`data/kevbot.db`) is also host-only state. Back it up with
the lists, since it holds the live death counts and Oopsie counter.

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
than the Docker bridge's virtual `eth0`. The unit also bind-mounts
`/sys/class/power_supply` read-only so battery sysfs is reliably visible in the
container. Missing battery data shows `N/A (no battery)` or
`N/A (unavailable)`, and an unclassified link shows `unknown`; the rest of the
status still renders. See [src/commands/commands.md](src/commands/commands.md).

### Battery alerts

Once the gateway is ready, the bot checks the battery at startup and every
hour, and posts in kevins-ai-chamber when the charger is unplugged
(`bro someone unplugged me`) or the battery is at 20% or lower while
discharging (`I don't feel so good… I'm fading — **18%**`, with the actual
percentage). "Unplugged" means `status` is `Discharging`; `Not charging` and
`Full` with AC connected stay quiet.

Each alert kind is independent. A condition alerts when it first becomes true
and repeats at most once per check interval while it persists. Plugging the
charger back in or recovering above 20% re-arms the alert, so the next
transition alerts immediately. The last-sent timestamps live in
`data/battery-alerts.json`, so a deploy restart within the repeat interval
does not re-post an alert that was already sent; if a condition is true with no
saved timestamp, the first check after startup alerts. Failed sends do not
update the timestamps, so the next check retries. Missing or unreadable battery
data is a no-op that logs one warning per process and leaves the saved state
alone.

`BATTERY_ALERT_INTERVAL_MS` overrides the check interval in milliseconds
(default `3600000`; invalid or non-positive values fall back to the default).

The bot handles `SIGTERM`/`SIGINT` for a clean gateway shutdown. It logs
gateway disconnects, reconnects, login failures, and unhandled rejections so a
dead connection is visible in the journal instead of silent.

### Logs

Kevbot writes three copies of its logs on the MacBook. Two survive a restart;
the Docker copy belongs to the current container run.

| Copy | Where | Bound |
| --- | --- | --- |
| systemd journal | `journalctl -u kevbot`, stored in `/var/log/journal` | 500 MB total, 30 days |
| App log file | `/opt/kevbot/logs/kevbot.log` via the container's `/app/logs` bind mount | rotated daily or at 20 MB; 14 files kept, compressed |
| Docker container log | `/var/lib/docker/containers/.../*-json.log`, read with `docker logs kevbot` | 10 MB × 3 files per run |

`deploy/host-prep.sh` installs `/etc/systemd/journald.conf.d/99-kevbot.conf`
(`SystemMaxUse=500M`, `MaxRetentionSec=30day`) and `/etc/logrotate.d/kevbot`
(`daily`, `rotate 14`, `maxsize 20M`, `su kevdev kevdev`). The systemd unit
sets Docker's `--log-opt max-size=10m --log-opt max-file=3`. Docker deletes
that copy when the container is replaced on the next deploy or restart, so it
is not a third durable copy.

The journal and console copy is text. The file is always JSON Lines, one
object per line:

```text
[2026-12-21T04:41:51.537Z] [INFO ] [deploy] Posted the deployment awake announcement previousPid=8 downSeconds=3
{"time":"2026-12-21T04:41:51.537Z","level":"info","service":"kevbot","host":"kevbot","pid":42,"scope":"deploy","msg":"Posted the deployment awake announcement","fields":{"previousPid":8,"downSeconds":3}}
```

Every record has `time`, `level`, `service`, `host`, `pid`, and `msg`. `scope`
appears when the logger was created with one, and `fields` when the call passed
context. The unit sets the container hostname to `kevbot`, so `host` stays
stable across deploys. An Error in the fields becomes `{ name, message, code?,
stack?, cause? }` inside the same record, so its stack travels with it.
`LOG_LEVEL` (default `info`) filters both copies;
`LOG_FILE` changes the file path. There is no `LOG_FORMAT` switch. The journal
is for people and the file is for tools.

To log from a module:

```ts
import { createLogger } from './logging/logger';

const log = createLogger('purge');
log.warn('Purge aborted (malformed user list)', { detail, err });
```

#### Find errors in the last N hours

`journalctl -p err` does not filter by logger level here. systemd records
everything the unit writes, stdout and stderr alike, at priority 6 (info), so
the command returns nothing even when errors were logged. Filter on the level
tag instead:

```bash
# Errors in the last 24 hours, journal copy
journalctl -u kevbot --since '24 hours ago' -o cat | grep -F '[ERROR]'

# Errors in the last 24 hours, structured file copy (includes stacks)
jq -c --arg since "$(date -u -d '24 hours ago' +%Y-%m-%dT%H:%M:%S)" \
  'select(.level == "error" and .time >= $since)' /opt/kevbot/logs/kevbot.log

# Live output
journalctl -u kevbot -f
```

Use `grep -F -A 30 '[ERROR]'` to include the stack lines that follow an error
line. `journalctl -u kevbot | grep '\[WARN \]'` finds warnings.

Check disk use and retention:

```bash
ls -lh /opt/kevbot/logs/
journalctl --disk-usage
sudo du -sh /var/lib/docker/containers
cat /etc/systemd/journald.conf.d/99-kevbot.conf
sudo logrotate -d /etc/logrotate.d/kevbot
```

### Alerting and off-host logs

The bot uses a dead-man's switch for alerting. Create a check at
[healthchecks.io](https://healthchecks.io) (or any service that accepts a GET
and alerts when pings stop) with a 5-minute period and a 10-minute grace time,
then set its ping URL as `HEARTBEAT_URL` in `/opt/kevbot/.env`. Once the
gateway is ready, the bot pings that URL every 5 minutes. The first ping comes
after a full interval, so a crash loop that never stays ready does not look
healthy. Missed pings cover a crashed bot, a hung process, a bad token that
never reaches ready, a crash loop, and the MacBook losing power or network.
The 10-minute grace covers a deploy: pings stop while the container restarts,
and the first ping of the new process comes after up to 5 minutes.
The ping carries no log content and no Discord data. The URL is a secret;
anyone who has it can fake liveness, so the bot never logs it. A failed ping
logs the HTTP status or a redacted error summary. When `HEARTBEAT_URL` is
blank, a debug line records that the heartbeat is disabled; an invalid URL
logs a warning.

Error-level log records are also posted to Discord in the `kevins-ai-chamber`
channel. The channel is pinned in code (`ADMIN_CHANNELS.kevinsAiChamber`), so
there is no environment variable for it. An alert includes the scope, message,
ISO time, and sanitized fields, including Error stacks, truncated to fit
Discord's 2000-character limit, and is sent without any mentions. Alerts have a
10-minute cooldown. Errors during the cooldown are counted and reported in the
next alert. Nothing is sent while the client is not ready, so startup failures
are covered by the heartbeat. If fetching the channel or sending fails, the bot
logs a warning and continues. The failed alert stays in the logs and is not
retried.

The unit's `StartLimitBurst=5` and `StartLimitIntervalSec=300` in `[Unit]`
stop a crash loop from restarting forever.

Full logs stay on the host. Only error-level alert summaries go to Discord.
The accepted risk is that a disk failure or a lost MacBook loses every log line
and the bot's state with it. Healthchecks sees only the ping requests, not the
logs. If off-host shipping returns, tail the JSONL file or forward the journal
with an external agent, and keep credentials out of the bot; the file is
already structured for it.

## Environment
Copy `.env.example` to `.env`. Key variables:
- `DISCORD_TOKEN` — bot token (required).
- `PURGE_ROLE_ID` / `PURGE_ROLE_NAME` — role gate for `/purge dry-run` and
  `/purge preview`. If neither resolves to a real guild role, the purge stays
  disabled. `PURGE_ADMIN_IDS` (comma-separated user IDs) authorizes the same
  commands without a role. See `src/services/role-gate.service.ts`.
- `LOG_LEVEL` — minimum level for the journal and the file: `debug | info |
  warn | error` (default `info`).
- `LOG_FILE` — app log file, JSON Lines, appended (default `logs/kevbot.log`,
  which is `/opt/kevbot/logs/kevbot.log` on the host).
- `HEARTBEAT_URL` — optional dead-man's-switch ping URL; see
  [Alerting and off-host logs](#alerting-and-off-host-logs).
- `BATTERY_ALERT_INTERVAL_MS` — optional battery check interval in
  milliseconds (default `3600000`); see [Battery alerts](#battery-alerts).
- `WORDLE_REMINDER_TIMES` — optional comma-separated Wordle reminder times in
  24-hour `HH:MM` (default `20:00,22:00`); see
  [Wordle reminders](#wordle-reminders).
- `WORDLE_TIMEZONE` — optional IANA timezone for `WORDLE_REMINDER_TIMES`
  (default `America/Chicago`); see [Wordle reminders](#wordle-reminders).
- `KEVBOT_COMMIT` — not a `.env` value: the commit is passed as a Docker build
  arg by `deploy/setup-vm.sh` and shown by `/status` as the running build. It
  is `unknown` for local and CI builds.

Logging is app-wide. Create a scoped logger with `createLogger('module')`
from `src/logging/logger.ts` and call `log.debug/info/warn/error(message,
fields)`. The console and journal get text; the file gets one JSON object per
line. `.gitignore` already excludes `*.log`.
