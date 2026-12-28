#!/usr/bin/env node
/**
 * CLI tool for managing users in NewRDP v2 multi-manager mode.
 *
 * Usage:
 *   node src/manage-users.js list
 *   node src/manage-users.js add-manager <username> <password> [maxUsers] [maxConcurrent]
 *   node src/manage-users.js add-user <managerUsername> <username> <password>
 *   node src/manage-users.js remove <username>
 *   node src/manage-users.js set-limits <managerUsername> <maxUsers> <maxConcurrent>
 *   node src/manage-users.js rotate-key <managerUsername>
 */

const { AuthManager } = require('./auth');

const args = process.argv.slice(2);
const [cmd, ...rest] = args;

const auth = new AuthManager();

function usage() {
  console.log([
    'Commands:',
    '  list                                        — list all users',
    '  add-manager <user> <pass> [maxU] [maxConc]  — create a manager',
    '  add-user <manager> <user> <pass>            — create a user under a manager',
    '  remove <username>                           — delete user (cascades for managers)',
    '  set-limits <manager> <maxUsers> <maxConc>   — update manager limits',
    '  rotate-key <manager>                        — generate new agent key for manager',
    '  passwd <target> <newpassword>               — change password',
  ].join('\n'));
}

if (cmd === 'list') {
  const all = Array.from(auth.users.values()).map((u) => ({
    username: u.username,
    role: u.role,
    ownerManager: u.ownerManager || '-',
    maxUsers: u.maxUsers || '-',
    maxConcurrent: u.maxConcurrent || '-',
    fixedAgentId: u.fixedAgentId || '-',
    createdAt: u.createdAt,
  }));
  console.table(all);

} else if (cmd === 'add-manager') {
  const [username, password, maxUsers, maxConcurrent] = rest;
  if (!username || !password) {
    console.error('Usage: add-manager <username> <password> [maxUsers] [maxConcurrent]');
    process.exit(1);
  }
  try {
    const r = auth.createManager('admin', username, password, maxUsers || 10, maxConcurrent || 3);
    console.log(`Created manager: ${r.username}`);
    const mgr = auth.users.get(username);
    console.log(`Agent Key: ${mgr.agentKey}`);
  } catch (err) {
    console.error('Error:', err.message);
    process.exit(1);
  }

} else if (cmd === 'add-user') {
  const [manager, username, password] = rest;
  if (!manager || !username || !password) {
    console.error('Usage: add-user <manager> <username> <password>');
    process.exit(1);
  }
  try {
    const r = auth.createUserForManager('admin', manager, username, password);
    console.log(`Created user: ${r.username} under manager ${manager}`);
  } catch (err) {
    console.error('Error:', err.message);
    process.exit(1);
  }

} else if (cmd === 'remove') {
  const [username] = rest;
  if (!username) { console.error('Usage: remove <username>'); process.exit(1); }
  try {
    const ok = auth.deleteUser('admin', username);
    console.log(ok ? `Removed: ${username}` : `Not found: ${username}`);
  } catch (err) {
    console.error('Error:', err.message);
    process.exit(1);
  }

} else if (cmd === 'set-limits') {
  const [manager, maxUsers, maxConcurrent] = rest;
  if (!manager || !maxUsers || !maxConcurrent) {
    console.error('Usage: set-limits <manager> <maxUsers> <maxConcurrent>');
    process.exit(1);
  }
  try {
    const r = auth.updateManagerLimits('admin', manager, maxUsers, maxConcurrent);
    console.log(`Updated ${r.username}: maxUsers=${r.maxUsers} maxConcurrent=${r.maxConcurrent}`);
  } catch (err) {
    console.error('Error:', err.message);
    process.exit(1);
  }

} else if (cmd === 'rotate-key') {
  const [manager] = rest;
  if (!manager) { console.error('Usage: rotate-key <manager>'); process.exit(1); }
  try {
    const r = auth.rotateAgentKey('admin', manager);
    console.log(`New agent key for ${manager}: ${r.agentKey}`);
  } catch (err) {
    console.error('Error:', err.message);
    process.exit(1);
  }

} else if (cmd === 'passwd') {
  const [target, newpass] = rest;
  if (!target || !newpass) { console.error('Usage: passwd <target> <newpassword>'); process.exit(1); }
  try {
    auth.changePassword('admin', target, newpass);
    console.log(`Password changed for ${target}`);
  } catch (err) {
    console.error('Error:', err.message);
    process.exit(1);
  }

} else {
  usage();
}
