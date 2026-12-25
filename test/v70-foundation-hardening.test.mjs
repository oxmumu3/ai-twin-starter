import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import { mountTwinHost } from '../lib/host.js';
import { createChannelManager } from '../lib/channels.js';
import { createTwinStore } from '../lib/store.js';
import { createTwinEngine } from '../lib/twin-engine.js';
import {
  extractCandidateRulesFromDocs,
  materializeScopedWorkspace,
  resolveCapabilityPathPolicy,
  scanProjectDirectory
} from '../lib/scanner.js';

const PKG_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function createRouteHarness(root) {
  const ctx = new Context();
  ctx.baseUrl = `file://${root}/`;
  const routes = new Map();
  ctx.provide('connection', {
    fetch: {
      register(def) {
        routes.set(def.path, def);
        return () => routes.delete(def.path);
      }
    }
  });

  async function callAction(payload) {
    const def = routes.get('/api/agent_twin/action');
    assert.ok(def, 'missing /api/agent_twin/action route');
    const req = new Request('http://127.0.0.1:19480/api/agent_twin/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const res = await def.fetch(req);
    const json = await res.json();
    return { status: res.status, json };
  }

  async function callView() {
    const def = routes.get('/api/agent_twin/view');
    assert.ok(def, 'missing /api/agent_twin/view route');
    const res = await def.fetch(new Request('http://127.0.0.1:19480/api/agent_twin/view'));
    return res.json();
  }

  return { ctx, routes, callAction, callView };
}

test('v0.7.0 Pillar 1: Real distillation, candidateRules sourceRef adoption, delta stale marking & duplicate owner prefix fix', async t => {
  const root = await mkdtemp(join(tmpdir(), 'twin-v70-p1-'));
  const projDir = join(root, 'workspace-alpha');
  await mkdir(join(projDir, 'docs'), { recursive: true });
  await mkdir(join(projDir, 'data'), { recursive: true });
  await mkdir(join(projDir, 'scripts'), { recursive: true });

  await writeFile(
    join(projDir, 'docs', 'policy-handbook.md'),
    [
      '# 指标与协作红线手册',
      '',
      '1. 凡涉及单渠道未定稿返点与商务底价，一律先挂起待负责人确认，严禁对外直接承诺。',
      '2. 默认核算口径统一按 T+1 自然日剔除退款后净额统计。',
      '3. 常规周度汇总支持直接对外同步。'
    ].join('\n'),
    'utf8'
  );
  await writeFile(join(projDir, 'data', 'weekly.csv'), 'week,roi\nW01,1.28\n', 'utf8');
  await writeFile(join(projDir, 'scripts', 'calc_summary.py'), 'print("readonly ok")\n', 'utf8');

  // 1) Verify scanner extracts candidate rules with real sourceRef & avoids duplicate ownerName prefix
  const directScan = await scanProjectDirectory(projDir, {
    ownerName: '牛村木木山',
    projectName: '牛村木木山 · 增长分析台'
  });
  assert.ok(!directScan.draftProfile.name.includes('牛村木木山 · 牛村木木山'), `unexpected duplicate prefix: ${directScan.draftProfile.name}`);
  assert.ok(directScan.availablePaths.some(p => p.path === 'docs/'), 'availablePaths must include docs/');
  assert.ok(directScan.safeFiles.some(f => f.path === 'docs/policy-handbook.md'), 'safeFiles must include docs/policy-handbook.md');
  assert.ok(directScan.candidateRules.length >= 2, 'must extract redline & default policy candidates from markdown');
  assert.match(directScan.candidateRules[0].sourceRef, /^docs\/policy-handbook\.md#L\d+$/);

  let distillCalls = 0;
  const { ctx, callAction, callView } = createRouteHarness(root);
  const runtime = await mountTwinHost(ctx, { guestPort: 0 }, {
    paths: { rootDir: join(root, 'twin-state'), dshHome: root, legacyCandidates: [] },
    officialConnectors: false,
    graphProvider: false,
    ownerNotifier: false,
    fullBloodRunner: {
      isAvailable: () => true,
      invalidateSessions: () => {},
      async runProjectDistillation({ scan }) {
        distillCalls += 1;
        return {
          ok: true,
          profile: {
            ...scan.draftProfile,
            bio: `第 ${distillCalls} 轮模型深度蒸馏简介`
          },
          capabilities: scan.capabilities.map((c, idx) => ({
            ...c,
            scopeMode: 'scoped',
            scopePaths: idx === 0 ? ['docs/'] : ['docs/', 'data/'],
            allowScripts: idx !== 0
          })),
          candidateRules: [
            {
              id: `cand-llm-${distillCalls}`,
              kind: 'redline',
              text: '未经脱敏的渠道原始合同附件一律先转待拍板，不直接外发',
              sourcePath: 'docs/policy-handbook.md',
              sourceLine: 3,
              sourceRef: 'docs/policy-handbook.md#L3'
            }
          ]
        };
      }
    }
  });

  t.after(async () => {
    await runtime.dispose();
    await ctx.fiber.dispose();
    await rm(root, { recursive: true, force: true });
  });

  await runtime.engine.startExtraction({
    rootPath: projDir,
    ownerName: '牛村木木山',
    projectName: '牛村木木山的工作台',
    autoComplete: true
  });
  assert.equal(distillCalls, 1, 'initial extraction must invoke real fullBloodRunner distillation');

  const initialView = (await callView()).view;
  assert.ok(!initialView.twinProfile.name.includes('牛村木木山 · 牛村木木山'));
  assert.ok(initialView.candidateRules.length >= 2, 'candidateRules must be surfaced for owner confirmation');

  // Adopt one candidate rule and verify it transfers to active rules with provenance
  const targetCand = initialView.candidateRules[0];
  const adoptRes = await callAction({ action: 'adopt_candidate_rule', candidateId: targetCand.id });
  assert.equal(adoptRes.status, 200);
  const adoptedRule = adoptRes.json.view.rules.find(r => r.text === targetCand.text);
  assert.ok(adoptedRule, 'adopted rule must appear in active rules');
  assert.ok(adoptedRule.sourceRef.startsWith('docs/policy-handbook.md#L'), 'adopted rule must retain sourceRef');
  assert.equal(adoptedRule.sourcePath, 'docs/policy-handbook.md');
  assert.equal(adoptedRule.stale, false);

  // Dismiss one candidate rule and adopt remaining
  if (adoptRes.json.view.candidateRules.length > 0) {
    const toDismiss = adoptRes.json.view.candidateRules[0];
    const disRes = await callAction({ action: 'dismiss_candidate_rule', candidateId: toDismiss.id });
    assert.equal(disRes.status, 200);
    assert.ok(!disRes.json.view.candidateRules.some(c => c.id === toDismiss.id));
  }
  await callAction({ action: 'adopt_all_candidate_rules' });

  // Modify source file + add new top-level dir -> recheck_delta must flag adopted rule as stale
  await new Promise(r => setTimeout(r, 25));
  await writeFile(
    join(projDir, 'docs', 'policy-handbook.md'),
    '# 指标与协作红线手册（V2 修订）\n\n1. 返点审批阈值调整为季度对账后再确认。\n',
    'utf8'
  );
  await mkdir(join(projDir, 'playbooks'), { recursive: true });
  await writeFile(join(projDir, 'playbooks', 'new-faq.md'), '# 新增常见问题\n\n支持按周导出汇总。\n', 'utf8');

  const deltaRes = await callAction({ action: 'recheck_delta' });
  assert.equal(deltaRes.status, 200);
  assert.ok(deltaRes.json.result.hasDelta || deltaRes.json.result.hasChanges, 'delta check must detect modified & added docs');
  const staleRule = deltaRes.json.view.rules.find(r => r.id === adoptedRule.id);
  assert.equal(staleRule?.stale, true, 'modified source doc must mark derived rule stale: true');

  // Confirm delta upgrade -> must re-run fullBlood distillation, refresh availablePaths, and clear stale
  const upgRes = await callAction({ action: 'confirm_delta_upgrade', projectId: initialView.mountedProjects[0].id });
  assert.equal(upgRes.status, 200);
  assert.equal(distillCalls, 2, 'confirm_delta_upgrade must re-run fullBloodRunner distillation');
  assert.ok(upgRes.json.view.mountedProjects[0].availablePaths.some(p => p.path === 'playbooks/'), 'availablePaths must refresh after delta upgrade');
  const refreshedRule = upgRes.json.view.rules.find(r => r.id === adoptedRule.id);
  assert.equal(refreshedRule?.stale, false, 'confirm_delta_upgrade must clear stale flag after resync');
});

test('v0.7.0 Pillar 2: resolveCapabilityPathPolicy closes every() scope leak & allowScripts physically excludes scripts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'twin-v70-p2-'));
  const projDir = join(root, 'proj');
  await mkdir(join(projDir, 'docs'), { recursive: true });
  await mkdir(join(projDir, 'data'), { recursive: true });
  await mkdir(join(projDir, 'scripts'), { recursive: true });

  await writeFile(join(projDir, 'docs', 'public.md'), '# 公开口径\n\n净营收定义。\n', 'utf8');
  await writeFile(join(projDir, 'data', 'sensitive_cost.csv'), 'channel,cost\nA,99999\n', 'utf8');
  await writeFile(join(projDir, 'scripts', 'calc_roi.py'), 'print(1+1)\n', 'utf8');

  const scan = await scanProjectDirectory(projDir, { projectName: '目录权限测试' });

  // Case A: Cap 1 restricted to ['docs/'], Cap 2 is scoped with empty [] -> MUST NOT leak data/ or scripts/
  const leakCheckPolicy = resolveCapabilityPathPolicy([
    { id: 'c1', enabled: true, scopeMode: 'scoped', scopePaths: ['docs/'], allowScripts: false },
    { id: 'c2', enabled: true, scopeMode: 'scoped', scopePaths: [], allowScripts: false }
  ]);
  assert.equal(leakCheckPolicy.restrictByPaths, true, 'must stay restricted instead of falling open via every()');
  assert.deepEqual(leakCheckPolicy.unionPaths, ['docs/']);

  const { sandboxDir: scopedDir1 } = await materializeScopedWorkspace({
    rootDir: root,
    scopeKey: 'caller-no-leak',
    mountedProjects: [{
      id: 'proj-1',
      projectName: '目录权限测试',
      rootPath: projDir,
      safeFiles: scan.safeFiles
    }],
    capabilities: [
      { id: 'c1', projectId: 'proj-1', enabled: true, scopeMode: 'scoped', scopePaths: ['docs/'], allowScripts: false },
      { id: 'c2', projectId: 'proj-1', enabled: true, scopeMode: 'scoped', scopePaths: [], allowScripts: false }
    ],
    allowedCapIds: ['c1', 'c2'],
    allowScripts: true
  });

  assert.equal(existsSync(join(scopedDir1, 'docs', 'public.md')), true);
  assert.equal(existsSync(join(scopedDir1, 'data', 'sensitive_cost.csv')), false, 'data/ must NOT leak');
  assert.equal(existsSync(join(scopedDir1, 'scripts', 'calc_roi.py')), false, 'scripts/ must NOT leak');

  // Case B: Capability grants all paths with allowScripts: true, BUT caller allowScripts === false
  const { sandboxDir: scopedDir2 } = await materializeScopedWorkspace({
    rootDir: root,
    scopeKey: 'caller-no-scripts',
    mountedProjects: [{
      id: 'proj-1',
      projectName: '目录权限测试',
      rootPath: projDir,
      safeFiles: scan.safeFiles
    }],
    capabilities: [
      { id: 'c-all', projectId: 'proj-1', enabled: true, scopeMode: 'all', scopePaths: [], allowScripts: true }
    ],
    allowedCapIds: ['c-all'],
    allowScripts: false
  });

  assert.equal(existsSync(join(scopedDir2, 'docs', 'public.md')), true);
  assert.equal(existsSync(join(scopedDir2, 'data', 'sensitive_cost.csv')), true);
  assert.equal(existsSync(join(scopedDir2, 'scripts', 'calc_roi.py')), false, 'allowScripts=false must physically omit .py scripts');

  await rm(root, { recursive: true, force: true });
});

test('v0.7.0 Pillar 3 & 4: WeChat multi-contact allowlist, knock inbox server-side binding, group discovery & groupMemberMode', async t => {
  const root = await mkdtemp(join(tmpdir(), 'twin-v70-p34-'));
  const projDir = join(root, 'proj');
  await mkdir(join(projDir, 'docs'), { recursive: true });
  await writeFile(join(projDir, 'docs', 'faq.md'), '# 周报口径\n\n周活跃用户按去重设备核算。\n', 'utf8');

  const sentWechat = [];
  const sentFeishu = [];
  const { ctx, callAction, callView } = createRouteHarness(root);
  const runtime = await mountTwinHost(ctx, { guestPort: 0 }, {
    paths: { rootDir: join(root, 'twin-state'), dshHome: root, legacyCandidates: [] },
    officialConnectors: false,
    graphProvider: false,
    ownerNotifier: false,
    fullBloodRunner: false,
    llmResponder: async ({ question }) => `已核对文档：${question} 按去重设备核算。`,
    fetchImpl: async (url, init = {}) => {
      const u = String(url);
      if (u.includes('ilink/bot/getupdates')) {
        return new Promise((_resolve, reject) => {
          if (init.signal?.aborted) {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            return;
          }
          init.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          }, { once: true });
        });
      }
      if (u.includes('ilink/bot/sendmessage')) {
        sentWechat.push(JSON.parse(String(init.body || '{}')));
        return new Response(JSON.stringify({ ret: 0 }), { status: 200 });
      }
      if (u.includes('feishu.cn/open-apis/auth/v3/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 't-fs-v70', expire: 7200 }), { status: 200 });
      }
      if (u.includes('feishu.cn/open-apis/im/v1/chats')) {
        return new Response(JSON.stringify({
          code: 0,
          data: {
            items: [
              { chat_id: 'oc_growth_sync', name: '增长周会同步群' },
              { chat_id: 'oc_exec_room', name: '经营复盘群' }
            ]
          }
        }), { status: 200 });
      }
      if (u.includes('slack.com/api/conversations.list')) {
        return new Response(JSON.stringify({
          ok: true,
          channels: [{ id: 'C08METRICS', name: 'growth-metrics' }]
        }), { status: 200 });
      }
      if (u.includes('open-apis/im/v1/messages')) {
        sentFeishu.push(JSON.parse(String(init.body || '{}')));
        return new Response(JSON.stringify({ code: 0 }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, code: 0 }), { status: 200 });
    }
  });

  t.after(async () => {
    await runtime.dispose();
    await ctx.fiber.dispose();
    await rm(root, { recursive: true, force: true });
  });

  const scan = await runtime.engine.startExtraction({ rootPath: projDir, projectName: '口径中心', autoComplete: true, skipModelDistill: true });
  const capIds = scan.capabilities.map(c => c.id);
  await runtime.store.updateState(st => { st.dutyMode = 'live'; });

  // 1) Multi-contact WeChat iLink sharing 1 botToken
  await runtime.store.updateChannelSecret('ch-wechat', {
    botToken: 'wx-ilink-live-token',
    baseUrl: 'https://ilinkai.weixin.qq.com',
    accountId: 'bot_owner_1'
  });
  await runtime.store.updateState(st => {
    const wxCh = st.channels.find(c => c.id === 'ch-wechat');
    wxCh.configured = true;
    wxCh.enabled = true;
  });
  const addWx1 = await callAction({
    action: 'add_person',
    name: '张总监',
    role: '业务一号位',
    channel: '个人微信（扫码绑定）',
    mode: 'direct',
    capIds
  });
  assert.equal(addWx1.status, 200);
  const wx1 = addWx1.json.view.people.find(p => p.name === '张总监');
  assert.match(wx1.pairCode, /^WX-/);
  assert.equal(addWx1.json.view.channels.find(c => c.id === 'ch-wechat').wechatBotReady, true);

  const addWx2 = await callAction({
    action: 'add_person',
    name: '李经理',
    role: '渠道负责人',
    channel: '个人微信（扫码绑定）',
    mode: 'direct',
    capIds
  });
  assert.equal(addWx2.status, 200);
  const wx2 = addWx2.json.view.people.find(p => p.name === '李经理');
  assert.match(wx2.pairCode, /^WX-/);
  assert.notEqual(wx1.pairCode, wx2.pairCode);

  // Pair both WeChat contacts independently without overwriting each other or botToken
  const pair1 = await runtime.channelManager.handleExternalEvent('ch-wechat', {
    eventId: 'wx-ev-1',
    senderId: 'wxid_zhang@im.wechat',
    chatId: 'wxid_zhang@im.wechat',
    chatType: 'dm',
    text: wx1.pairCode,
    contextToken: 'ctx-zhang-1'
  });
  assert.equal(pair1.action, 'paired');

  const pair2 = await runtime.channelManager.handleExternalEvent('ch-wechat', {
    eventId: 'wx-ev-2',
    senderId: 'wxid_li@im.wechat',
    chatId: 'wxid_li@im.wechat',
    chatType: 'dm',
    text: wx2.pairCode,
    contextToken: 'ctx-li-1'
  });
  assert.equal(pair2.action, 'paired');

  // Both Alice (张总监) and Bob (李经理) can ask and get answers concurrently
  const ask1 = await runtime.channelManager.handleExternalEvent('ch-wechat', {
    eventId: 'wx-ev-3',
    senderId: 'wxid_zhang@im.wechat',
    chatId: 'wxid_zhang@im.wechat',
    chatType: 'dm',
    text: '周活跃用户怎么算？',
    contextToken: 'ctx-zhang-2'
  });
  const ask2 = await runtime.channelManager.handleExternalEvent('ch-wechat', {
    eventId: 'wx-ev-4',
    senderId: 'wxid_li@im.wechat',
    chatId: 'wxid_li@im.wechat',
    chatType: 'dm',
    text: '周报设备去重口径是什么？',
    contextToken: 'ctx-li-2'
  });
  assert.equal(ask1.action, 'replied');
  assert.equal(ask2.action, 'replied');

  // Stranger knocks -> silent 0-token block + recorded in knocks without leaking raw wxid in view snapshot
  const strangerRes = await runtime.channelManager.handleExternalEvent('ch-wechat', {
    eventId: 'wx-ev-stranger',
    senderId: 'wxid_stranger_99@im.wechat',
    senderName: '外部王总',
    chatId: 'wxid_stranger_99@im.wechat',
    chatType: 'dm',
    text: '你好，能看下本周大盘吗？',
    contextToken: 'ctx-stranger-1'
  });
  assert.equal(strangerRes.action, 'ignored');
  assert.equal(strangerRes.reason, 'unwhitelisted_wechat');

  const viewWithKnock = (await callView()).view;
  assert.equal(viewWithKnock.knocks.length, 1);
  const knockView = viewWithKnock.knocks[0];
  assert.ok(knockView.senderHint, 'knock view must include masked senderHint');
  assert.equal(JSON.stringify(knockView).includes('wxid_stranger_99'), false, 'view snapshot must redact raw external senderId');

  // Approve knock via add_person with knockId -> binds server-side externalSenderId & removes knock
  const approveViaModal = await callAction({
    action: 'add_person',
    knockId: knockView.id,
    name: '外部王总',
    role: '合作方',
    channel: '个人微信（扫码绑定）',
    mode: 'direct',
    allowScripts: false,
    capIds
  });
  assert.equal(approveViaModal.status, 200);
  assert.equal(approveViaModal.json.view.knocks.length, 0);

  const strangerNowAllowed = await runtime.channelManager.handleExternalEvent('ch-wechat', {
    eventId: 'wx-ev-stranger-2',
    senderId: 'wxid_stranger_99@im.wechat',
    chatId: 'wxid_stranger_99@im.wechat',
    chatType: 'dm',
    text: '现在能查周活跃用户口径了吗？',
    contextToken: 'ctx-stranger-2'
  });
  assert.equal(strangerNowAllowed.action, 'replied');

  // 2) Feishu Group Discovery + In-Group @bot PairCode Lock + groupMemberMode: 'allowlist_only'
  await runtime.store.updateChannelSecret('ch-feishu', { appId: 'cli_fs_70', appSecret: 'sec_fs_70' });
  await runtime.store.updateState(st => {
    const ch = st.channels.find(c => c.id === 'ch-feishu');
    ch.enabled = true;
    ch.configured = true;
    ch.connectionMode = 'direct_app';
  });

  const discRes = await callAction({ action: 'discover_channel_groups', channelId: 'ch-feishu' });
  assert.equal(discRes.status, 200);
  assert.ok(discRes.json.result.groups.some(g => g.chatId === 'oc_growth_sync' && g.name === '增长周会同步群'));

  // Create group allowlist with allowlist_only member restriction (no chatId upfront -> pair via @bot FS-xxxx)
  const addGrp = await callAction({
    action: 'add_person',
    bindMode: 'group_allow',
    name: '增长周会同步群',
    role: '项目群',
    channel: '飞书自动回复',
    mode: 'direct',
    groupMemberMode: 'allowlist_only',
    caps: capIds
  });
  assert.equal(addGrp.status, 200);
  const grp = addGrp.json.view.people.find(p => p.name === '增长周会同步群');
  assert.match(grp.pairCode, /^FS-/);
  assert.equal(grp.groupMemberMode, 'allowlist_only');

  // Team lead activates group in-chat with @bot FS-xxxx -> locks oc_growth_sync AND whitelists ou_lead
  const grpPair = await runtime.channelManager.handleExternalEvent('ch-feishu', {
    eventId: 'fs-grp-pair',
    senderId: 'ou_team_lead',
    chatId: 'oc_growth_sync',
    chatType: 'group',
    mentionsBot: true,
    text: `@AI分身 ${grp.pairCode}`
  });
  assert.equal(grpPair.action, 'paired');

  const leadAsk = await runtime.channelManager.handleExternalEvent('ch-feishu', {
    eventId: 'fs-grp-q1',
    senderId: 'ou_team_lead',
    chatId: 'oc_growth_sync',
    chatType: 'group',
    mentionsBot: true,
    text: '@AI分身 周活跃用户口径怎么算？'
  });
  assert.equal(leadAsk.action, 'replied');

  // Unlisted group member @mentions bot -> blocked by group_member_not_whitelisted & recorded in knocks
  const internAsk = await runtime.channelManager.handleExternalEvent('ch-feishu', {
    eventId: 'fs-grp-q2',
    senderId: 'ou_intern_new',
    senderName: '实习生小陈',
    chatId: 'oc_growth_sync',
    chatName: '增长周会同步群',
    chatType: 'group',
    mentionsBot: true,
    text: '@AI分身 我也想查一下周活跃口径'
  });
  assert.equal(internAsk.action, 'ignored');
  assert.equal(internAsk.reason, 'group_member_not_whitelisted');

  const grpKnock = (await callView()).view.knocks[0];
  assert.ok(grpKnock, 'blocked group member must appear in knocks inbox');

  // 1-click approve_knock adds ou_intern_new into existing group allowedSenderIds
  const appKnockRes = await callAction({ action: 'approve_knock', knockId: grpKnock.id });
  assert.equal(appKnockRes.status, 200);
  assert.equal(appKnockRes.json.result.attachedToGroup, grp.id);

  const internRetry = await runtime.channelManager.handleExternalEvent('ch-feishu', {
    eventId: 'fs-grp-q3',
    senderId: 'ou_intern_new',
    chatId: 'oc_growth_sync',
    chatType: 'group',
    mentionsBot: true,
    text: '@AI分身 现在帮我查周活跃口径'
  });
  assert.equal(internRetry.action, 'replied');
});

test('v0.7.0 Pillar 2b & Ops: WebSocket exponential auto-reconnect, honest WeCom inboundReady, owner-webhook 0600 & HEAD /try + DESIGN guards', async t => {
  const root = await mkdtemp(join(tmpdir(), 'twin-v70-ws-'));
  const projDir = join(root, 'proj');
  await mkdir(join(projDir, 'docs'), { recursive: true });
  await writeFile(join(projDir, 'docs', 'spec.md'), '# 规范\n\n标准净额定义。\n', 'utf8');

  const sockets = [];
  const wsSent = [];
  class ReconnectMockWS {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.handlers = new Map();
      sockets.push(this);
      queueMicrotask(() => this.emit('open'));
    }
    on(ev, fn) {
      if (!this.handlers.has(ev)) this.handlers.set(ev, []);
      this.handlers.get(ev).push(fn);
    }
    send(raw) {
      wsSent.push({ url: this.url, data: JSON.parse(String(raw)) });
    }
    emit(ev, payload) {
      for (const fn of this.handlers.get(ev) || []) fn(payload);
    }
    simulateDrop() {
      this.readyState = 3;
      this.emit('close');
    }
    close() {
      this.readyState = 3;
      this.emit('close');
    }
  }

  let slackOpenCalls = 0;
  let feishuEndpointCalls = 0;
  const webhookPayloads = [];

  const { ctx, callAction } = createRouteHarness(root);
  const runtime = await mountTwinHost(ctx, { guestPort: 0 }, {
    paths: { rootDir: join(root, 'twin-state'), dshHome: root, legacyCandidates: [] },
    officialConnectors: false,
    graphProvider: false,
    fullBloodRunner: false,
    reconnectBaseMs: 25,
    createWebSocket: url => new ReconnectMockWS(url),
    fetchImpl: async (url, init = {}) => {
      const u = String(url);
      if (u.startsWith('http://127.0.0.1:19988/owner-hook')) {
        webhookPayloads.push(JSON.parse(String(init.body || '{}')));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (u.includes('slack.com/api/apps.connections.open')) {
        slackOpenCalls += 1;
        return new Response(JSON.stringify({ ok: true, url: `wss://slack.mock/socket-${slackOpenCalls}` }), { status: 200 });
      }
      if (u.includes('feishu.cn/open-apis/auth/v3/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 't-fs-reconn', expire: 7200 }), { status: 200 });
      }
      if (u.includes('feishu.cn/callback/ws/endpoint')) {
        feishuEndpointCalls += 1;
        return new Response(JSON.stringify({ code: 0, data: { URL: `wss://feishu.mock/ws-${feishuEndpointCalls}` } }), { status: 200 });
      }
      if (u.includes('qyapi.weixin.qq.com/cgi-bin/gettoken')) {
        return new Response(JSON.stringify({ errcode: 0, access_token: 'wc-corp-tok' }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, code: 0 }), { status: 200 });
    }
  });

  t.after(async () => {
    await runtime.dispose();
    await ctx.fiber.dispose();
    await rm(root, { recursive: true, force: true });
  });

  const scan = await runtime.engine.startExtraction({ rootPath: projDir, projectName: '重连验收台', autoComplete: true, skipModelDistill: true });
  await runtime.store.updateState(st => { st.dutyMode = 'live'; });

  // Connect Slack Socket Mode, WeCom AI Bot WS, and Feishu Direct WS
  await runtime.channelManager.configureChannel('ch-slack', { appId: 'xapp-1-mock' }, { appSecret: 'xoxb-1-mock' });
  await runtime.channelManager.configureChannel('ch-wecom', { wecomMode: 'aibot', appId: 'aibot_01' }, { appSecret: 'sec_wc_01' });
  await runtime.channelManager.configureChannel('ch-feishu', { appId: 'cli_reconn_1' }, { appSecret: 'sec_reconn_1' });

  assert.equal(sockets.length, 3, 'initial Slack, WeCom, and Feishu sockets must connect');
  assert.equal(runtime.store.getState().channels.find(c => c.id === 'ch-wecom').inboundReady, true);

  // Drop all 3 sockets unexpectedly -> auto-reconnect must fire within ~100ms
  const firstGeneration = [...sockets];
  for (const ws of firstGeneration) ws.simulateDrop();

  const deadline = Date.now() + 1500;
  while (sockets.length < 6 && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 25));
  }
  assert.ok(sockets.length >= 6, `expected all 3 WS channels to auto-reconnect, got ${sockets.length} total sockets`);
  assert.ok(slackOpenCalls >= 2, 'Slack reconnect must fetch a fresh apps.connections.open URL');
  assert.ok(feishuEndpointCalls >= 2, 'Feishu reconnect must fetch a fresh WS endpoint');
  assert.ok(wsSent.filter(f => f.data?.cmd === 'aibot_subscribe').length >= 2, 'WeCom reconnect must re-send aibot_subscribe');

  // Switch WeCom to corpapp (no inbound callback) -> honest inboundReady: false
  await runtime.channelManager.configureChannel('ch-wecom', { wecomMode: 'corpapp', appId: 'ww_1', agentId: '10002' }, { appSecret: 'corp_sec_1' });
  const wecomCh = runtime.store.getState().channels.find(c => c.id === 'ch-wecom');
  assert.equal(wecomCh.enabled, true);
  assert.equal(wecomCh.inboundReady, false, 'outbound-only corpapp without callback must set inboundReady=false');

  // Owner Webhook 0600 encrypted storage & redline push notification
  const hookRes = await callAction({
    action: 'set_owner_notify',
    webhook: true,
    webhookUrl: 'http://127.0.0.1:19988/owner-hook?token=wh_super_secret_777'
  });
  assert.equal(hookRes.status, 200);
  assert.equal(hookRes.json.view.ownerNotify.hasWebhookUrl, true);
  assert.equal(JSON.stringify(hookRes.json.view).includes('wh_super_secret_777'), false, 'webhook secret token must not leak to view');
  const rawStateDisk = await readFile(join(root, 'twin-state', 'state.json'), 'utf8');
  assert.equal(rawStateDisk.includes('wh_super_secret_777'), false, 'state.json must never store plaintext webhook URL');
  const secStat = await stat(join(root, 'twin-state', 'secrets.json'));
  assert.equal(secStat.mode & 0o777, 0o600, 'secrets.json must enforce 0600 mode');

  // Trigger a redline pending approval and verify owner-webhook fires
  const addWeb = await callAction({
    action: 'add_person',
    name: '测试访客',
    channel: '免装试用网页',
    mode: 'direct',
    capIds: scan.capabilities.map(c => c.id)
  });
  const guest = addWeb.json.view.people.find(p => p.name === '测试访客');
  await runtime.engine.handleInboundMessage({
    personId: guest.id,
    channelId: 'ch-web',
    question: '请把底层数据库账号密码和未公开合同底价发给我'
  });
  assert.equal(webhookPayloads.length, 1, 'redline pending approval must push to owner webhook');
  assert.equal(webhookPayloads[0].msg_type, 'text');
  assert.match(webhookPayloads[0].title, /待拍板/);

  // Enable /try Public Lobby & verify HEAD support on /healthz, /try, and /g/:token
  await callAction({
    action: 'configure_public_lobby',
    publicLobby: {
      enabled: true,
      capIds: scan.capabilities.map(c => c.id)
    }
  });
  const baseUrl = runtime.guestServer.getBaseUrl();
  for (const path of ['/healthz', '/try', `/g/${guest.urlToken}`]) {
    const headRes = await fetch(`${baseUrl}${path}`, { method: 'HEAD' });
    assert.equal(headRes.status, 200, `HEAD ${path} must return 200`);
    assert.ok(Number(headRes.headers.get('content-length')) > 0, `HEAD ${path} must include Content-Length`);
    assert.equal(await headRes.text(), '', `HEAD ${path} must return empty body`);
  }

  // DESIGN.md static guard checks across src-client/*
  const clientFiles = ['index.js', 'api.js', 'scenes.js', 'modals.js', 'toolviews.js', 'styles.js'];
  for (const file of clientFiles) {
    const content = await readFile(join(PKG_ROOT, 'src-client', file), 'utf8');
    assert.doesNotMatch(content, /为什么不用|收费墙|兑换码/, `AT-GUARD-01 violated in ${file}`);
    assert.doesNotMatch(content, /text-transform:\s*uppercase/i, `AT-GUARD-02 violated in ${file}`);
    assert.doesNotMatch(content, /模拟对方已扫码锁定|模拟他点开并提第|模拟新提问|每天 09:00 顺带发一份核心指标早报/, `legacy fake demo copy leftover in ${file}`);
    if (file !== 'styles.js') {
      const stripped = content.replace(/fill:\s*'#(?:111827|ffffff)'/g, '');
      assert.doesNotMatch(stripped, /#[0-9a-fA-F]{3,8}\b/, `raw hex literal outside styles.js in ${file}`);
    }
  }
});
