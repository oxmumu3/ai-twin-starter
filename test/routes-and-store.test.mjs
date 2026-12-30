import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { mountTwinHost } from '../lib/host.js';
import { registerTwinTools } from '../lib/tools.js';

function createMockConnection() {
  const routes = [];
  return {
    routes,
    fetch: {
      register(spec) {
        routes.push(spec);
        return () => {
          const idx = routes.indexOf(spec);
          if (idx !== -1) routes.splice(idx, 1);
        };
      }
    }
  };
}

async function callRoute(routes, path, method = 'GET', { headers = {}, body } = {}) {
  const entry = routes.find(r => r.path === path && r.methods.includes(method));
  assert.ok(entry, `Route ${method} ${path} must be registered`);
  const req = new Request(`http://127.0.0.1:3000${path}`, {
    method,
    headers,
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined
  });
  return entry.fetch(req);
}

test('Store 0600 secrets, non-destructive legacy import, HTTP security guards, 4 atomic tools & clean dispose', async t => {
  const dshHome = await mkdtemp(join(realpathSync(tmpdir()), 'twin-host-'));
  const legacyDir = join(dshHome, 'profiles', 'desktop', 'data', 'agent-twin-native');
  const projDir = join(dshHome, 'demo-proj');
  await mkdir(legacyDir, { recursive: true });
  await mkdir(join(projDir, 'docs'), { recursive: true });
  await writeFile(join(projDir, 'docs', 'ops.md'), '# 对外排班与口径\n\n支持 7 天免装试用与汇总归因。\n', 'utf8');

  const legacyPath = join(legacyDir, 'state.json');
  const legacyState = {
    serviceEnabled: false,
    project: { title: '旧版工作区', projectId: 'legacy-ws', cwd: projDir },
    adoptedCards: [{ id: 'c1', title: '旧版口径卡', summary: '按 T+1 对账完成口径对齐' }],
    materials: [{ id: 'm1', title: '旧版说明' }]
  };
  const legacySnapshot = JSON.stringify({
    format: 1,
    state: legacyState,
    checksum: createHash('sha256').update(JSON.stringify(legacyState)).digest('hex')
  });
  await writeFile(legacyPath, legacySnapshot, 'utf8');

  const connection = createMockConnection();
  const ctx = new Context();
  ctx.baseUrl = `file://${join(dshHome, 'profiles', 'desktop')}/`;
  const tools = [];
  ctx.provide('tools', { register: tool => tools.push(tool) });
  ctx.provide('connection', connection);
  ctx.provide('workspaceRegistry', { list: () => [{ id: 'ws-1', name: '运营项目', rootPath: projDir }] });

  let hostRuntime = null;
  t.after(async () => {
    await hostRuntime?.dispose?.();
    await ctx.fiber.dispose();
    await rm(dshHome, { recursive: true, force: true });
  });

  hostRuntime = await mountTwinHost(ctx, { stateDirectory: join(dshHome, 'agent-twin'), guestPort: 0 }, {
    fetchImpl: async url => {
      if (String(url).includes('feishu.cn/open-apis/auth/v3/tenant_access_token')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tok-999' }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
  });
  registerTwinTools(ctx, () => hostRuntime);

  // Verify non-destructive legacy import
  assert.equal(hostRuntime.store.getState().legacyImported, true);
  assert.equal(await readFile(legacyPath, 'utf8'), legacySnapshot, 'legacy state.json must remain untouched');

  // Security headers on /api/agent_twin/action
  const csrf = await callRoute(connection.routes, '/api/agent_twin/action', 'POST', {
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
    body: { action: 'set_duty_mode', dutyMode: 'live' }
  });
  assert.equal(csrf.status, 403);

  const badType = await callRoute(connection.routes, '/api/agent_twin/action', 'POST', {
    headers: { 'Content-Type': 'text/plain' },
    body: 'hello'
  });
  assert.equal(badType.status, 415);

  const oversized = await callRoute(connection.routes, '/api/agent_twin/action', 'POST', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'add_rule', text: 'x'.repeat(70000) })
  });
  assert.equal(oversized.status, 413);

  // The button carries the choice returned for this directory, not the raw workspace id.
  const choices = await (await callRoute(connection.routes, '/api/agent_twin/projects')).json();
  // Run full API workflow
  const exRes = await callRoute(connection.routes, '/api/agent_twin/action', 'POST', {
    headers: { 'Content-Type': 'application/json' },
    body: { action: 'start_extraction', candidateId: choices.projects[0].id, autoComplete: true }
  });
  assert.equal(exRes.status, 200);
  const exJson = await exRes.json();
  assert.equal(exJson.ok, true);
  assert.ok(exJson.view.mountedProjects.length >= 1);

  await callRoute(connection.routes, '/api/agent_twin/action', 'POST', {
    headers: { 'Content-Type': 'application/json' },
    body: { action: 'configure_channel', channelId: 'ch-feishu', appId: 'cli_abc_xyz', appSecret: 'sec_very_private_987' }
  });

  // 0600 secrets & zero secret leak in /view
  const secStat = await stat(join(dshHome, 'agent-twin', 'secrets.json'));
  assert.equal(secStat.mode & 0o777, 0o600);
  const viewRes = await callRoute(connection.routes, '/api/agent_twin/view', 'GET');
  const viewText = await viewRes.text();
  assert.equal(viewText.includes('sec_very_private_987'), false, 'view API must NEVER return secret values');

  // Verify the 4 atomic tools (twin_status, twin_publish_workspace, twin_grant_access, twin_inbox)
  const statusTool = tools.find(tool => tool.name === 'twin_status');
  const publishTool = tools.find(tool => tool.name === 'twin_publish_workspace');
  const grantTool = tools.find(tool => tool.name === 'twin_grant_access');
  const inboxTool = tools.find(tool => tool.name === 'twin_inbox');
  assert.ok(statusTool && publishTool && grantTool && inboxTool);

  const statusOut = await statusTool.execute({ askSelfTest: '7天免装试用支持吗' }, { signal: new AbortController().signal });
  assert.equal(statusOut.kind, 'twin_status');
  assert.ok(statusOut.mountedProjects.length >= 1);
  assert.equal(statusOut.selfTestResult.action, 'replied');

  const grantOut = await grantTool.execute({ name: '陈工', role: '数据同事', channel: 'ch-web', mode: 'confirm', days: 7 }, { signal: new AbortController().signal });
  assert.equal(grantOut.kind, 'twin_grant_access');
  assert.ok(grantOut.guestUrl.includes('/g/'));

  await callRoute(connection.routes, '/api/agent_twin/action', 'POST', {
    headers: { 'Content-Type': 'application/json' },
    body: { action: 'simulate_inbound', personId: grantOut.person.id, question: '请说明 7 天免装试用规则' }
  });
  const inboxList = await inboxTool.execute({ action: 'list' }, { signal: new AbortController().signal });
  assert.equal(inboxList.approvals.length, 1);
  // Reuse the real intake binding when simulating the next draft for this same caller.
  const { approvalScope } = hostRuntime.store.getState().approvals[0];
  const resolved = await inboxTool.execute({
    action: 'approve',
    approvalId: inboxList.approvals[0].id,
    saveAsRule: true,
    ruleText: '7天免装试用支持直接回答'
  }, { signal: new AbortController().signal });
  assert.equal(resolved.resolved.action, 'approved');
  assert.equal(resolved.approvals.length, 0);

  // Simulated timeout after submitting an edited draft. Neither a tool replay
  // nor a remote command is allowed to turn it into a second send.
  const { store, engine, channelManager } = hostRuntime;
  const approvalId = 'approval-timeout';
  await store.updateState(st => st.approvals.push({
    id: approvalId, approvalScope, shortCode: 'FAULT', question: '核对规则', draft: '初稿',
    personName: '测试', personId: grantOut.person.id, channel: '网页', tag: '待拍板'
  }));
  await store.updateState(st => st.rules.push({ id: 'undo-me', text: '撤销本地编辑' }), { saveUndo: 'desk' });
  const deliveries = store.getState().deliveries.length;
  const rules = store.getState().rules.length;
  const sent = [];
  channelManager.sendOutbound = async (_person, text) => {
    sent.push(text);
    if (sent.length === 1) throw new Error('synthetic timeout');
    return { delivered: true, channelId: 'ch-web' };
  };
  async function act(options) {
    const response = await callRoute(connection.routes, '/api/agent_twin/action', 'POST', {
      headers: { 'Content-Type': 'application/json' },
      body: { action: 'approve_draft', approvalId, ...options }
    });
    return response.json();
  }
  const failed = await act({ action: 'save_approval_as_rule', customDraft: '修订草稿', ruleText: '新口径' });
  assert.equal(failed.ok, false);
  assert.equal(failed.result.dispatchState, 'unknown');
  assert.equal(failed.view.approvals[0].draft, '修订草稿');
  const retryAttemptId = failed.view.approvals[0].attemptId;
  assert.ok(retryAttemptId);
  assert.equal((await act({})).ok, false);
  const replay = await inboxTool.execute({ action: 'approve', approvalId, saveAsRule: true, ruleText: '新规则' }, {});
  assert.equal(replay.resolved.action, 'pending');
  assert.equal(replay.approvals[0].dispatchState, 'unknown');
  assert.equal(replay.approvals[0].attemptId, undefined);
  for (const kind of ['approve', 'edit', 'rule']) {
    assert.match(await engine.resolveRemoteOwnerCommand({ kind, code: 'FAULT', text: '修改后回复' }), /结果未知/);
  }
  assert.equal(store.getState().deliveries.length, deliveries);
  assert.equal(store.getState().rules.length, rules);
  await store.undoDesk();
  assert.equal(store.getState().approvals[0].attemptId, retryAttemptId);
  assert.equal((await act({})).ok, false);
  assert.deepEqual(sent, ['修订草稿']);
  await store.updateState(st => st.rules.push({ id: 'undo-too', text: '再撤销' }), { saveUndo: 'desk' });
  const resent = await act({ retryAttemptId });
  assert.equal(resent.result.ok, true);
  assert.equal(resent.view.approvals.length, 0);
  assert.equal(resent.view.deliveries.length, deliveries + 1);
  await store.undoDesk();
  assert.equal(store.getState().approvals.length, 0);
  assert.equal(store.getState().deliveries.length, deliveries + 1);
  assert.deepEqual(sent, ['修订草稿', '修订草稿']);

  // Idempotent dispose removes routes & stops guest server cleanly
  await ctx.fiber.dispose();
  await hostRuntime.dispose();
  assert.equal(connection.routes.length, 0);
  assert.equal(hostRuntime.guestServer.getBaseUrl(), '');
});

test('Workspace candidate prioritization, update_person, update_person_note, simulate_inbound, and empty legacy pruning', async t => {
  const dshHome = await mkdtemp(join(realpathSync(tmpdir()), 'twin-ws-sort-'));
  const realProj = join(dshHome, 'Agent');
  const tempProj = join(dshHome, 'dsh-s2-test-workspace.AbCd1234');
  await mkdir(join(realProj, 'docs'), { recursive: true });
  await mkdir(tempProj, { recursive: true });
  await writeFile(join(realProj, 'docs', 'readme.md'), '# 真实业务项目\n\n标准净值按完成时间统计。\n', 'utf8');

  // Seed empty 0-doc legacy project entry in state.json to verify init() pruning
  const stateDir = join(dshHome, 'agent-twin');
  await mkdir(stateDir, { recursive: true });
  await writeFile(join(stateDir, 'state.json'), JSON.stringify({
    format: 2,
    revision: 1,
    lifecycleStage: 'cold',
    scene: 'onboard',
    mountedProjects: [{ id: 'legacy-empty', projectName: 'project', docCount: 0, fileCount: 0, fromLegacy: true }],
    capabilities: [],
    people: [],
    approvals: [],
    deliveries: []
  }), 'utf8');

  const connection = createMockConnection();
  const ctx = new Context();
  ctx.baseUrl = `file://${join(dshHome, 'profiles', 'desktop')}/`;
  ctx.provide('tools', { register: () => {} });
  ctx.provide('connection', connection);
  ctx.provide('workspaceRegistry', {
    list: () => [
      { id: 'ws-temp', name: 'dsh-s2-test-workspace.AbCd1234', rootPath: tempProj },
      { id: 'ws-real', name: 'Agent', rootPath: realProj }
    ]
  });

  let hostRuntime = null;
  t.after(async () => {
    await hostRuntime?.dispose?.();
    await ctx.fiber.dispose();
    await rm(dshHome, { recursive: true, force: true });
  });

  hostRuntime = await mountTwinHost(ctx, { stateDirectory: stateDir, guestPort: 0 });

  // Empty 0-doc legacy fixture must have been pruned on init()
  assert.equal(hostRuntime.store.getState().mountedProjects.length, 0);

  // /view prioritizes real workspace ahead of test workspace and provides scanSummary + scope
  const viewRes = await callRoute(connection.routes, '/api/agent_twin/view', 'GET');
  const viewJson = await viewRes.json();
  assert.equal(viewJson.projects[0].name, 'Agent');
  assert.equal(viewJson.projects[0].docCount, undefined, 'listing does not read any project document');
  assert.ok(Array.isArray(viewJson.projects[0].scope) && viewJson.projects[0].scope.length === 3);
  assert.equal(viewJson.projects[1].isTempWorkspace, true);

  // Interactive 4-step extraction -> fast_forward_extraction -> complete_extraction
  const stRes = await callRoute(connection.routes, '/api/agent_twin/action', 'POST', {
    headers: { 'Content-Type': 'application/json' },
    body: { action: 'start_extraction', candidateId: viewJson.projects[0].id, autoComplete: false }
  });
  const stJson = await stRes.json();
  assert.equal(stJson.result.docCount, 1);
  assert.equal(stJson.view.extractionJob.step, 1);

  const ffRes = await callRoute(connection.routes, '/api/agent_twin/action', 'POST', {
    headers: { 'Content-Type': 'application/json' },
    body: { action: 'fast_forward_extraction' }
  });
  assert.equal((await ffRes.json()).view.extractionJob.status, 'ready');

  await callRoute(connection.routes, '/api/agent_twin/action', 'POST', {
    headers: { 'Content-Type': 'application/json' },
    body: { action: 'complete_extraction', scene: 'desk' }
  });

  // Add person -> update_person -> update_person_note -> simulate_inbound
  const addRes = await callRoute(connection.routes, '/api/agent_twin/action', 'POST', {
    headers: { 'Content-Type': 'application/json' },
    body: { action: 'add_person', name: '林总', role: '客户代表', channel: '免装试用网页', mode: 'confirm', digest: false }
  });
  const personId = (await addRes.json()).result.person.id;

  const updRes = await callRoute(connection.routes, '/api/agent_twin/action', 'POST', {
    headers: { 'Content-Type': 'application/json' },
    body: { action: 'update_person', personId, name: '林总监', mode: 'summary', digest: true }
  });
  assert.equal((await updRes.json()).result.person.name, '林总监');

  const noteRes = await callRoute(connection.routes, '/api/agent_twin/action', 'POST', {
    headers: { 'Content-Type': 'application/json' },
    body: { action: 'update_person_note', personId, note: '仅发汇总口径' }
  });
  assert.equal((await noteRes.json()).view.people[0].note, '仅发汇总口径');

  const simRes = await callRoute(connection.routes, '/api/agent_twin/action', 'POST', {
    headers: { 'Content-Type': 'application/json' },
    body: { action: 'simulate_inbound', personId, question: '请说明标准净值统计口径' }
  });
  const simJson = await simRes.json();
  assert.equal(simJson.result.action, 'pending_approval');
  assert.equal(simJson.view.approvals.length, 1);
});

test('Workspace choice binds one root to the current ordered resources and expires on edits', async t => {
  const scratch = await mkdtemp(join(realpathSync(tmpdir()), 'directories-'));
  const dirs = ['one', 'two', 'three'].map(name => join(scratch, name));
  for (const dir of dirs) await mkdir(dir);
  await writeFile(join(dirs[1], 'note.md'), '# Sample\n汇总时必须按样本日期分别记录对应的项目条目。');
  const ws = { id: 'ws', title: 'Sample', defaultEnvironmentId: 'env' };
  const env = { id: 'env', resources: dirs.map(path => ({ kind: 'dir', path })) };
  const registry = {
    list: () => [ws], get: id => id === ws.id ? ws : undefined,
    environments: { require: () => env, mainDirectory: () => env.resources[0].path }
  };
  const connection = createMockConnection();
  const host = await mountTwinHost({ connection, get: key => key === 'workspaceRegistry' ? registry : undefined }, {}, {
    paths: { rootDir: join(scratch, 'state'), dshHome: scratch, legacyCandidates: [] },
    skipGuestServer: true, fullBloodRunner: false, graphProvider: false, officialConnectors: false, ownerNotifier: false
  });
  t.after(async () => { await host.dispose(); await rm(scratch, { recursive: true, force: true }); });
  const list = async () => (await (await callRoute(connection.routes, '/api/agent_twin/projects')).json()).projects;
  const submit = candidateId => callRoute(connection.routes, '/api/agent_twin/action', 'POST', {
    headers: { 'Content-Type': 'application/json' },
    body: { action: 'start_extraction', candidateId, autoComplete: true }
  });
  const choices = await list();
  assert.equal(choices.length, 3);
  assert.equal((await submit('ws')).status, 400);
  env.resources.reverse();
  assert.equal((await submit(choices[1].id)).status, 400);
  assert.equal(host.store.getState().mountedProjects.length, 0);
  const current = await list();
  assert.equal((await submit(current[1].id)).status, 200);
  assert.deepEqual(host.store.getState().mountedProjects.map(p => p.rootPath), [dirs[1]]);
  const view = (await (await callRoute(connection.routes, '/api/agent_twin/view')).json()).view;
  assert.deepEqual(view.mountedProjects[0].safeFiles.map(f => f.path), ['note.md']);
  assert.equal(view.candidateRules[0].sourceRef, 'note.md#L2');
  assert.equal(view.candidateRules[0].projectId, view.mountedProjects[0].id);
  assert.equal('workspaceBinding' in view.mountedProjects[0], false);
});

test('Workspace upgrade keeps path-only legacy mounts separate from homonyms and moved projects', async t => {
  const scratch = await mkdtemp(join(realpathSync(tmpdir()), 'twin-choice-'));
  const path = name => join(scratch, name, 'notes');
  for (const name of ['draft', 'release', 'moved', 'other/draft']) await mkdir(path(name), { recursive: true });
  const old = { id: 'legacy', title: '笔记', path: path('release') };
  let entries = [old];
  const registry = { list: () => entries, get: id => entries.find(ws => ws.id === id) };
  const connection = createMockConnection();
  const host = await mountTwinHost({ connection, get: k => k === 'workspaceRegistry' ? registry : undefined }, {}, {
    paths: { rootDir: join(scratch, 'state'), dshHome: scratch, legacyCandidates: [] },
    skipGuestServer: true, fullBloodRunner: false, graphProvider: false, officialConnectors: false, ownerNotifier: false
  });
  t.after(async () => { await host.dispose(); await rm(scratch, { recursive: true, force: true }); });
  const list = async () => (await (await callRoute(connection.routes, '/api/agent_twin/projects')).json()).projects;
  const submit = candidateId => callRoute(connection.routes, '/api/agent_twin/action', 'POST', {
    headers: { 'Content-Type': 'application/json' }, body: { action: 'start_extraction', candidateId, autoComplete: true }
  });
  await host.store.updateState(st => st.mountedProjects.push({ id: 'saved', rootPath: old.path, projectName: old.title }));
  const original = JSON.stringify(host.store.getState());
  const envs = new Map();
  registry.environments = {
    get: id => envs.get(id),
    mainDirectory: id => envs.get(id)?.resources[0]?.path
  };
  function set(id, ...paths) {
    envs.set(id, { id, resources: paths.map(path => ({ kind: 'dir', path })), updatedAt: '2026-01-01' });
    return { id, defaultEnvironmentId: id, title: '笔记', path: old.path };
  }
  entries = [set(old.id, old.path), set('other', path('draft')), set('empty'), set('missing', path('release'))];
  envs.delete('missing');
  const initial = await list();
  assert.equal(initial.length, 2);
  assert.ok(initial[0].mounted && !initial[1].mounted);
  assert.match(initial[0].shortSummary, /release\/notes/);
  assert.match(initial[1].shortSummary, /draft\/notes/);
  assert.ok(!JSON.stringify(initial).includes(scratch));
  set(old.id, path('moved'));
  set('other', old.path);
  const moved = await list();
  assert.ok(!moved.some(p => p.mounted));
  assert.ok(moved[1].unavailable);
  for (const choice of [initial[0], initial[1], moved[1]]) assert.equal((await submit(choice.id)).status, 400);
  set(old.id, old.path);
  set('other', path('draft'));
  entries.push(set('third', path('other/draft')));
  const ambiguous = await list();
  assert.ok(ambiguous[0].mounted && ambiguous.slice(1).every(p => p.unavailable));
  set('third', path('draft'));
  assert.ok((await list()).slice(1).every(p => p.unavailable));
  set('third', join(scratch, 'draft'));
  assert.ok((await list())[2].unavailable);
  entries.length = 0;
  assert.deepEqual(await list(), []);
  assert.equal((await submit(initial[0].id)).status, 400);
  assert.equal(JSON.stringify(host.store.getState()), original);
});

test('cold start registers reads immediately, shares initialization, and never queues a write', async t => {
  const root = await mkdtemp(join(realpathSync(tmpdir()), 'twin-boot-'));
  const paths = { rootDir: join(root, 'state'), legacyCandidates: [] };
  const { createTwinStore } = await import('../lib/store.js');
  const store = createTwinStore(paths);
  const connection = createMockConnection();
  const gate = Promise.withResolvers();
  const startup = mountTwinHost({ connection }, {}, {
    paths, store: { ...store, init: async () => { await gate.promise; await store.init(); } },
    skipGuestServer: true, officialConnectors: false
  });
  t.after(async () => {
    gate.resolve();
    await (await startup).dispose();
    await rm(root, { recursive: true, force: true });
  });
  const get = name => callRoute(connection.routes, '/api/agent_twin/' + name);
  const reads = Promise.all([get('view'), get('projects'), get('status')]);
  const action = await callRoute(connection.routes, '/api/agent_twin/action', 'POST', {
    headers: { 'Content-Type': 'application/json' }, body: { action: 'start_extraction', rootPath: root }
  });
  assert.equal(action.status, 503);
  gate.resolve();
  const [view, projects, status] = await reads;
  assert.deepEqual([view.status, projects.status, status.status], [200, 200, 200]);
  assert.deepEqual((await view.json()).projects, []);
  assert.deepEqual((await projects.json()).projects, []);
  const runtime = await startup;
  assert.equal(runtime.store.getState().mountedProjects.length, 0);
  assert.equal(connection.routes.length, 4);
  await runtime.dispose();
  assert.equal(connection.routes.length, 0);
});

test('failed cold start releases pending readers without exposing storage errors or retaining routes', async () => {
  const connection = createMockConnection();
  const gate = Promise.withResolvers();
  const startup = mountTwinHost({ connection }, {}, {
    paths: { rootDir: tmpdir(), legacyCandidates: [] },
    store: { paths: { rootDir: tmpdir() }, init: () => gate.promise },
    skipGuestServer: true, officialConnectors: false
  });
  const read = callRoute(connection.routes, '/api/agent_twin/projects');
  gate.reject(new Error('synthetic path detail'));
  await assert.rejects(startup, /synthetic path detail/);
  const response = await read;
  assert.equal(response.status, 503);
  assert.doesNotMatch(await response.text(), /synthetic path detail/);
  assert.equal(connection.routes.length, 0);
});

test('disposing during startup releases an in-flight project request and never restores a stale route', async () => {
  const gate = Promise.withResolvers();
  const connection = createMockConnection();
  let dispose;
  const startup = mountTwinHost({
    connection, effect: setup => { dispose = setup(); }
  }, {}, {
    paths: { rootDir: tmpdir(), legacyCandidates: [] },
    store: { paths: { rootDir: tmpdir() }, init: () => gate.promise },
    skipGuestServer: true, officialConnectors: false
  });
  const read = callRoute(connection.routes, '/api/agent_twin/projects');
  await dispose();
  assert.equal((await read).status, 503);
  gate.resolve();
  await startup;
  assert.equal(connection.routes.length, 0);
});

test('a failed route reservation rolls back earlier registrations before touching the store', async () => {
  const connection = createMockConnection();
  const register = connection.fetch.register;
  connection.fetch.register = spec => {
    if (spec.path.endsWith('/projects')) throw new Error('route conflict');
    return register(spec);
  };
  let initialized = false;
  await assert.rejects(mountTwinHost({ connection }, {}, {
    paths: { rootDir: tmpdir(), legacyCandidates: [] },
    store: { paths: { rootDir: tmpdir() }, init: async () => { initialized = true; } },
    skipGuestServer: true, officialConnectors: false
  }), /route conflict/);
  assert.equal(initialized, false);
  assert.equal(connection.routes.length, 0);
});
