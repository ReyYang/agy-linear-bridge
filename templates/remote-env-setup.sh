#!/usr/bin/env bash
set -euo pipefail
KIT_ID="148doZXf-0vKsyb_J5iVc0Fu5VOycsiVn"
BOOTSTRAP="$HOME/.gemini/bin/devbox-bootstrap.sh"
if [ ! -f "$BOOTSTRAP" ] && [ -x /opt/antigravity/bin/gdrive ]; then
  _tmp="/tmp/antigravity-cli-kit.$$.tar.gz"
  trap 'rm -f "${_tmp:-}"' EXIT
  umask 077
  _dl_ok=0
  for _i in 1 2; do
    rm -f "$_tmp"
    if /opt/antigravity/bin/gdrive readonly download "$KIT_ID" --out "$_tmp" >/dev/null; then
      _dl_ok=1
      break
    fi
    echo "[env-setup] gdrive download attempt $_i failed; retrying..." >&2
    sleep 2
  done
  if [ "$_dl_ok" -ne 1 ]; then
    echo "[env-setup] ERROR: failed to download CLI kit $KIT_ID after 2 attempts" >&2
    exit 1
  fi
  _dl_size="$(stat -c %s "$_tmp" 2>/dev/null || wc -c < "$_tmp" | tr -d ' ')"
  _dl_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  mkdir -p "$HOME/.gemini"
  tar -xzf "$_tmp" -C "$HOME/.gemini"
  rm -f "$_tmp"
  printf '{"file_id":"%s","downloadedSize":%s,"downloadedAt":"%s"}\n' \
    "$KIT_ID" "$_dl_size" "$_dl_at" > "$HOME/.gemini/.kit-sync-state.json"
  chmod 600 "$HOME/.gemini/.kit-sync-state.json" 2>/dev/null || true
  chmod 755 "$BOOTSTRAP" 2>/dev/null || true
  umask 022
fi
if [ -f "$BOOTSTRAP" ]; then
  chmod 755 "$BOOTSTRAP" 2>/dev/null || true
  bash "$BOOTSTRAP" "$KIT_ID"
fi
