#!/bin/sh
# Pure POSIX statusline consumer for CashClaw Metal Desk (0 external deps, <15ms).
# Reads hud-status.txt + gw-hud.txt from CASHCLAW_STATE_DIR with portable GNU/BSD STALE detection.
set -u

STATE_DIR="${CASHCLAW_STATE_DIR:-${HOME}/.local/share/cashclaw-metal/state}"
HUD_FILE="${STATE_DIR}/hud-status.txt"
GW_FILE="${STATE_DIR}/gw-hud.txt"
STALE_AFTER_SEC="${CASHCLAW_HUD_STALE_SEC:-120}"

file_mtime() {
  # Try GNU coreutils `stat -c %Y` first, then BSD/macOS `stat -f %m`.
  m=""
  m=$(stat -c %Y "$1" 2>/dev/null) || m=""
  case "$m" in
    ''|*[!0-9]*)
      m=$(stat -f %m "$1" 2>/dev/null) || m="0"
      ;;
  esac
  case "$m" in
    ''|*[!0-9]*) m="0" ;;
  esac
  printf '%s' "$m"
}

NOW=$(date +%s 2>/dev/null || printf '0')

if [ -r "$HUD_FILE" ]; then
  HUD_LINE=$(head -n 1 "$HUD_FILE" 2>/dev/null | tr -d '\r')
  HUD_MTIME=$(file_mtime "$HUD_FILE")
  if [ "$NOW" -gt 0 ] && [ "$HUD_MTIME" -gt 0 ] && [ $((NOW - HUD_MTIME)) -gt "$STALE_AFTER_SEC" ]; then
    HUD_LINE="${HUD_LINE} [STALE $((NOW - HUD_MTIME))s]"
  fi
else
  HUD_LINE="cashclaw [NO HUD — run cashclaw-metal start]"
fi

GW_SEG=""
if [ -r "$GW_FILE" ]; then
  GW_LINE=$(head -n 1 "$GW_FILE" 2>/dev/null | tr -d '\r')
  GW_MTIME=$(file_mtime "$GW_FILE")
  if [ -n "$GW_LINE" ]; then
    if [ "$NOW" -gt 0 ] && [ "$GW_MTIME" -gt 0 ] && [ $((NOW - GW_MTIME)) -gt "$STALE_AFTER_SEC" ]; then
      GW_SEG=" | ${GW_LINE} [GW STALE]"
    else
      GW_SEG=" | ${GW_LINE}"
    fi
  fi
fi

printf '%s%s\n' "$HUD_LINE" "$GW_SEG"
