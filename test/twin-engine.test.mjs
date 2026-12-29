import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTwinStore } from '../lib/store.js';
import { createTwinEngine } from '../lib/twin-engine.js';

import { createChannelManager } from '../lib/channels.js';
import { registerTwinRoutes } from '../lib/routes.js';
import { createTwinService } from '../lib/service.js';
import { approvalLabel, submitApproval } from '../src-client/api.js';

async function setupEngineEnv() {
  const root = await mkdtemp(join(tmpdir(), 'twin-engine-'));
  const projDir = join(root, 'proj');
  await mkdir(join(projDir, 'docs'), { recursive: true });
  await writeFile(
    join(projDir, 'docs', 'policy.md'),
    '# 核心指标与异常归因\n\n核心指标按 T+1 对账完成口径核算，统计前自动剔除测试单，仅向外部提供汇总占比趋势。\n',
    'utf8'
  );
  const store = createTwinStore({
    rootDir: join(root, 'twin-state'),
    dshHome: root,
    legacyCandidates: []
  });
  await store.init();
  const outboundCalls = [];
  const engine = createTwinEngine({
    store,
    onDispatchOutbound: async (person, text) => {
      outboundCalls.push({ personId: person.id, text });
      return { delivered: true };
    }
  });
  const scan = await engine.startExtraction({
    rootPath: projDir,
    projectName: '核心经营口径库',
    autoComplete: true
  });
  return { root, projDir, store, engine, scan, outboundCalls };
}

test('per-caller physical isolation, redlines, knowledge gap escalation, daily cap, presence yield, group gate, and off pause', async t => {
  const { root, store, engine, scan, outboundCalls } = await setupEngineEnv();
  t.after(() => rm(root, { recursive: true, force: true }));

  const capIds = scan.capabilities.map(c => c.id);
  await store.updateState(st => {
    st.dutyMode = 'live';
    st.people.push(
      {
        id: 'caller-alice',
        name: 'Alice',
        role: '合作方',
        channel: '免装试用网页',
        mode: 'direct',
        expiry: '长期有效',
        expiresAt: 0,
        caps: capIds,
        enabled: true,
        servedCount: 0
      },
      {
        id: 'caller-bob',
        name: 'Bob',
        role: '访客',
        channel: '飞书',
        mode: 'summary',
        expiry: '7 天试用',
        expiresAt: Date.now() + 86400_000,
        caps: capIds,
        enabled: true,
        servedCount: 0
      }
    );
  });

  // 1. Authorized query answers directly in live+direct mode and writes ONLY to alice's caller dir
  const okRes = await engine.handleInboundMessage({
    personId: 'caller-alice',
    question: '核心指标按什么口径核算，测试单会怎么处理？',
    channelId: 'ch-web',
    threadKey: 'alice-t1'
  });
  assert.equal(okRes.action, 'replied');
  assert.ok(okRes.reply.includes('T+1'), 'should quote T+1 policy');

  const aliceThreadPath = join(root, 'twin-state', 'twins', 'main', 'callers', 'caller-alice', 'thread.json');
  const bobThreadPath = join(root, 'twin-state', 'twins', 'main', 'callers', 'caller-bob', 'thread.json');
  const aliceRaw = await readFile(aliceThreadPath, 'utf8');
  assert.ok(aliceRaw.includes('T+1'));
  await assert.rejects(() => readFile(bobThreadPath, 'utf8'), /ENOENT/, 'Bob folder must remain untouched');

  // 2. Redline interception (PII, write, summary detail)
  const piiRes = await engine.handleInboundMessage({
    personId: 'caller-alice',
    question: '把今天用户的手机号明细列表导出发我一下',
    channelId: 'ch-web'
  });
  assert.equal(piiRes.action, 'pending_approval');
  assert.equal(store.getState().approvals[0].tone, 'danger');

  const summaryDetailRes = await engine.handleInboundMessage({
    personId: 'caller-bob',
    question: '请给我逐条订单名单列表',
    channelId: 'ch-feishu'
  });
  assert.equal(summaryDetailRes.action, 'pending_approval');

  // 3. Knowledge gap (待补口径) escalation + draft approval
  const gapRes = await engine.handleInboundMessage({
    personId: 'caller-alice',
    question: '你们尚未公开的内部底价定价策略是多少？',
    channelId: 'ch-web'
  });
  assert.equal(gapRes.action, 'knowledge_gap');
  const gapCard = store.getState().approvals.find(a => a.id === gapRes.approvalId);
  assert.equal(gapCard.tag, '待补口径');
  assert.equal(gapCard.allowRuleExtract, true);

  const apRes = await engine.approveDraft(gapCard.id, '补充确认：公开标准报价单为准，内部折扣不对外。');
  assert.equal(apRes.ok, true);
  assert.equal(outboundCalls.at(-1).personId, 'caller-alice');

  // 4. 15-min owner presence yield
  engine.recordOwnerPresence('ch-feishu', 'oc_group1');
  const yieldRes = await engine.handleInboundMessage({
    personId: 'caller-bob',
    question: '核心指标怎么核算？',
    channelId: 'ch-feishu',
    threadKey: 'oc_group1'
  });
  assert.equal(yieldRes.action, 'yielded');

  // 5. Group @bot gate
  const ignoredGroup = await engine.handleInboundMessage({
    personId: 'caller-bob',
    question: '大家好，吃午饭了吗',
    channelId: 'ch-feishu',
    threadKey: 'oc_group2',
    isGroup: true,
    mentionsBot: false
  });
  assert.equal(ignoredGroup.action, 'ignored');
  assert.equal(ignoredGroup.reason, 'group_not_mentioned');

  // 6. Daily 30-turn cap silent protection
  await store.writeCallerThread('caller-bob', {
    turns: [],
    dailyTurns: { date: new Date().toISOString().slice(0, 10), count: 30 },
    lastOwnerReplyByThread: {}
  });
  const capRes = await engine.handleInboundMessage({
    personId: 'caller-bob',
    question: '核心指标口径',
    channelId: 'ch-feishu',
    threadKey: 'dm-bob'
  });
  assert.equal(capRes.action, 'rate_limited');

  // 7. Duty mode 'off' graceful pause (no paywalls or redeem codes)
  await store.updateState(st => { st.dutyMode = 'off'; });
  const offRes = await engine.handleInboundMessage({
    personId: 'caller-alice',
    question: '核心指标',
    channelId: 'ch-web'
  });
  assert.equal(offRes.action, 'paused');
  assert.equal(offRes.reply.includes('兑换码'), false);

  // 8. Owner command bar rule + self-test
  const cmdRule = await engine.executeOwnerCommand('加条红线：绝对不能透传客户账号');
  assert.equal(cmdRule.kind, 'rule');
  assert.ok(store.getState().rules.some(r => r.kind === '红线' && r.text.includes('客户账号')));
});

test('interactive 4-step progressive extraction (step 1 -> fastForward -> complete) and clean dispose', async t => {
  const root = await mkdtemp(join(tmpdir(), 'twin-prog-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projDir = join(root, 'proj');
  await mkdir(join(projDir, 'docs'), { recursive: true });
  await writeFile(join(projDir, 'docs', 'guide.md'), '# 增长核数手册\n\n口径统一采用 T+1 净额。\n', 'utf8');

  const store = createTwinStore({ rootDir: join(root, 'twin-state'), dshHome: root, legacyCandidates: [] });
  await store.init();
  const engine = createTwinEngine({ store });

  const scan = await engine.startExtraction({
    rootPath: projDir,
    projectName: '增长核数库',
    mode: 'initial',
    brief: '先报结论再列依据',
    autoComplete: false
  });
  assert.ok(Array.isArray(scan.samplePrompts) && scan.samplePrompts.length === 3);
  assert.equal(store.getState().extractionJob.step, 1);
  assert.equal(store.getState().extractionJob.status, 'running');

  await engine.fastForwardExtraction();
  assert.equal(store.getState().extractionJob.step, 4);
  assert.equal(store.getState().extractionJob.status, 'ready');
  assert.equal(store.getState().lifecycleStage, 'mature');
  assert.ok(store.getState().mountedProjects.length === 1);
  assert.ok(store.getState().rules.some(r => r.text.includes('先报结论再列依据')));

  await engine.completeExtractionJob('desk');
  assert.equal(store.getState().extractionJob, null);
  assert.equal(store.getState().scene, 'desk');

  engine.dispose();
});

// Use real intake so synthetic approvals also carry the original grant and destination.
async function pendingFixture(id, personId) {
  const state = {
    approvals: [], deliveries: [], rules: [], capabilities: [], channels: [{ id: 'ch-feishu', enabled: true }],
    people: [{ id: personId, name: '访客', channel: '飞书', enabled: true, servedCount: 0 }]
  };
  const store = { getState: () => state, updateState: async fn => fn(state),
    allSecretValues: () => [], readCallerThread: async () => null };
  const intake = createTwinEngine({ store });
  try {
    await intake.handleInboundMessage({ personId, channelId: 'ch-feishu', question: '请导出手机号明细' });
    Object.assign(state.approvals[0], { id, shortCode: 'FREE', draft: '原稿' });
    return state;
  } finally {
    intake.dispose();
  }
}

test('approval preserves edited replies on rejection or uncertainty and never resends on stale attempts', async t => {
  for (const scenario of ['accepted', 'rejected', 'missing', 'timeout', 'no-receipt', 'archived', 'saved-thread-failed']) {
    const state = await pendingFixture('pending', 'caller');
    if (scenario === 'missing') state.people = [];
    if (scenario === 'archived') Object.assign(state.approvals[0], { isPublicLobby: true, visitorId: 'guest' });
    let calls = 0, turns = 0, reviewed = 0
    const store = { getState: () => state, updateState: async fn => fn(state),
      appendVisitorTurn: async () => { reviewed++ },
      appendCallerTurn: async () => { if (scenario === 'saved-thread-failed') throw Error('disk full'); turns++ } }
    const options = { store, logger:{warn(){}}, onDispatchOutbound: async () => {
      calls++
      if (scenario === 'timeout') throw Error('network timeout')
      if (scenario === 'no-receipt') return undefined
      return {delivered:scenario !== 'rejected' || calls > 1}
    } }
    const engine = createTwinEngine(options)
    t.after(() => engine.dispose())
    const res = await engine.approveDraft('pending','新草稿')
    if (scenario === 'accepted' || scenario === 'archived') {
      assert.equal(res.ok, true)
      assert.equal(state.approvals.length, 0)
      assert.equal(state.deliveries.length, 1)
      assert.equal(calls, scenario === 'accepted' ? 1 : 0)
      assert.equal(turns, calls)
      assert.equal(reviewed, 1-calls)
      assert.doesNotMatch(res.statusLabel, /已送达|已读/)
      continue
    }
    assert.equal(res.ok, false, scenario)
    assert.equal(res.dispatchState, ['rejected', 'missing'].includes(scenario) ? 'failed' : 'unknown')
    assert.equal(state.approvals[0].draft, '新草稿')
    assert.equal(state.approvals[0].dispatchState, res.dispatchState)
    assert.equal(state.deliveries.length, 0)
    assert.equal(turns, 0)
    assert.equal(state.people[0]?.servedCount || 0, 0)
    const count = calls
    const restarted = createTwinEngine(options)
    t.after(() => restarted.dispose())
    for (const kind of ['approve','edit','rule']) {
      const msg = await restarted.resolveRemoteOwnerCommand({kind,code:'FREE',text:'另一个内容'})
      assert.doesNotMatch(msg, /已回复|已拍板发出|已按你的修改发出/)
    }
    assert.deepEqual(state.rules,[])
    assert.equal(calls,count)
    assert.equal(state.approvals[0].draft,'新草稿')
    if (scenario === 'rejected') {
      const attemptId = state.approvals[0].attemptId
      const retry = await restarted.approveDraft('pending', null, {retryAttemptId:attemptId})
      assert.equal(retry.ok,true)
      assert.equal(calls,2)
      assert.equal(turns,1)
    }
  }
})

test('double approval and dismiss while dispatching cannot erase or duplicate the pending reply', async t => {
  let release, calls=0
  const state = await pendingFixture('x', 'a');
  const store = {getState:()=>state,updateState:async fn=>fn(state),appendCallerTurn:async()=>{}}
  const engine = createTwinEngine({store,onDispatchOutbound:()=>new Promise(resolve=>{calls++;release=resolve})})
  t.after(()=>engine.dispose())
  const first=engine.approveDraft('x')
  await new Promise(resolve=>setImmediate(resolve))
  const second=await engine.approveDraft('x')
  assert.equal(second.ok,false)
  await assert.rejects(()=>engine.dismissApproval('x'))
  assert.equal(state.approvals.length,1)
  release({delivered:true})
  assert.equal((await first).ok,true)
  assert.equal(calls,1)
  assert.equal(state.deliveries.length,1)
})

async function approvalDesk(t) {
  const root = await mkdtemp(join(tmpdir(), 'twin-approval-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sent = [];
  let event = 0;
  async function open(receipt = { ok: true }, knowledgeProviders) {
    const store = createTwinStore({ rootDir: join(root, 'state'), dshHome: root, legacyCandidates: [] });
    await store.init();
    const engine = createTwinEngine({ store, knowledgeProviders, onDispatchOutbound: (...args) => channelManager.sendOutbound(...args) });
    const channelManager = createChannelManager({
      store, engine, ackDelayMs: 0,
      createWebSocket: () => assert.fail('unexpected connection'),
      fetchImpl: async (_url, init) => {
        sent.push(JSON.parse(init.body));
        return Response.json(typeof receipt === 'function' ? await receipt() : receipt);
      }
    });
    const routes = new Map();
    const dispose = registerTwinRoutes({
      ctx: {}, connection: { fetch: { register: r => { routes.set(r.path, r.fetch); } } },
      store, engine, channelManager
    });
    t.after(() => { dispose(); engine.dispose(); });
    async function act(action, params = {}) {
      const path = '/api/agent_twin/action';
      const response = await routes.get(path)(new Request('https://desk.invalid' + path, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, ...params })
      }));
      const body = await response.json();
      assert.ok(body.view, body.error);
      return body;
    }
    async function add(room, name) {
      return (await act('add_person', {
        name, channel: 'ch-slack', mode: 'confirm', bindMode: 'group_allow', externalChatId: room,
        groupMemberMode: 'allowlist_only', allowedSenderIds: ['sky'], caps: ['cap-a']
      })).result.person.id;
    }
    async function ask(room = 'room-A') {
      const result = await channelManager.handleExternalEvent('ch-slack', {
        eventId: 'ask-' + ++event, senderId: 'sky', chatId: room, chatType: 'group', mentionsBot: true,
        text: '请问星砂工坊琉璃笔的交期？', replyContext: { channel: room, threadTs: 'post-' + event }
      });
      assert.equal(result.action, 'knowledge_gap');
      return result.approvalId;
    }
    async function command(text) {
      const result = await channelManager.handleExternalEvent('ch-slack', {
        eventId: 'cmd-' + ++event, isOwner: true, chatType: 'dm', text
      });
      assert.equal(result.action, 'owner_command_handled');
      return result.reply;
    }
    return { store, engine, channelManager, act, add, ask, command, service: createTwinService({ store, engine, channelManager }) };
  }
  const desk = await open();
  await desk.store.updateState(s => {
    Object.assign(s.channels.find(c => c.id === 'ch-slack'), { enabled: true, configured: true });
    s.capabilities.push({ id: 'cap-a', enabled: true, name: '样品' });
  });
  await desk.store.updateChannelSecret('ch-slack', { appSecret: 'synthetic-only' });
  const personId = await desk.add('room-A', '青禾');
  return { ...desk, sent, personId, open };
}

const edit = '蓝色样品预计周三交付';
for (const [scenario, action, changes] of [
  ['pause', 'toggle_person', { enabled: false }],
  ['channel switch', 'update_person', { channel: 'ch-web' }],
  ['group rebind', 'update_person', { bindMode: 'group_allow', externalChatId: 'room-B' }],
  ['member removal', 'update_person', { bindMode: 'group_allow', allowedSenderIds: ['cloud'] }],
  ['grant removal', 'update_person_caps', { caps: [] }],
  ['cap disabled', 'toggle_capability', { capId: 'cap-a', enabled: false }],
  ['channel disabled', 'toggle_channel', { channelId: 'ch-slack', enabled: false }]
]) {
  test('approval: block stale draft after ' + scenario, async t => {
    const d = await approvalDesk(t);
    const approvalId = await d.ask();
    await d.act(action, { personId: d.personId, ...changes });
    const { act, store } = await d.open();
    const before = store.getState();
    const count = before.rules.length;
    const result = await act('save_approval_as_rule', { approvalId, customDraft: edit });
    const s = store.getState();
    assert.deepEqual([result.ok, d.sent.length, s.approvals.length, s.people[0].servedCount,
      s.deliveries.length, s.rules.length - count], [false, 0, 1, 0, 0, 0]);
    assert.equal(result.view.approvals[0].draft, edit);
    assert.match(result.error, /未发出/);
    assert.equal((await store.readCallerThread(d.personId)).turns.length, 0);
    const pending = (await d.open()).store.getState().approvals[0];
    assert.equal(pending.id, approvalId);
    assert.equal(pending.draft, edit);
    assert.equal(pending.dispatchState, 'failed');
  });
}

test('approval: undo of note keeps a later incoming draft and never reopens a sent reply', async t => {
  const d = await approvalDesk(t);
  await d.act('update_person_note', { personId: d.personId, note: '水彩' });
  await d.act('update_person_note', { personId: d.personId, note: '素描' });
  const approvalId = await d.ask();
  const undone = await d.act('undo_desk');
  assert.equal(d.store.getState().people[0].note, '水彩');
  assert.deepEqual(undone.view.approvals.map(a => a.id), [approvalId]);
  const res = await d.act('approve_draft', { approvalId, customDraft: edit });
  assert.equal(res.result.dispatchState, 'accepted');
  assert.equal((await d.act('undo_desk')).view.approvals.length, 0);
  assert.deepEqual(d.sent, [{ channel: 'room-A', text: edit, thread_ts: 'post-1' }]);
  assert.equal((await d.open()).store.getState().deliveries.length, 1);
});

for (const cmd of ['批准', '改 #ABCD：蓝色样品', '忽略 #ABCD', '记规矩 #ABCD：寄样前先确认']) {
  test('approval: ambiguous owner command ' + cmd, async t => {
    const d = await approvalDesk(t);
    const a = await d.ask();
    await d.add('room-B', '云朵');
    const b = await d.ask('room-B');
    await d.store.updateState(s => {
      for (const card of s.approvals) card.shortCode = 'ABCD';
    });
    const rules = d.store.getState().rules.length;
    const reply = await d.command(cmd);
    const s = d.store.getState();
    assert.deepEqual([d.sent.length, s.approvals.map(x => x.id), s.rules.length - rules], [0, [b, a], 0]);
    assert.match(reply, /服务台/);
  });
}

test('approval: expired access stays pending in the service without saving a rule', async t => {
  const d = await approvalDesk(t);
  const approvalId = await d.ask();
  await d.store.updateState(s => { s.people[0].expiresAt = 1; });
  const res = await d.service.resolveApproval({ approvalId, draft: edit, saveAsRule: true, ruleText: edit });
  assert.deepEqual([res.action, d.sent.length, d.store.getState().rules.some(r => r.text === edit)], ['pending', 0, false]);
});

test('approval: a replacement web invitation cannot receive an old private answer', async t => {
  const d = await approvalDesk(t);
  const personId = (await d.act('add_person', { name: '南星', channel: 'ch-web' })).result.person.id;
  const { approvalId } = await d.engine.handleInboundMessage({ personId, question: '琉璃笔何时能寄样？' });
  await d.act('regenerate_invite', { personId });
  const res = await d.act('approve_draft', { approvalId, customDraft: edit });
  assert.equal(res.ok, false);
  assert.equal(res.view.approvals[0].draft, edit);
  assert.equal((await d.store.readCallerThread(personId)).turns.length, 0);
});

test('approval: desk keeps edit, stale click cannot retry, restored access sends only once', async t => {
  const d = await approvalDesk(t);
  await d.ask();
  const original = d.store.getState().approvals[0];
  await d.act('toggle_person', { personId: d.personId, enabled: false });
  const notices = [];
  await submitApproval(d.act, original, text => notices.push(text), { customDraft: edit, ruleText: edit });
  assert.match(notices.at(-1), /未发出/);
  const resumed = await d.open();
  const { view } = await resumed.act('toggle_person', { personId: d.personId, enabled: true });
  const saved = view.approvals[0];
  assert.equal(approvalLabel(saved), '重试发送');
  await submitApproval(resumed.act, original, text => notices.push(text));
  assert.equal(d.sent.length, 0);
  await submitApproval(resumed.act, saved, text => notices.push(text));
  assert.match(notices.at(-1), /通道已受理，未确认对方收到/);
  assert.equal((await resumed.service.listInbox()).approvals.length, 0);
  await submitApproval(resumed.act, saved, text => notices.push(text));
  assert.deepEqual(d.sent, [{ channel: 'room-A', text: edit, thread_ts: 'post-1' }]);
  const again = await d.open();
  assert.equal((await again.store.readCallerThread(d.personId)).turns[0].reply, edit);
  assert.equal(again.store.getState().people[0].servedCount, 1);
});

test('approval: unknown receipt followed by access change cannot become a definite failure or resend', async t => {
  const d = await approvalDesk(t);
  const approvalId = await d.ask();
  const lost = await d.open({});
  const first = await lost.act('approve_draft', { approvalId, customDraft: edit });
  assert.equal(first.result.dispatchState, 'unknown');
  const saved = first.view.approvals[0];
  const next = await d.open();
  await next.act('toggle_person', { personId: d.personId, enabled: false });
  const retry = await next.act('approve_draft', { approvalId, retryAttemptId: saved.attemptId, customDraft: '改稿' });
  assert.deepEqual([retry.ok, retry.result.dispatchState, d.sent.length], [false, 'unknown', 1]);
  const card = (await d.open()).store.getState().approvals[0];
  assert.equal(card.draft, edit);
  assert.equal(card.attemptId, saved.attemptId);
  assert.match(card.dispatchLabel, /未知/);
});

test('approval: explicit code selects the older request and keeps the other person pending', async t => {
  const d = await approvalDesk(t);
  await d.ask();
  await d.add('room-B', '云朵');
  const other = await d.ask('room-B');
  await d.store.updateState(s => {
    s.approvals[0].shortCode = '5678';
    s.approvals[1].shortCode = 'ABCD';
  });
  assert.match(await d.command('改 #ABCD：' + edit), /青禾/);
  assert.deepEqual(d.sent, [{ channel: 'room-A', text: edit, thread_ts: 'post-1' }]);
  assert.deepEqual(d.store.getState().approvals.map(a => a.id), [other]);
});

test('approval: unbound legacy card is retained for manual review', async t => {
  const d = await approvalDesk(t);
  const approvalId = await d.ask();
  await d.store.updateState(s => { delete s.approvals[0].approvalScope; });
  const res = await (await d.open()).act('approve_draft', { approvalId });
  assert.deepEqual([res.ok, d.sent.length, res.view.approvals.length], [false, 0, 1]);
  assert.match(res.error, /核对原对话/);
});

test('approval: late acceptance belongs to the original group, never the newly linked web visitor', async t => {
  const d = await approvalDesk(t);
  const approvalId = await d.ask();
  const next = await d.open(async () => {
    await next.act('update_person', { personId: d.personId, channel: 'ch-web', name: '南星' });
    return { ok: true };
  });
  const res = await next.act('approve_draft', { approvalId, customDraft: edit });
  assert.deepEqual(d.sent, [{ channel: 'room-A', text: edit, thread_ts: 'post-1' }]);
  assert.equal(res.result.dispatchState, 'accepted');
  const again = await d.open();
  const s = again.store.getState();
  const thread = await again.store.readCallerThread(d.personId);
  assert.deepEqual([s.approvals.length, s.deliveries.length, s.people[0].servedCount, thread.turns.length], [0, 1, 0, 0]);
  assert.equal(s.deliveries[0].who, '青禾');
  assert.ok(!s.deliveries[0].personId);
  assert.match(res.result.statusLabel, /原通道已受理/);
  await assert.rejects(again.engine.approveDraft(approvalId), /已处理/);
  assert.equal(d.sent.length, 1);
});

test('approval: invitation change queued ahead of the web append leaves the draft pending', async t => {
  const d = await approvalDesk(t);
  const personId = (await d.act('add_person', { name: '南星', channel: 'ch-web' })).result.person.id;
  const { approvalId } = await d.engine.handleInboundMessage({ personId, question: '寄样时间？' });
  const append = d.store.appendCallerTurn;
  d.store.appendCallerTurn = async (...args) => {
    await d.act('regenerate_invite', { personId });
    return append(...args);
  };
  const res = await d.act('approve_draft', { approvalId, customDraft: edit });
  assert.deepEqual([res.ok, res.view.approvals.length, res.view.deliveries.length], [false, 1, 0]);
  assert.equal((await d.store.readCallerThread(personId)).turns.length, 0);
});

for (const revoke of [false, true]) {
  test('approval: automatic reply with mid-turn revocation ' + revoke, async t => {
    const d = await approvalDesk(t);
    await d.act('set_duty_mode', { dutyMode: 'live' });
    await d.act('update_person_mode', { personId: d.personId, mode: 'direct' });
    const next = await d.open({ ok: true }, [{ query: async () => {
      if (revoke) await next.act('update_person_caps', { personId: d.personId, caps: [] });
      return [{ title: '样品', summary: edit }];
    } }]);
    const res = await next.channelManager.handleExternalEvent('ch-slack', {
      eventId: 'automatic', senderId: 'sky', chatId: 'room-A', chatType: 'group', mentionsBot: true,
      text: '琉璃笔何时能寄样？', replyContext: { channel: 'room-A', threadTs: 'post-auto' }
    });
    const s = next.store.getState();
    assert.deepEqual([res.action, d.sent.length, s.approvals.length, s.deliveries.length],
      revoke ? ['pending_approval', 0, 1, 0] : ['replied', 1, 0, 1]);
    if (!revoke) assert.match(d.sent[0].text, /周三/);
  });
}

test('approval: blocked retry never persists a new body over an uncertain attempt, even between writes', async t => {
  const d = await approvalDesk(t);
  const approvalId = await d.ask();
  const lost = await d.open({});
  const first = await lost.act('approve_draft', { approvalId, customDraft: edit });
  const { attemptId } = first.view.approvals[0];
  await lost.act('toggle_person', { personId: d.personId, enabled: false });
  const update = lost.store.updateState;
  const durable = [];
  lost.store.updateState = async (...args) => {
    const result = await update(...args);
    const card = (await d.open()).store.getState().approvals[0];
    durable.push([card?.draft, card?.attemptId, card?.dispatchState]);
    return result;
  };
  await lost.act('approve_draft', { approvalId, retryAttemptId: attemptId, customDraft: '新稿' });
  assert.ok(durable.length);
  for (const card of durable) assert.deepEqual(card, [edit, attemptId, 'unknown']);
  assert.equal(d.sent.length, 1);
});

test('approval: unchanged web invite accepts the edited draft once, dismissal is still reversible', async t => {
  const d = await approvalDesk(t);
  const personId = (await d.act('add_person', { name: '南星', channel: 'ch-web' })).result.person.id;
  const { approvalId } = await d.engine.handleInboundMessage({ personId, question: '请导出手机号明细' });
  await d.act('dismiss_approval', { approvalId });
  const undo = await d.act('undo_desk');
  assert.equal(undo.view.approvals[0].id, approvalId);
  assert.ok(!('approvalScope' in undo.view.approvals[0]));
  const next = await d.open();
  const res = await next.act('approve_draft', { approvalId, customDraft: edit });
  assert.equal(res.result.statusLabel, '已写入访客对话');
  assert.deepEqual((await next.store.readCallerThread(personId)).turns.map(t => t.reply), [edit]);
  assert.equal(d.sent.length, 0);
});

test('a stale ignore cannot discard an uncertain group reply after restart', async t => {
  const desk = await approvalDesk(t);
  const approvalId = await desk.ask();
  const lost = await desk.open({});
  const first = await lost.act('approve_draft', { approvalId, customDraft: edit });
  const card = first.view.approvals[0];
  assert.equal(card.dispatchState, 'unknown');
  const next = await desk.open();
  await assert.rejects(next.act('dismiss_approval', { approvalId }), /发送状态已变化/);
  await assert.rejects(next.service.resolveApproval({ action: 'dismiss', approvalId }), /发送状态已变化/);
  await assert.rejects(next.act('dismiss_approval', { approvalId, attemptId: 'different' }), /发送状态已变化/);
  const cold = await desk.open();
  assert.equal(cold.service.listInbox().approvals[0].draft, edit);
  const removed = await cold.act('dismiss_approval', { approvalId, attemptId: card.attemptId });
  assert.equal(removed.view.approvals.length, 0);
  assert.equal(desk.sent.length, 1);
});

test('an older dismissal cannot remove a replacement attempt or another question', async t => {
  const desk = await approvalDesk(t);
  const approvalId = await desk.ask();
  const other = await desk.ask();
  await desk.act('toggle_person', { personId: desk.personId, enabled: false });
  const send = customDraft => ({ approvalId, customDraft });
  const first = await desk.act('approve_draft', send('第一版'));
  const prior = first.view.approvals.find(x => x.id === approvalId);
  const next = await desk.open();
  await next.act('approve_draft', { ...send('已修改'), retryAttemptId: prior.attemptId });
  await assert.rejects(next.act('dismiss_approval', { approvalId, attemptId: prior.attemptId }), /发送状态已变化/);
  const saved = (await desk.open()).service.listInbox().approvals;
  assert.equal(saved.find(x => x.id === approvalId).draft, '已修改');
  assert.ok(saved.some(x => x.id === other && !x.attemptId));
  assert.equal(desk.sent.length, 0);
});

test('group intake uses a unique channel and room ID, never the display name or a stale handle', async t => {
  const desk = await approvalDesk(t);
  await desk.store.updateState(s => { s.people[0].channelHandle = 'Friday'; });
  const event = {
    eventId: 'unrelated', senderId: 'sky', chatId: 'room-B', chatName: 'Friday', chatType: 'group',
    mentionsBot: true, text: '样品何时交付？', replyContext: { channel: 'room-B', threadTs: 'other' }
  };
  const receive = e => desk.channelManager.handleExternalEvent('ch-slack', e);
  assert.equal((await receive(event)).action, 'ignored');
  assert.equal((await receive({ ...event, eventId: 'old', chatId: 'Friday' })).action, 'ignored');
  assert.equal(desk.store.getState().approvals.length, 0);
  const id = await desk.ask('room-A');
  assert.equal(desk.store.getState().approvals[0].id, id);
  await desk.store.updateState(s => { s.people.push({ ...s.people[0], id: 'another' }); });
  assert.equal((await receive({ ...event, eventId: 'ambiguous', chatId: 'room-A' })).action, 'ignored');
  assert.equal(desk.store.getState().approvals.length, 1);
  assert.equal(desk.sent.length, 0);
});

test('group intake ignores a conflicting destination on a reply thread', async t => {
  const desk = await approvalDesk(t);
  const event = { eventId: 'mismatch', senderId: 'sky', chatId: 'room-A', chatType: 'group',
    mentionsBot: true, text: '何时交付？', replyContext: { channel: 'room-B', threadTs: 'post-other' } };
  assert.equal((await desk.channelManager.handleExternalEvent('ch-slack', event)).action, 'ignored');
  assert.equal(desk.store.getState().approvals.length, 0);
  assert.equal(desk.sent.length, 0);
});
