#!/usr/bin/env bash
# Capture the MacBook's host-only always-on tweaks in the repo:
#   - /etc/systemd/logind.conf.d/99-lid.conf: stay awake with the lid closed
#   - mask sleep.target, suspend.target, hibernate.target and hybrid-sleep.target
#   - /etc/logrotate.d/kevbot: rotate /opt/kevbot/logs/kevbot.log
#   - /etc/systemd/journald.conf.d/99-kevbot.conf: cap the journal's disk use
#
# Run once on a fresh host:  sudo bash deploy/host-prep.sh
# Check without changing:    bash deploy/host-prep.sh --check
#
# Idempotent. setup-vm.sh calls this on every deploy, so it never restarts
# systemd-logind and never reboots. A fresh host needs one reboot before
# logind adopts the lid settings; the target masks take effect immediately.
# systemd-journald is restarted only when its drop-in content changes.
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
LID_DIR=/etc/systemd/logind.conf.d
LID_FILE="$LID_DIR/99-lid.conf"
LOGROTATE_DIR=/etc/logrotate.d
LOGROTATE_FILE="$LOGROTATE_DIR/kevbot"
LOGROTATE_SRC="$SCRIPT_DIR/logrotate.d/kevbot"
JOURNALD_DIR=/etc/systemd/journald.conf.d
JOURNALD_FILE="$JOURNALD_DIR/99-kevbot.conf"
JOURNALD_SRC="$SCRIPT_DIR/journald.conf.d/99-kevbot.conf"
SLEEP_TARGETS=(sleep.target suspend.target hibernate.target hybrid-sleep.target)

say() { printf '==> %s\n' "$*"; }
ok() { printf 'OK      %s\n' "$*"; }
drift() { printf 'DRIFT   %s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Usage: bash deploy/host-prep.sh [--check | --help]

Without arguments, apply the host-only always-on settings (requires root):
  - write /etc/systemd/logind.conf.d/99-lid.conf, ignoring lid switch and idle
  - mask sleep.target, suspend.target, hibernate.target and hybrid-sleep.target
  - install /etc/logrotate.d/kevbot to rotate /opt/kevbot/logs/kevbot.log
  - install /etc/systemd/journald.conf.d/99-kevbot.conf to cap the journal
    (SystemMaxUse=500M, MaxRetentionSec=30day); restart systemd-journald only
    when the drop-in content changed

  --check   report OK/DRIFT for the logind file, the two log configs and each
            sleep target without changing anything; exits 0 only when
            everything is already in place
  --help    show this help

The script never restarts systemd-logind and never reboots. A fresh host needs
one reboot for logind to adopt the lid settings; the masks take effect at once.
EOF
}

lid_conf() {
  cat <<'EOF'
[Login]
HandleLidSwitch=ignore
HandleLidSwitchExternalPower=ignore
HandleLidSwitchDocked=ignore
IdleAction=ignore
EOF
}

is_masked() {
  [ "$(systemctl is-enabled "$1" 2>/dev/null || true)" = "masked" ]
}

# --check verdict for one installed file. Sets CHECK_FAILED on drift.
CHECK_FAILED=0
check_installed() {
  local src="$1" dest="$2"
  if [ -f "$dest" ] && cmp -s -- "$src" "$dest"; then
    ok "$dest"
  else
    drift "$dest (missing or different content)"
    CHECK_FAILED=1
  fi
}

check() {
  local failed=0 unit
  CHECK_FAILED=0
  if [ -f "$LID_FILE" ] && cmp -s <(lid_conf) "$LID_FILE"; then
    ok "$LID_FILE"
  else
    drift "$LID_FILE (missing or different content)"
    failed=1
  fi
  check_installed "$LOGROTATE_SRC" "$LOGROTATE_FILE"
  check_installed "$JOURNALD_SRC" "$JOURNALD_FILE"
  if [ "$CHECK_FAILED" -ne 0 ]; then
    failed=1
  fi
  for unit in "${SLEEP_TARGETS[@]}"; do
    if is_masked "$unit"; then
      ok "$unit masked"
    else
      drift "$unit not masked"
      failed=1
    fi
  done
  return "$failed"
}

# Copy SRC to DEST atomically unless the content already matches. Sets
# FILE_CHANGED so the caller can act only on an actual change.
FILE_CHANGED=0
install_if_changed() {
  local src="$1" dest="$2" dir="$3" mode="$4"
  FILE_CHANGED=0
  if [ -f "$dest" ] && cmp -s -- "$src" "$dest"; then
    say "$dest is already up to date"
    return 0
  fi
  say "Writing $dest"
  mkdir -p -- "$dir"
  tmp="$(mktemp "$dir/.$(basename -- "$dest").XXXXXX")"
  cat -- "$src" > "$tmp"
  chmod "$mode" "$tmp"
  mv -- "$tmp" "$dest"
  tmp=""
  FILE_CHANGED=1
}

apply() {
  [ "$(id -u)" -eq 0 ] || die "apply mode must run as root. Use: sudo bash deploy/host-prep.sh"
  if [ -f "$LID_FILE" ] && cmp -s <(lid_conf) "$LID_FILE"; then
    say "$LID_FILE is already up to date"
  else
    say "Writing $LID_FILE"
    mkdir -p "$LID_DIR"
    tmp="$(mktemp "$LID_DIR/.99-lid.conf.XXXXXX")"
    lid_conf > "$tmp"
    chmod 644 "$tmp"
    mv "$tmp" "$LID_FILE"
    tmp=""
  fi
  install_if_changed "$LOGROTATE_SRC" "$LOGROTATE_FILE" "$LOGROTATE_DIR" 0644
  install_if_changed "$JOURNALD_SRC" "$JOURNALD_FILE" "$JOURNALD_DIR" 0644
  if [ "$FILE_CHANGED" -eq 1 ]; then
    say "Restarting systemd-journald to apply the new journal cap"
    systemctl restart systemd-journald || die "could not restart systemd-journald; apply the drop-in with: sudo systemctl restart systemd-journald"
  fi
  for unit in "${SLEEP_TARGETS[@]}"; do
    if is_masked "$unit"; then
      say "$unit is already masked"
    else
      say "Masking $unit"
      systemctl mask "$unit"
    fi
  done
  cat <<'EOF'

Host prep applied. The target masks are immediate. If 99-lid.conf is new (a
fresh host), reboot once so systemd-logind adopts the lid settings:
  sudo reboot

The journal cap takes effect when systemd-journald is restarted (done only
when the drop-in changed). The logrotate config is picked up by the existing
logrotate.timer; no restart is needed.
EOF
}

tmp=""
cleanup() { [ -z "$tmp" ] || rm -f "$tmp"; }
trap cleanup EXIT

MODE=apply
case "$#" in
  0) ;;
  1)
    case "$1" in
      --check) MODE=check ;;
      --help | -h) usage; exit 0 ;;
      *)
        printf 'ERROR: unknown argument: %s\n\n' "$1" >&2
        usage >&2
        exit 2
        ;;
    esac
    ;;
  *)
    printf 'ERROR: expected at most one argument, got %d\n\n' "$#" >&2
    usage >&2
    exit 2
    ;;
esac

for src in "$LOGROTATE_SRC" "$JOURNALD_SRC"; do
  [ -f "$src" ] || die "missing repo config: $src"
done
command -v systemctl >/dev/null 2>&1 || die "systemctl not found; host-prep.sh targets a systemd host."

if [ "$MODE" = check ]; then
  if check; then
    printf '\nHost prep OK.\n'
  else
    printf '\nHost prep is incomplete; apply with: sudo bash deploy/host-prep.sh\n' >&2
    exit 1
  fi
else
  apply
fi
