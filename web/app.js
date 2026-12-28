(() => {
  'use strict';

  const TOKEN_KEY = 'newrdp_auth_token';
  let currentUser = null; // { username, role }
  let currentToken = null;

  // ── Helpers ────────────────────────────────────────────────────────────────
  function el(id) { return document.getElementById(id); }

  function showError(elId, msg) {
    const e = el(elId);
    if (!e) return;
    e.textContent = msg;
    e.classList.remove('hidden');
  }

  function hideError(elId) {
    const e = el(elId);
    if (e) e.classList.add('hidden');
  }

  function showAlert(message, isError = false) {
    // simple in-page toast
    const div = document.createElement('div');
    div.className = 'alert';
    div.style.cssText = `position:fixed;top:16px;left:50%;transform:translateX(-50%);z-index:999;min-width:280px;text-align:center;`;
    if (!isError) {
      div.style.background = 'rgba(34,197,94,0.14)';
      div.style.border = '1px solid rgba(34,197,94,0.45)';
      div.style.color = '#4ade80';
    }
    div.textContent = message;
    document.body.appendChild(div);
    setTimeout(() => div.remove(), 3000);
  }

  async function apiFetch(path, options = {}) {
    const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
    if (currentToken) headers['Authorization'] = `Bearer ${currentToken}`;
    const res = await fetch(path, { ...options, headers });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, ok: res.ok, data };
  }

  function formatAgentId(id) {
    const s = String(id);
    if (s.length === 9) return `${s.slice(0, 3)} ${s.slice(3, 6)} ${s.slice(6)}`;
    return s;
  }

  // ── Tab switching ──────────────────────────────────────────────────────────
  function initTabs(containerSelector) {
    document.querySelectorAll(`${containerSelector} .tab-btn`).forEach((btn) => {
      btn.addEventListener('click', () => {
        const tabId = btn.dataset.tab;
        document.querySelectorAll(`${containerSelector} .tab-btn`).forEach((b) => b.classList.remove('active'));
        document.querySelectorAll(`${containerSelector} .tab-panel`).forEach((p) => p.classList.remove('active'));
        btn.classList.add('active');
        const panel = document.getElementById(tabId);
        if (panel) panel.classList.add('active');
      });
    });
  }

  // ── Show / Hide sections ───────────────────────────────────────────────────
  function hideAll() {
    ['loginBox', 'adminDashboard', 'managerDashboard', 'userDashboard'].forEach((id) => {
      const s = el(id);
      if (s) s.classList.add('hidden');
    });
    el('serverStatusPill').classList.add('hidden');
  }

  function showLogin() {
    hideAll();
    el('loginBox').classList.remove('hidden');
  }

  function logout() {
    localStorage.removeItem(TOKEN_KEY);
    currentUser = null;
    currentToken = null;
    showLogin();
  }

  // ── LOGIN ──────────────────────────────────────────────────────────────────
  el('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    hideError('loginError');
    const username = el('usernameInput').value.trim();
    const password = el('passwordInput').value;
    try {
      const { ok, status, data } = await apiFetch('/api/login', {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      });
      if (!ok || !data.ok) {
        showError('loginError', data.message || 'نام کاربری یا رمز عبور اشتباه است.');
        return;
      }
      currentToken = data.token;
      currentUser = data.user;
      localStorage.setItem(TOKEN_KEY, data.token);
      await openDashboard(data.user.role);
    } catch {
      showError('loginError', 'خطا در ارتباط با سرور.');
    }
  });

  async function restoreSession() {
    const token = localStorage.getItem(TOKEN_KEY);
    if (!token) return;
    currentToken = token;
    try {
      const { ok, data } = await apiFetch('/api/me');
      if (ok && data.ok && data.user) {
        currentUser = data.user;
        await openDashboard(data.user.role, data);
      } else {
        logout();
      }
    } catch { logout(); }
  }

  async function openDashboard(role, meData = null) {
    hideAll();
    el('serverStatusPill').classList.remove('hidden');
    el('serverStatusPill').className = 'server-pill online';
    el('serverStatusText').textContent = `${currentUser.username} (${role})`;

    if (role === 'admin') {
      el('adminDashboard').classList.remove('hidden');
      el('adminUsername').textContent = currentUser.username;
      initTabs('#adminDashboard');
      await loadAdminManagers();
      await loadAdminUsers();
      await loadAdminOnline();
      loadCurrentVersion();
    } else if (role === 'manager') {
      el('managerDashboard').classList.remove('hidden');
      el('managerUsername').textContent = currentUser.username;
      initTabs('#managerDashboard');
      if (!meData) {
        const { data } = await apiFetch('/api/me');
        meData = data;
      }
      updateManagerStats(meData);
      updateMgrDownloadLinks();
      await loadMgrUsers();
      await loadMgrOnline();
    } else if (role === 'user') {
      el('userDashboard').classList.remove('hidden');
      el('userUsername').textContent = currentUser.username;
      initTabs('#userDashboard');
      if (!meData) {
        const { data } = await apiFetch('/api/me');
        meData = data;
      }
      const fixedId = meData.fixedAgentId ? formatAgentId(meData.fixedAgentId) : '(اولین اتصال تعیین می‌شود)';
      el('userFixedId').textContent = fixedId;
      el('userFixedId2').textContent = fixedId;
      updateUserDownloadLinks();
    }
  }

  // ── ADMIN ──────────────────────────────────────────────────────────────────
  el('adminLogoutBtn').addEventListener('click', logout);

  async function loadAdminManagers() {
    const box = el('managersList');
    box.innerHTML = 'در حال دریافت...';
    const { ok, data } = await apiFetch('/api/admin/managers');
    if (!ok) { box.textContent = data.error || 'خطا'; return; }
    const managers = data.managers || [];
    if (!managers.length) { box.textContent = 'هیچ مدیری وجود ندارد.'; return; }
    box.innerHTML = '';
    managers.forEach((m) => {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:10px;border-bottom:1px solid var(--border);flex-wrap:wrap;gap:8px;';
      row.innerHTML = `
        <div>
          <strong dir="ltr">${m.username}</strong>
          <span style="font-size:12px;color:var(--muted);margin-right:8px;">کاربر: ${m.userCount}/${m.maxUsers} · همزمان: ${m.maxConcurrent}</span>
        </div>
        <div style="display:flex;gap:6px;">
          <button class="btn btn-secondary btn-sm" data-action="edit-mgr" data-username="${m.username}" data-maxusers="${m.maxUsers}" data-maxconcurrent="${m.maxConcurrent}">ویرایش محدودیت</button>
          <button class="btn btn-danger btn-sm" data-action="del-mgr" data-username="${m.username}">حذف</button>
        </div>`;
      box.appendChild(row);
    });

    box.querySelectorAll('[data-action="del-mgr"]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!confirm(`مدیر "${btn.dataset.username}" و تمام کاربران او حذف شوند؟`)) return;
        const { ok, data } = await apiFetch(`/api/admin/managers/${btn.dataset.username}`, { method: 'DELETE' });
        if (ok) { showAlert('مدیر حذف شد'); await loadAdminManagers(); await loadAdminUsers(); }
        else showAlert(data.error || 'خطا', true);
      });
    });

    box.querySelectorAll('[data-action="edit-mgr"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const newMax = prompt('حداکثر تعداد کاربر:', btn.dataset.maxusers);
        if (newMax === null) return;
        const newConc = prompt('حداکثر همزمان:', btn.dataset.maxconcurrent);
        if (newConc === null) return;
        apiFetch(`/api/admin/managers/${btn.dataset.username}`, {
          method: 'PATCH',
          body: JSON.stringify({ maxUsers: parseInt(newMax), maxConcurrent: parseInt(newConc) }),
        }).then(({ ok, data }) => {
          if (ok) { showAlert('محدودیت‌ها بروز شد'); loadAdminManagers(); }
          else showAlert(data.error || 'خطا', true);
        });
      });
    });
  }

  el('showAddManagerBtn').addEventListener('click', () => {
    el('addManagerForm').classList.toggle('hidden');
  });
  el('cancelAddManagerBtn').addEventListener('click', () => el('addManagerForm').classList.add('hidden'));

  el('doAddManagerBtn').addEventListener('click', async () => {
    hideError('addManagerError');
    const username = el('newMgrUsername').value.trim();
    const password = el('newMgrPassword').value;
    const maxUsers = parseInt(el('newMgrMaxUsers').value) || 10;
    const maxConcurrent = parseInt(el('newMgrMaxConcurrent').value) || 3;
    const { ok, data } = await apiFetch('/api/admin/managers', {
      method: 'POST',
      body: JSON.stringify({ username, password, maxUsers, maxConcurrent }),
    });
    if (ok) {
      el('addManagerForm').classList.add('hidden');
      el('newMgrUsername').value = '';
      el('newMgrPassword').value = '';
      showAlert('مدیر جدید ایجاد شد');
      await loadAdminManagers();
      await loadAdminUsers(); // refresh manager dropdown
    } else {
      showError('addManagerError', data.error || 'خطا');
    }
  });

  async function loadAdminUsers() {
    const box = el('adminUsersList');
    box.innerHTML = 'در حال دریافت...';
    const { ok, data } = await apiFetch('/api/admin/users');
    if (!ok) { box.textContent = data.error || 'خطا'; return; }
    const users = (data.users || []).filter((u) => u.role === 'user');
    if (!users.length) { box.textContent = 'هیچ کاربری وجود ندارد.'; return; }
    box.innerHTML = '';
    users.forEach((u) => {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:10px;border-bottom:1px solid var(--border);flex-wrap:wrap;gap:8px;';
      const agentId = u.fixedAgentId ? formatAgentId(u.fixedAgentId) : '---';
      row.innerHTML = `
        <div>
          <strong dir="ltr">${u.username}</strong>
          <span style="font-size:12px;color:var(--muted);margin-right:8px;">مدیر: ${u.ownerManager || '-'} · شناسه: <span dir="ltr">${agentId}</span></span>
        </div>
        <button class="btn btn-danger btn-sm" data-action="del-user" data-username="${u.username}">حذف</button>`;
      box.appendChild(row);
    });
    box.querySelectorAll('[data-action="del-user"]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!confirm(`کاربر "${btn.dataset.username}" حذف شود؟`)) return;
        const { ok, data } = await apiFetch(`/api/manager/users/${btn.dataset.username}`, { method: 'DELETE' });
        if (ok) { showAlert('کاربر حذف شد'); await loadAdminUsers(); }
        else showAlert(data.error || 'خطا', true);
      });
    });

    // populate manager select for add-user form
    const { data: mgrData } = await apiFetch('/api/admin/managers');
    const sel = el('adminNewUserManager');
    sel.innerHTML = '';
    (mgrData.managers || []).forEach((m) => {
      const opt = document.createElement('option');
      opt.value = m.username;
      opt.textContent = m.username;
      sel.appendChild(opt);
    });
  }

  el('showAdminAddUserBtn').addEventListener('click', () => el('adminAddUserForm').classList.toggle('hidden'));
  el('cancelAdminAddUserBtn').addEventListener('click', () => el('adminAddUserForm').classList.add('hidden'));

  el('doAdminAddUserBtn').addEventListener('click', async () => {
    hideError('adminAddUserError');
    const username = el('adminNewUserUsername').value.trim();
    const password = el('adminNewUserPassword').value;
    const manager = el('adminNewUserManager').value;
    const { ok, data } = await apiFetch('/api/admin/users', {
      method: 'POST',
      body: JSON.stringify({ username, password, manager }),
    });
    if (ok) {
      el('adminAddUserForm').classList.add('hidden');
      showAlert('کاربر ایجاد شد');
      await loadAdminUsers();
    } else {
      showError('adminAddUserError', data.error || 'خطا');
    }
  });

  async function loadAdminOnline() {
    const box = el('adminOnlineList');
    box.innerHTML = 'در حال دریافت...';
    const { ok, data } = await apiFetch('/api/admin/online');
    if (!ok) { box.textContent = data.error || 'خطا'; return; }
    const online = data.online || [];
    if (!online.length) { box.textContent = 'هیچ مدیری وجود ندارد.'; return; }
    box.innerHTML = '';
    online.forEach((m) => {
      const section = document.createElement('div');
      section.style.cssText = 'margin-bottom:12px; padding-bottom:12px; border-bottom:1px solid var(--border);';
      let usersHtml = m.users.length
        ? m.users.map((u) => `<div style="padding:4px 8px; font-size:13px;" dir="ltr">• شناسه: <b>${formatAgentId(u.agentId)}</b> — ${u.hostname} (${u.os}) ${u.agentUsername ? `[${u.agentUsername}]` : ''}</div>`).join('')
        : '<div style="padding:4px 8px; font-size:13px; color:var(--muted);">کاربر آنلاین ندارد</div>';
      section.innerHTML = `<div style="font-weight:600; margin-bottom:6px;">${m.manager} <span style="font-size:12px;color:var(--muted);">(${m.onlineCount}/${m.maxConcurrent} همزمان)</span></div>${usersHtml}`;
      box.appendChild(section);
    });
  }

  el('refreshAdminOnlineBtn').addEventListener('click', loadAdminOnline);

  el('adminChangePassBtn').addEventListener('click', async () => {
    hideError('adminPassError');
    const p1 = el('adminNewPass').value;
    const p2 = el('adminNewPass2').value;
    if (p1 !== p2) { showError('adminPassError', 'رمزها یکسان نیستند'); return; }
    const { ok, data } = await apiFetch('/api/change-password', {
      method: 'POST',
      body: JSON.stringify({ newPassword: p1 }),
    });
    if (ok) { showAlert('رمز تغییر کرد'); el('adminNewPass').value = ''; el('adminNewPass2').value = ''; }
    else showError('adminPassError', data.error || 'خطا');
  });


  // ── ADMIN UPDATE ───────────────────────────────────────────────────────────
  async function loadCurrentVersion() {
    try {
      const { data } = await apiFetch('/api/version');
      if (data && data.version) el('updateCurrentVer').textContent = 'v' + data.version;
    } catch {}
  }

  el('checkUpdateBtn').addEventListener('click', async () => {
    el('checkUpdateBtn').disabled = true;
    el('checkUpdateBtn').textContent = 'در حال بررسی...';
    el('updateResultBox').classList.add('hidden');
    hideError('updateRunError');

    try {
      const { ok, data } = await apiFetch('/api/update/check');
      el('updateResultBox').classList.remove('hidden');

      if (!ok) {
        el('updateUpToDate').classList.add('hidden');
        el('updateAvailable').classList.add('hidden');
        el('updateRunning').classList.add('hidden');
        showError('updateRunError', data.error || 'خطا در بررسی آپدیت');
        el('updateResultBox').classList.remove('hidden');
        return;
      }

      el('updateCurrentVer').textContent = 'v' + (data.currentVersion || '?');

      if (!data.hasUpdate) {
        el('updateUpToDate').classList.remove('hidden');
        el('updateAvailable').classList.add('hidden');
      } else {
        el('updateUpToDate').classList.add('hidden');
        el('updateAvailable').classList.remove('hidden');
        el('updateLatestVer').textContent = data.latestTag || ('v' + data.latestVersion);
        el('doUpdateVerLabel').textContent = data.latestTag || ('v' + data.latestVersion);
        if (data.publishedAt) {
          const d = new Date(data.publishedAt);
          el('updatePublishedAt').textContent = d.toLocaleDateString('fa-IR');
        }
        el('updateChangelog').textContent = data.changelog || '(بدون یادداشت)';
        if (data.htmlUrl) el('updateGhLink').href = data.htmlUrl;
      }
    } catch (err) {
      el('updateResultBox').classList.remove('hidden');
      showError('updateRunError', 'خطا: ' + err.message);
    } finally {
      el('checkUpdateBtn').disabled = false;
      el('checkUpdateBtn').textContent = 'بررسی بروزرسانی';
    }
  });

  el('doUpdateBtn').addEventListener('click', async () => {
    if (!confirm('سرور بروزرسانی و ری‌استارت می‌شود. ادامه می‌دهید؟')) return;

    el('updateAvailable').classList.add('hidden');
    el('updateUpToDate').classList.add('hidden');
    el('updateRunning').classList.remove('hidden');
    el('updateResultBox').classList.remove('hidden');

    try {
      const version = el('updateLatestVer').textContent;
      await apiFetch('/api/update/run', {
        method: 'POST',
        body: JSON.stringify({ version }),
      });
    } catch {}

    // Poll for server restart — reload when it comes back up
    let attempts = 0;
    const poll = setInterval(async () => {
      attempts++;
      if (attempts > 60) { clearInterval(poll); return; } // 2 min timeout
      try {
        const r = await fetch('/api/health');
        if (r.ok) {
          clearInterval(poll);
          setTimeout(() => location.reload(), 1500);
        }
      } catch {}
    }, 2000);
  });
  // ── MANAGER ────────────────────────────────────────────────────────────────
  el('managerLogoutBtn').addEventListener('click', logout);

  function updateManagerStats(meData) {
    const userCount = meData.userCount || 0;
    const maxUsers = meData.maxUsers || 0;
    const online = meData.onlineCount || 0;
    const maxConc = meData.maxConcurrent || 0;
    el('managerStats').textContent = `کاربر: ${userCount}/${maxUsers} · آنلاین: ${online}/${maxConc}`;
  }

  function updateMgrDownloadLinks() {
    const q = `?dl=${encodeURIComponent(currentToken)}`;
    el('mgrDlCtrlBat').href = `/download/start-controller.bat${q}`;
    el('mgrDlCtrlSh').href = `/download/start-controller.sh${q}`;
    el('mgrDlAgentBat').href = `/download/start-agent.bat${q}`;
    el('mgrDlAgentSh').href = `/download/start-agent.sh${q}`;
    // Show agent key
    apiFetch('/api/me').then(({ data }) => {
      if (data.agentKey) el('mgrAgentKeyDisplay').textContent = data.agentKey;
    });
  }

  async function loadMgrUsers() {
    const box = el('mgrUsersList');
    box.innerHTML = 'در حال دریافت...';
    const { ok, data } = await apiFetch('/api/manager/users');
    if (!ok) { box.textContent = data.error || 'خطا'; return; }
    const users = data.users || [];
    if (!users.length) { box.textContent = 'هیچ کاربری وجود ندارد.'; return; }
    box.innerHTML = '';
    users.forEach((u) => {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:10px;border-bottom:1px solid var(--border);flex-wrap:wrap;gap:8px;';
      const agentId = u.fixedAgentId ? formatAgentId(u.fixedAgentId) : '(اولین اتصال)';
      row.innerHTML = `
        <div>
          <strong dir="ltr">${u.username}</strong>
          <span style="font-size:12px;color:var(--muted);margin-right:8px;">شناسه: <span dir="ltr">${agentId}</span></span>
        </div>
        <button class="btn btn-danger btn-sm" data-action="del-user" data-username="${u.username}">حذف</button>`;
      box.appendChild(row);
    });
    box.querySelectorAll('[data-action="del-user"]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!confirm(`کاربر "${btn.dataset.username}" حذف شود؟`)) return;
        const { ok, data } = await apiFetch(`/api/manager/users/${btn.dataset.username}`, { method: 'DELETE' });
        if (ok) { showAlert('کاربر حذف شد'); await loadMgrUsers(); }
        else showAlert(data.error || 'خطا', true);
      });
    });
  }

  el('showMgrAddUserBtn').addEventListener('click', () => el('mgrAddUserForm').classList.toggle('hidden'));
  el('cancelMgrAddUserBtn').addEventListener('click', () => el('mgrAddUserForm').classList.add('hidden'));

  el('doMgrAddUserBtn').addEventListener('click', async () => {
    hideError('mgrAddUserError');
    const username = el('mgrNewUserUsername').value.trim();
    const password = el('mgrNewUserPassword').value;
    const { ok, data } = await apiFetch('/api/manager/users', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    });
    if (ok) {
      el('mgrAddUserForm').classList.add('hidden');
      showAlert('کاربر ایجاد شد');
      await loadMgrUsers();
      // refresh stats
      const { data: me } = await apiFetch('/api/me');
      if (me) updateManagerStats(me);
    } else {
      showError('mgrAddUserError', data.error || 'خطا');
    }
  });

  async function loadMgrOnline() {
    const box = el('mgrOnlineList');
    box.innerHTML = 'در حال دریافت...';
    const { ok, data } = await apiFetch('/api/manager/online');
    if (!ok) { box.textContent = data.error || 'خطا'; return; }
    const users = data.users || [];
    if (!users.length) { box.textContent = 'کاربری وجود ندارد.'; return; }
    box.innerHTML = '';
    users.forEach((u) => {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:10px;border-bottom:1px solid var(--border);';
      const idText = u.fixedAgentId ? formatAgentId(u.fixedAgentId) : '---';
      const statusColor = u.online ? '#4ade80' : 'var(--muted)';
      const statusText = u.online ? `آنلاین — ${u.hostname} (${u.os})` : 'آفلاین';
      row.innerHTML = `
        <div>
          <strong dir="ltr">${u.username}</strong>
          <span style="font-size:12px;color:var(--muted);margin-right:8px;">شناسه: <span dir="ltr">${idText}</span></span>
        </div>
        <span style="font-size:13px; color:${statusColor};">${statusText}</span>`;
      box.appendChild(row);
    });
  }

  el('refreshMgrOnlineBtn').addEventListener('click', loadMgrOnline);

  el('mgrChangePassBtn').addEventListener('click', async () => {
    hideError('mgrPassError');
    const p1 = el('mgrNewPass').value;
    const p2 = el('mgrNewPass2').value;
    if (p1 !== p2) { showError('mgrPassError', 'رمزها یکسان نیستند'); return; }
    const { ok, data } = await apiFetch('/api/change-password', {
      method: 'POST',
      body: JSON.stringify({ newPassword: p1 }),
    });
    if (ok) { showAlert('رمز تغییر کرد'); el('mgrNewPass').value = ''; el('mgrNewPass2').value = ''; }
    else showError('mgrPassError', data.error || 'خطا');
  });

  el('mgrRotateKeyBtn').addEventListener('click', async () => {
    hideError('mgrRotateKeyError');
    if (!confirm('کلید رمزگذاری تعویض شود؟ فایل‌های ایجنت قدیمی کار نخواهند کرد.')) return;
    const { ok, data } = await apiFetch('/api/rotate-agent-key', { method: 'POST', body: JSON.stringify({}) });
    if (ok) {
      showAlert('کلید جدید تولید شد');
      el('mgrAgentKeyDisplay').textContent = data.agentKey;
      updateMgrDownloadLinks();
    } else {
      showError('mgrRotateKeyError', data.error || 'خطا');
    }
  });

  el('mgrChgUserPassBtn').addEventListener('click', async () => {
    hideError('mgrChgUserPassError');
    const target = el('mgrChgUserTarget').value.trim();
    const p1 = el('mgrChgUserPass').value;
    const p2 = el('mgrChgUserPass2').value;
    if (!target) { showError('mgrChgUserPassError', 'نام کاربری را وارد کنید'); return; }
    if (p1 !== p2) { showError('mgrChgUserPassError', 'رمزها یکسان نیستند'); return; }
    const { ok, data } = await apiFetch('/api/change-password', {
      method: 'POST',
      body: JSON.stringify({ targetUsername: target, newPassword: p1 }),
    });
    if (ok) { showAlert('رمز کاربر تغییر کرد'); el('mgrChgUserTarget').value = ''; el('mgrChgUserPass').value = ''; el('mgrChgUserPass2').value = ''; }
    else showError('mgrChgUserPassError', data.error || 'خطا');
  });

  // ── USER ───────────────────────────────────────────────────────────────────
  el('userLogoutBtn').addEventListener('click', logout);

  function updateUserDownloadLinks() {
    const q = `?dl=${encodeURIComponent(currentToken)}`;
    el('userDlAgentBat').href = `/download/start-agent.bat${q}`;
    el('userDlAgentSh').href = `/download/start-agent.sh${q}`;
  }

  el('userChangePassBtn').addEventListener('click', async () => {
    hideError('userPassError');
    const p1 = el('userNewPass').value;
    const p2 = el('userNewPass2').value;
    if (p1 !== p2) { showError('userPassError', 'رمزها یکسان نیستند'); return; }
    const { ok, data } = await apiFetch('/api/change-password', {
      method: 'POST',
      body: JSON.stringify({ newPassword: p1 }),
    });
    if (ok) { showAlert('رمز تغییر کرد'); el('userNewPass').value = ''; el('userNewPass2').value = ''; }
    else showError('userPassError', data.error || 'خطا');
  });

  // ── Bootstrap ──────────────────────────────────────────────────────────────
  restoreSession();
})();
