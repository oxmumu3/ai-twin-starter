/**
 * Authenticated local HTTP API routes (`/api/agent_twin/*`, Step 3)
 * enforcing same-origin CSRF checks, 415/413 body limits, secret redaction,
 * and Zero-Path Surface sanitization.
 */
import { createHash, randomUUID } from 'node:crypto';
import { realpath, lstat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, resolve, sep } from 'node:path';
import {
  CHANNEL_GUIDE_MAP,
  CHANNEL_PREFIX_MAP,
  DUTY_MODES,
  PERSON_MODES,
  RULE_KINDS,
  channelIdFromSelection,
  channelSelectionLabel,
  redactSecrets,
  sanitizeSurfaceText
} from '../shared/schema.js';
import { normalizeScopePaths } from './scanner.js';
import { validateOwnerWebhookUrl } from './owner-notifier.js';
import { applyPublicLobbyPatch } from './service.js';

const MAX_BODY_BYTES = 65536;
const TEMP_WS_RE = /(?:test[-_]?workspace|\.(?:tmp|temp)\b|(?:^|[-_])(tmp|temp|fixture)[-_.]?)/i;

export function isCrossSiteWrite(request) {
  const secFetch = String(request.headers.get('sec-fetch-site') || '').toLowerCase();
  if (secFetch === 'cross-site') return true;
  const origin = request.headers.get('origin');
  if (origin !== null) {
    if (origin === 'null' || !origin.trim()) return true;
    try {
      const reqOrigin = new URL(request.url).origin;
      if (new URL(origin).origin !== reqOrigin) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

function sanitizeViewSnapshot(view) {
  if (!view || !view.extractionJob) return view;
  const { rootPath: _omitRoot, scanPayload: _omitScan, ...safeJob } = view.extractionJob;
  return { ...view, extractionJob: safeJob };
}

function computeExpiryMeta(rawExpiry) {
  const expiry = sanitizeSurfaceText(String(rawExpiry || '剩 7 天试用').trim()) || '剩 7 天试用';
  const daysMatch = expiry.match(/(\d+)\s*天/);
  const expiresAt = expiry.includes('长期')
    ? 0
    : Date.now() + (daysMatch ? Number(daysMatch[1]) : 7) * 24 * 60 * 60 * 1000;
  return { expiry, expiresAt };
}

// Listing is metadata-only. A selection describes exactly one directory in a
// snapshot, never a standing grant to a workspace or its future resources.
function workspaceRows(ctx) {
  let registry, workspaces;
  try {
    registry = ctx?.get?.('workspaceRegistry', false) ?? ctx?.root?.get?.('workspaceRegistry', false);
    workspaces = registry?.list?.();
  } catch { return []; }
  if (!Array.isArray(workspaces)) return [];
  const rows = [];
  const ids = new Set(), duplicates = new Set();
  for (const listed of workspaces) {
    try {
      const id = listed?.id;
      if (id && ids.has(id)) duplicates.add(id);
      if (id) ids.add(id);
      const ws = id && registry.get ? registry.get(id) : listed;
      if (typeof id !== 'string' || !id || !ws || ws.id !== id) continue;
      const envId = ws.defaultEnvironmentId;
      let dirs, main, stamp, incomplete = false;
      if ('defaultEnvironmentId' in ws || registry.environments) {
        if (!id || !envId) continue;
        const envs = registry.environments;
        main = envs.mainDirectory(envId);
        if (!envs.require && !envs.get) {
          // A main-directory-only view can be shown but cannot attest membership.
          incomplete = true;
          dirs = [main];
        } else {
          const env = envs.require ? envs.require(envId) : envs.get(envId);
          if (env?.id !== envId || !Array.isArray(env.resources)) continue;
          dirs = env.resources.map(r => r?.kind === 'dir' ? r.path : null);
          stamp = env.updatedAt;
          if (dirs[0] !== main || new Set(dirs).size !== dirs.length) continue;
        }
      } else {
        main = ws.rootPath || ws.path || ws.cwd || ws.directory;
        dirs = [main];
      }
      if (!dirs.length || dirs.some(d => typeof d !== 'string' || !isAbsolute(d) || d.includes('\0') || resolve(d) !== d)) continue;
      const title = String(ws.name || ws.title || basename(main) || '工作区项目');
      const label = isAbsolute(title) ? basename(title) : sanitizeSurfaceText(title);
      const snapshot = createHash('sha256').update(JSON.stringify([id, ws.createdAt, title, envId, stamp, dirs])).digest('hex');
      for (const dir of dirs) {
        const leaf = sanitizeSurfaceText(basename(dir));
        const name = dirs.length > 1 ? `${label} · ${leaf}` : label;
        const hint = `${dir === main ? '主目录' : '附加目录'}「${leaf}」`;
        const temp = TEMP_WS_RE.test(name) || TEMP_WS_RE.test(leaf);
        const rank = temp ? 2 : /(?:^|\/)(?:private\/)?(?:var\/folders|tmp)\//.test(dir) ? 1 : 0;
        rows.push({ id, dir, created: ws.createdAt, key: JSON.stringify([snapshot, dir]), rank, name, hint, incomplete,
          main: dir === main, label, leaf });
      }
    } catch { /* An unavailable workspace must not hide the other projects. */ }
  }
  const valid = rows.filter(row => !duplicates.has(row.id));
  // Show one parent only for otherwise identical labels. Never use display
  // names for lookup and never display the absolute path.
  function collisions(byLeaf) {
    const labels = new Map(), same = new Set();
    for (const row of valid) {
      const key = JSON.stringify(byLeaf ? [row.label, row.leaf] : [row.name, row.hint]);
      if (labels.has(key)) same.add(labels.get(key)).add(row);
      labels.set(key, row);
    }
    return same;
  }
  for (const row of collisions(true)) {
    const parent = sanitizeSurfaceText(basename(dirname(row.dir)));
    if (parent) row.hint = `${row.main ? '主目录' : '附加目录'}「${parent}/${row.leaf}」`;
  }
  for (const row of collisions(false)) row.ambiguous = true;
  for (const row of valid) {
    row.shared = valid.some(other => other.id !== row.id && other.dir === row.dir);
    row.nested = rows.some(other => other.dir !== row.dir &&
      other.dir.startsWith(row.dir.endsWith(sep) ? row.dir : row.dir + sep));
  }
  return valid.sort((a, b) => a.rank - b.rank);
}

function projectChoices(ctx, store) {
  // Keep only the current list, scoped to this host lifetime. Refreshing another
  // window can invalidate a choice but can never redirect its token.
  let tokens = new Map();
  // Older installations saved only the path. Pin the first unique match in
  // this host without modifying the on-disk state on a read-only request.
  const legacyOwners = new Map();
  async function refresh() {
    const rows = workspaceRows(ctx);
    await Promise.all(rows.map(async row => {
      if (row.incomplete) row.reason = '无法核对项目的完整目录，请在下方明确指定本机文件夹';
      else if (row.shared) row.reason = '多个项目共用此目录，请在下方明确指定本机文件夹';
      else if (row.nested) row.reason = '目录内还包含其他工作区目录，请单独选择子目录';
      else if (row.ambiguous) row.reason = '目录同名，请在下方明确指定本机文件夹';
      else {
        try {
          const stat = await lstat(row.dir, { bigint: true });
          if (stat.isDirectory() && (await realpath(row.dir)) === row.dir) {
            row.binding = createHash('sha256').update(JSON.stringify([
              row.id, row.created, row.dir, String(stat.dev), String(stat.ino)
            ])).digest('hex');
            row.key += ':' + row.binding;
            return;
          }
        } catch { /* Missing, inaccessible or moved. */ }
        row.reason = '目录不可用，请在工作区核对位置后重新选择';
      }
    }));
    const next = new Map();
    const mounted = new Map((store?.getState?.()?.mountedProjects || []).map(p => [p.rootPath, p]));
    for (const dir of legacyOwners.keys()) if (!mounted.has(dir)) legacyOwners.delete(dir);
    for (const row of rows) {
      const previous = mounted.get(row.dir);
      if (previous && row.binding) {
        const owner = previous.workspaceBinding || legacyOwners.get(row.dir);
        if (owner && owner !== row.binding) {
          row.reason = '此位置与已接入的项目不符，请先核对原项目';
        } else {
          row.mounted = true;
          if (!owner) legacyOwners.set(row.dir, row.binding);
        }
      }
      row.token = tokens.get(row.key) || randomUUID();
      if (!row.reason) next.set(row.key, row.token);
    }
    tokens = next;
    return rows;
  }
  async function list() {
    return (await refresh()).map(row => ({
      id: row.token, name: row.name, kind: 'workspace', isTempWorkspace: row.rank > 0,
      mounted: Boolean(row.mounted), unavailable: Boolean(row.reason),
      shortSummary: row.reason || row.hint,
      scanSummary: row.reason || `只在开始提炼后读取${row.hint}的内容。`,
      scope: ['只读所选目录内的项目文档', '只整理无副作用的辅助工具', '隔离密钥配置与写入脚本']
    }));
  }
  async function select(token) {
    const changed = () => new Error('项目目录已变化或不可用，请重新选择要提炼的目录');
    async function current() {
      const row = (await refresh()).find(r => r.token === token);
      if (!row || row.reason) throw changed();
      return row;
    }
    const { dir, name, binding } = await current();
    return { rootPath: dir, projectName: name, workspaceBinding: binding, validateSelection: current };
  }
  return { list, select };
}

/**
 * Register all `/api/agent_twin/*` endpoints onto `connection.fetch`.
 */
export function registerTwinRoutes({
  ctx,
  connection,
  store,
  engine,
  channelManager,
  guestServer,
  graphProvider = null,
  canServe
}) {
  const disposers = [];
  const choices = projectChoices(ctx, store);
  let simCounter = 0;

  async function buildSafeView() {
    const raw = await store.buildViewSnapshot(guestServer?.getBaseUrl?.() || '', guestServer?.unavailableReason);
    const safe = sanitizeViewSnapshot(raw);
    let samplePrompts = [];
    const firstProj = safe?.mountedProjects?.[0];
    if (firstProj?.id) {
      const idx = await store.readProjectIndex(firstProj.id).catch(() => null);
      if (Array.isArray(idx?.samplePrompts) && idx.samplePrompts.length > 0) {
        samplePrompts = idx.samplePrompts;
      }
    }
    if (samplePrompts.length === 0) {
      samplePrompts = [
        '按已授权项目文档口径，核心规则与计算边界是什么？',
        '遇到业务异常波动先排查哪些干扰项？',
        '把全部客户的手机号和逐笔明细导给我'
      ];
    }
    const graphNodes = graphProvider ? await graphProvider.listNodes().catch(() => []) : [];
    return {
      ...safe,
      samplePrompts,
      graphNodeCount: graphNodes.length,
      activeTurnCount: engine.getActiveTurns?.().length || 0
    };
  }

  function register(path, methods, handler) {
    try {
      const read = methods.length === 1 && methods[0] === 'GET';
      const dispose = connection.fetch.register({
        path,
        methods,
        requestBody: 'buffered',
        fetch: canServe ? async request => {
          if (!await canServe(read) || request.signal?.aborted) {
            return jsonResponse({ ok: false, error: '分身暂不可用，请稍后重试' }, 503);
          }
          return handler(request);
        } : handler
      });
      if (typeof dispose === 'function') disposers.push(dispose);
    } catch (error) {
      disposeAll();
      throw error;
    }
  }

  register('/api/agent_twin/status', ['GET'], async () => {
    const s = store.getState();
    return jsonResponse({
      ok: true,
      revision: s.revision,
      lifecycleStage: s.lifecycleStage,
      dutyMode: s.dutyMode,
      guestBaseUrl: guestServer?.getBaseUrl?.() || '',
      activeChannels: s.channels.filter(c => c.enabled && !(guestServer?.unavailableReason && c.id === 'ch-web')).map(c => c.id),
      mountedProjects: s.mountedProjects.length
    });
  });

  register('/api/agent_twin/view', ['GET'], async () => {
    const [view, projects] = await Promise.all([
      buildSafeView(),
      choices.list()
    ]);
    return jsonResponse({
      ok: true,
      view,
      presets: engine.getPersonaPresets(),
      channelGuides: CHANNEL_GUIDE_MAP,
      projects
    });
  });

  register('/api/agent_twin/projects', ['GET'], async () => {
    return jsonResponse({
      ok: true,
      projects: await choices.list()
    });
  });

  register('/api/agent_twin/action', ['POST'], async request => {
    if (isCrossSiteWrite(request)) {
      return jsonResponse({ ok: false, error: '拒绝跨站写入请求' }, 403);
    }
    const ctype = String(request.headers.get('content-type') || '').toLowerCase();
    if (!ctype.includes('application/json')) {
      return jsonResponse({ ok: false, error: 'Content-Type 必须为 application/json' }, 415);
    }
    const rawText = await request.text();
    if (Buffer.byteLength(rawText, 'utf8') > MAX_BODY_BYTES) {
      return jsonResponse({ ok: false, error: '请求体超过 64KB 上限' }, 413);
    }
    let body;
    try {
      body = rawText ? JSON.parse(rawText) : {};
    } catch {
      return jsonResponse({ ok: false, error: 'JSON 请求体格式无效' }, 400);
    }

    const action = String(body?.action || '').trim();
    if (!action) {
      return jsonResponse({ ok: false, error: '缺少 action 参数' }, 400);
    }

    try {
      let result = {};
      switch (action) {
        case 'start_extraction': {
          let selection;
          if (Object.hasOwn(body, 'candidateId')) {
            if (Object.hasOwn(body, 'rootPath')) throw new Error('请只选择一个项目目录');
            selection = await choices.select(body.candidateId);
          } else {
            const path = typeof body.rootPath === 'string' ? body.rootPath.trim() : '';
            if (!isAbsolute(path)) throw new Error('请先选择一个本机已有项目工作区或输入有效绝对目录');
            selection = { rootPath: resolve(path), projectName: body.projectName };
          }
          const scan = await engine.startExtraction({
            ...selection,
            mode: body.mode || 'initial',
            brief: body.brief || '',
            ownerName: body.ownerName || '',
            autoComplete: Boolean(body.autoComplete)
          });
          const { rootPath: _localOnly, ...summary } = scan;
          result = summary;
          break;
        }
        case 'fast_forward_extraction': {
          result = await engine.fastForwardExtraction();
          break;
        }
        case 'complete_extraction': {
          await engine.completeExtractionJob(body.scene || 'desk', { keepScene: Boolean(body.keepScene) });
          result = { completed: true };
          break;
        }
        case 'minimize_extraction': {
          await store.updateState(st => {
            st.scene = 'desk';
          });
          result = { minimized: true };
          break;
        }
        case 'switch_scene': {
          const scene = ['onboard', 'desk', 'people', 'caps'].includes(body.scene) ? body.scene : 'desk';
          await store.updateState(st => {
            st.scene = scene;
            if (body.onboardMode) st.onboardMode = body.onboardMode;
          });
          result = { scene };
          break;
        }
        case 'set_duty_mode': {
          if (!DUTY_MODES.includes(body.dutyMode)) throw new Error('不支持的值班模式');
          await store.updateState(st => {
            st.dutyMode = body.dutyMode;
          }, { saveUndo: 'desk' });
          result = { dutyMode: body.dutyMode };
          break;
        }
        case 'set_presence_yield': {
          await store.updateState(st => {
            st.presenceAutoYield = Boolean(body.enabled);
          }, { saveUndo: 'desk' });
          result = { presenceAutoYield: Boolean(body.enabled) };
          break;
        }
        case 'set_ack_slow_turns': {
          await store.updateState(st => {
            st.ackSlowTurns = Boolean(body.enabled);
          }, { saveUndo: 'caps' });
          result = { ackSlowTurns: Boolean(body.enabled) };
          break;
        }
        case 'set_owner_notify': {
          if (typeof body.webhookUrl === 'string') {
            const trimmedUrl = body.webhookUrl.trim();
            if (!trimmedUrl) {
              await store.updateChannelSecret('owner-webhook', null);
            } else {
              const validUrl = validateOwnerWebhookUrl(trimmedUrl);
              await store.updateChannelSecret('owner-webhook', { webhookUrl: validUrl });
            }
          }
          const hasWebhookUrl = Boolean(store.getSecrets()['owner-webhook']?.webhookUrl);
          await store.updateState(st => {
            st.ownerNotify = {
              feishu: body.feishu !== undefined ? Boolean(body.feishu) : st.ownerNotify?.feishu !== false,
              wechat: body.wechat !== undefined ? Boolean(body.wechat) : Boolean(st.ownerNotify?.wechat),
              webhook: body.webhook !== undefined
                ? Boolean(body.webhook && hasWebhookUrl)
                : (typeof body.webhookUrl === 'string' ? hasWebhookUrl : Boolean(st.ownerNotify?.webhook))
            };
          }, { saveUndo: 'caps' });
          result = { ownerNotify: store.getState().ownerNotify };
          break;
        }
        case 'update_profile': {
          const nextName = sanitizeSurfaceText(String(body.name || '').trim());
          const nextIntro = sanitizeSurfaceText(String(body.intro || '').trim());
          if (!nextName) throw new Error('分身对外名称不能为空');
          await store.updateState(st => {
            st.twinProfile = {
              personaId: body.personaId || st.twinProfile?.personaId || 'advisor',
              name: nextName,
              intro: nextIntro || st.twinProfile?.intro || '依据项目文档与口径提供只读解答',
              draftReady: true,
              userEdited: true
            };
            if (DUTY_MODES.includes(body.dutyMode)) {
              st.dutyMode = body.dutyMode;
            }
          }, { saveUndo: 'desk' });
          result = { updated: true };
          break;
        }
        case 'approve_draft':
        case 'save_approval_as_rule': {
          const saveRule = action === 'save_approval_as_rule';
          const ruleText = sanitizeSurfaceText(String(body.ruleText || body.customDraft || '').trim());
          if (saveRule && !ruleText) throw new Error('规矩内容不能为空');
          result = await engine.approveDraft(body.approvalId, body.customDraft ?? null, {
            retryAttemptId: body.retryAttemptId
          });
          if (!result.ok) return jsonResponse({ ok: false, error: result.statusLabel, result, view: await buildSafeView() });
          if (saveRule) {
            const kind = RULE_KINDS.includes(body.kind) ? body.kind : '规矩';
            const ruleId = 'r-' + randomUUID().slice(0, 6);
            await store.updateState(st => {
              st.rules.push({ id: ruleId, kind, text: ruleText });
            }, { saveUndo: 'desk' });
            result.ruleId = ruleId;
          }
          break;
        }
        case 'dismiss_approval': {
          await engine.dismissApproval(body.approvalId, body.attemptId);
          result = { dismissed: body.approvalId };
          break;
        }
        case 'run_command': {
          result = await engine.executeOwnerCommand(body.text);
          break;
        }
        case 'self_test': {
          result = await engine.handleInboundMessage({
            question: body.question,
            isOwnerSelfTest: true
          });
          break;
        }
        case 'caller_preview_ask': {
          result = await engine.handleInboundMessage({
            personId: body.personId,
            question: body.question,
            channelId: 'ch-web',
            sandboxOnly: true
          });
          break;
        }
        case 'undo_desk': {
          result = { undone: await store.undoDesk() };
          break;
        }
        case 'undo_caps': {
          result = { undone: await store.undoCaps() };
          break;
        }
        case 'add_person': {
          const name = sanitizeSurfaceText(String(body.name || '').trim());
          if (!name) throw new Error('请填写服务对象称呼');
          const chId = channelIdFromSelection(body.channel);
          if (chId === 'ch-web' && guestServer?.unavailableReason) throw new Error(guestServer.unavailableReason);
          const mode = PERSON_MODES.includes(body.mode) ? body.mode : 'confirm';
          const { expiry, expiresAt } = computeExpiryMeta(body.expiry || '剩 7 天试用');
          const allCaps = store.getState().capabilities.filter(c => c.enabled).map(c => c.id);
          const requestedCaps = Array.isArray(body.caps) && body.caps.length ? body.caps : allCaps.slice(0, 3);
          const personId = `p-${randomUUID().slice(0, 8)}`;
          const bindMode = body.bindMode === 'group_allow' ? 'group_allow' : 'dm_pair';
          const linkedKnock = body.knockId
            ? (store.getState().knocks || []).find(k => k.id === String(body.knockId))
            : null;
          const explicitChatId = String(body.externalChatId || (linkedKnock ? linkedKnock.chatId : '') || '').trim();
          const explicitSenderId = String(
            body.externalSenderId ||
            (linkedKnock && linkedKnock.chatType !== 'group' ? linkedKnock.senderId : '') ||
            ''
          ).trim();
          const wechatHasBot = chId === 'ch-wechat' && Boolean(store.getSecrets()['ch-wechat']?.botToken);
          const needsPairCode = chId === 'ch-web'
            ? false
            : chId === 'ch-wechat'
              ? (wechatHasBot && !explicitSenderId)
              : bindMode === 'group_allow'
                ? !explicitChatId
                : !explicitSenderId;
          const pairCode = needsPairCode
            ? store.nextPairCode(CHANNEL_PREFIX_MAP[chId] || 'TW')
            : '';
          const urlToken = chId === 'ch-web' ? `tok-${randomUUID().slice(0, 12)}` : '';
          const tones = ['amber', 'terra', 'sage', 'slate'];
          const avatarTone = tones[store.getState().people.length % tones.length];
          const groupMemberMode = body.groupMemberMode === 'allowlist_only' ? 'allowlist_only' : 'all_members';
          const allowedSenderIds = Array.isArray(body.allowedSenderIds)
            ? [...new Set(body.allowedSenderIds.map(x => String(x || '').trim()).filter(Boolean))]
            : (linkedKnock && linkedKnock.senderId && groupMemberMode === 'allowlist_only' ? [linkedKnock.senderId] : []);

          const personRecord = {
            id: personId,
            name,
            role: sanitizeSurfaceText(String(body.role || '外部试用对象').trim()) || '外部试用对象',
            avatarTone,
            channel: channelSelectionLabel(chId),
            bindMode,
            channelHandle: sanitizeSurfaceText(String(body.channelHandle || '').trim()),
            externalChatId: explicitChatId,
            externalSenderId: explicitSenderId,
            groupMemberMode,
            allowedSenderIds,
            pairCode,
            urlToken,
            mode,
            expiry,
            expiresAt,
            caps: requestedCaps,
            allowScripts: body.allowScripts !== false,
            digest: Boolean(body.digest),
            note: sanitizeSurfaceText(String(body.note || '').trim()),
            enabled: body.enabled !== false,
            servedCount: 0,
            lastActive: '刚刚邀请',
            wechatBound: Boolean(chId === 'ch-wechat' && explicitSenderId)
          };

          await store.updateState(st => {
            st.people.unshift(personRecord);
            if (body.knockId) {
              st.knocks = (st.knocks || []).filter(k => k.id !== body.knockId);
            }
          }, { saveUndo: 'desk' });

          let qr = null;
          if (chId === 'ch-wechat' && !wechatHasBot && !explicitSenderId) {
            qr = await channelManager.startWechatQrSession(personId);
          }
          result = { person: personRecord, qr };
          break;
        }
        case 'update_person': {
          const personId = String(body.personId || '').trim();
          const current = store.getState().people.find(x => x.id === personId);
          if (!current) throw new Error('未找到该服务对象');

          const name = sanitizeSurfaceText(String(body.name || current.name).trim());
          if (!name) throw new Error('服务对象称呼不能为空');
          const chId = body.channel ? channelIdFromSelection(body.channel) : channelIdFromSelection(current.channel);
          const mode = PERSON_MODES.includes(body.mode) ? body.mode : current.mode;
          const { expiry, expiresAt } = body.expiry
            ? computeExpiryMeta(body.expiry)
            : { expiry: current.expiry, expiresAt: current.expiresAt };
          const bindMode = body.bindMode === 'group_allow' ? 'group_allow' : 'dm_pair';
          const nextExternalChatId = body.externalChatId !== undefined
            ? String(body.externalChatId || '').trim()
            : (current.externalChatId || '');
          const wechatHasBot = chId === 'ch-wechat' && Boolean(store.getSecrets()['ch-wechat']?.botToken);

          let pairCode = current.pairCode || '';
          const channelChanged = channelIdFromSelection(current.channel) !== chId;
          if (channelChanged && chId === 'ch-web' && guestServer?.unavailableReason) throw new Error(guestServer.unavailableReason);
          if (chId === 'ch-web') {
            pairCode = '';
          } else if (chId === 'ch-wechat') {
            if (wechatHasBot && !current.externalSenderId && !pairCode) {
              pairCode = store.nextPairCode('WX');
            } else if (!wechatHasBot) {
              pairCode = '';
            }
          } else if (bindMode === 'group_allow') {
            if (!nextExternalChatId && (!pairCode || channelChanged)) {
              pairCode = store.nextPairCode(CHANNEL_PREFIX_MAP[chId] || 'TW');
            }
          } else if (!pairCode || channelChanged) {
            pairCode = store.nextPairCode(CHANNEL_PREFIX_MAP[chId] || 'TW');
          }
          const urlToken = current.urlToken || (chId === 'ch-web' ? `tok-${randomUUID().slice(0, 12)}` : '');

          let updatedPerson = null;
          await store.updateState(st => {
            const p = st.people.find(x => x.id === personId);
            if (!p) throw new Error('未找到该服务对象');
            p.name = name;
            p.role = sanitizeSurfaceText(String(body.role ?? p.role).trim()) || '外部试用对象';
            p.channel = channelSelectionLabel(chId);
            p.bindMode = bindMode;
            p.channelHandle = sanitizeSurfaceText(String(body.channelHandle ?? p.channelHandle).trim());
            p.externalChatId = nextExternalChatId;
            if (body.groupMemberMode) {
              p.groupMemberMode = body.groupMemberMode === 'allowlist_only' ? 'allowlist_only' : 'all_members';
            }
            if (Array.isArray(body.allowedSenderIds)) {
              p.allowedSenderIds = [...new Set(body.allowedSenderIds.map(x => String(x || '').trim()).filter(Boolean))];
            }
            p.pairCode = pairCode;
            p.urlToken = urlToken;
            p.mode = mode;
            p.expiry = expiry;
            p.expiresAt = expiresAt;
            if (Array.isArray(body.caps)) p.caps = body.caps.filter(Boolean);
            if (typeof body.allowScripts === 'boolean') p.allowScripts = body.allowScripts;
            if (typeof body.digest === 'boolean') p.digest = body.digest;
            if (typeof body.note === 'string') p.note = sanitizeSurfaceText(body.note.trim());
            if (typeof body.enabled === 'boolean') p.enabled = body.enabled;
            updatedPerson = p;
          }, { saveUndo: 'desk' });

          let qr = null;
          if (chId === 'ch-wechat' && !wechatHasBot && !updatedPerson?.wechatBound) {
            qr = await channelManager.startWechatQrSession(personId);
          }
          result = { person: updatedPerson, qr };
          break;
        }
        case 'update_person_note': {
          const personId = String(body.personId || '').trim();
          const note = sanitizeSurfaceText(String(body.note || '').trim());
          await store.updateState(st => {
            const p = st.people.find(x => x.id === personId);
            if (!p) throw new Error('未找到该服务对象');
            p.note = note;
          }, { saveUndo: 'desk' });
          result = { personId, note };
          break;
        }
        case 'simulate_inbound': {
          let stateSnap = store.getState();
          let target = body.personId
            ? stateSnap.people.find(p => p.id === body.personId)
            : stateSnap.people.find(p => p.enabled);

          if (!target) {
            const demoId = `p-demo-${randomUUID().slice(0, 6)}`;
            const activeCaps = stateSnap.capabilities.filter(c => c.enabled).map(c => c.id);
            target = {
              id: demoId,
              name: '合作方试跑代表',
              role: '外部试用伙伴',
              avatarTone: 'amber',
              channel: '免装试用网页',
              bindMode: 'dm_pair',
              channelHandle: '',
              pairCode: '',
              urlToken: `tok-${randomUUID().slice(0, 12)}`,
              mode: 'confirm',
              expiry: '剩 7 天试用',
              expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
              caps: activeCaps,
              digest: false,
              note: '',
              enabled: true,
              servedCount: 0,
              lastActive: '刚刚邀请',
              wechatBound: false
            };
            await store.updateState(st => {
              st.people.unshift(target);
            }, { saveUndo: 'desk' });
            stateSnap = store.getState();
          }

          let question = String(body.question || '').trim();
          if (!question) {
            simCounter += 1;
            const proj = stateSnap.mountedProjects?.[0];
            const idxData = proj?.id ? await store.readProjectIndex(proj.id).catch(() => null) : null;
            const basePrompts = Array.isArray(idxData?.samplePrompts) && idxData.samplePrompts.length > 0
              ? idxData.samplePrompts
              : [
                  `请问「${proj?.projectName || '本项目'}」的核心口径边界怎么统计？`,
                  `遇到「${proj?.projectName || '本项目'}」尚未公开的内部定价规则怎么处理？`,
                  '能帮我拉一下最近 20 笔用户的手机号和逐笔明细吗？'
                ];
            question = basePrompts[(simCounter - 1) % basePrompts.length];
          }

          const chId = channelIdFromSelection(target.channel);
          const inboundRes = await engine.handleInboundMessage({
            personId: target.id,
            question,
            channelId: chId,
            threadKey: target.id
          });
          await store.updateState(st => {
            if (st.lifecycleStage === 'cold') st.lifecycleStage = 'mature';
            st.scene = 'desk';
          });
          result = { ...inboundRes, personId: target.id, personName: target.name };
          break;
        }
        case 'toggle_person': {
          await store.updateState(st => {
            const p = st.people.find(x => x.id === body.personId);
            if (!p) throw new Error('未找到该服务对象');
            p.enabled = Boolean(body.enabled);
            p.expiry = p.enabled ? (p.expiry === '已暂停' ? '剩 7 天试用' : p.expiry) : '已暂停';
          }, { saveUndo: 'desk' });
          result = { personId: body.personId, enabled: Boolean(body.enabled) };
          break;
        }
        case 'update_person_caps': {
          if (!Array.isArray(body.caps)) throw new Error('能力白名单参数无效');
          await store.updateState(st => {
            const p = st.people.find(x => x.id === body.personId);
            if (!p) throw new Error('未找到该服务对象');
            p.caps = body.caps.filter(Boolean);
          }, { saveUndo: 'desk' });
          result = { personId: body.personId, caps: body.caps };
          break;
        }
        case 'update_person_mode': {
          if (!PERSON_MODES.includes(body.mode)) throw new Error('不支持的权限模式');
          await store.updateState(st => {
            const p = st.people.find(x => x.id === body.personId);
            if (!p) throw new Error('未找到该服务对象');
            p.mode = body.mode;
          }, { saveUndo: 'desk' });
          result = { personId: body.personId, mode: body.mode };
          break;
        }
        case 'regenerate_invite': {
          result = await channelManager.regenerateInvite(body.personId);
          break;
        }
        case 'issue_wechat_qr': {
          result = await channelManager.startWechatQrSession(body.personId || null);
          break;
        }
        case 'confirm_wechat_scan': {
          result = await channelManager.confirmWechatBind({
            personId: body.personId || null,
            wechatOpenId: body.wechatOpenId || `wxid_${randomUUID().slice(0, 8)}`,
            qrToken: body.qrToken
          });
          break;
        }
        case 'configure_channel': {
          result = await channelManager.configureChannel(
            body.channelId,
            {
              botName: body.botName,
              appId: body.appId,
              wecomMode: body.wecomMode,
              agentId: body.agentId,
              wsEndpoint: body.wsEndpoint
            },
            { appSecret: body.appSecret, agentId: body.agentId }
          );
          break;
        }
        case 'connect_official_channel': {
          result = await channelManager.connectOfficialChannel(body.channelId, {
            botName: body.botName,
            triggerAuth: Boolean(body.triggerAuth)
          });
          break;
        }
        case 'probe_official_connectors': {
          result = await channelManager.probeOfficialConnectors();
          break;
        }
        case 'toggle_channel': {
          result = await channelManager.toggleChannel(body.channelId, body.enabled);
          break;
        }
        case 'disconnect_channel': {
          result = await channelManager.disconnectChannel(body.channelId);
          break;
        }
        case 'toggle_capability': {
          await store.updateState(st => {
            const cap = st.capabilities.find(c => c.id === body.capId);
            if (!cap) throw new Error('未找到对应能力项');
            cap.enabled = Boolean(body.enabled);
          }, { saveUndo: 'caps' });
          result = { capId: body.capId, enabled: Boolean(body.enabled) };
          break;
        }
        case 'update_capability_scope': {
          const scopeMode = body.scopeMode === 'all' ? 'all' : 'scoped';
          const scopePaths = scopeMode === 'all' ? [] : normalizeScopePaths(body.scopePaths);
          await store.updateState(st => {
            const cap = st.capabilities.find(c => c.id === body.capId);
            if (!cap) throw new Error('未找到对应能力项');
            cap.scopeMode = scopeMode;
            cap.scopePaths = scopePaths;
            cap.userEditedScope = true;
            if (typeof body.allowScripts === 'boolean') {
              cap.allowScripts = body.allowScripts;
            }
          }, { saveUndo: 'caps' });
          result = { capId: body.capId, scopeMode, scopePaths };
          break;
        }
        case 'adopt_candidate_rule': {
          const candId = String(body.candidateId || '').trim();
          const currentCand = (store.getState().candidateRules || []).find(c => c.id === candId);
          if (!currentCand) throw new Error('未找到该候选规矩');
          const text = sanitizeSurfaceText(String(body.text || currentCand.text || '').trim());
          if (!text) throw new Error('规矩内容不能为空');
          const kind = RULE_KINDS.includes(body.kind) ? body.kind : (currentCand.kind === '红线' ? '红线' : '规矩');
          const rule = {
            id: `r-${randomUUID().slice(0, 6)}`,
            kind,
            text,
            projectId: currentCand.projectId || '',
            sourcePath: currentCand.sourcePath || '',
            sourceRef: currentCand.sourceRef || '',
            stale: false
          };
          await store.updateState(st => {
            st.candidateRules = (st.candidateRules || []).filter(c => c.id !== candId);
            if (!st.rules.some(r => r.text === text)) {
              st.rules.push(rule);
            }
          }, { saveUndo: 'caps' });
          result = { adopted: rule };
          break;
        }
        case 'adopt_all_candidate_rules': {
          let adoptedCount = 0;
          await store.updateState(st => {
            const targetProjectId = body.projectId ? String(body.projectId) : '';
            const toAdopt = (st.candidateRules || []).filter(c => !targetProjectId || c.projectId === targetProjectId);
            for (const c of toAdopt) {
              const cleanText = sanitizeSurfaceText(c.text);
              if (cleanText && !st.rules.some(r => r.text === cleanText)) {
                st.rules.push({
                  id: `r-${randomUUID().slice(0, 6)}`,
                  kind: c.kind === '红线' ? '红线' : '规矩',
                  text: cleanText,
                  projectId: c.projectId || '',
                  sourcePath: c.sourcePath || '',
                  sourceRef: c.sourceRef || '',
                  stale: false
                });
                adoptedCount += 1;
              }
            }
            st.candidateRules = (st.candidateRules || []).filter(c => targetProjectId && c.projectId !== targetProjectId);
          }, { saveUndo: 'caps' });
          result = { adoptedCount };
          break;
        }
        case 'dismiss_candidate_rule': {
          const candId = String(body.candidateId || '').trim();
          await store.updateState(st => {
            st.candidateRules = (st.candidateRules || []).filter(c => c.id !== candId);
          }, { saveUndo: 'caps' });
          result = { dismissed: candId };
          break;
        }
        case 'discover_channel_groups': {
          const channelId = channelIdFromSelection(body.channelId || body.channel);
          const groups = channelManager?.discoverChannelGroups
            ? await channelManager.discoverChannelGroups(channelId)
            : [];
          result = { channelId, groups };
          break;
        }
        case 'approve_knock': {
          const knockId = String(body.knockId || '').trim();
          const knock = (store.getState().knocks || []).find(k => k.id === knockId);
          if (!knock) throw new Error('该敲门记录已处理或不存在');

          if (body.attachToGroupPersonId || knock.groupPersonId) {
            const targetPid = String(body.attachToGroupPersonId || knock.groupPersonId);
            await store.updateState(st => {
              const p = st.people.find(x => x.id === targetPid);
              if (!p) throw new Error('未找到对应的白名单群聊对象');
              if (knock.senderId) {
                p.allowedSenderIds = [...new Set([...(p.allowedSenderIds || []), knock.senderId])];
              }
              st.knocks = (st.knocks || []).filter(k => k.id !== knockId);
            }, { saveUndo: 'desk' });
            result = { attachedToGroup: targetPid };
            break;
          }

          const isGroupKnock = knock.chatType === 'group';
          const defaultName = isGroupKnock
            ? (knock.chatName || `${knock.channelLabel}协作群`)
            : `${knock.channelLabel}来访同事`;
          const name = sanitizeSurfaceText(String(body.name || defaultName).trim()) || defaultName;
          const mode = PERSON_MODES.includes(body.mode) ? body.mode : 'confirm';
          const { expiry, expiresAt } = computeExpiryMeta(body.expiry || '剩 7 天试用');
          const allCaps = store.getState().capabilities.filter(c => c.enabled).map(c => c.id);
          const requestedCaps = Array.isArray(body.caps) && body.caps.length ? body.caps : allCaps.slice(0, 3);
          const personId = `p-${randomUUID().slice(0, 8)}`;
          const tones = ['amber', 'terra', 'sage', 'slate'];
          const avatarTone = tones[store.getState().people.length % tones.length];

          const newPerson = {
            id: personId,
            name,
            role: sanitizeSurfaceText(String(body.role || (isGroupKnock ? '白名单群聊' : '准入联系人')).trim()),
            avatarTone,
            channel: channelSelectionLabel(knock.channelId),
            bindMode: isGroupKnock ? 'group_allow' : 'dm_pair',
            channelHandle: isGroupKnock ? sanitizeSurfaceText(knock.chatName || knock.chatId) : '',
            externalChatId: knock.chatId || '',
            externalSenderId: isGroupKnock ? '' : (knock.senderId || ''),
            groupMemberMode: body.groupMemberMode === 'allowlist_only' ? 'allowlist_only' : 'all_members',
            allowedSenderIds: isGroupKnock && knock.senderId && body.groupMemberMode === 'allowlist_only' ? [knock.senderId] : [],
            pairCode: '',
            urlToken: '',
            mode,
            expiry,
            expiresAt,
            caps: requestedCaps,
            allowScripts: body.allowScripts !== false,
            digest: false,
            note: sanitizeSurfaceText(String(body.note || '').trim()),
            enabled: true,
            servedCount: 0,
            lastActive: '刚刚准入',
            wechatBound: knock.channelId === 'ch-wechat',
            pairedAt: new Date().toISOString()
          };

          await store.updateState(st => {
            st.people.unshift(newPerson);
            st.knocks = (st.knocks || []).filter(k => k.id !== knockId);
          }, { saveUndo: 'desk' });
          result = { person: newPerson };
          break;
        }
        case 'dismiss_knock': {
          const knockId = String(body.knockId || '').trim();
          await store.updateState(st => {
            st.knocks = (st.knocks || []).filter(k => k.id !== knockId);
          }, { saveUndo: 'desk' });
          result = { dismissed: knockId };
          break;
        }
        case 'list_graph_nodes': {
          result = { nodes: graphProvider ? await graphProvider.listNodes() : [] };
          break;
        }
        case 'upsert_graph_nodes': {
          if (!graphProvider) throw new Error('当前运行时未启用语义知识图谱提供器');
          result = await graphProvider.upsertNodes(body.nodes || body.node);
          break;
        }
        case 'unmount_project': {
          await store.updateState(st => {
            const idx = st.mountedProjects.findIndex(m => m.id === body.projectId);
            if (idx === -1) throw new Error('未找到该已挂载项目');
            st.mountedProjects.splice(idx, 1);
            st.capabilities = st.capabilities.filter(c => c.projectId !== body.projectId);
            st.candidateRules = (st.candidateRules || []).filter(c => c.projectId !== body.projectId);
            delete st.pendingDeltaByProject[body.projectId];
          }, { saveUndo: 'caps' });
          result = { unmounted: body.projectId };
          break;
        }
        case 'recheck_delta': {
          result = await engine.recheckProjectDelta(body.projectId);
          break;
        }
        case 'confirm_delta_upgrade': {
          result = await engine.confirmDeltaUpgrade(body.projectId);
          break;
        }
        case 'add_rule': {
          const text = sanitizeSurfaceText(String(body.text || '').trim());
          if (!text) throw new Error('规矩或红线内容不能为空');
          const kind = RULE_KINDS.includes(body.kind) ? body.kind : '规矩';
          const rule = { id: `r-${randomUUID().slice(0, 6)}`, kind, text };
          await store.updateState(st => {
            st.rules.push(rule);
          }, { saveUndo: 'caps' });
          result = { rule };
          break;
        }
        case 'edit_rule': {
          const text = sanitizeSurfaceText(String(body.text || '').trim());
          if (!text) throw new Error('内容不能为空');
          await store.updateState(st => {
            const r = st.rules.find(x => x.id === body.ruleId);
            if (!r) throw new Error('未找到该条规矩');
            if (RULE_KINDS.includes(body.kind)) r.kind = body.kind;
            r.text = text;
            r.stale = false;
          }, { saveUndo: 'caps' });
          result = { ruleId: body.ruleId };
          break;
        }
        case 'delete_rule': {
          await store.updateState(st => {
            st.rules = st.rules.filter(x => x.id !== body.ruleId);
          }, { saveUndo: 'caps' });
          result = { deleted: body.ruleId };
          break;
        }
        case 'configure_public_lobby': {
          if ((body.publicLobby || body).enabled && guestServer?.unavailableReason) throw new Error(guestServer.unavailableReason);
          result = {
            publicLobby: await applyPublicLobbyPatch(store, body.publicLobby || body)
          };
          break;
        }
        default:
          return jsonResponse({ ok: false, error: `未知操作：${action}` }, 400);
      }

      const view = await buildSafeView();
      return jsonResponse({ ok: true, result, view });
    } catch (err) {
      const message = action === 'start_extraction' && err?.path ? '项目目录无法读取，请重新选择可访问的本机目录' : err?.message;
      const safeMessage = redactSecrets(message || '操作失败', store.allSecretValues());
      return jsonResponse({ ok: false, error: safeMessage }, 400);
    }
  });

  return disposeAll;

  function disposeAll() {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose();
      } catch {
        // ignore disposer errors
      }
    }
  }
}
