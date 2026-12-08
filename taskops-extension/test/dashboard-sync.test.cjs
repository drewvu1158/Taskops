const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, '../../taskops_dashboard.html'), 'utf8');
const syncCode = html.slice(html.indexOf('    function taskKey'), html.indexOf('    function escapeHtml'));
const importCode = html.slice(html.indexOf('    async function importData'), html.indexOf('    function setAvatar'));

test('dashboard refreshes extension workflows and preserves concurrent cloud additions', async () => {
  const existing = { id: 'tire', steps: [{ done: true }] };
  const mexico = { id: 'mexico', created: 2, steps: [{ done: false }] };
  const addedDuringSave = { id: 'new', created: 3, steps: [{ done: true }] };
  const profile = { name: 'Example' };
  const state = { tasks: [existing], profile, view: 'dashboard' };
  let row = { tasks: [existing], profile, updated_at: '1' };
  let writes = 0;
  const context = vm.createContext({
    state, dirty: false, changeNumber: 0, syncedSnapshot: null, cloudSnapshot: undefined,
    syncReady: Promise.resolve(), saveQueue: Promise.resolve(), saveTimer: undefined,
    readAuth: () => ({ sub: 'a' }), currentSession: async () => ({ user: { id: 'a' } }),
    document: { hidden: false, querySelector: () => null, getElementById: () => null },
    resourceLookups: new WeakSet(),
    hydrateTask: task => task, defaultState: { profile },
    persistLocal() {}, setAvatar() {}, render() {}, toast() {}, alert: message => assert.fail(message),
    console, clearTimeout() {}, setTimeout() {},
    supabaseClient: { from() {
      let update, revision;
      return {
        select() {
          if (!update) return this;
          if (++writes === 1) row = { ...row, tasks: [...row.tasks, addedDuringSave], updated_at: '3' };
          if (row.updated_at !== revision) return { data: [] };
          row = { ...structuredClone(update), updated_at: '4' };
          return { data: [{ updated_at: '4' }] };
        },
        eq(key, value) { if (key === 'updated_at') revision = value; return this; },
        maybeSingle: () => ({ data: structuredClone(row) }),
        update(value) { update = value; return this; }
      };
    } }
  });
  vm.runInContext(syncCode + '\n' + importCode + '\nrefreshableWorkspace = state;', context);
  await context.pullRemote();
  row = { ...row, tasks: [mexico, existing] };
  await context.refreshWorkspace();
  assert.deepEqual(Array.from(state.tasks, task => task.id), ['mexico', 'tire']);

  state.tasks = state.tasks.filter(task => task.id !== 'tire');
  context.saveState();
  await context.pushRemote();
  assert.equal(writes, 2);
  assert.deepEqual(Array.from(row.tasks, task => task.id), ['new', 'mexico']);

  const backup = { 'taskops.overlay.tasks.v1.supabase.a': { tasks: [mexico, existing] } };
  await context.importData({ target: { files: [{ text: async () => JSON.stringify(backup) }] } });
  assert.deepEqual(Array.from(state.tasks, task => task.id), ['tire', 'new', 'mexico']);
});
