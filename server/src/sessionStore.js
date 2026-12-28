const crypto = require('crypto');

/**
 * SessionStore — agents, controllers, sessions, PIN rate limiting.
 *
 * Key addition: agents registered by a 'user' role account get a *fixed* 9-digit ID
 * (stored in auth.js users.json). The store accepts an optional `fixedId` during
 * registerAgent() and respects it over randomly allocated IDs.
 */
class SessionStore {
  constructor() {
    this.agents = new Map();      // agentId -> AgentSession
    this.controllers = new Map(); // controllerId -> ControllerSession
    this.probeTokens = new Map(); // probeToken -> { kind, id }
    this.sessions = new Map();    // sessionId -> SessionRecord
    this.failedPinAttempts = new Map();
  }

  normalizeId(rawId) {
    if (typeof rawId !== 'string' && typeof rawId !== 'number') return '';
    return String(rawId).replace(/[\s-]+/g, '').trim();
  }

  generateUniqueAgentId() {
    for (let i = 0; i < 100; i += 1) {
      const id = String(crypto.randomInt(100000000, 1000000000));
      if (!this.agents.has(id)) return id;
    }
    throw new Error('Unable to allocate unique 9-digit agent ID');
  }

  /**
   * Register an agent.
   * @param {object} payload  ws message payload
   * @param {string|null} fixedId  pre-assigned fixed ID for user accounts (from auth)
   */
  registerAgent(ws, payload = {}, fixedId = null) {
    const requestedId = this.normalizeId(payload.resumeId || '');
    const resumeSecret = typeof payload.resumeSecret === 'string' ? payload.resumeSecret : '';

    let id = null;
    let secret = crypto.randomBytes(24).toString('hex');

    // Priority 1: fixedId assigned to this user account
    if (fixedId) {
      if (this.agents.has(fixedId)) {
        const existing = this.agents.get(fixedId);
        if (existing.disconnectedAt) {
          // Resume the fixed slot
          id = fixedId;
          secret = existing.resumeSecret;
          clearTimeout(existing.cleanupTimer);
          if (existing.probeToken) this.probeTokens.delete(existing.probeToken);
        } else {
          // Already online with fixed ID — allow takeover (reconnect)
          id = fixedId;
          secret = existing.resumeSecret;
          if (existing.probeToken) this.probeTokens.delete(existing.probeToken);
        }
      } else {
        id = fixedId;
      }
    }

    // Priority 2: resume by resumeId + resumeSecret (for manager/admin accounts)
    if (!id && requestedId && resumeSecret && this.agents.has(requestedId)) {
      const existing = this.agents.get(requestedId);
      if (existing.resumeSecret === resumeSecret && existing.disconnectedAt) {
        id = requestedId;
        secret = existing.resumeSecret;
        clearTimeout(existing.cleanupTimer);
        if (existing.probeToken) this.probeTokens.delete(existing.probeToken);
      }
    }

    // Priority 3: allocate new random ID
    if (!id) {
      id = this.generateUniqueAgentId();
    }

    const probeToken = crypto.randomBytes(16).toString('hex');
    const session = {
      id,
      resumeSecret: secret,
      probeToken,
      ws,
      pin: typeof payload.pin === 'string' && payload.pin.length > 0 ? payload.pin : null,
      hostname: String(payload.hostname || 'Unknown Host').slice(0, 128),
      os: String(payload.os || 'Unknown OS').slice(0, 64),
      screen: payload.screen || { width: 1920, height: 1080, monitors: [] },
      version: String(payload.version || '2.0.0').slice(0, 32),
      ownerManager: payload.ownerManager || null,  // which manager this agent belongs to
      agentUsername: payload.agentUsername || null,
      publicEndpoint: null,
      localEndpoints: Array.isArray(payload.localEndpoints) ? payload.localEndpoints : [],
      activeSessions: new Set(),
      createdAt: Date.now(),
      disconnectedAt: null,
      cleanupTimer: null,
    };

    this.agents.set(id, session);
    this.probeTokens.set(probeToken, { kind: 'agent', id });
    return session;
  }

  registerController(ws, user, payload = {}) {
    const id = crypto.randomUUID();
    const probeToken = crypto.randomBytes(16).toString('hex');
    const controller = {
      id,
      username: user.username,
      role: user.role,
      ownerManager: user.ownerManager || null,
      probeToken,
      ws,
      publicEndpoint: null,
      localEndpoints: Array.isArray(payload.localEndpoints) ? payload.localEndpoints : [],
      activeSessionId: null,
      connectedAt: Date.now(),
    };
    this.controllers.set(id, controller);
    this.probeTokens.set(probeToken, { kind: 'controller', id });
    return controller;
  }

  recordUdpEndpoint(probeToken, endpoint) {
    const ref = this.probeTokens.get(probeToken);
    if (!ref) return null;
    if (ref.kind === 'agent') {
      const agent = this.agents.get(ref.id);
      if (agent) agent.publicEndpoint = endpoint;
      return agent;
    }
    const ctrl = this.controllers.get(ref.id);
    if (ctrl) ctrl.publicEndpoint = endpoint;
    return ctrl;
  }

  getAgent(rawId) {
    const id = this.normalizeId(rawId);
    const agent = this.agents.get(id);
    if (!agent || !agent.ws || agent.disconnectedAt) return null;
    return agent;
  }

  /**
   * List online agents visible to the given controller.
   * - admin & managers with no ownerManager: see agents belonging to their ownerManager scope
   * - manager: see only their own agents
   * - user: see only their own agent
   */
  listOnlineAgents(controllerInfo = null) {
    const list = [];
    for (const agent of this.agents.values()) {
      if (!agent.ws || agent.disconnectedAt) continue;

      let visible = true;
      if (controllerInfo) {
        const { role, username, ownerManager } = controllerInfo;
        if (role === 'admin') {
          visible = true;
        } else if (role === 'manager') {
          visible = agent.ownerManager === username;
        } else if (role === 'user') {
          visible = agent.agentUsername === username;
        }
      }

      if (!visible) continue;
      list.push({
        id: agent.id,
        hostname: agent.hostname,
        os: agent.os,
        hasPin: Boolean(agent.pin),
        screen: agent.screen,
        hasP2pEndpoint: Boolean(agent.publicEndpoint),
        ownerManager: agent.ownerManager,
        agentUsername: agent.agentUsername,
      });
    }
    return list;
  }

  /**
   * Count how many user-agents of a given manager are currently online.
   */
  countOnlineUsersOfManager(managerUsername) {
    let count = 0;
    for (const agent of this.agents.values()) {
      if (agent.ownerManager === managerUsername && agent.ws && !agent.disconnectedAt) count++;
    }
    return count;
  }

  detachAgent(id, onExpire) {
    const agent = this.agents.get(id);
    if (!agent) return [];
    agent.ws = null;
    agent.disconnectedAt = Date.now();
    if (agent.probeToken) { this.probeTokens.delete(agent.probeToken); agent.probeToken = null; }

    const activeIds = Array.from(agent.activeSessions);

    // For fixed-ID agents (user accounts) keep the slot alive indefinitely (no cleanup timer)
    if (!agent.agentUsername) {
      agent.cleanupTimer = setTimeout(() => {
        const current = this.agents.get(id);
        if (current && current.disconnectedAt) {
          this.agents.delete(id);
          if (onExpire) onExpire(id);
        }
      }, 20000);
    }

    return activeIds;
  }

  removeController(controllerId) {
    const ctrl = this.controllers.get(controllerId);
    if (!ctrl) return null;
    if (ctrl.probeToken) this.probeTokens.delete(ctrl.probeToken);
    this.controllers.delete(controllerId);
    return ctrl;
  }

  createPendingSession({ agentId, controllerId, controllerPubKey, controllerLocalEndpoints }) {
    const sessionId = crypto.randomBytes(12).toString('hex');
    const record = {
      sessionId,
      agentId,
      controllerId,
      controllerPubKey,
      controllerLocalEndpoints: controllerLocalEndpoints || [],
      agentPubKey: null,
      agentLocalEndpoints: [],
      permissions: { input: true, clipboard: true, files: true },
      status: 'pending',
      createdAt: Date.now(),
    };
    this.sessions.set(sessionId, record);
    return record;
  }

  acceptSession(sessionId, { agentPubKey, permissions, agentLocalEndpoints }) {
    const sess = this.sessions.get(sessionId);
    if (!sess || sess.status !== 'pending') return null;
    sess.status = 'active';
    sess.agentPubKey = agentPubKey;
    sess.agentLocalEndpoints = agentLocalEndpoints || [];
    if (permissions) {
      sess.permissions = {
        input: Boolean(permissions.input),
        clipboard: Boolean(permissions.clipboard),
        files: Boolean(permissions.files),
      };
    }
    const agent = this.agents.get(sess.agentId);
    if (agent) agent.activeSessions.add(sessionId);
    const ctrl = this.controllers.get(sess.controllerId);
    if (ctrl) ctrl.activeSessionId = sessionId;
    return sess;
  }

  closeSession(sessionId) {
    const sess = this.sessions.get(sessionId);
    if (!sess) return null;
    this.sessions.delete(sessionId);
    const agent = this.agents.get(sess.agentId);
    if (agent) agent.activeSessions.delete(sessionId);
    const ctrl = this.controllers.get(sess.controllerId);
    if (ctrl && ctrl.activeSessionId === sessionId) ctrl.activeSessionId = null;
    return sess;
  }

  checkPinRateLimit(ip, targetId) {
    const key = `${ip}:${targetId}`;
    const entry = this.failedPinAttempts.get(key);
    if (!entry) return { allowed: true };
    if (entry.blockedUntil && Date.now() < entry.blockedUntil) {
      return { allowed: false, retryAfterSec: Math.ceil((entry.blockedUntil - Date.now()) / 1000) };
    }
    return { allowed: true };
  }

  recordPinFailure(ip, targetId) {
    const key = `${ip}:${targetId}`;
    const entry = this.failedPinAttempts.get(key) || { count: 0, blockedUntil: 0 };
    entry.count += 1;
    if (entry.count >= 5) { entry.blockedUntil = Date.now() + 60000; entry.count = 0; }
    this.failedPinAttempts.set(key, entry);
  }

  clearPinFailures(ip, targetId) {
    this.failedPinAttempts.delete(`${ip}:${targetId}`);
  }

  getStats() {
    let onlineAgents = 0;
    for (const agent of this.agents.values()) {
      if (agent.ws && !agent.disconnectedAt) onlineAgents += 1;
    }
    return {
      onlineAgents,
      onlineControllers: this.controllers.size,
      activeSessions: Array.from(this.sessions.values()).filter((s) => s.status === 'active').length,
      uptimeSeconds: Math.floor(process.uptime()),
    };
  }
}

module.exports = { SessionStore };
