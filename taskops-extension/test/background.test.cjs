const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../background.js'), 'utf8');

function harness() {
  const stored = {};
  const calls = [];
  let listener;
  let responder = () => ({ status: 200, body: {} });
  const api = {
    storage: { local: {
      async get(key) { return key === null ? { ...stored } : { [key]: stored[key] }; },
      async set(data) { Object.assign(stored, structuredClone(data)); },
      async remove(key) { delete stored[key]; }
    } },
    runtime: { id: 'test-extension', onMessage: { addListener(fn) { listener = fn; } } },
    action: { onClicked: { addListener() {} } }
  };
  vm.runInNewContext(source, {
    browser: api, AbortSignal, Date, console,
    TASKOPS_SUPABASE_CONFIG: { url: 'https://project.supabase.co', publishableKey: 'public' },
    TASKOPS_CONFIG: { apiUrl: 'https://test.amazonaws.com/workflow', apiKey: 'aws-key' },
    fetch: async (url, options) => {
      calls.push({ url, ...options });
      const result = responder(url, options);
      return { ok: result.status < 400, status: result.status, text: async () => JSON.stringify(result.body), json: async () => result.body };
    }
  });
  return {
    stored, calls,
    respond(fn) { responder = fn; },
    send(message) { return new Promise(resolve => listener(message, { id: api.runtime.id }, resolve)); },
    login() {
      stored['taskops.supabase.auth.v1'] = { sub: 'user-a', email: 'a@example.com', accessToken: 'access-a', refreshToken: 'refresh-a', expiresAt: Date.now() + 3600000 };
    }
  };
}

test('sign-in stores Supabase session; AI uses its access token', async () => {
  const h = harness();
  h.respond(url => url.includes('/token?') ? { status: 200, body: {
    access_token: 'access-a', refresh_token: 'refresh-a', expires_in: 3600, user: { id: 'user-a', email: 'a@example.com' }
  } } : { status: 200, body: { workflow: { title: 'Example' } } });
  assert.equal((await h.send({ type: 'TASKOPS_SIGN_IN', email: 'a@example.com', password: 'password' })).ok, true);
  assert.equal((await h.send({ type: 'TASKOPS_GENERATE', goal: 'Test' })).ok, true);
  assert.equal(h.calls[1].headers.Authorization, 'Bearer access-a');
});

test('refresh updates credentials; network failure keeps refresh token', async () => {
  const h = harness(); h.login(); h.stored['taskops.supabase.auth.v1'].expiresAt = 0;
  h.respond(() => { throw new Error('offline'); });
  assert.equal((await h.send({ type: 'TASKOPS_AUTH_STATUS' })).ok, false);
  assert.equal(h.stored['taskops.supabase.auth.v1'].refreshToken, 'refresh-a');
  h.respond(() => ({ status: 200, body: { access_token: 'new', refresh_token: 'rotated', expires_in: 3600, user: { id: 'user-a' } } }));
  assert.equal((await h.send({ type: 'TASKOPS_AUTH_STATUS' })).signedIn, true);
  assert.equal(h.stored['taskops.supabase.auth.v1'].refreshToken, 'rotated');
});

test('workspace saves preserve profile and task fields; reject stale and wrong-account saves', async () => {
  const h = harness(); h.login();
  h.respond(() => ({ status: 200, body: [{ tasks: [], profile: { name: 'Website' }, updated_at: 'revision-1' }] }));
  assert.equal((await h.send({ type: 'TASKOPS_STATE_LOAD' })).revision, 'revision-1');
  const tasks = [{ id: 'task', start: '2026-11-30', resources: [{ name: 'Resource' }], steps: [{ text: 'Write', done: true, timeEstimate: '1-2 days' }] }];
  h.respond(() => ({ status: 200, body: [{ tasks, profile: { name: 'Website' }, updated_at: 'revision-2' }] }));
  const result = await h.send({ type: 'TASKOPS_STATE_SAVE', tasks, userId: 'user-a', revision: 'revision-1' });
  assert.equal(result.revision, 'revision-2');
  const last = h.calls.at(-1);
  assert.equal(last.method, 'PATCH');
  assert.deepEqual(JSON.parse(last.body), { tasks });
  assert.match(last.url, /updated_at=eq.revision-1/);
  h.respond(() => ({ status: 200, body: [] }));
  assert.equal((await h.send({ type: 'TASKOPS_STATE_SAVE', tasks, userId: 'user-a', revision: 'old' })).ok, false);
  assert.ok(h.stored['taskops.overlay.tasks.v1.supabase.user-a.unsaved']);
  const before = h.calls.length;
  assert.equal((await h.send({ type: 'TASKOPS_STATE_SAVE', tasks, userId: 'user-b' })).ok, false);
  assert.equal(h.calls.length, before);
});

test('offline cache is account-scoped; legacy caches are exported without credentials', async () => {
  const h = harness(); h.login();
  h.stored['taskops.overlay.tasks.v1'] = [{ title: 'legacy' }];
  h.respond(() => { throw new Error('offline'); });
  assert.equal((await h.send({ type: 'TASKOPS_STATE_LOAD' })).ok, false);
  h.stored['taskops.overlay.tasks.v1.supabase.user-a'] = { tasks: [], revision: 'old' };
  assert.equal((await h.send({ type: 'TASKOPS_STATE_LOAD' })).offline, true);
  const backup = await h.send({ type: 'TASKOPS_EXPORT_BACKUP' });
  assert.ok(backup.backup['taskops.overlay.tasks.v1']);
  assert.equal(backup.backup['taskops.supabase.auth.v1'], undefined);
});

test('a new workflow appends to the newest cloud revision and can be retried safely', async () => {
  const h = harness();
  h.login();
  const task = { id: 'mexico', steps: [{ text: 'Plan itinerary', done: false }] };
  let row = { tasks: [{ id: 'existing' }], profile: { name: 'Website' }, updated_at: 'rev-1' };
  h.respond((url, options) => {
    if (options.method === 'GET') return { status: 200, body: [row] };
    if (url.includes('updated_at=eq.rev-1')) {
      row = { ...row, tasks: [...row.tasks, { id: 'dashboard-add' }], updated_at: 'rev-2' };
      return { status: 200, body: [] };
    }
    assert.match(url, /updated_at=eq.rev-2/);
    const body = JSON.parse(options.body);
    assert.deepEqual(Object.keys(body), ['tasks']);
    row = { ...row, ...body, updated_at: 'rev-3' };
    return { status: 200, body: [row] };
  });
  const message = { type: 'TASKOPS_TASK_ADD', userId: 'user-a', task };
  const result = await h.send(message);
  assert.equal(result.ok, true);
  assert.deepEqual(Array.from(result.tasks, item => item.id), ['mexico', 'existing', 'dashboard-add']);
  assert.equal(result.profile.name, 'Website');
  assert.equal((await h.send(message)).revision, 'rev-3');
  assert.equal(h.calls.filter(call => call.method === 'PATCH').length, 2);
});

test('email-link signup and recovery use Auth endpoints; logout clears local session', async () => {
  const h = harness(); h.login();
  assert.equal((await h.send({ type: 'TASKOPS_SIGN_UP', email: 'a@example.com', password: 'password' })).ok, true);
  assert.match(h.calls.at(-1).url, /auth\/v1\/signup/);
  assert.equal((await h.send({ type: 'TASKOPS_FORGOT_PASSWORD', email: 'a@example.com' })).ok, true);
  assert.match(h.calls.at(-1).url, /auth\/v1\/recover/);
  await h.send({ type: 'TASKOPS_SIGN_OUT' });
  assert.equal(h.stored['taskops.supabase.auth.v1'], undefined);
});

test('signup code verification stores session and rejects invalid codes', async () => {
  const h = harness();
  assert.equal((await h.send({ type: 'TASKOPS_CONFIRM_SIGN_UP', email: 'a@example.com', code: 'bad' })).ok, false);
  assert.equal(h.calls.length, 0);
  h.respond(() => ({ status: 400, body: { msg: 'Token has expired', error_code: 'otp_expired' } }));
  assert.equal((await h.send({ type: 'TASKOPS_CONFIRM_SIGN_UP', email: 'a@example.com', code: '123456' })).code, 'otp_expired');
  assert.equal(h.stored['taskops.supabase.auth.v1'], undefined);
  h.respond(() => ({ status: 200, body: { access_token: 'verified', refresh_token: 'refresh', expires_in: 3600, user: { id: 'user-a', email: 'a@example.com' } } }));
  assert.equal((await h.send({ type: 'TASKOPS_CONFIRM_SIGN_UP', email: 'a@example.com', code: '12345678' })).ok, true);
  assert.deepEqual(JSON.parse(h.calls.at(-1).body), { email: 'a@example.com', token: '12345678', type: 'email' });
  assert.equal(h.stored['taskops.supabase.auth.v1'].accessToken, 'verified');
});

test('recovery code creates a separate session; password update can retry without reusing OTP', async () => {
  const h = harness(); let failUpdate = true;
  h.respond((url, options) => {
    if (url.endsWith('/verify')) return { status: 200, body: { access_token: 'recovery', expires_in: 3600 } };
    if (options.method === 'PUT') return failUpdate ? { status: 422, body: { msg: 'Password rejected' } } : { status: 200, body: {} };
    return { status: 204 };
  });
  const m = { type: 'TASKOPS_RESET_PASSWORD', email: 'a@example.com', code: '123456', password: 'new-password' };
  assert.equal((await h.send(m)).ok, false);
  assert.equal(h.stored['taskops.supabase.auth.v1'], undefined);
  assert.ok(h.stored['taskops.supabase.recovery.v1']);
  failUpdate = false;
  assert.equal((await h.send(m)).ok, true);
  assert.equal(h.calls.filter(x => x.url.endsWith('/verify')).length, 1);
  assert.equal(h.stored['taskops.supabase.recovery.v1'], undefined);
});
