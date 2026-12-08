'use strict';
const ext = globalThis.browser || globalThis.chrome;
const AUTH = 'taskops.supabase.auth.v1';
const RECOVERY = 'taskops.supabase.recovery.v1';
const BASE = 'taskops.overlay.tasks.v1';
let queue = Promise.resolve();
function settings() {
  const c = globalThis.TASKOPS_SUPABASE_CONFIG;
  if (!c?.url || !c?.publishableKey) throw new Error('Configure extension supabase-config.js and reload the extension.');
  return c;
}
async function request(path, { method = 'GET', body, token, headers = {} } = {}) {
  const c = settings();
  const response = await fetch(c.url.replace(/\/+$/, '') + path, {
    method, headers: { apikey: c.publishableKey, 'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15000)
  });
  const text = await response.text();
  let result; try { result = text ? JSON.parse(text) : null; } catch (_) {}
  if (!response.ok) {
    const error = new Error(result?.msg || result?.message || result?.error_description || 'Supabase request failed.');
    error.code = result?.error_code || result?.code || (response.status === 401 ? 'UNAUTHORIZED' : 'REQUEST_FAILED');
    error.status = response.status; throw error;
  }
  return result;
}
async function readSession() { return (await ext.storage.local.get(AUTH))[AUTH] || null; }
async function storeSession(data) {
  if (!data?.access_token || !data?.refresh_token || !data?.user?.id) throw new Error('Confirm your email before signing in.');
  const session = { accessToken: data.access_token, refreshToken: data.refresh_token, sub: data.user.id,
    email: data.user.email, expiresAt: data.expires_at ? data.expires_at * 1000 : Date.now() + data.expires_in * 1000 };
  await ext.storage.local.set({ [AUTH]: session }); return session;
}
async function session() {
  let s = await readSession();
  if (s && Date.now() >= s.expiresAt - 60000) {
    try { s = await storeSession(await request('/auth/v1/token?grant_type=refresh_token', {
      method: 'POST', body: { refresh_token: s.refreshToken }
    })); } catch (error) {
      if (error.status === 400 || error.status === 401) await ext.storage.local.remove(AUTH);
      throw error;
    }
  }
  if (!s) { const e = new Error('Sign in first.'); e.code = 'UNAUTHORIZED'; throw e; }
  return s;
}
const cacheKey = s => `${BASE}.supabase.${s.sub}`;
const workspacePath = s => `/rest/v1/workspaces?user_id=eq.${encodeURIComponent(s.sub)}`;
async function load() {
  const s = await session();
  try {
    const rows = await request(workspacePath(s) + '&select=tasks,profile,updated_at', { token: s.accessToken });
    const row = rows[0];
    const record = { tasks: row?.tasks || [], profile: row?.profile || { name: 'TaskOps User' }, revision: row?.updated_at || null };
    await ext.storage.local.set({ [cacheKey(s)]: record });
    return { ...record, userId: s.sub };
  } catch (error) {
    const cache = (await ext.storage.local.get(cacheKey(s)))[cacheKey(s)];
    if (!cache) throw error;
    return { ...cache, userId: s.sub, offline: true, warning: 'Showing cached tasks. Reopen TaskOps when connected before editing.' };
  }
}
async function addTask(message) {
  const s = await session();
  if (message.userId !== s.sub) throw new Error('Account changed. Reopen TaskOps.');
  const task = message.task;
  if (!task?.id || !Array.isArray(task.steps)) throw new Error('Invalid workflow.');
  const backupKey = `${cacheKey(s)}.unsaved`;
  await ext.storage.local.set({ [backupKey]: { tasks: [task], at: Date.now() } });

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const rows = await request(workspacePath(s) + '&select=tasks,profile,updated_at', { token: s.accessToken });
    if (rows.length > 1) throw new Error('This account has multiple cloud workspace rows.');
    const current = rows[0];
    const tasks = [task, ...(current?.tasks || [])];
    const headers = { Prefer: 'return=representation' };
    let saved = current;
    if (!current?.tasks?.some(item => item.id === task.id)) {
      if (current) {
        const path = workspacePath(s) + '&updated_at=eq.' + encodeURIComponent(current.updated_at);
        [saved] = await request(path, { method: 'PATCH', token: s.accessToken, body: { tasks }, headers });
        if (!saved) continue;
      } else {
        try {
          [saved] = await request('/rest/v1/workspaces', {
            method: 'POST', token: s.accessToken, headers,
            body: { user_id: s.sub, tasks, profile: { name: 'TaskOps User' } }
          });
        } catch (error) {
          if (error.code === '23505') continue;
          throw error;
        }
      }
    }
    const record = { tasks: saved.tasks, profile: saved.profile, revision: saved.updated_at };
    await ext.storage.local.set({ [cacheKey(s)]: record });
    await ext.storage.local.remove(backupKey);
    return record;
  }
  throw new Error('The workspace changed while saving. Your workflow is in the extension backup.');
}
async function save(message) {
  const s = await session();
  if (message.userId !== s.sub) throw new Error('Account changed. Reopen TaskOps.');
  if (!Array.isArray(message.tasks)) throw new Error('Invalid tasks.');
  await ext.storage.local.set({ [`${cacheKey(s)}.unsaved`]: { tasks: message.tasks, at: Date.now() } });
  let rows;
  if (message.revision) {
    rows = await request(workspacePath(s) + '&updated_at=eq.' + encodeURIComponent(message.revision), {
      method: 'PATCH', token: s.accessToken, body: { tasks: message.tasks }, headers: { Prefer: 'return=representation' }
    });
    if (!rows.length) throw new Error('Workspace changed elsewhere. Reopen TaskOps before editing. Your attempted changes are in the extension backup.');
  } else {
    rows = await request('/rest/v1/workspaces', { method: 'POST', token: s.accessToken,
      body: { user_id: s.sub, tasks: message.tasks, profile: { name: 'TaskOps User' } }, headers: { Prefer: 'return=representation' } });
  }
  const row = rows[0];
  await ext.storage.local.set({ [cacheKey(s)]: { tasks: row.tasks, profile: row.profile, revision: row.updated_at } });
  await ext.storage.local.remove(`${cacheKey(s)}.unsaved`);
  return { revision: row.updated_at };
}
async function generate(goal) {
  const s = await session(), c = globalThis.TASKOPS_CONFIG || {};
  if (!c.apiUrl || !c.apiKey) throw new Error('AWS AI configuration is missing from config.js.');
  const response = await fetch(c.apiUrl, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Api-Key': c.apiKey, Authorization: `Bearer ${s.accessToken}` },
    body: JSON.stringify({ goal, category: 'auto' }), signal: AbortSignal.timeout(40000) });
  const result = await response.json().catch(() => null);
  if (response.status === 401) {
    const error = new Error('Your sign-in was rejected. Sign in to the extension again.');
    error.code = 'UNAUTHORIZED';
    throw error;
  }
  if (!response.ok) throw new Error(result?.error?.message || result?.message || `AI request failed (HTTP ${response.status}).`);
  if (!result?.workflow) throw new Error('The AI service returned no workflow. Try again.');
  return { workflow: result.workflow };
}
function redirect(path) {
  return settings().dashboardUrl ? path + '?redirect_to=' + encodeURIComponent(settings().dashboardUrl) : path;
}
async function handle(m) {
  switch (m.type) {
    case 'TASKOPS_CONFIRM_SIGN_UP': {
      if (!m.email || !/^\d{6,10}$/.test(m.code || '')) throw new Error('Enter the code from your newest email.');
      const s = await storeSession(await request('/auth/v1/verify', {
        method: 'POST', body: { email: m.email, token: m.code, type: 'email' }
      }));
      return { email: s.email };
    }
    case 'TASKOPS_RESET_PASSWORD': {
      if (!m.email || typeof m.password !== 'string' || m.password.length < 8) throw new Error('Enter your email and a password of at least 8 characters.');
      let recovery = (await ext.storage.local.get(RECOVERY))[RECOVERY];
      if (!recovery || recovery.email !== m.email || recovery.expiresAt <= Date.now()) {
        if (!/^\d{6,10}$/.test(m.code || '')) throw new Error('Enter the reset code from your newest email.');
        const data = await request('/auth/v1/verify', {
          method: 'POST', body: { email: m.email, token: m.code, type: 'recovery' }
        });
        if (!data?.access_token) throw new Error('Reset verification did not return a session.');
        recovery = { email: m.email, token: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
        await ext.storage.local.set({ [RECOVERY]: recovery });
      }
      await request('/auth/v1/user', { method: 'PUT', token: recovery.token, body: { password: m.password } });
      await ext.storage.local.remove(RECOVERY);
      try { await request('/auth/v1/logout?scope=local', { method: 'POST', token: recovery.token }); } catch (_) {}
      return {};
    }
    case 'TASKOPS_AUTH_STATUS': {
      settings(); if (!await readSession()) return { configured: true, signedIn: false };
      const s = await session(); return { configured: true, signedIn: true, email: s.email };
    }
    case 'TASKOPS_SIGN_IN': {
      const s = await storeSession(await request('/auth/v1/token?grant_type=password', { method: 'POST', body: { email: m.email, password: m.password } })); return { email: s.email };
    }
    case 'TASKOPS_SIGN_UP': await request(redirect('/auth/v1/signup'), { method: 'POST', body: { email: m.email, password: m.password } }); return {};
    case 'TASKOPS_RESEND_CODE': await request(redirect('/auth/v1/resend'), { method: 'POST', body: { type: 'signup', email: m.email } }); return {};
    case 'TASKOPS_FORGOT_PASSWORD':
      await request(redirect('/auth/v1/recover'), { method: 'POST', body: { email: m.email } });
      await ext.storage.local.remove(RECOVERY);
      return {};
    case 'TASKOPS_SIGN_OUT': {
      const s = await readSession();
      if (s) { try { await request('/auth/v1/logout?scope=local', { method: 'POST', token: s.accessToken }); } catch (_) {} }
      await ext.storage.local.remove(AUTH);
      await ext.storage.local.remove(RECOVERY);
      return {};
    }
    case 'TASKOPS_STATE_LOAD': return load();
    case 'TASKOPS_STATE_SAVE': return save(m);
    case 'TASKOPS_TASK_ADD': return addTask(m);
    case 'TASKOPS_GENERATE': return generate(m.goal);
    case 'TASKOPS_EXPORT_BACKUP': {
      const stored = await ext.storage.local.get(null);
      return { backup: Object.fromEntries(Object.entries(stored).filter(([k]) => k.startsWith(BASE))) };
    }
    default: throw new Error('Unsupported TaskOps operation.');
  }
}
ext.action.onClicked.addListener(async tab => {
  if (!tab.id) return;
  try { await ext.tabs.sendMessage(tab.id, { type: 'TASKOPS_TOGGLE' }); }
  catch (_) { await ext.action.setBadgeBackgroundColor({ color: '#fb7185', tabId: tab.id }); await ext.action.setBadgeText({ text: '!', tabId: tab.id }); }
});
ext.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message?.type?.startsWith('TASKOPS_') || sender.id !== ext.runtime.id) return false;
  const op = queue.catch(() => {}).then(() => handle(message)); queue = op;
  op.then(result => sendResponse({ ok: true, ...result })).catch(error => sendResponse({ ok: false, error: error.message, code: error.code || null, authRequired: error.code === 'UNAUTHORIZED' }));
  return true;
});
