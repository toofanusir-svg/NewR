const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');
const { AuthManager } = require('./auth');
const { SessionStore } = require('./sessionStore');
const { UdpRendezvous } = require('./udpRendezvous');

const PORT = parseInt(process.env.PORT || '8080', 10);
const UDP_PORT = parseInt(process.env.UDP_PORT || String(PORT), 10);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_BUFFERED_BYTES = parseInt(process.env.MAX_BUFFERED_BYTES || String(4 * 1024 * 1024), 10);
const HEARTBEAT_INTERVAL_MS = 25000;
const GITHUB_REPO = process.env.NEWRDP_REPO || 'toofanusir-svg/NewR';

const ROOT_DIR = path.resolve(__dirname, '..', '..');
const WEB_DIR = path.join(ROOT_DIR, 'web');
const AGENT_DIR = path.join(ROOT_DIR, 'agent');
const CONTROLLER_DIR = path.join(ROOT_DIR, 'controller');
const SHARED_DIR = path.join(ROOT_DIR, 'shared');
const VERSION_FILE = path.join(ROOT_DIR, 'version.json');
const UPDATE_SCRIPT = path.join(ROOT_DIR, 'deploy', 'update.sh');


const app = express();
app.set('trust proxy', true);
app.use(express.json());

const auth = new AuthManager();
const store = new SessionStore();

function getClientIp(req) {
  return (
    (req.headers['x-forwarded-for'] && String(req.headers['x-forwarded-for']).split(',')[0].trim()) ||
    req.socket.remoteAddress ||
    'unknown'
  );
}

function sendJson(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
}

function getBaseUrls(req) {
  const protoHeader = req.headers['x-forwarded-proto'];
  const isHttps = protoHeader ? String(protoHeader).split(',')[0].trim() === 'https' : req.secure;
  const httpProto = isHttps ? 'https' : 'http';
  const wsProto = isHttps ? 'wss' : 'ws';
  const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`;
  return { httpUrl: `${httpProto}://${host}`, wsUrl: `${wsProto}://${host}/ws` };
}

function extractToken(req) {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) return header.slice(7).trim();
  if (req.query && typeof req.query.dl === 'string') return req.query.dl.trim();
  return '';
}

function requireAuth(req, res, next) {
  const token = extractToken(req);
  const user = auth.verifyToken(token);
  if (!user) return res.status(401).json({ ok: false, error: 'Authentication required' });
  req.user = user;
  return next();
}

function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin')
    return res.status(403).json({ ok: false, error: 'Admin access required' });
  return next();
}

function requireManagerOrAdmin(req, res, next) {
  if (!req.user || (req.user.role !== 'admin' && req.user.role !== 'manager'))
    return res.status(403).json({ ok: false, error: 'Insufficient permissions' });
  return next();
}

/**
 * Resolve the agent key to use for a given authenticated request.
 * Agent key is per-manager. Users inherit their manager's key.
 */
function getAgentKeyForRequest(req) {
  return auth.getAgentKeyForUser(req.user.username) || '';
}

function requireAuthOrAgentKey(req, res, next) {
  const token = extractToken(req);
  if (token) {
    const user = auth.verifyToken(token);
    if (user) { req.user = user; return next(); }
  }
  // Agent key check: match any manager's or admin's agent key
  const key = req.query && typeof req.query.key === 'string' ? req.query.key.trim() : '';
  if (key) {
    // find which manager/admin owns this key
    const owner = findOwnerByAgentKey(key);
    if (owner) { req.agentKeyOwner = owner; return next(); }
  }
  return res.status(401).json({ ok: false, error: 'Authentication required' });
}

function findOwnerByAgentKey(key) {
  if (!key) return null;
  for (const user of auth.users.values()) {
    if ((user.role === 'admin' || user.role === 'manager') && user.agentKey === key) {
      return user.username;
    }
  }
  // Backward compat: old single global key (env var or legacy agent.key file)
  const legacyKey = process.env.NEWRDP_AGENT_KEY || '';
  if (legacyKey && key === legacyKey) {
    for (const user of auth.users.values()) {
      if (user.role === 'admin') return user.username;
    }
  }
  return null;
}

// ─── Health ────────────────────────────────────────────────────────────────
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'newrdp-server', protocol: 'nrp2' });
});

// ─── Version ───────────────────────────────────────────────────────────────
app.get('/api/version', (_req, res) => {
  try {
    const v = JSON.parse(fs.readFileSync(VERSION_FILE, 'utf8'));
    res.json({ ok: true, ...v });
  } catch {
    res.json({ ok: true, version: 'unknown' });
  }
});

// ─── Update: check latest release on GitHub ────────────────────────────────
app.get('/api/update/check', requireAuth, requireAdmin, (_req, res) => {
  const url = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
  const opts = {
    headers: {
      'User-Agent': 'NewRDP-Server',
      Accept: 'application/vnd.github+json',
    },
  };
  let body = '';
  const req2 = https.get(url, opts, (r) => {
    r.on('data', (c) => { body += c; });
    r.on('end', () => {
      try {
        const release = JSON.parse(body);
        if (release.message) {
          return res.status(502).json({ ok: false, error: release.message });
        }
        let currentVersion = 'unknown';
        try { currentVersion = JSON.parse(fs.readFileSync(VERSION_FILE, 'utf8')).version; } catch {}

        const latestTag = release.tag_name || '';
        const latestVersion = latestTag.startsWith('v') ? latestTag.slice(1) : latestTag;
        const hasUpdate = latestVersion && latestVersion !== currentVersion;

        return res.json({
          ok: true,
          currentVersion,
          latestVersion,
          latestTag,
          hasUpdate,
          publishedAt: release.published_at,
          changelog: (release.body || '').slice(0, 500),
          htmlUrl: release.html_url,
        });
      } catch (err) {
        return res.status(502).json({ ok: false, error: 'Failed to parse GitHub response' });
      }
    });
  });
  req2.on('error', (err) => res.status(502).json({ ok: false, error: err.message }));
  req2.setTimeout(10000, () => { req2.destroy(); res.status(502).json({ ok: false, error: 'GitHub API timeout' }); });
});

// ─── Update: run update script ─────────────────────────────────────────────
app.post('/api/update/run', requireAuth, requireAdmin, (req, res) => {
  if (!fs.existsSync(UPDATE_SCRIPT)) {
    return res.status(404).json({ ok: false, error: 'update.sh not found' });
  }
  const targetVersion = req.body && req.body.version ? String(req.body.version) : '';
  const args = ['bash', UPDATE_SCRIPT, '--dir', ROOT_DIR, '--repo', GITHUB_REPO];
  if (targetVersion) args.push('--version', targetVersion);

  res.json({ ok: true, message: 'Update started. Server will restart automatically.' });

  // Run update after sending response (non-blocking)
  setTimeout(() => {
    execFile(args[0], args.slice(1), { timeout: 120000 }, (err, stdout, stderr) => {
      if (err) {
        console.error('[update] Failed:', err.message);
        console.error('[update] stderr:', stderr);
      } else {
        console.log('[update] Success:', stdout.slice(-300));
      }
    });
  }, 500);
});

// ─── Login ─────────────────────────────────────────────────────────────────
app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  const result = auth.authenticate(username, password, getClientIp(req));
  if (!result.ok) return res.status(result.code === 'RATE_LIMITED' ? 429 : 401).json(result);
  return res.json(result);
});

// ─── Me ────────────────────────────────────────────────────────────────────
app.get('/api/me', requireAuth, (req, res) => {
  const userRecord = auth.users.get(req.user.username);
  const extra = {};
  if (userRecord && (userRecord.role === 'manager' || userRecord.role === 'admin')) {
    extra.agentKey = userRecord.agentKey;
  }
  if (userRecord && userRecord.role === 'user') {
    extra.fixedAgentId = userRecord.fixedAgentId;
    extra.ownerManager = userRecord.ownerManager;
  }
  if (userRecord && userRecord.role === 'manager') {
    extra.maxUsers = userRecord.maxUsers;
    extra.maxConcurrent = userRecord.maxConcurrent;
    extra.userCount = auth.getUsersOfManager(req.user.username).length;
    extra.onlineCount = store.countOnlineUsersOfManager(req.user.username);
  }
  res.json({ ok: true, user: req.user, ...extra, ...getBaseUrls(req), ...store.getStats() });
});

// ─── Agents list ───────────────────────────────────────────────────────────
app.get('/api/agents', requireAuth, (req, res) => {
  const userRecord = auth.users.get(req.user.username);
  res.json({ ok: true, agents: store.listOnlineAgents(userRecord) });
});

// ─── Admin: list managers ──────────────────────────────────────────────────
app.get('/api/admin/managers', requireAuth, requireAdmin, (_req, res) => {
  res.json({ ok: true, managers: auth.listManagers() });
});

// ─── Admin: create manager ─────────────────────────────────────────────────
app.post('/api/admin/managers', requireAuth, requireAdmin, (req, res) => {
  try {
    const { username, password, maxUsers, maxConcurrent } = req.body || {};
    const result = auth.createManager(req.user.username, username, password, maxUsers, maxConcurrent);
    res.json({ ok: true, manager: result });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// ─── Admin: update manager limits ──────────────────────────────────────────
app.patch('/api/admin/managers/:username', requireAuth, requireAdmin, (req, res) => {
  try {
    const { maxUsers, maxConcurrent } = req.body || {};
    const result = auth.updateManagerLimits(req.user.username, req.params.username, maxUsers, maxConcurrent);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// ─── Admin: delete manager (cascades users) ────────────────────────────────
app.delete('/api/admin/managers/:username', requireAuth, requireAdmin, (req, res) => {
  try {
    const ok = auth.deleteUser(req.user.username, req.params.username);
    res.json({ ok });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// ─── Admin: list all users across all managers ─────────────────────────────
app.get('/api/admin/users', requireAuth, requireAdmin, (req, res) => {
  res.json({ ok: true, users: auth.listUsers(req.user.username) });
});

// ─── Admin: create user for a specific manager ─────────────────────────────
app.post('/api/admin/users', requireAuth, requireAdmin, (req, res) => {
  try {
    const { username, password, manager } = req.body || {};
    const result = auth.createUserForManager(req.user.username, manager, username, password);
    res.json({ ok: true, user: result });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// ─── Admin: online users per manager ───────────────────────────────────────
app.get('/api/admin/online', requireAuth, requireAdmin, (_req, res) => {
  const managers = auth.listManagers();
  const result = managers.map((mgr) => {
    const agents = store.listOnlineAgents({ role: 'manager', username: mgr.username });
    return {
      manager: mgr.username,
      maxConcurrent: mgr.maxConcurrent,
      onlineCount: agents.length,
      users: agents.map((a) => ({
        agentId: a.id,
        hostname: a.hostname,
        os: a.os,
        agentUsername: a.agentUsername,
      })),
    };
  });
  res.json({ ok: true, online: result });
});

// ─── Manager: list own users ───────────────────────────────────────────────
app.get('/api/manager/users', requireAuth, requireManagerOrAdmin, (req, res) => {
  res.json({ ok: true, users: auth.listUsers(req.user.username) });
});

// ─── Manager: create user ──────────────────────────────────────────────────
app.post('/api/manager/users', requireAuth, requireManagerOrAdmin, (req, res) => {
  try {
    const { username, password } = req.body || {};
    const result = auth.createUserForManager(req.user.username, req.user.username, username, password);
    res.json({ ok: true, user: result });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// ─── Manager/Admin: delete user ────────────────────────────────────────────
app.delete('/api/manager/users/:username', requireAuth, requireManagerOrAdmin, (req, res) => {
  try {
    const ok = auth.deleteUser(req.user.username, req.params.username);
    res.json({ ok });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// ─── Change password (self or subordinate) ─────────────────────────────────
app.post('/api/change-password', requireAuth, (req, res) => {
  try {
    const { targetUsername, newPassword } = req.body || {};
    const target = targetUsername || req.user.username;
    auth.changePassword(req.user.username, target, newPassword);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// ─── Rotate agent key ──────────────────────────────────────────────────────
app.post('/api/rotate-agent-key', requireAuth, (req, res) => {
  try {
    const target = req.body?.targetUsername || req.user.username;
    const result = auth.rotateAgentKey(req.user.username, target);
    res.json({ ok: true, agentKey: result.agentKey });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// ─── Manager: online status of their users ────────────────────────────────
app.get('/api/manager/online', requireAuth, requireManagerOrAdmin, (req, res) => {
  const managerUsername = req.user.username;
  const agents = store.listOnlineAgents({ role: 'manager', username: managerUsername });
  const userList = auth.listUsers(managerUsername);
  const result = userList.map((u) => {
    const agent = agents.find((a) => a.agentUsername === u.username);
    return {
      username: u.username,
      fixedAgentId: u.fixedAgentId,
      online: Boolean(agent),
      hostname: agent ? agent.hostname : null,
      os: agent ? agent.os : null,
    };
  });
  res.json({ ok: true, users: result });
});

// ─── Downloads ─────────────────────────────────────────────────────────────
function serveDownload(res, filePath, filename, contentType = 'text/plain; charset=utf-8') {
  if (!fs.existsSync(filePath)) return res.status(404).send(`${filename} not found`);
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Content-Type', contentType);
  return res.sendFile(filePath);
}

app.get('/download/nrp_protocol.py', requireAuthOrAgentKey, (_req, res) =>
  serveDownload(res, path.join(SHARED_DIR, 'nrp_protocol.py'), 'nrp_protocol.py', 'text/x-python; charset=utf-8')
);
app.get('/download/agent.py', requireAuthOrAgentKey, (_req, res) =>
  serveDownload(res, path.join(AGENT_DIR, 'agent.py'), 'agent.py', 'text/x-python; charset=utf-8')
);
app.get('/download/agent-requirements.txt', requireAuthOrAgentKey, (_req, res) =>
  serveDownload(res, path.join(AGENT_DIR, 'requirements.txt'), 'requirements.txt')
);
app.get('/download/controller.py', requireAuth, (_req, res) =>
  serveDownload(res, path.join(CONTROLLER_DIR, 'controller.py'), 'controller.py', 'text/x-python; charset=utf-8')
);
app.get('/download/controller-requirements.txt', requireAuth, (_req, res) =>
  serveDownload(res, path.join(CONTROLLER_DIR, 'requirements.txt'), 'requirements.txt')
);

function buildWindowsLauncher(kind, req) {
  const { httpUrl, wsUrl } = getBaseUrls(req);
  const AGENT_KEY = getAgentKeyForRequest(req);
  const scriptName = kind === 'agent' ? 'agent.py' : 'controller.py';
  const reqEndpoint = kind === 'agent' ? 'agent-requirements.txt' : 'controller-requirements.txt';
  const queryAuth = kind === 'agent' ? `?key=${encodeURIComponent(AGENT_KEY)}` : `?dl=${encodeURIComponent(extractToken(req))}`;
  const argFlag =
    kind === 'agent'
      ? `--server "${wsUrl}" --agent-key "${AGENT_KEY}"`
      : `--server "${httpUrl}"`;
  return [
    '@echo off', 'setlocal',
    `title NewRDP v2 ${kind}`,
    `set "NEWRDP_HTTP=${httpUrl}"`,
    'where python >nul 2>&1 || (echo [ERROR] Python 3.10+ is not installed. & pause & exit /b 1)',
    'if not exist "shared" mkdir shared',
    'echo Downloading latest NewRDP v2 files...',
    `curl -fsSL "%NEWRDP_HTTP%/download/${scriptName}${queryAuth}" -o ${scriptName} || (echo [ERROR] Download failed & pause & exit /b 1)`,
    `curl -fsSL "%NEWRDP_HTTP%/download/nrp_protocol.py${queryAuth}" -o shared\\nrp_protocol.py || (echo [ERROR] Download failed & pause & exit /b 1)`,
    `curl -fsSL "%NEWRDP_HTTP%/download/${reqEndpoint}${queryAuth}" -o requirements.txt || (echo [ERROR] Download failed & pause & exit /b 1)`,
    'if not exist ".venv\\Scripts\\python.exe" (echo Creating venv... & python -m venv .venv || (echo [ERROR] venv failed & pause & exit /b 1))',
    'if not exist ".venv\\.nrp2_deps_ok" (echo Installing deps... & .venv\\Scripts\\python.exe -m pip install --upgrade pip & .venv\\Scripts\\python.exe -m pip install -r requirements.txt || (echo [ERROR] pip failed & pause & exit /b 1) & echo ok > .venv\\.nrp2_deps_ok)',
    `echo Starting ${scriptName}...`,
    `.venv\\Scripts\\python.exe ${scriptName} ${argFlag} %*`,
    'if errorlevel 1 echo [ERROR] Process exited with error.', 'pause', '',
  ].join('\r\n');
}

function buildLinuxLauncher(kind, req) {
  const { httpUrl, wsUrl } = getBaseUrls(req);
  const AGENT_KEY = getAgentKeyForRequest(req);
  const scriptName = kind === 'agent' ? 'agent.py' : 'controller.py';
  const reqEndpoint = kind === 'agent' ? 'agent-requirements.txt' : 'controller-requirements.txt';
  const queryAuth = kind === 'agent' ? `?key=${encodeURIComponent(AGENT_KEY)}` : `?dl=${encodeURIComponent(extractToken(req))}`;
  const argFlag =
    kind === 'agent'
      ? `--server "${wsUrl}" --agent-key "${AGENT_KEY}"`
      : `--server "${httpUrl}"`;
  return [
    '#!/usr/bin/env bash', 'set -euo pipefail',
    `NEWRDP_HTTP="${httpUrl}"`,
    `WORKDIR="\${HOME}/.newrdp-${kind}"`,
    'mkdir -p "$WORKDIR/shared"', 'cd "$WORKDIR"',
    `curl -fsSL "$NEWRDP_HTTP/download/${scriptName}${queryAuth}" -o ${scriptName}`,
    `curl -fsSL "$NEWRDP_HTTP/download/nrp_protocol.py${queryAuth}" -o shared/nrp_protocol.py`,
    `curl -fsSL "$NEWRDP_HTTP/download/${reqEndpoint}${queryAuth}" -o requirements.txt`,
    'if [ ! -d .venv ]; then python3 -m venv .venv; fi',
    'if [ ! -f .venv/.nrp2_deps_ok ]; then .venv/bin/python -m pip install --upgrade pip && .venv/bin/python -m pip install -r requirements.txt && touch .venv/.nrp2_deps_ok; fi',
    `exec .venv/bin/python ${scriptName} ${argFlag} "$@"`, '',
  ].join('\n');
}

app.get('/download/start-agent.bat', requireAuth, (req, res) => {
  res.setHeader('Content-Disposition', 'attachment; filename="start-agent.bat"');
  res.setHeader('Content-Type', 'application/x-msdos-program; charset=utf-8');
  res.send(buildWindowsLauncher('agent', req));
});
app.get('/download/start-agent.sh', requireAuth, (req, res) => {
  res.setHeader('Content-Disposition', 'attachment; filename="start-agent.sh"');
  res.setHeader('Content-Type', 'text/x-shellscript; charset=utf-8');
  res.send(buildLinuxLauncher('agent', req));
});
app.get('/download/start-controller.bat', requireAuth, (req, res) => {
  res.setHeader('Content-Disposition', 'attachment; filename="start-controller.bat"');
  res.setHeader('Content-Type', 'application/x-msdos-program; charset=utf-8');
  res.send(buildWindowsLauncher('controller', req));
});
app.get('/download/start-controller.sh', requireAuth, (req, res) => {
  res.setHeader('Content-Disposition', 'attachment; filename="start-controller.sh"');
  res.setHeader('Content-Type', 'text/x-shellscript; charset=utf-8');
  res.send(buildLinuxLauncher('controller', req));
});

app.use(express.static(WEB_DIR, {
  etag: false, maxAge: 0,
  setHeaders: (res) => { res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate'); },
}));
app.get('*', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.sendFile(path.join(WEB_DIR, 'index.html'));
});

// ─── WebSocket Server ───────────────────────────────────────────────────────
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 20 * 1024 * 1024 });

const udpRendezvous = new UdpRendezvous(UDP_PORT, HOST, (probeToken, endpoint) => {
  store.recordUdpEndpoint(probeToken, endpoint);
});

function routeRelayBinary(ws, data) {
  if (data.length < 2) return;
  const sidLen = data[0];
  if (data.length < 1 + sidLen) return;
  const sessionId = data.subarray(1, 1 + sidLen).toString('utf8');
  const sess = store.sessions.get(sessionId);
  if (!sess || sess.status !== 'active') return;

  let targetWs = null;
  if (ws.role === 'agent' && ws.peerId === sess.agentId) {
    const ctrl = store.controllers.get(sess.controllerId);
    targetWs = ctrl ? ctrl.ws : null;
  } else if (ws.role === 'controller' && ws.peerId === sess.controllerId) {
    const agent = store.agents.get(sess.agentId);
    targetWs = agent ? agent.ws : null;
  }

  if (targetWs && targetWs.readyState === WebSocket.OPEN && targetWs.bufferedAmount <= MAX_BUFFERED_BYTES) {
    targetWs.send(data, { binary: true });
  }
}

wss.on('connection', (ws, req) => {
  const remoteIp = getClientIp(req);
  ws.isAlive = true;
  ws.role = null;
  ws.peerId = null;

  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (data, isBinary) => {
    if (isBinary) { routeRelayBinary(ws, Buffer.from(data)); return; }

    let msg;
    try { msg = JSON.parse(data.toString('utf8')); } catch {
      sendJson(ws, { type: 'error', code: 'BAD_JSON', message: 'Invalid JSON payload' });
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === 'ping') { sendJson(ws, { type: 'pong', ts: msg.ts || Date.now() }); return; }

    // ── Agent Registration ──────────────────────────────────────────────────
    if (msg.type === 'agent_register') {
      if (ws.role) return;

      // Validate agent key: must match the manager's key (or admin's)
      const agentKeyOwner = findOwnerByAgentKey(msg.agentKey);
      if (!agentKeyOwner) {
        sendJson(ws, { type: 'error', code: 'UNAUTHORIZED_AGENT', message: 'Invalid agent registration key' });
        ws.close(4001, 'Unauthorized');
        return;
      }

      // If this registration carries a username claim for a user account, verify it
      let fixedId = null;
      let agentUsername = null;
      let ownerManager = null;

      if (msg.agentUsername) {
        const userRecord = auth.users.get(msg.agentUsername);
        if (userRecord && userRecord.role === 'user' && auth.getAgentKeyForUser(msg.agentUsername) === msg.agentKey) {
          agentUsername = msg.agentUsername;
          ownerManager = userRecord.ownerManager;
          // Check concurrent limit for this manager
          const managerRecord = ownerManager ? auth.users.get(ownerManager) : null;
          if (managerRecord) {
            const currentOnline = store.countOnlineUsersOfManager(ownerManager);
            const existingAgent = userRecord.fixedAgentId ? store.agents.get(userRecord.fixedAgentId) : null;
            const alreadyOnline = existingAgent && !existingAgent.disconnectedAt;
            if (!alreadyOnline && currentOnline >= managerRecord.maxConcurrent) {
              sendJson(ws, { type: 'error', code: 'CONCURRENT_LIMIT', message: `Max ${managerRecord.maxConcurrent} concurrent users allowed` });
              ws.close(4002, 'Concurrent limit reached');
              return;
            }
          }
          // Assign or retrieve fixed ID
          fixedId = auth.getOrAssignFixedAgentId(agentUsername, () => store.generateUniqueAgentId());
        }
      } else {
        // Manager/admin agent: ownerManager = agentKeyOwner if manager, null if admin
        const ownerRecord = auth.users.get(agentKeyOwner);
        ownerManager = ownerRecord && ownerRecord.role === 'manager' ? agentKeyOwner : null;
      }

      const agent = store.registerAgent(ws, { ...msg, ownerManager, agentUsername }, fixedId);
      ws.role = 'agent';
      ws.peerId = agent.id;

      sendJson(ws, {
        type: 'agent_registered',
        id: agent.id,
        resumeSecret: agent.resumeSecret,
        probeToken: agent.probeToken,
        udpPort: udpRendezvous.actualPort || UDP_PORT,
        hasPin: Boolean(agent.pin),
      });
      console.log(`[agent] registered ID=${agent.id} host=${agent.hostname} os=${agent.os} user=${agentUsername || '-'} ip=${remoteIp}`);
      return;
    }

    // ── Controller Auth ─────────────────────────────────────────────────────
    if (msg.type === 'controller_auth') {
      if (ws.role) return;
      const user = auth.verifyToken(msg.token);
      if (!user) {
        sendJson(ws, { type: 'error', code: 'UNAUTHORIZED', message: 'Valid login token required' });
        ws.close(4001, 'Unauthorized');
        return;
      }
      const userRecord = auth.users.get(user.username);
      const enrichedUser = {
        ...user,
        ownerManager: userRecord ? userRecord.ownerManager : null,
      };
      const ctrl = store.registerController(ws, enrichedUser, msg);
      ws.role = 'controller';
      ws.peerId = ctrl.id;

      sendJson(ws, {
        type: 'controller_ready',
        controllerId: ctrl.id,
        username: ctrl.username,
        role: ctrl.role,
        probeToken: ctrl.probeToken,
        udpPort: udpRendezvous.actualPort || UDP_PORT,
        agents: store.listOnlineAgents(userRecord),
      });
      console.log(`[controller] authenticated user=${ctrl.username} role=${ctrl.role} id=${ctrl.id} ip=${remoteIp}`);
      return;
    }

    // Require identified role for all further messages
    if (!ws.role || !ws.peerId) {
      sendJson(ws, { type: 'error', code: 'UNAUTHENTICATED', message: 'Register or authenticate first' });
      return;
    }

    // ── Agent Signaling ─────────────────────────────────────────────────────
    if (ws.role === 'agent') {
      const agent = store.agents.get(ws.peerId);
      if (!agent) return;

      if (msg.type === 'update_endpoints' && Array.isArray(msg.localEndpoints)) {
        agent.localEndpoints = msg.localEndpoints;
        return;
      }

      if (msg.type === 'agent_update_pin') {
        agent.pin = typeof msg.pin === 'string' && msg.pin.length > 0 ? msg.pin : null;
        sendJson(ws, { type: 'pin_updated', hasPin: Boolean(agent.pin) });
        return;
      }

      if (msg.type === 'session_accept') {
        const sess = store.acceptSession(msg.sessionId, {
          agentPubKey: msg.pubKey,
          permissions: msg.permissions,
          agentLocalEndpoints: msg.localEndpoints || agent.localEndpoints,
        });
        if (!sess) return;
        const ctrl = store.controllers.get(sess.controllerId);
        if (!ctrl) { store.closeSession(sess.sessionId); return; }

        sendJson(ctrl.ws, {
          type: 'p2p_start', sessionId: sess.sessionId, role: 'controller',
          peerPubKey: sess.agentPubKey,
          peerPublicEndpoint: agent.publicEndpoint,
          peerLocalEndpoints: sess.agentLocalEndpoints,
          permissions: sess.permissions,
          agentInfo: { id: agent.id, hostname: agent.hostname, os: agent.os, screen: agent.screen },
        });
        sendJson(agent.ws, {
          type: 'p2p_start', sessionId: sess.sessionId, role: 'agent',
          peerPubKey: sess.controllerPubKey,
          peerPublicEndpoint: ctrl.publicEndpoint,
          peerLocalEndpoints: sess.controllerLocalEndpoints,
          permissions: sess.permissions,
          supporter: ctrl.username,
        });
        console.log(`[session] active sid=${sess.sessionId} supporter=${ctrl.username} -> agent=${agent.id}`);
        return;
      }

      if (msg.type === 'session_reject') {
        const sess = store.closeSession(msg.sessionId);
        if (!sess) return;
        const ctrl = store.controllers.get(sess.controllerId);
        if (ctrl) sendJson(ctrl.ws, { type: 'session_rejected', sessionId: sess.sessionId, reason: msg.reason || 'User declined' });
        return;
      }

      if (msg.type === 'session_close') {
        const sess = store.closeSession(msg.sessionId);
        if (!sess) return;
        const ctrl = store.controllers.get(sess.controllerId);
        if (ctrl) sendJson(ctrl.ws, { type: 'session_closed', sessionId: sess.sessionId, reason: msg.reason || 'Closed by agent' });
        return;
      }

      if (msg.type === 'relay_fallback') {
        const sess = store.sessions.get(msg.sessionId);
        if (!sess) return;
        const ctrl = store.controllers.get(sess.controllerId);
        if (ctrl) sendJson(ctrl.ws, { type: 'relay_fallback', sessionId: sess.sessionId });
        return;
      }
    }

    // ── Controller Signaling ────────────────────────────────────────────────
    if (ws.role === 'controller') {
      const ctrl = store.controllers.get(ws.peerId);
      if (!ctrl) return;

      if (msg.type === 'list_agents') {
        const userRecord = auth.users.get(ctrl.username);
        sendJson(ws, { type: 'agents_list', agents: store.listOnlineAgents(userRecord) });
        return;
      }

      if (msg.type === 'update_endpoints' && Array.isArray(msg.localEndpoints)) {
        ctrl.localEndpoints = msg.localEndpoints;
        return;
      }

      if (msg.type === 'session_request') {
        const targetId = store.normalizeId(msg.targetId);
        if (!/^\d{9}$/.test(targetId)) {
          sendJson(ws, { type: 'error', code: 'INVALID_ID', message: 'Session ID must be 9 digits' });
          return;
        }

        const rate = store.checkPinRateLimit(remoteIp, targetId);
        if (!rate.allowed) {
          sendJson(ws, { type: 'error', code: 'RATE_LIMITED', message: `Too many failed attempts. Retry in ${rate.retryAfterSec}s` });
          return;
        }

        const agent = store.getAgent(targetId);
        if (!agent) {
          sendJson(ws, { type: 'error', code: 'NOT_FOUND', message: 'Agent is offline or ID does not exist' });
          return;
        }

        // Verify controller can reach this agent (scope check)
        const ctrlUserRecord = auth.users.get(ctrl.username);
        if (ctrlUserRecord) {
          const agentVisible = store.listOnlineAgents(ctrlUserRecord).some((a) => a.id === targetId);
          if (!agentVisible) {
            sendJson(ws, { type: 'error', code: 'NOT_FOUND', message: 'Agent is offline or ID does not exist' });
            return;
          }
        }

        let pinMatched = false;
        const providedPin = typeof msg.pin === 'string' ? msg.pin.trim() : '';
        if (providedPin) {
          if (agent.pin && providedPin === agent.pin) {
            pinMatched = true;
            store.clearPinFailures(remoteIp, targetId);
          } else if (agent.pin) {
            store.recordPinFailure(remoteIp, targetId);
            sendJson(ws, { type: 'error', code: 'INVALID_PIN', message: 'Incorrect unattended PIN' });
            return;
          }
        }

        const sess = store.createPendingSession({
          agentId: agent.id, controllerId: ctrl.id,
          controllerPubKey: msg.pubKey,
          controllerLocalEndpoints: msg.localEndpoints || ctrl.localEndpoints,
        });

        sendJson(ws, { type: 'session_pending', sessionId: sess.sessionId, targetId: agent.id });
        sendJson(agent.ws, {
          type: 'session_invite', sessionId: sess.sessionId,
          supporterName: ctrl.username, supporterIp: remoteIp,
          pinMatched, pubKey: msg.pubKey,
          localEndpoints: sess.controllerLocalEndpoints,
          publicEndpoint: ctrl.publicEndpoint,
        });
        return;
      }

      if (msg.type === 'session_close') {
        const sess = store.closeSession(msg.sessionId);
        if (!sess) return;
        const agent = store.agents.get(sess.agentId);
        if (agent && agent.ws) sendJson(agent.ws, { type: 'session_closed', sessionId: sess.sessionId, reason: 'Closed by supporter' });
        return;
      }

      if (msg.type === 'relay_fallback') {
        const sess = store.sessions.get(msg.sessionId);
        if (!sess) return;
        const agent = store.agents.get(sess.agentId);
        if (agent && agent.ws) sendJson(agent.ws, { type: 'relay_fallback', sessionId: sess.sessionId });
      }
    }
  });

  ws.on('close', () => {
    if (ws.role === 'agent' && ws.peerId) {
      const activeIds = store.detachAgent(ws.peerId, (expiredId) => {
        console.log(`[agent] session expired ID=${expiredId}`);
      });
      for (const sid of activeIds) {
        const sess = store.closeSession(sid);
        if (sess) {
          const ctrl = store.controllers.get(sess.controllerId);
          if (ctrl) sendJson(ctrl.ws, { type: 'session_closed', sessionId: sid, reason: 'Agent disconnected' });
        }
      }
      console.log(`[agent] disconnected ID=${ws.peerId}`);
    } else if (ws.role === 'controller' && ws.peerId) {
      const ctrl = store.removeController(ws.peerId);
      if (ctrl && ctrl.activeSessionId) {
        const sess = store.closeSession(ctrl.activeSessionId);
        if (sess) {
          const agent = store.agents.get(sess.agentId);
          if (agent && agent.ws) sendJson(agent.ws, { type: 'session_closed', sessionId: sess.sessionId, reason: 'Supporter disconnected' });
        }
      }
      console.log(`[controller] disconnected id=${ws.peerId}`);
    }
  });

  ws.on('error', (err) => { console.error('[ws] socket error:', err.message); });
});

const heartbeatTimer = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, HEARTBEAT_INTERVAL_MS);

wss.on('close', () => { clearInterval(heartbeatTimer); udpRendezvous.close(); });

async function start() {
  const actualUdpPort = await udpRendezvous.start();
  await new Promise((resolve) => { server.listen(PORT, HOST, resolve); });
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : PORT;
  console.log(`NewRDP signaling server listening on http://${HOST}:${actualPort} (UDP rendezvous port ${actualUdpPort})`);
}

start().catch((err) => { console.error('Failed to start server:', err); process.exit(1); });
