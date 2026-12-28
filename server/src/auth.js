const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DEFAULT_DATA_DIR = process.env.NEWRDP_DATA_DIR || path.resolve(__dirname, '..', 'data');
const USERS_FILE = path.join(DEFAULT_DATA_DIR, 'users.json');
const SECRET_FILE = path.join(DEFAULT_DATA_DIR, 'server.secret');

function ensureDataDir() {
  fs.mkdirSync(DEFAULT_DATA_DIR, { recursive: true });
}

function getOrCreateSigningSecret() {
  if (process.env.NEWRDP_TOKEN_SECRET) return process.env.NEWRDP_TOKEN_SECRET;
  ensureDataDir();
  if (fs.existsSync(SECRET_FILE)) return fs.readFileSync(SECRET_FILE, 'utf8').trim();
  const secret = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(SECRET_FILE, secret, { mode: 0o600 });
  return secret;
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, expectedHex] = stored.split(':');
  const actualBuf = crypto.scryptSync(password, salt, 64);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

/**
 * User record shape:
 * {
 *   username: string,
 *   passwordHash: string,
 *   role: 'admin' | 'manager' | 'user',
 *   ownerManager: string | null,   // null for admin & managers created by admin
 *   agentKey: string,              // per-manager encryption key (managers & admin each have own)
 *   maxUsers: number,              // manager: max total users allowed
 *   maxConcurrent: number,         // manager: max simultaneous online users
 *   fixedAgentId: string | null,   // user: fixed 9-digit agent ID assigned on first connect
 *   createdAt: string,
 * }
 */

class AuthManager {
  constructor() {
    this.signingSecret = getOrCreateSigningSecret();
    this.users = new Map();
    this.loginFailures = new Map(); // ip -> { count, blockedUntil }
    this.loadUsers();
  }

  loadUsers() {
    ensureDataDir();
    if (fs.existsSync(USERS_FILE)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
        for (const user of parsed.users || []) {
          this.users.set(user.username, user);
        }
      } catch (err) {
        console.error('[auth] Failed to parse users.json:', err.message);
      }
    }

    // Bootstrap admin if no users exist
    if (this.users.size === 0) {
      const adminUser = process.env.NEWRDP_ADMIN_USER || 'admin';
      const adminPass = process.env.NEWRDP_ADMIN_PASS || crypto.randomBytes(6).toString('hex');
      this._createUserRecord(adminUser, adminPass, 'admin', null);
      console.log('============================================================');
      console.log(` [NewRDP] Created initial admin account:`);
      console.log(`   Username : ${adminUser}`);
      console.log(`   Password : ${adminPass}`);
      console.log('============================================================');
    }
  }

  saveUsers() {
    ensureDataDir();
    const payload = { users: Array.from(this.users.values()) };
    fs.writeFileSync(USERS_FILE, JSON.stringify(payload, null, 2), { mode: 0o600 });
  }

  _createUserRecord(username, password, role, ownerManager) {
    const clean = String(username || '').trim();
    if (!/^[a-zA-Z0-9._-]{3,32}$/.test(clean)) {
      throw new Error('Username must be 3-32 chars (letters, digits, . _ -)');
    }
    if (!password || String(password).length < 6) {
      throw new Error('Password must be at least 6 characters');
    }
    if (this.users.has(clean)) {
      throw new Error(`User "${clean}" already exists`);
    }
    const record = {
      username: clean,
      passwordHash: hashPassword(String(password)),
      role,
      ownerManager: ownerManager || null,
      agentKey: crypto.randomBytes(24).toString('hex'),
      maxUsers: role === 'manager' ? 10 : 0,
      maxConcurrent: role === 'manager' ? 3 : 0,
      fixedAgentId: null,
      createdAt: new Date().toISOString(),
    };
    this.users.set(clean, record);
    this.saveUsers();
    return { username: clean, role };
  }

  // ----- Admin operations -----

  createManager(adminUser, username, password, maxUsers = 10, maxConcurrent = 3) {
    const admin = this.users.get(adminUser);
    if (!admin || admin.role !== 'admin') throw new Error('Access denied');
    const record = this._createUserRecord(username, password, 'manager', null);
    const user = this.users.get(username);
    user.maxUsers = parseInt(maxUsers, 10) || 10;
    user.maxConcurrent = parseInt(maxConcurrent, 10) || 3;
    this.saveUsers();
    return record;
  }

  createUserForManager(callerUsername, targetManagerUsername, username, password) {
    const caller = this.users.get(callerUsername);
    if (!caller) throw new Error('Access denied');

    // admin can create for any manager; manager can only create for themselves
    let managerUsername;
    if (caller.role === 'admin') {
      managerUsername = targetManagerUsername || callerUsername;
    } else if (caller.role === 'manager') {
      managerUsername = callerUsername;
    } else {
      throw new Error('Access denied');
    }

    const manager = this.users.get(managerUsername);
    if (!manager || manager.role !== 'manager') throw new Error('Manager not found');

    // Check total user limit
    const existing = this.getUsersOfManager(managerUsername);
    if (existing.length >= manager.maxUsers) {
      throw new Error(`Manager "${managerUsername}" has reached the max user limit (${manager.maxUsers}) `);
    }

    return this._createUserRecord(username, password, 'user', managerUsername);
  }

  updateManagerLimits(adminUser, managerUsername, maxUsers, maxConcurrent) {
    const admin = this.users.get(adminUser);
    if (!admin || admin.role !== 'admin') throw new Error('Access denied');
    const manager = this.users.get(managerUsername);
    if (!manager || manager.role !== 'manager') throw new Error('Manager not found');
    if (maxUsers !== undefined) manager.maxUsers = parseInt(maxUsers, 10);
    if (maxConcurrent !== undefined) manager.maxConcurrent = parseInt(maxConcurrent, 10);
    this.saveUsers();
    return { username: managerUsername, maxUsers: manager.maxUsers, maxConcurrent: manager.maxConcurrent };
  }

  deleteUser(callerUsername, targetUsername) {
    const caller = this.users.get(callerUsername);
    if (!caller) throw new Error('Access denied');
    const target = this.users.get(targetUsername);
    if (!target) return false;

    // admin can delete anyone except themselves
    if (caller.role === 'admin') {
      if (targetUsername === callerUsername) throw new Error('Cannot delete your own account');
      // If deleting a manager, cascade delete their users
      if (target.role === 'manager') {
        for (const [uname, u] of this.users) {
          if (u.ownerManager === targetUsername) this.users.delete(uname);
        }
      }
      this.users.delete(targetUsername);
      this.saveUsers();
      return true;
    }

    // manager can delete only their own users
    if (caller.role === 'manager') {
      if (target.ownerManager !== callerUsername) throw new Error('Access denied');
      this.users.delete(targetUsername);
      this.saveUsers();
      return true;
    }

    throw new Error('Access denied');
  }

  changePassword(callerUsername, targetUsername, newPassword) {
    const caller = this.users.get(callerUsername);
    if (!caller) throw new Error('Access denied');
    const target = this.users.get(targetUsername);
    if (!target) throw new Error('User not found');

    const isSelf = callerUsername === targetUsername;
    const isAdmin = caller.role === 'admin';
    const isManagerOfUser = caller.role === 'manager' && target.ownerManager === callerUsername;

    if (!isSelf && !isAdmin && !isManagerOfUser) throw new Error('Access denied');
    if (!newPassword || String(newPassword).length < 6) throw new Error('Password must be at least 6 characters');

    target.passwordHash = hashPassword(String(newPassword));
    this.saveUsers();
    return true;
  }

  rotateAgentKey(callerUsername, targetUsername) {
    const caller = this.users.get(callerUsername);
    if (!caller) throw new Error('Access denied');
    const target = this.users.get(targetUsername);
    if (!target) throw new Error('User not found');

    // Only the manager themselves or admin can rotate the key
    const isSelf = callerUsername === targetUsername;
    const isAdmin = caller.role === 'admin';
    if (!isSelf && !isAdmin) throw new Error('Access denied');
    if (target.role !== 'manager' && target.role !== 'admin') throw new Error('Only managers have an agent key');

    target.agentKey = crypto.randomBytes(24).toString('hex');
    this.saveUsers();
    return { agentKey: target.agentKey };
  }

  getAgentKeyForUser(username) {
    const user = this.users.get(username);
    if (!user) return null;
    if (user.role === 'admin' || user.role === 'manager') return user.agentKey;
    // user → return their manager's key
    if (user.ownerManager) {
      const mgr = this.users.get(user.ownerManager);
      return mgr ? mgr.agentKey : null;
    }
    return null;
  }

  getManagerOf(username) {
    const user = this.users.get(username);
    if (!user) return null;
    if (user.role === 'manager') return user.username;
    if (user.role === 'admin') return null;
    return user.ownerManager || null;
  }

  /**
   * Assign or retrieve fixed 9-digit agent ID for a user.
   * Returns the fixed ID, allocating a new one if not yet set.
   */
  getOrAssignFixedAgentId(username, allocateFn) {
    const user = this.users.get(username);
    if (!user || user.role !== 'user') return null;
    if (user.fixedAgentId) return user.fixedAgentId;
    const newId = allocateFn();
    user.fixedAgentId = newId;
    this.saveUsers();
    return newId;
  }

  getFixedAgentId(username) {
    const user = this.users.get(username);
    return user ? user.fixedAgentId : null;
  }

  getUsersOfManager(managerUsername) {
    const result = [];
    for (const user of this.users.values()) {
      if (user.ownerManager === managerUsername) result.push(user);
    }
    return result;
  }

  listManagers() {
    const result = [];
    for (const user of this.users.values()) {
      if (user.role === 'manager') {
        result.push({
          username: user.username,
          role: user.role,
          maxUsers: user.maxUsers,
          maxConcurrent: user.maxConcurrent,
          userCount: this.getUsersOfManager(user.username).length,
          createdAt: user.createdAt,
        });
      }
    }
    return result;
  }

  listUsers(callerUsername) {
    const caller = this.users.get(callerUsername);
    if (!caller) return [];

    if (caller.role === 'admin') {
      return Array.from(this.users.values())
        .filter((u) => u.role !== 'admin')
        .map((u) => ({
          username: u.username,
          role: u.role,
          ownerManager: u.ownerManager,
          maxUsers: u.maxUsers,
          maxConcurrent: u.maxConcurrent,
          fixedAgentId: u.fixedAgentId,
          createdAt: u.createdAt,
        }));
    }

    if (caller.role === 'manager') {
      return this.getUsersOfManager(callerUsername).map((u) => ({
        username: u.username,
        role: u.role,
        fixedAgentId: u.fixedAgentId,
        createdAt: u.createdAt,
      }));
    }

    return [];
  }

  // ----- Auth -----

  checkRateLimit(ip) {
    const entry = this.loginFailures.get(ip);
    if (!entry) return { allowed: true };
    if (entry.blockedUntil && Date.now() < entry.blockedUntil) {
      return { allowed: false, retryAfterSec: Math.ceil((entry.blockedUntil - Date.now()) / 1000) };
    }
    return { allowed: true };
  }

  authenticate(username, password, ip = 'unknown') {
    const rate = this.checkRateLimit(ip);
    if (!rate.allowed) {
      return { ok: false, code: 'RATE_LIMITED', message: `Too many attempts. ${rate.retryAfterSec}s Please wait.` };
    }

    const user = this.users.get(String(username || '').trim());
    if (!user || !verifyPassword(String(password || ''), user.passwordHash)) {
      const entry = this.loginFailures.get(ip) || { count: 0, blockedUntil: 0 };
      entry.count += 1;
      if (entry.count >= 5) { entry.blockedUntil = Date.now() + 60000; entry.count = 0; }
      this.loginFailures.set(ip, entry);
      return { ok: false, code: 'INVALID_CREDENTIALS', message: 'Invalid username or password' };
    }

    this.loginFailures.delete(ip);
    const token = this.issueToken({ username: user.username, role: user.role });
    return { ok: true, token, user: { username: user.username, role: user.role } };
  }

  issueToken(payload, ttlSeconds = 12 * 3600) {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'NRP' })).toString('base64url');
    const body = Buffer.from(
      JSON.stringify({ ...payload, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + ttlSeconds })
    ).toString('base64url');
    const sig = crypto.createHmac('sha256', this.signingSecret).update(`${header}.${body}`).digest('base64url');
    return `${header}.${body}.${sig}`;
  }

  verifyToken(token) {
    if (!token || typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [header, body, sig] = parts;
    const expected = crypto.createHmac('sha256', this.signingSecret).update(`${header}.${body}`).digest('base64url');
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expected);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
    try {
      const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      if (!parsed.exp || parsed.exp < Math.floor(Date.now() / 1000)) return null;
      if (!this.users.has(parsed.username)) return null;
      return parsed;
    } catch { return null; }
  }
}

module.exports = { AuthManager };
