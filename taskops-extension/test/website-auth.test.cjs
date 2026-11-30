const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, '../../taskops_dashboard.html'), 'utf8');
const start = html.indexOf('function bindAuth()');
const source = html.slice(start, html.indexOf('async function generateWorkflow', start));
function harness() {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { value: '', textContent: '', listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; } });
    return elements.get(id);
  };
  const calls = [];
  let fail = false;
  const context = vm.createContext({
    document: { getElementById: element },
    supabaseClient: { auth: {
      async signUp() { return { error: null }; },
      async resetPasswordForEmail() { return { error: null }; },
      async verifyOtp(body) { calls.push(body); return fail ? { error: new Error('Invalid code') } : { data: { session: { user: { id: 'a' } } }, error: null }; },
      async updateUser(body) { calls.push(body); return { error: null }; },
      async signOut() { return { error: null }; }
    } },
    authRedirectUrl: 'http://localhost:3000/taskops_dashboard.html',
    cachedSession: null, recoveryMode: false, state: null,
    showLanding() {}, showAuthScreen() {}, setAuthMode() {}, hideAuthScreen() {},
    bootApp() {}, clearAccountView() {}, signOut() {}, toast() {}
  });
  vm.runInContext(source + '\nbindAuth();', context);
  return { element, calls, context, fail(value) { fail = value; },
    submit(id) { return element(id).listeners.submit({ preventDefault() {} }); } };
}
test('website confirmation form verifies an email code and stores session only on success', async () => {
  const h = harness();
  h.element('signUpEmail').value = 'a@example.com'; h.element('signUpPassword').value = 'password';
  await h.submit('signUpForm');
  h.element('confirmCode').value = '123456'; h.fail(true);
  await h.submit('confirmForm');
  assert.equal(h.context.cachedSession, null);
  assert.equal(h.element('confirmError').textContent, 'Invalid code');
  h.fail(false); await h.submit('confirmForm');
  assert.equal(h.calls.at(-1).type, 'email');
  assert.equal(h.context.cachedSession.user.id, 'a');
  assert.match(html, /id="confirmCode"/);
});
test('website password reset verifies a recovery code before updating the password', async () => {
  const h = harness(); h.element('forgotEmail').value = 'a@example.com';
  await h.submit('forgotForm');
  h.element('resetCode').value = '12345678'; h.element('resetPassword').value = 'new-password';
  h.fail(true); await h.submit('resetForm');
  assert.equal(h.calls.length, 1);
  assert.equal(h.context.recoveryMode, false);
  h.fail(false); await h.submit('resetForm');
  assert.equal(h.calls[1].type, 'recovery');
  assert.equal(h.calls[2].password, 'new-password');
  assert.equal(h.element('resetCode').value, '');
  assert.match(html, /id="resetCode"/);
});
