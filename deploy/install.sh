#!/usr/bin/env bash
set -euo pipefail

# NewRDP v2 Automated Linux Server Installer / Uninstaller / Reinstaller
# Usage:
#   sudo bash deploy/install.sh [OPTIONS]           # install or upgrade
#   sudo bash deploy/install.sh --uninstall         # remove service, files, firewall rules
#   sudo bash deploy/install.sh --reinstall [OPTS]  # uninstall then fresh install

INSTALL_DIR="${NEWRDP_DIR:-/opt/newrdp}"
PORT="${NEWRDP_PORT:-8080}"
HOST="${NEWRDP_HOST:-0.0.0.0}"
ADMIN_USER="${NEWRDP_ADMIN_USER:-admin}"
ADMIN_PASS="${NEWRDP_ADMIN_PASS:-}"
SERVICE_NAME="newrdp"
SERVICE_USER="newrdp"
MIN_NODE_MAJOR=18
MODE="install"   # install | uninstall | reinstall

usage() {
  cat <<EOF
Usage: sudo bash deploy/install.sh [OPTIONS]

Modes:
  (default)              Install or upgrade NewRDP v2
  --uninstall            Stop and completely remove NewRDP v2
  --reinstall            Uninstall then perform a clean install

Options:
  --port <PORT>          TCP & UDP port for NewRDP server (default: 8080)
  --dir <PATH>           Installation directory (default: /opt/newrdp)
  --admin-user <USER>    Initial admin username (default: admin)
  --admin-pass <PASS>    Initial admin password (auto-generated if omitted)
  --keep-data            (reinstall only) Keep existing users and server.secret
  -h, --help             Show this help message
EOF
}

KEEP_DATA=false

while [ "$#" -gt 0 ]; do
  case "$1" in
    --uninstall)
      MODE="uninstall"
      shift
      ;;
    --reinstall)
      MODE="reinstall"
      shift
      ;;
    --keep-data)
      KEEP_DATA=true
      shift
      ;;
    --port)
      [ "$#" -ge 2 ] || { echo "Missing value for --port" >&2; exit 1; }
      PORT="$2"
      shift 2
      ;;
    --dir)
      [ "$#" -ge 2 ] || { echo "Missing value for --dir" >&2; exit 1; }
      INSTALL_DIR="$2"
      shift 2
      ;;
    --admin-user)
      [ "$#" -ge 2 ] || { echo "Missing value for --admin-user" >&2; exit 1; }
      ADMIN_USER="$2"
      shift 2
      ;;
    --admin-pass)
      [ "$#" -ge 2 ] || { echo "Missing value for --admin-pass" >&2; exit 1; }
      ADMIN_PASS="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage
      exit 1
      ;;
  esac
done

if ! [[ "$PORT" =~ ^[0-9]+$ ]] || [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
  echo "[ERROR] Invalid port number: $PORT" >&2
  exit 1
fi

log() { printf '\033[1;34m[NewRDP]\033[0m %s\n' "$1"; }
ok()  { printf '\033[1;32m[OK]\033[0m %s\n' "$1"; }
warn(){ printf '\033[1;33m[WARN]\033[0m %s\n' "$1"; }
fail(){ printf '\033[1;31m[ERROR]\033[0m %s\n' "$1" >&2; exit 1; }

# Package manager detection — only needed for install/reinstall modes
PKG_MGR=""
if [ "$MODE" != "uninstall" ]; then
  if command -v apt-get >/dev/null 2>&1; then
    PKG_MGR="apt"
  elif command -v dnf >/dev/null 2>&1; then
    PKG_MGR="dnf"
  elif command -v yum >/dev/null 2>&1; then
    PKG_MGR="yum"
  elif command -v apk >/dev/null 2>&1; then
    PKG_MGR="apk"
  else
    fail "Unsupported Linux distribution (apt-get, dnf, yum, or apk not found)."
  fi
  log "Detected package manager: $PKG_MGR"
fi

install_base_tools() {
  local missing=()
  command -v curl >/dev/null 2>&1 || missing+=("curl")
  command -v tar >/dev/null 2>&1 || missing+=("tar")
  if [ "${#missing[@]}" -eq 0 ]; then
    ok "Base tools (curl, tar) are already installed."
    return
  fi
  log "Installing missing base tools: ${missing[*]}..."
  case "$PKG_MGR" in
    apt)
      export DEBIAN_FRONTEND=noninteractive
      apt-get update -y
      apt-get install -y ca-certificates curl gnupg tar
      ;;
    dnf) dnf install -y ca-certificates curl tar ;;
    yum) yum install -y ca-certificates curl tar ;;
    apk) apk add --no-cache ca-certificates curl tar bash ;;
  esac
  ok "Base tools installed."
}

get_node_major() {
  if ! command -v node >/dev/null 2>&1; then
    echo 0
    return
  fi
  node -v | sed -E 's/^v([0-9]+).*/\1/'
}

install_nodejs() {
  local current_major
  current_major="$(get_node_major)"
  if [ "$current_major" -ge "$MIN_NODE_MAJOR" ] && command -v npm >/dev/null 2>&1; then
    ok "Node.js $(node -v) and npm $(npm -v) are already installed."
    return
  fi

  log "Installing Node.js 22 LTS..."
  case "$PKG_MGR" in
    apt)
      export DEBIAN_FRONTEND=noninteractive
      apt-get update -y
      apt-get install -y ca-certificates curl gnupg
      curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
      apt-get install -y nodejs
      ;;
    dnf)
      curl -fsSL https://rpm.nodesource.com/setup_22.x | bash -
      dnf install -y nodejs
      ;;
    yum)
      curl -fsSL https://rpm.nodesource.com/setup_22.x | bash -
      yum install -y nodejs
      ;;
    apk)
      apk add --no-cache nodejs npm
      ;;
  esac

  current_major="$(get_node_major)"
  if [ "$current_major" -lt "$MIN_NODE_MAJOR" ] || ! command -v npm >/dev/null 2>&1; then
    fail "Node.js >= $MIN_NODE_MAJOR installation failed."
  fi
  ok "Installed Node.js $(node -v) and npm $(npm -v)."
}

check_port_available() {
  if command -v ss >/dev/null 2>&1; then
    if ss -tln 2>/dev/null | grep -qE "[:.]${PORT}[[:space:]]"; then
      if [ -d /run/systemd/system ] && systemctl is-active --quiet "$SERVICE_NAME"; then
        warn "Port $PORT is currently used by existing $SERVICE_NAME service (will restart)."
      elif [ -f /var/run/newrdp.pid ] && kill -0 "$(cat /var/run/newrdp.pid)" >/dev/null 2>&1; then
        warn "Port $PORT is currently used by existing $SERVICE_NAME process (will restart)."
      else
        fail "Port $PORT is already in use by another process. Re-run with --port <OTHER_PORT>."
      fi
    fi
  fi
}

deploy_files() {
  log "Deploying NewRDP v2 files to $INSTALL_DIR..."
  mkdir -p "$INSTALL_DIR"
  if [ "$REPO_DIR" != "$INSTALL_DIR" ]; then
    # Preserve existing server/data across upgrades
    if [ -d "$INSTALL_DIR/server/data" ]; then
      cp -r "$INSTALL_DIR/server/data" /tmp/newrdp_data_backup
    fi

    rm -rf "$INSTALL_DIR/server" "$INSTALL_DIR/web" "$INSTALL_DIR/agent" "$INSTALL_DIR/controller" "$INSTALL_DIR/shared"
    cp -r "$REPO_DIR/server" "$INSTALL_DIR/server"
    cp -r "$REPO_DIR/web" "$INSTALL_DIR/web"
    cp -r "$REPO_DIR/agent" "$INSTALL_DIR/agent"
    cp -r "$REPO_DIR/controller" "$INSTALL_DIR/controller"
    cp -r "$REPO_DIR/shared" "$INSTALL_DIR/shared"
    rm -rf "$INSTALL_DIR/server/node_modules"

    if [ -d /tmp/newrdp_data_backup ]; then
      mkdir -p "$INSTALL_DIR/server/data"
      cp -rn /tmp/newrdp_data_backup/* "$INSTALL_DIR/server/data/" 2>/dev/null || true
      rm -rf /tmp/newrdp_data_backup
    fi
  else
    ok "Running directly from $INSTALL_DIR; keeping existing files."
  fi

  log "Installing Node.js server dependencies..."
  cd "$INSTALL_DIR/server"
  npm install --omit=dev --no-audit --no-fund
  ok "Server dependencies installed."
}

CREATED_ADMIN_PASS=""
ensure_admin_user() {
  if [ -n "$ADMIN_PASS" ]; then
    NEWRDP_DATA_DIR="$INSTALL_DIR/server/data" node "$INSTALL_DIR/server/src/manage-users.js" passwd "$ADMIN_USER" "$ADMIN_PASS" 2>/dev/null || \
      NEWRDP_DATA_DIR="$INSTALL_DIR/server/data" node "$INSTALL_DIR/server/src/manage-users.js" add-manager "$ADMIN_USER" "$ADMIN_PASS" 2>/dev/null || true
    CREATED_ADMIN_PASS="$ADMIN_PASS"
    ok "Configured admin account '$ADMIN_USER'."
  elif [ ! -f "$INSTALL_DIR/server/data/users.json" ]; then
    ADMIN_PASS="$(node -e "console.log(require('crypto').randomBytes(6).toString('hex'))")"
    CREATED_ADMIN_PASS="$ADMIN_PASS"
    ok "Admin account '$ADMIN_USER' will be auto-created on first start."
  else
    ok "Existing user database preserved ($INSTALL_DIR/server/data/users.json)."
  fi
}

setup_service() {
  if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
    if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
      if command -v useradd >/dev/null 2>&1; then
        useradd --system --no-create-home --shell /usr/sbin/nologin "$SERVICE_USER" || true
      elif command -v adduser >/dev/null 2>&1; then
        adduser -S -D -H "$SERVICE_USER" || true
      fi
    fi

    local run_user="$SERVICE_USER"
    id -u "$SERVICE_USER" >/dev/null 2>&1 || run_user="root"
    chown -R "$run_user:$run_user" "$INSTALL_DIR"

    local node_bin
    node_bin="$(command -v node)"

    cat > "/etc/systemd/system/${SERVICE_NAME}.service" <<EOF
[Unit]
Description=NewRDP v2 Signaling & P2P Rendezvous Server
After=network.target

[Service]
Type=simple
User=${run_user}
WorkingDirectory=${INSTALL_DIR}/server
ExecStart=${node_bin} ${INSTALL_DIR}/server/src/index.js
Restart=always
RestartSec=3
Environment=NODE_ENV=production
Environment=PORT=${PORT}
Environment=UDP_PORT=${PORT}
Environment=HOST=${HOST}

[Install]
WantedBy=multi-user.target
EOF

    systemctl daemon-reload
    systemctl enable "$SERVICE_NAME" >/dev/null
    systemctl restart "$SERVICE_NAME"
    ok "Systemd service '${SERVICE_NAME}' enabled and started."
  else
    warn "systemd is not active; starting NewRDP in background with nohup..."
    if [ -f /var/run/newrdp.pid ]; then
      kill "$(cat /var/run/newrdp.pid)" >/dev/null 2>&1 || true
    fi
    PORT="$PORT" UDP_PORT="$PORT" HOST="$HOST" NODE_ENV=production \
      nohup node "$INSTALL_DIR/server/src/index.js" > /var/log/newrdp.log 2>&1 &
    echo $! > /var/run/newrdp.pid
    ok "NewRDP started in background (PID $(cat /var/run/newrdp.pid), log: /var/log/newrdp.log)."
  fi
}

configure_firewall() {
  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
    log "Opening TCP and UDP port $PORT in UFW firewall..."
    ufw allow "${PORT}/tcp" >/dev/null
    ufw allow "${PORT}/udp" >/dev/null
    ok "UFW rules added for ${PORT}/tcp and ${PORT}/udp."
  elif command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state 2>/dev/null | grep -q "running"; then
    log "Opening TCP and UDP port $PORT in firewalld..."
    firewall-cmd --permanent --add-port="${PORT}/tcp" >/dev/null
    firewall-cmd --permanent --add-port="${PORT}/udp" >/dev/null
    firewall-cmd --reload >/dev/null
    ok "firewalld rules added for ${PORT}/tcp and ${PORT}/udp."
  else
    ok "No active UFW/firewalld detected."
  fi
}

verify_server() {
  log "Verifying NewRDP v2 server health & portal on port $PORT..."
  local i
  for i in 1 2 3 4 5 6 7 8 9 10; do
    if curl -fsS "http://127.0.0.1:${PORT}/api/health" 2>/dev/null | grep -q '"protocol":"nrp2"'; then
      if curl -fsS "http://127.0.0.1:${PORT}/" 2>/dev/null | grep -q 'usernameInput'; then
        ok "Health check & v2 login portal verified!"
        return
      fi
    fi
    sleep 1
  done
  if [ -d /run/systemd/system ] && command -v journalctl >/dev/null 2>&1; then
    journalctl -u "$SERVICE_NAME" -n 30 --no-pager || true
  elif [ -f /var/log/newrdp.log ]; then
    tail -n 30 /var/log/newrdp.log || true
  fi
  fail "NewRDP v2 server did not respond properly on http://127.0.0.1:${PORT}."
}

detect_server_ip() {
  local ip=""
  if command -v hostname >/dev/null 2>&1; then
    ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
  fi
  if [ -z "$ip" ] && command -v ip >/dev/null 2>&1; then
    ip="$(ip route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src") {print $(i+1); exit}}')"
  fi
  [ -n "$ip" ] || ip="YOUR_SERVER_IP"
  echo "$ip"
}

# ── Uninstall ──────────────────────────────────────────────────────────────
uninstall_newrdp() {
  local keep_data="${1:-false}"

  log "Stopping NewRDP v2 service..."

  # systemd
  if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
    if systemctl is-active --quiet "$SERVICE_NAME" 2>/dev/null; then
      systemctl stop "$SERVICE_NAME"
      ok "Service stopped."
    fi
    if systemctl is-enabled --quiet "$SERVICE_NAME" 2>/dev/null; then
      systemctl disable "$SERVICE_NAME"
      ok "Service disabled."
    fi
    if [ -f "/etc/systemd/system/${SERVICE_NAME}.service" ]; then
      rm -f "/etc/systemd/system/${SERVICE_NAME}.service"
      systemctl daemon-reload
      ok "Service unit file removed."
    fi
  fi

  # nohup fallback
  if [ -f /var/run/newrdp.pid ]; then
    local pid
    pid="$(cat /var/run/newrdp.pid)"
    kill "$pid" 2>/dev/null || true
    rm -f /var/run/newrdp.pid
    ok "Background process (PID $pid) stopped."
  fi

  # Remove firewall rules (best-effort)
  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
    ufw delete allow "${PORT}/tcp" >/dev/null 2>&1 || true
    ufw delete allow "${PORT}/udp" >/dev/null 2>&1 || true
    ok "UFW rules for port $PORT removed."
  elif command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state 2>/dev/null | grep -q "running"; then
    firewall-cmd --permanent --remove-port="${PORT}/tcp" >/dev/null 2>&1 || true
    firewall-cmd --permanent --remove-port="${PORT}/udp" >/dev/null 2>&1 || true
    firewall-cmd --reload >/dev/null 2>&1 || true
    ok "firewalld rules for port $PORT removed."
  fi

  # Remove files
  if [ -d "$INSTALL_DIR" ]; then
    if [ "$keep_data" = "true" ] && [ -d "$INSTALL_DIR/server/data" ]; then
      log "Keeping data directory at $INSTALL_DIR/server/data (--keep-data)."
      cp -r "$INSTALL_DIR/server/data" /tmp/newrdp_data_backup_uninstall
    fi

    rm -rf "$INSTALL_DIR"
    ok "Removed installation directory: $INSTALL_DIR"

    if [ "$keep_data" = "true" ] && [ -d /tmp/newrdp_data_backup_uninstall ]; then
      mkdir -p "$INSTALL_DIR/server/data"
      cp -r /tmp/newrdp_data_backup_uninstall/* "$INSTALL_DIR/server/data/" 2>/dev/null || true
      rm -rf /tmp/newrdp_data_backup_uninstall
      ok "Data preserved at $INSTALL_DIR/server/data"
    fi
  else
    warn "Installation directory $INSTALL_DIR not found — nothing to remove."
  fi

  # Remove log file
  rm -f /var/log/newrdp.log

  # Remove system user (only if not keeping data, since user owns the data dir)
  if [ "$keep_data" = "false" ] && id -u "$SERVICE_USER" >/dev/null 2>&1; then
    if command -v userdel >/dev/null 2>&1; then
      userdel "$SERVICE_USER" 2>/dev/null || true
    elif command -v deluser >/dev/null 2>&1; then
      deluser "$SERVICE_USER" 2>/dev/null || true
    fi
    ok "System user '$SERVICE_USER' removed."
  fi

  echo ""
  echo "============================================================"
  echo "  NewRDP v2 Uninstalled. (حذف با موفقیت انجام شد)"
  if [ "$keep_data" = "true" ]; then
    echo "  User data kept at: ${INSTALL_DIR}/server/data"
  fi
  echo "============================================================"
  echo ""
}

# ── Install ─────────────────────────────────────────────────────────────────
install_newrdp() {
  install_base_tools
  install_nodejs
  check_port_available
  deploy_files
  ensure_admin_user
  setup_service
  configure_firewall
  verify_server

  local server_ip
  server_ip="$(detect_server_ip)"

  echo ""
  echo "============================================================"
  echo "  NewRDP v2 Installed & Ready! (نصب با موفقیت انجام شد)"
  echo "============================================================"
  echo "  Install Dir    : ${INSTALL_DIR}"
  echo "  Ports (TCP/UDP): ${PORT}"
  echo "  Portal URL     : http://${server_ip}:${PORT}"
  echo "  Agent WS URL   : ws://${server_ip}:${PORT}/ws"
  if [ -n "$CREATED_ADMIN_PASS" ]; then
    echo "------------------------------------------------------------"
    echo "  Admin Login Created:"
    echo "    Username   : ${ADMIN_USER}"
    echo "    Password   : ${CREATED_ADMIN_PASS}"
  else
    echo "------------------------------------------------------------"
    echo "  Existing users kept in ${INSTALL_DIR}/server/data/users.json"
    echo "  Reset Admin: NEWRDP_DATA_DIR=${INSTALL_DIR}/server/data \\"
    echo "               node ${INSTALL_DIR}/server/src/manage-users.js passwd admin NEWPASS"
  fi
  echo "------------------------------------------------------------"
  echo "  Manage Users: node ${INSTALL_DIR}/server/src/manage-users.js"
  echo "  Uninstall   : sudo bash ${INSTALL_DIR}/deploy/install.sh --uninstall"
  echo "  Reinstall   : sudo bash <repo>/deploy/install.sh --reinstall"
  echo "============================================================"
  echo ""
}

# ── Entry point ─────────────────────────────────────────────────────────────
case "$MODE" in
  uninstall)
    if [ "$(id -u)" -ne 0 ]; then
      exec sudo NEWRDP_DIR="$INSTALL_DIR" NEWRDP_PORT="$PORT" bash "$0" --uninstall
    fi
    SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
    REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
    uninstall_newrdp "$KEEP_DATA"
    ;;
  reinstall)
    if [ "$(id -u)" -ne 0 ]; then
      exec sudo \
        NEWRDP_DIR="$INSTALL_DIR" \
        NEWRDP_PORT="$PORT" \
        NEWRDP_HOST="$HOST" \
        NEWRDP_ADMIN_USER="$ADMIN_USER" \
        NEWRDP_ADMIN_PASS="$ADMIN_PASS" \
        bash "$0" --reinstall $([ "$KEEP_DATA" = "true" ] && echo "--keep-data")
    fi
    SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
    REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
    log "Starting reinstall: uninstall first, then fresh install..."
    uninstall_newrdp "$KEEP_DATA"
    log "Now running fresh install..."
    install_newrdp
    ;;
  install|*)
    if [ "$(id -u)" -ne 0 ]; then
      if command -v sudo >/dev/null 2>&1; then
        exec sudo \
          NEWRDP_DIR="$INSTALL_DIR" \
          NEWRDP_PORT="$PORT" \
          NEWRDP_HOST="$HOST" \
          NEWRDP_ADMIN_USER="$ADMIN_USER" \
          NEWRDP_ADMIN_PASS="$ADMIN_PASS" \
          bash "$0" "$@"
      else
        fail "Please run this script as root (or install sudo)."
      fi
    fi
    SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
    REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
    if [ ! -f "$REPO_DIR/server/package.json" ] || [ ! -f "$REPO_DIR/shared/nrp_protocol.py" ]; then
      fail "Could not locate NewRDP v2 files in $REPO_DIR."
    fi
    install_newrdp
    ;;
esac
