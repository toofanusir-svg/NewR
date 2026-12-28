#!/usr/bin/env bash
set -euo pipefail

# NewRDP v2 — Online Updater
# Downloads the latest release from GitHub and replaces code files in-place.
# User data (server/data/) is ALWAYS preserved.
#
# Usage:
#   sudo bash /opt/newrdp/deploy/update.sh
#   sudo bash /opt/newrdp/deploy/update.sh --repo toofanusir-svg/NewR
#   sudo bash /opt/newrdp/deploy/update.sh --version v2.2.0

INSTALL_DIR="${NEWRDP_DIR:-/opt/newrdp}"
GITHUB_REPO="${NEWRDP_REPO:-toofanusir-svg/NewR}"
TARGET_VERSION="${1:-}"   # optional: specific tag e.g. v2.2.0
SERVICE_NAME="newrdp"
TMP_DIR=""

# ── Parse args ─────────────────────────────────────────────────────────────
while [ "$#" -gt 0 ]; do
  case "$1" in
    --repo)
      [ "$#" -ge 2 ] || { echo "Missing value for --repo" >&2; exit 1; }
      GITHUB_REPO="$2"; shift 2 ;;
    --version)
      [ "$#" -ge 2 ] || { echo "Missing value for --version" >&2; exit 1; }
      TARGET_VERSION="$2"; shift 2 ;;
    --dir)
      [ "$#" -ge 2 ] || { echo "Missing value for --dir" >&2; exit 1; }
      INSTALL_DIR="$2"; shift 2 ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

log()  { printf '\033[1;34m[Update]\033[0m %s\n' "$1"; }
ok()   { printf '\033[1;32m[OK]\033[0m %s\n' "$1"; }
warn() { printf '\033[1;33m[WARN]\033[0m %s\n' "$1"; }
fail() { printf '\033[1;31m[ERROR]\033[0m %s\n' "$1" >&2; cleanup; exit 1; }

cleanup() {
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

# ── Root check ─────────────────────────────────────────────────────────────
if [ "$(id -u)" -ne 0 ]; then
  if command -v sudo >/dev/null 2>&1; then
    exec sudo NEWRDP_DIR="$INSTALL_DIR" NEWRDP_REPO="$GITHUB_REPO" bash "$0" "$@"
  else
    fail "Please run as root."
  fi
fi

# ── Verify install dir ─────────────────────────────────────────────────────
if [ ! -f "$INSTALL_DIR/version.json" ]; then
  fail "NewRDP v2 not found at $INSTALL_DIR. Run install.sh first."
fi

CURRENT_VERSION="$(node -e "console.log(require('$INSTALL_DIR/version.json').version)" 2>/dev/null || echo "unknown")"
log "Current version: $CURRENT_VERSION"

# ── Fetch latest release info from GitHub ──────────────────────────────────
log "Checking GitHub for latest release of $GITHUB_REPO..."

API_URL="https://api.github.com/repos/${GITHUB_REPO}/releases/latest"
if [ -n "$TARGET_VERSION" ]; then
  # strip leading 'v' for tag lookup flexibility
  TAG="${TARGET_VERSION}"
  [[ "$TAG" == v* ]] || TAG="v${TAG}"
  API_URL="https://api.github.com/repos/${GITHUB_REPO}/releases/tags/${TAG}"
fi

RELEASE_JSON="$(curl -fsSL "$API_URL" 2>/dev/null)" || fail "Failed to reach GitHub API. Check internet connection."

LATEST_TAG="$(echo "$RELEASE_JSON" | node -e "let d=''; process.stdin.on('data',c=>d+=c); process.stdin.on('end',()=>{ try{const r=JSON.parse(d); console.log(r.tag_name||'');}catch{console.log('');} });")"
TARBALL_URL="$(echo "$RELEASE_JSON" | node -e "let d=''; process.stdin.on('data',c=>d+=c); process.stdin.on('end',()=>{ try{const r=JSON.parse(d); console.log(r.tarball_url||'');}catch{console.log('');} });")"
LATEST_VERSION="$(echo "$RELEASE_JSON" | node -e "let d=''; process.stdin.on('data',c=>d+=c); process.stdin.on('end',()=>{ try{const r=JSON.parse(d); const v=r.tag_name||''; console.log(v.startsWith('v')?v.slice(1):v);}catch{console.log('');} });")"
CHANGELOG="$(echo "$RELEASE_JSON" | node -e "let d=''; process.stdin.on('data',c=>d+=c); process.stdin.on('end',()=>{ try{const r=JSON.parse(d); console.log((r.body||'').split('\n')[0].slice(0,120));}catch{console.log('');} });")"

if [ -z "$TARBALL_URL" ]; then
  fail "Could not find release '$TARGET_VERSION' in $GITHUB_REPO. Check the repo and release tags."
fi

log "Latest release  : $LATEST_TAG"
[ -n "$CHANGELOG" ] && log "Changelog       : $CHANGELOG"

# ── Compare versions ───────────────────────────────────────────────────────
if [ "$LATEST_VERSION" = "$CURRENT_VERSION" ] && [ -z "$TARGET_VERSION" ]; then
  ok "Already on latest version ($CURRENT_VERSION). Nothing to do."
  exit 0
fi

log "Updating $CURRENT_VERSION → $LATEST_VERSION"

# ── Download & extract ─────────────────────────────────────────────────────
TMP_DIR="$(mktemp -d)"
ARCHIVE="$TMP_DIR/newrdp-release.tar.gz"

log "Downloading $TARBALL_URL ..."
curl -fsSL -o "$ARCHIVE" "$TARBALL_URL" || fail "Download failed."
ok "Download complete."

EXTRACT_DIR="$TMP_DIR/extracted"
mkdir -p "$EXTRACT_DIR"
tar -xzf "$ARCHIVE" -C "$EXTRACT_DIR" --strip-components=1
ok "Extracted release."

# Sanity check: extracted content looks like newrdp
if [ ! -f "$EXTRACT_DIR/server/package.json" ]; then
  fail "Extracted archive does not contain server/package.json — wrong repo or corrupted release."
fi

# ── Backup data ────────────────────────────────────────────────────────────
DATA_BACKUP=""
if [ -d "$INSTALL_DIR/server/data" ]; then
  DATA_BACKUP="$TMP_DIR/data_backup"
  cp -r "$INSTALL_DIR/server/data" "$DATA_BACKUP"
  log "Data backed up temporarily."
fi

# ── Stop service ───────────────────────────────────────────────────────────
SERVICE_WAS_RUNNING=false
if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
  if systemctl is-active --quiet "$SERVICE_NAME" 2>/dev/null; then
    systemctl stop "$SERVICE_NAME"
    SERVICE_WAS_RUNNING=true
    log "Service stopped for update."
  fi
elif [ -f /var/run/newrdp.pid ]; then
  kill "$(cat /var/run/newrdp.pid)" 2>/dev/null || true
  SERVICE_WAS_RUNNING=true
fi

# ── Replace code files (preserve data) ────────────────────────────────────
log "Replacing code files..."
for dir in server web agent controller shared deploy; do
  if [ -d "$EXTRACT_DIR/$dir" ]; then
    # For server: replace everything except data/
    if [ "$dir" = "server" ]; then
      rm -rf "$INSTALL_DIR/server/src" "$INSTALL_DIR/server/package.json" "$INSTALL_DIR/server/package-lock.json"
      cp -r "$EXTRACT_DIR/server/src" "$INSTALL_DIR/server/src"
      cp "$EXTRACT_DIR/server/package.json" "$INSTALL_DIR/server/package.json"
      [ -f "$EXTRACT_DIR/server/package-lock.json" ] && cp "$EXTRACT_DIR/server/package-lock.json" "$INSTALL_DIR/server/package-lock.json" || true
    else
      rm -rf "$INSTALL_DIR/$dir"
      cp -r "$EXTRACT_DIR/$dir" "$INSTALL_DIR/$dir"
    fi
  fi
done

# Copy version.json
[ -f "$EXTRACT_DIR/version.json" ] && cp "$EXTRACT_DIR/version.json" "$INSTALL_DIR/version.json"

ok "Code files replaced."

# ── Restore data ───────────────────────────────────────────────────────────
if [ -n "$DATA_BACKUP" ] && [ -d "$DATA_BACKUP" ]; then
  mkdir -p "$INSTALL_DIR/server/data"
  cp -r "$DATA_BACKUP/." "$INSTALL_DIR/server/data/"
  ok "Data restored."
fi

# ── Update npm dependencies ────────────────────────────────────────────────
log "Updating Node.js dependencies..."
cd "$INSTALL_DIR/server"
npm install --omit=dev --no-audit --no-fund
ok "Dependencies updated."

# ── Fix ownership ──────────────────────────────────────────────────────────
SERVICE_USER="newrdp"
if id -u "$SERVICE_USER" >/dev/null 2>&1; then
  chown -R "$SERVICE_USER:$SERVICE_USER" "$INSTALL_DIR"
fi

# ── Restart service ────────────────────────────────────────────────────────
if [ "$SERVICE_WAS_RUNNING" = "true" ]; then
  if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
    systemctl start "$SERVICE_NAME"
    sleep 2
    if systemctl is-active --quiet "$SERVICE_NAME" 2>/dev/null; then
      ok "Service restarted successfully."
    else
      warn "Service did not start. Check: journalctl -u $SERVICE_NAME -n 20"
    fi
  else
    PORT="${NEWRDP_PORT:-8080}"
    nohup node "$INSTALL_DIR/server/src/index.js" > /var/log/newrdp.log 2>&1 &
    echo $! > /var/run/newrdp.pid
    ok "Service restarted (PID $(cat /var/run/newrdp.pid))."
  fi
fi

# ── Done ───────────────────────────────────────────────────────────────────
echo ""
echo "============================================================"
echo "  NewRDP v2 Updated Successfully!"
echo "  $CURRENT_VERSION  →  $LATEST_VERSION"
echo "============================================================"
echo ""
