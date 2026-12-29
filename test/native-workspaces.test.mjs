import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeHost } from '../src/native-host.mjs';

function fixture(t, workspaceRegistry) {
  const routes = new Map();
  const connection = { fetch: { register(route) {
    routes.set(route.path, route);
    return () => routes.delete(route.path);
  } } };
  const ctx = { get: name => ({ connection, workspaceRegistry })[name] };
  const service = { snapshot: async () => ({ revision: 1 }), command: async (_, payload) => payload };
  const host = createNativeHost(ctx, { service });
  t.after(() => host.close());
  return {
    async list() {
      const path = '/api/agent_twin/projects';
      const response = await routes.get(path).fetch(new Request('http://dsh.internal' + path));
      assert.equal(response.status, 200);
      return (await response.json()).projects;
    },
    bind: (workspaceId, cwd) => host.action({
      action: 'configure_project', expectedRevision: 1,
      payload: { workspaceId, cwd, sessionId: 'session' }
    })
  };
}

test('native project binding resolves the current main directory, not a stale path', async t => {
  const list = () => [
    { id: 'a', title: 'Notes', defaultEnvironmentId: 'one', sessionIds: ['session'] },
    { id: 'b', title: 'Notes', defaultEnvironmentId: 'two', path: '/stale' }
  ];
  const dirs = { one: '/draft/notes', two: '/published/notes' };
  const host = fixture(t, { list, environments: { mainDirectory: id => dirs[id] } });
  assert.deepEqual((await host.list()).map(p => [p.id, p.cwd]), [['a', '/draft/notes'], ['b', '/published/notes']]);
  assert.equal((await host.bind('a', '/draft/notes')).cwd, '/draft/notes');
  dirs.one = '/moved/notes';
  await assert.rejects(host.bind('a', '/draft/notes'), { code: 'project_not_authorized' });
});

test('unavailable or malformed environments never fall back to legacy paths or hide valid peers', async t => {
  const rows = ['gone', 'relative', 'valid', 'missing'].map(id => ({ id, defaultEnvironmentId: id, path: '/stale' }));
  rows.push({ id: 'absent', path: '/stale' });
  const environments = { mainDirectory(id) {
    if (id === 'gone') throw new Error('environment removed');
    return { relative: 'relative', valid: '/current' }[id];
  } };
  const host = fixture(t, { list: () => rows, environments });
  assert.deepEqual((await host.list()).map(p => p.id), ['valid']);
  await assert.rejects(host.bind('gone', '/stale'), { code: 'project_not_authorized' });
  assert.deepEqual(await fixture(t, { list: () => [rows[0]] }).list(), []);
});

test('legacy workspace metadata still binds via the original path and session', async t => {
  const host = fixture(t, { list: () => [{ id: 'old', path: '/legacy', sessionIds: ['session'] }] });
  assert.equal((await host.list())[0].cwd, '/legacy');
  assert.equal((await host.bind('old', '/legacy')).sessionId, 'session');
});
