#!/usr/bin/env bash
# NewRDP v2 — One-line installer / uninstaller
# Install:   curl -fsSL https://raw.githubusercontent.com/toofanusir-svg/NewR/main/deploy/quick.sh | sudo bash
# Uninstall: curl -fsSL https://raw.githubusercontent.com/toofanusir-svg/NewR/main/deploy/quick.sh | sudo bash -s -- --uninstall
set -euo pipefail

REPO="toofanusir-svg/NewR"
BRANCH="main"
INSTALL_DIR="/opt/newrdp"
MODE="install"

for arg in "$@"; do
  case "$arg" in
    --uninstall) MODE="uninstall" ;;
    --reinstall) MODE="reinstall" ;;
  esac
done

# ── Colors ──────────────────────────────────────────────────────────────────
log()  { printf '\033[1;34m[NewRDP]\033[0m %s\n' "$1"; }
ok()   { printf '\033[1;32m[OK]\033[0m %s\n' "$1"; }
fail() { printf '\033[1;31m[ERROR]\033[0m %s\n' "$1" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || fail "Run as root: sudo bash <(curl -fsSL ...)"

# ── Uninstall ────────────────────────────────────────────────────────────────
do_uninstall() {
  log "Stopping and removing NewRDP v2..."
  if command -v systemctl >/dev/null 2>&1; then
    systemctl stop newrdp 2>/dev/null || true
    systemctl disable newrdp 2>/dev/null || true
    rm -f /etc/systemd/system/newrdp.service
    systemctl daemon-reload 2>/dev/null || true
  fi
  [ -f /var/run/newrdp.pid ] && { kill "$(cat /var/run/newrdp.pid)" 2>/dev/null || true; rm -f /var/run/newrdp.pid; }
  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "active"; then
    ufw delete allow 8080/tcp >/dev/null 2>&1 || true
    ufw delete allow 8080/udp >/dev/null 2>&1 || true
  fi
  rm -rf "$INSTALL_DIR"
  rm -f /var/log/newrdp.log
  id -u newrdp >/dev/null 2>&1 && { userdel newrdp 2>/dev/null || deluser newrdp 2>/dev/null || true; }
  ok "NewRDP v2 uninstalled."
}

# ── Install ──────────────────────────────────────────────────────────────────
do_install() {
  # Dependencies
  log "Checking dependencies..."
  if ! command -v node >/dev/null 2>&1 || [ "$(node -v | sed 's/v\([0-9]*\).*/\1/')" -lt 18 ]; then
    log "Installing Node.js 22..."
    if command -v apt-get >/dev/null 2>&1; then
      export DEBIAN_FRONTEND=noninteractive
      apt-get update -y -qq
      apt-get install -y -qq curl ca-certificates gnupg
      curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
      apt-get install -y -qq nodejs
    elif command -v dnf >/dev/null 2>&1; then
      curl -fsSL https://rpm.nodesource.com/setup_22.x | bash - >/dev/null
      dnf install -y nodejs
    elif command -v yum >/dev/null 2>&1; then
      curl -fsSL https://rpm.nodesource.com/setup_22.x | bash - >/dev/null
      yum install -y nodejs
    else
      fail "Unsupported distro. Install Node.js 18+ manually."
    fi
  fi
  ok "Node.js $(node -v)"

  # Download
  log "Downloading NewRDP v2 from GitHub..."
  TMP="$(mktemp -d)"
  curl -fsSL "https://api.github.com/repos/${REPO}/tarball/${BRANCH}" -o "$TMP/newrdp.tar.gz"
  mkdir -p "$INSTALL_DIR"
  # Preserve data on upgrade
  [ -d "$INSTALL_DIR/server/data" ] && cp -r "$INSTALL_DIR/server/data" "$TMP/data_bak"
  tar -xzf "$TMP/newrdp.tar.gz" -C "$INSTALL_DIR" --strip-components=1
  [ -d "$TMP/data_bak" ] && { mkdir -p "$INSTALL_DIR/server/data"; cp -rn "$TMP/data_bak/." "$INSTALL_DIR/server/data/"; }
  rm -rf "$TMP"
  ok "Files downloaded to $INSTALL_DIR"

  # npm install
  log "Installing Node.js dependencies..."
  cd "$INSTALL_DIR/server"
  npm install --omit=dev --no-audit --no-fund -q
  ok "Dependencies installed"

  # systemd service
  NODE_BIN="$(command -v node)"
  PORT="${NEWRDP_PORT:-8080}"
  if command -v systemctl >/dev/null 2>&1; then
    id -u newrdp >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin newrdp 2>/dev/null || true
    RUN_USER="newrdp"; id -u newrdp >/dev/null 2>&1 || RUN_USER="root"
    chown -R "$RUN_USER:$RUN_USER" "$INSTALL_DIR"
    cat > /etc/systemd/system/newrdp.service <<EOF
[Unit]
Description=NewRDP v2 Signaling Server
After=network.target
[Service]
Type=simple
User=$RUN_USER
WorkingDirectory=$INSTALL_DIR/server
ExecStart=$NODE_BIN $INSTALL_DIR/server/src/index.js
Restart=always
RestartSec=3
Environment=NODE_ENV=production PORT=$PORT UDP_PORT=$PORT
[Install]
WantedBy=multi-user.target
EOF
    systemctl daemon-reload
    systemctl enable newrdp >/dev/null
    systemctl restart newrdp
    ok "Service started (systemd)"
  else
    PORT="$PORT" nohup node "$INSTALL_DIR/server/src/index.js" >/var/log/newrdp.log 2>&1 &
    echo $! > /var/run/newrdp.pid
    ok "Service started (nohup PID $(cat /var/run/newrdp.pid))"
  fi

  # Firewall
  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "active"; then
    ufw allow "${PORT}/tcp" >/dev/null; ufw allow "${PORT}/udp" >/dev/null
    ok "Firewall: port $PORT opened"
  fi

  # Health check
  for i in $(seq 1 10); do
    sleep 1
    curl -fsS "http://127.0.0.1:${PORT}/api/health" 2>/dev/null | grep -q "nrp2" && break
    [ "$i" -eq 10 ] && fail "Server did not respond. Check: journalctl -u newrdp -n 20"
  done

  SERVER_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
  ADMIN_PASS="$(grep -o '"passwordHash":"[^"]*' "$INSTALL_DIR/server/data/users.json" 2>/dev/null | head -1 | cut -c1-8 || echo "(check server log)")"

  echo ""
  echo "============================================================"
  echo "  NewRDP v2 — Installed Successfully"
  echo "  Portal : http://${SERVER_IP:-YOUR_IP}:${PORT}"
  echo "  WS     : ws://${SERVER_IP:-YOUR_IP}:${PORT}/ws"
  echo "  Manage : node $INSTALL_DIR/server/src/manage-users.js"
  echo "  Update : curl -fsSL https://raw.githubusercontent.com/${REPO}/main/deploy/quick.sh | sudo bash"
  echo "  Remove : curl -fsSL https://raw.githubusercontent.com/${REPO}/main/deploy/quick.sh | sudo bash -s -- --uninstall"
  echo "============================================================"
  echo "  Admin password is in the server startup log:"
  echo "  journalctl -u newrdp | grep Password"
  echo "============================================================"
  echo ""
}

case "$MODE" in
  uninstall) do_uninstall ;;
  reinstall) do_uninstall; do_install ;;
  *)         do_install ;;
esac
