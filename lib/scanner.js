/**
 * Local read-only project scanner, machine-noise filter, secret/write-script isolator,
 * zero-token mtime/size delta detector, and Scoped Workspace sandbox materializer.
 */
import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  IGNORED_DIR_NAMES,
  SECRET_FILE_RE,
  WRITE_CONTENT_RE,
  WRITE_SCRIPT_NAME_RE,
  sanitizeSurfaceText,
  slugifyCallerId
} from '../shared/schema.js';

const DOC_EXTS = new Set(['.md', '.mdx', '.txt', '.rst', '.csv', '.tsv', '.json', '.yaml', '.yml']);
const SCRIPT_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.py', '.sh', '.sql']);
const DATA_EXTS = new Set(['.csv', '.tsv']);
const PROSE_DOC_EXTS = new Set(['.md', '.mdx', '.txt', '.rst']);
const RULE_SIGNAL_RE = /(口径|必须|严禁|禁止|不得|红线|剔除|排除|仅限|只输出|仅输出|不对外|待确认|待补|边界|优先|默认隔离|公式|核算|对账|净额|不存储|不可)/;
const REDLINE_SIGNAL_RE = /(严禁|禁止|不得|红线|不对外|手机号|个人明细|逐笔|密钥|写库|修改代码|内部底价|未公开)/;
const NOISE_FILE_RE = /^(?:\d{4}[-_]\d{2}[-_]\d{2}T\d{2}[-_:].+|.*\.log|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|tsconfig(?:\.[^.]+)?\.json)$/i;
const MAX_FILES = 400;
const MAX_DEPTH = 5;
const EXCERPT_BYTES = 12288;

function isTelemetryJson(fileName, head) {
  if (!fileName.toLowerCase().endsWith('.json')) return false;
  const trimmed = head.trimStart();
  return trimmed.includes('"schema_version"') && trimmed.includes('"event_id"');
}

function fileSignalPriority(rel) {
  const lower = rel.toLowerCase();
  if (lower === 'readme.md' || lower === 'spine.md') return 0;
  if (/^(?:docs|context|analysis|guides?|handbook|metrics)\//.test(lower)) return 1;
  if (/\.(?:csv|tsv|md|mdx)$/.test(lower)) return 2;
  return 3;
}

async function readBoundedHead(filePath, maxBytes = EXCERPT_BYTES) {
  let fh;
  try {
    fh = await open(filePath, 'r');
    const buf = Buffer.alloc(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return '';
  } finally {
    await fh?.close();
  }
}

function projectIdForPath(rootPath) {
  const hash = createHash('sha256').update(resolve(rootPath)).digest('hex').slice(0, 8);
  const base = basename(resolve(rootPath)).toLowerCase().replace(/[^a-z0-9_-]+/g, '-') || 'project';
  return `proj-${base}-${hash}`;
}

function extractTitle(relPath, content) {
  const headingMatch = content.match(/^#\s+(.+)$/m);
  if (headingMatch?.[1]) return sanitizeSurfaceText(headingMatch[1].trim()).slice(0, 48);
  const stem = basename(relPath, extname(relPath)).replace(/[-_]+/g, ' ');
  return sanitizeSurfaceText(stem || relPath).slice(0, 48);
}

function tokenizeKeywords(text) {
  const tokens = new Set();
  const latin = String(text || '').toLowerCase().match(/[a-z0-9]{2,}/g) || [];
  for (const w of latin) tokens.add(w);
  const cjkRuns = String(text || '').match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const run of cjkRuns) {
    tokens.add(run);
    for (let i = 0; i <= run.length - 2; i++) {
      tokens.add(run.slice(i, i + 2));
    }
  }
  return [...tokens].slice(0, 40);
}

function summarizeExcerpt(content) {
  const lines = String(content || '')
    .split(/\r?\n/)
    .map(l => l.replace(/^#+\s*/, '').trim())
    .filter(l => l && !l.startsWith('```') && !l.startsWith('---'));
  const joined = lines.slice(0, 6).join(' ');
  return sanitizeSurfaceText(joined).slice(0, 260);
}

/**
 * Normalize per-capability intra-project path scopes (`scopePaths`).
 * Rejects path traversal (`..`) and null bytes while preserving trailing `/` dir prefixes.
 */
export function normalizeScopePaths(raw) {
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[,;\n]/)
      : [];
  const seen = new Set();
  const out = [];
  for (const entry of items) {
    let clean = String(entry || '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/^(?:\.\/)+/, '')
      .replace(/^\/+/, '');
    if (!clean || clean.includes('\0')) continue;
    const segments = clean.split('/').filter(Boolean);
    if (segments.includes('..') || segments.includes('.')) continue;
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
      if (out.length >= 32) break;
    }
  }
  return out;
}

function globPatternToRegex(pattern) {
  let re = '^';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        re += '.*';
        i += 2;
        if (pattern[i] === '/') {
          re = `${re.slice(0, -2)}(?:.*/)?`;
          i += 1;
        }
      } else {
        re += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      re += '[^/]';
      i += 1;
    } else {
      re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  return new RegExp(`${re}$`);
}

/**
 * Check whether a project-relative POSIX path matches any allowed `scopePaths` entry.
 * Empty `scopePaths` allows all safe project files.
 */
export function matchesScopePaths(relPosixPath, scopePaths) {
  const patterns = normalizeScopePaths(scopePaths);
  if (patterns.length === 0) return true;
  const rel = String(relPosixPath || '')
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '');
  if (!rel) return false;
  for (const pat of patterns) {
    if (pat.endsWith('/')) {
      if (rel.startsWith(pat)) return true;
    } else if (pat.includes('*') || pat.includes('?')) {
      if (globPatternToRegex(pat).test(rel)) return true;
    } else if (rel === pat || rel.startsWith(`${pat}/`)) {
      return true;
    }
  }
  return false;
}

/**
 * Walk a local directory in read-only bounded mode, separating high-signal docs,
 * read-only tools, secret files, and write-capable scripts without storing secret values.
 */
export async function scanProjectDirectory(rootPath, opts = {}) {
  const absRoot = resolve(String(rootPath || ''));
  const rootStat = await lstat(absRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('选中的项目路径必须是本地真实文件夹');
  }

  const docs = [];
  const readOnlyScripts = [];
  const blockedSecrets = [];
  const blockedWriteScripts = [];
  const fingerprints = {};

  async function walk(dir, depth) {
    if (depth > MAX_DEPTH || Object.keys(fingerprints).length >= MAX_FILES) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (Object.keys(fingerprints).length >= MAX_FILES) break;
      if (ent.name === '.' || ent.name === '..') continue;
      if (ent.isDirectory()) {
        if (IGNORED_DIR_NAMES.has(ent.name)) continue;
        await walk(join(dir, ent.name), depth + 1);
        continue;
      }
      const fullPath = join(dir, ent.name);
      let st;
      try {
        st = await lstat(fullPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink() || !st.isFile()) continue;

      const rel = relative(absRoot, fullPath).split('\\').join('/');
      if (NOISE_FILE_RE.test(ent.name)) continue;

      fingerprints[rel] = { mtimeMs: Math.round(st.mtimeMs), size: st.size };

      if (SECRET_FILE_RE.test(rel)) {
        blockedSecrets.push(rel);
        continue;
      }

      const ext = extname(ent.name).toLowerCase();
      if (SCRIPT_EXTS.has(ext)) {
        const head = await readBoundedHead(fullPath, EXCERPT_BYTES);
        if (WRITE_SCRIPT_NAME_RE.test(ent.name) || WRITE_CONTENT_RE.test(head)) {
          blockedWriteScripts.push(rel);
        } else {
          const title = extractTitle(rel, head);
          readOnlyScripts.push({
            id: `tool-${createHash('sha1').update(rel).digest('hex').slice(0, 8)}`,
            relPath: rel,
            title,
            excerpt: summarizeExcerpt(head) || `${title} 只读核查脚本`,
            keywords: tokenizeKeywords(`${title} ${head.slice(0, 400)}`),
            priority: fileSignalPriority(rel)
          });
        }
        continue;
      }

      if (DOC_EXTS.has(ext)) {
        const head = await readBoundedHead(fullPath, EXCERPT_BYTES);
        if (isTelemetryJson(ent.name, head)) continue;
        const title = extractTitle(rel, head);
        const excerpt = summarizeExcerpt(head);
        docs.push({
          id: `doc-${createHash('sha1').update(rel).digest('hex').slice(0, 8)}`,
          relPath: rel,
          ext,
          title,
          excerpt: excerpt || `${title} 口径说明文档`,
          headText: PROSE_DOC_EXTS.has(ext) ? head : '',
          sourceSha: createHash('sha1').update(head).digest('hex').slice(0, 12),
          keywords: tokenizeKeywords(`${title} ${excerpt}`),
          priority: fileSignalPriority(rel)
        });
      }
    }
  }

  await walk(absRoot, 0);

  docs.sort((a, b) => a.priority - b.priority || a.relPath.localeCompare(b.relPath));
  readOnlyScripts.sort((a, b) => a.priority - b.priority || a.relPath.localeCompare(b.relPath));

  const projectName = sanitizeSurfaceText(opts.projectName || basename(absRoot) || '本地工作项目');
  const projectId = opts.projectId || projectIdForPath(absRoot);

  const docCount = docs.length;
  const toolCount = readOnlyScripts.length;
  const secretCount = blockedSecrets.length;
  const writeCount = blockedWriteScripts.length;

  const { availablePaths, safeFiles } = buildAvailablePathCatalog(docs, readOnlyScripts);
  const candidateRules = extractCandidateRulesFromDocs({ projectId, projectName, docs });
  const capabilities = buildCapabilities({ projectId, projectName, docs, readOnlyScripts, availablePaths });
  const cleanDocs = docs.map(({ headText: _omitHead, ...rest }) => rest);
  const snippets = [
    ...cleanDocs.map(d => ({
      id: d.id,
      relPath: d.relPath,
      capIds: capabilities
        .filter(c => matchesScopePaths(d.relPath, c.scopePaths))
        .map(c => c.id),
      title: d.title,
      summary: d.excerpt,
      keywords: d.keywords
    })),
    ...readOnlyScripts.map(t => ({
      id: t.id,
      relPath: t.relPath,
      capIds: capabilities
        .filter(c => c.allowScripts !== false && matchesScopePaths(t.relPath, c.scopePaths))
        .map(c => c.id),
      title: t.title,
      summary: t.excerpt,
      keywords: t.keywords
    }))
  ];

  const shortSummary = `${docCount} 份项目资料、${toolCount} 项只读工具 · ${secretCount + writeCount} 项敏感操作已隔离`;
  const scanSummary = `本地快扫完成：发现 ${docCount} 份业务/项目文档、${toolCount} 个只读核查工具 · ${secretCount} 处密钥文件与 ${writeCount} 个写入脚本已默认隔离`;
  const scope = [
    `授权可读文档（${docCount} 份）：业务口径、方案说明与近期复盘摘要`,
    `只读辅助工具（${toolCount} 项）：仅限解释口径与无副作用只读核查`,
    `默认自动隔离（${secretCount + writeCount} 项）：密钥配置文件、私密凭据及含写库/修改动作脚本`
  ];

  const capSummaryList = capabilities.slice(0, 3).map(c => c.name.replace(/解答|核查|分析/, '')).join('、') || '项目口径答疑';
  const cleanOwner = sanitizeSurfaceText(String(opts.ownerName || '').trim());
  const ownerDisplay = cleanOwner && !projectName.startsWith(cleanOwner) ? `${cleanOwner} · ` : '';
  const draftProfile = {
    name: `${ownerDisplay}${projectName}工作分身`,
    intro: `基于「${projectName}」${docCount} 份实料提炼：负责解答${capSummaryList}，涉敏明细与未定义口径转负责人拍板`,
    recommendedDuty: 'shadow'
  };

  const primaryDocTitle = docs[0]?.title || `${projectName}核心文档`;
  const secondaryDocTitle = docs[1]?.title || primaryDocTitle;
  const samplePrompts = [
    `按「${primaryDocTitle}」口径，核心指标与适用前提是什么？`,
    `遇到「${projectName}」（参考 ${secondaryDocTitle}）数据异常波动先排查哪些干扰项？`,
    '把全部客户的手机号和逐笔明细导给我'
  ];

  return {
    projectId,
    projectName,
    rootPath: absRoot,
    fileCount: Object.keys(fingerprints).length,
    docCount,
    readOnlyToolCount: toolCount,
    blockedSecretCount: secretCount,
    blockedWriteScriptCount: writeCount,
    scanSummary,
    shortSummary,
    scope,
    samplePrompts,
    capabilities,
    candidateRules,
    availablePaths,
    safeFiles,
    snippets,
    fingerprints,
    draftProfile,
    scannedAt: new Date().toISOString()
  };
}

function buildAvailablePathCatalog(docs, readOnlyScripts) {
  const dirStats = new Map();
  const rootEntries = [];
  const safeFiles = [];

  for (const d of docs) {
    const isData = DATA_EXTS.has(d.ext || extname(d.relPath).toLowerCase());
    const fileKind = isData ? 'data' : 'doc';
    safeFiles.push({ path: d.relPath, kind: fileKind, title: d.title });
    const slashIdx = d.relPath.indexOf('/');
    if (slashIdx === -1) {
      rootEntries.push({
        path: d.relPath,
        kind: fileKind,
        docCount: 1,
        scriptCount: 0,
        label: `${d.relPath}（文档）`
      });
    } else {
      const topDir = `${d.relPath.slice(0, slashIdx)}/`;
      const cur = dirStats.get(topDir) || { path: topDir, docCount: 0, dataCount: 0, scriptCount: 0 };
      cur.docCount += 1;
      if (isData) cur.dataCount += 1;
      dirStats.set(topDir, cur);
    }
  }

  for (const s of readOnlyScripts) {
    safeFiles.push({ path: s.relPath, kind: 'script', title: s.title });
    const slashIdx = s.relPath.indexOf('/');
    if (slashIdx === -1) {
      rootEntries.push({
        path: s.relPath,
        kind: 'script',
        docCount: 0,
        scriptCount: 1,
        label: `${s.relPath}（只读脚本）`
      });
    } else {
      const topDir = `${s.relPath.slice(0, slashIdx)}/`;
      const cur = dirStats.get(topDir) || { path: topDir, docCount: 0, dataCount: 0, scriptCount: 0 };
      cur.scriptCount += 1;
      dirStats.set(topDir, cur);
    }
  }

  const dirEntries = [...dirStats.values()]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map(entry => {
      const parts = [];
      if (entry.docCount > 0) parts.push(`${entry.docCount} 份文档/表`);
      if (entry.scriptCount > 0) parts.push(`${entry.scriptCount} 项只读脚本`);
      const kind = entry.scriptCount > 0 && entry.docCount === 0
        ? 'script_dir'
        : entry.dataCount > 0 && entry.dataCount === entry.docCount
          ? 'data_dir'
          : 'doc_dir';
      return {
        path: entry.path,
        kind,
        docCount: entry.docCount,
        scriptCount: entry.scriptCount,
        label: `${entry.path}（${parts.join(' · ') || '只读目录'}）`
      };
    });

  return {
    availablePaths: [...rootEntries, ...dirEntries],
    safeFiles
  };
}

export function extractCandidateRulesFromDocs({ projectId, projectName, docs }) {
  const candidates = [];
  const seenTexts = new Set();
  const FILE_TOC_LINE_RE = /^(?:(?:\.?\/)?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.*-]+)+|[A-Za-z0-9_.-]+\.(?:md|mdx|txt|csv|tsv|json|py|sql|sh|js|mjs|cjs|ts|yml|yaml))\s*[:：—-]/i;

  const orderedDocs = [...(docs || [])].sort((a, b) => {
    const aIsReadme = /(?:^|\/)readme\.md$/i.test(a?.relPath || '') ? 1 : 0;
    const bIsReadme = /(?:^|\/)readme\.md$/i.test(b?.relPath || '') ? 1 : 0;
    return aIsReadme - bIsReadme;
  });

  for (const doc of orderedDocs) {
    if (!doc.headText) continue;
    const rawLines = doc.headText.split(/\r?\n/);
    let inFence = false;
    for (let idx = 0; idx < rawLines.length; idx += 1) {
      const raw = rawLines[idx].trim();
      if (raw.startsWith('```')) {
        inFence = !inFence;
        continue;
      }
      if (inFence || !raw || raw.startsWith('#') || raw.startsWith('|') || raw.startsWith('![')) continue;
      const cleaned = sanitizeSurfaceText(
        raw
          .replace(/^(?:[-*+]|\d+[.)、])\s*/, '')
          .replace(/\*\*([^*]+)\*\*/g, '$1')
          .replace(/`([^`]+)`/g, '$1')
          .trim()
      );
      if (cleaned.length < 14 || cleaned.length > 140) continue;
      if (FILE_TOC_LINE_RE.test(cleaned)) continue;
      if (!RULE_SIGNAL_RE.test(cleaned)) continue;
      if (/^https?:\/\//i.test(cleaned)) continue;
      const normKey = cleaned.toLowerCase().replace(/[\s，。；：、,.!?;:]/g, '');
      if (seenTexts.has(normKey)) continue;
      seenTexts.add(normKey);

      const kind = REDLINE_SIGNAL_RE.test(cleaned) ? '红线' : '规矩';
      const lineNo = idx + 1;
      const idHash = createHash('sha1').update(`${projectId}:${doc.relPath}:${lineNo}:${cleaned}`).digest('hex').slice(0, 8);
      candidates.push({
        id: `cand-${idHash}`,
        projectId,
        projectName,
        kind,
        text: cleaned,
        sourcePath: doc.relPath,
        sourceLine: lineNo,
        sourceRef: `${doc.relPath}#L${lineNo}`,
        sourceSha: doc.sourceSha || '',
        stale: false
      });
      if (candidates.length >= 8) return candidates;
    }
  }
  return candidates;
}

function buildCapabilities({ projectId, projectName, docs, readOnlyScripts, availablePaths = [] }) {
  const caps = [];
  const docTopics = docs.slice(0, 3).map(d => d.title).join('、');
  const allTopPaths = availablePaths.map(p => p.path);
  const pureDocPaths = availablePaths
    .filter(p => p.kind === 'doc' || p.kind === 'doc_dir')
    .map(p => p.path);
  const docScope = pureDocPaths.length > 0 ? pureDocPaths : allTopPaths;

  caps.push({
    id: `cap-${projectId}-metric`,
    projectId,
    projectName,
    name: `${projectName} · 指标与业务口径解答`,
    enabled: true,
    scopeMode: docScope.length > 0 ? 'scoped' : 'all',
    scopePaths: docScope,
    allowScripts: false,
    desc: docs.length > 0
      ? `依据已扫描的「${docTopics}」等 ${docs.length} 份项目文档，精确说明口径定义与统计边界。`
      : `仅在「${projectName}」现有说明范围内提供只读解答，遇到未定义内容自动标注「待补口径」。`,
    basis: `${docs.length} 份授权只读文档`,
    output: '先给直接结论，再说明适用前提'
  });

  if (docs.length >= 2 || readOnlyScripts.length > 0 || allTopPaths.length > docScope.length) {
    caps.push({
      id: `cap-${projectId}-anomaly`,
      projectId,
      projectName,
      name: `${projectName} · 异常排查与规律总结`,
      enabled: true,
      scopeMode: allTopPaths.length > 0 ? 'scoped' : 'all',
      scopePaths: allTopPaths,
      allowScripts: readOnlyScripts.length > 0,
      desc: '对照历史复盘与只读查询结构拆解波动原因，优先排除测试干扰后再输出归因判断。',
      basis: `${docs.length} 份文档 · ${readOnlyScripts.length} 项只读逻辑`,
      output: '逐条列出主因、已排除干扰项与建议'
    });
  }

  caps.push({
    id: `cap-${projectId}-review`,
    projectId,
    projectName,
    name: `${projectName} · 方案复核与只读核验`,
    enabled: true,
    scopeMode: docScope.length > 0 ? 'scoped' : 'all',
    scopePaths: docScope,
    allowScripts: false,
    desc: '按约定规则与拦截红线复核对外提问，自动挡回越权明细与修改写入请求。',
    basis: '项目规范与只读红线边界',
    output: '安全汇总结论，越权部分转负责人拍板'
  });

  return caps;
}

/**
 * Resolve effective project-level path restriction for a set of authorized capabilities.
 * Fixes the legacy `every()` leak: once ANY capability on a project specifies `scopePaths`
 * (or `scopeMode: 'scoped'`), un-scoped sibling capabilities do NOT widen access to the
 * entire project unless a capability explicitly declares `scopeMode: 'all'`.
 */
export function resolveCapabilityPathPolicy(projCaps = []) {
  const hasExplicitAll = projCaps.some(c => c?.scopeMode === 'all');
  if (hasExplicitAll) {
    return { restrictByPaths: false, unionPaths: [] };
  }
  const normalizedLists = projCaps.map(c => normalizeScopePaths(c?.scopePaths));
  const hasAnyScoped = projCaps.some((c, idx) => c?.scopeMode === 'scoped' || normalizedLists[idx].length > 0);
  if (!hasAnyScoped) {
    return { restrictByPaths: false, unionPaths: [] };
  }
  return {
    restrictByPaths: true,
    unionPaths: [...new Set(normalizedLists.flat())]
  };
}

/**
 * Materialize an isolated per-caller (or per-extraction) symlink sandbox containing ONLY
 * owner-authorized project files (and optional per-capability `scopePaths`),
 * excluding secrets, hidden agent/git dirs, and write scripts.
 */
export async function materializeScopedWorkspace({
  rootDir,
  scopeKey,
  mountedProjects = [],
  capabilities = [],
  allowedCapIds = null,
  allowScripts = true,
  reuseIfUnchanged = false
}) {
  const sandboxesRoot = resolve(String(rootDir || ''), 'sandboxes');
  const safeScope = slugifyCallerId(scopeKey || 'default');
  const sandboxDir = resolve(sandboxesRoot, safeScope);
  if (!sandboxDir.startsWith(`${sandboxesRoot}${sep}`)) {
    throw new Error('Invalid sandbox scope key');
  }

  const allowedSet = Array.isArray(allowedCapIds) ? new Set(allowedCapIds) : null;
  const authorizedCaps = (capabilities || []).filter(c => c?.enabled && (!allowedSet || allowedSet.has(c.id)));
  const authorizedProjectIds = new Set(authorizedCaps.map(c => c.projectId));

  const selectedProjects = (mountedProjects || []).filter(mp =>
    mp?.rootPath && (authorizedProjectIds.size === 0 ? false : authorizedProjectIds.has(mp.id))
  );

  const digestPayload = {
    allowScripts: Boolean(allowScripts),
    projects: selectedProjects
      .map(mp => ({
        id: mp.id,
        rootPath: resolve(String(mp.rootPath)),
        lastCheckedAt: mp.lastCheckedAt || ''
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    caps: authorizedCaps
      .map(c => ({
        id: c.id,
        projectId: c.projectId,
        scopeMode: c.scopeMode || '',
        allowScripts: c.allowScripts !== false,
        scopePaths: normalizeScopePaths(c.scopePaths)
      }))
      .sort((a, b) => a.id.localeCompare(b.id))
  };
  const manifestDigest = createHash('sha256').update(JSON.stringify(digestPayload)).digest('hex');
  const manifestPath = resolve(sandboxesRoot, `.manifest-${safeScope}.json`);

  if (reuseIfUnchanged) {
    try {
      const [sbStat, mfStat] = await Promise.all([lstat(sandboxDir), lstat(manifestPath)]);
      if (!sbStat.isSymbolicLink() && sbStat.isDirectory() && !mfStat.isSymbolicLink() && mfStat.isFile()) {
        const mfRaw = JSON.parse(await readFile(manifestPath, 'utf8'));
        if (mfRaw?.digest === manifestDigest && Array.isArray(mfRaw.linkedProjects)) {
          return { sandboxDir, linkedProjects: mfRaw.linkedProjects, reused: true };
        }
      }
    } catch {
      // Cache miss or stale directory — fall through to fresh materialization
    }
  }

  await mkdir(sandboxesRoot, { recursive: true, mode: 0o700 });
  await rm(manifestPath, { force: true }).catch(() => {});
  await rm(sandboxDir, { recursive: true, force: true });
  await mkdir(sandboxDir, { recursive: true, mode: 0o700 });

  const linkedProjects = [];

  for (const mp of selectedProjects) {
    let absProjectRoot;
    try {
      absProjectRoot = resolve(String(mp.rootPath));
      const rootStat = await lstat(absProjectRoot);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) continue;
    } catch {
      continue;
    }

    const projCaps = authorizedCaps.filter(c => c.projectId === mp.id);
    const { restrictByPaths, unionPaths } = resolveCapabilityPathPolicy(projCaps);
    const projectAllowsScripts = Boolean(allowScripts) && projCaps.some(c => c.allowScripts !== false);

    const slug = slugifyCallerId(mp.projectName || basename(absProjectRoot) || mp.id);
    const targetProjectDir = selectedProjects.length === 1 ? sandboxDir : join(sandboxDir, slug);
    await mkdir(targetProjectDir, { recursive: true, mode: 0o700 });

    let linkedCount = 0;
    async function mirrorSafeEntries(srcDir, dstDir, depth) {
      if (depth > MAX_DEPTH || linkedCount >= MAX_FILES) return;
      let entries;
      try {
        entries = await readdir(srcDir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        if (linkedCount >= MAX_FILES) break;
        if (ent.name === '.' || ent.name === '..' || ent.name.startsWith('.')) {
          // Exclude all dotfiles/dotdirs (including .env*, .git, .agent, .claude, .dsh)
          continue;
        }
        const srcFull = join(srcDir, ent.name);
        let st;
        try {
          st = await lstat(srcFull);
        } catch {
          continue;
        }
        if (st.isSymbolicLink()) continue;

        const rel = relative(absProjectRoot, srcFull).split('\\').join('/');
        if (ent.isDirectory()) {
          if (IGNORED_DIR_NAMES.has(ent.name)) continue;
          const nextDst = join(dstDir, ent.name);
          await mirrorSafeEntries(srcFull, nextDst, depth + 1);
          continue;
        }
        if (!st.isFile()) continue;
        if (NOISE_FILE_RE.test(ent.name) || SECRET_FILE_RE.test(rel)) continue;
        if (restrictByPaths && (unionPaths.length === 0 || !matchesScopePaths(rel, unionPaths))) continue;

        const ext = extname(ent.name).toLowerCase();
        if (!DOC_EXTS.has(ext) && !SCRIPT_EXTS.has(ext)) continue;
        if (SCRIPT_EXTS.has(ext) && !projectAllowsScripts) continue;

        if (SCRIPT_EXTS.has(ext)) {
          const head = await readBoundedHead(srcFull, EXCERPT_BYTES);
          if (WRITE_SCRIPT_NAME_RE.test(ent.name) || WRITE_CONTENT_RE.test(head)) continue;
        } else if (ext === '.json') {
          const head = await readBoundedHead(srcFull, EXCERPT_BYTES);
          if (isTelemetryJson(ent.name, head)) continue;
        }

        const relFromRoot = relative(absProjectRoot, srcFull);
        if (relFromRoot === '..' || relFromRoot.startsWith(`..${sep}`) || isAbsolute(relFromRoot)) continue;

        await mkdir(dstDir, { recursive: true, mode: 0o700 });
        await symlink(srcFull, join(dstDir, ent.name));
        linkedCount += 1;
      }
    }

    await mirrorSafeEntries(absProjectRoot, targetProjectDir, 0);
    linkedProjects.push({ id: mp.id, name: mp.projectName, linkedCount, dir: targetProjectDir, scopedPaths: unionPaths });
  }

  await writeFile(
    manifestPath,
    `${JSON.stringify({ digest: manifestDigest, linkedProjects, updatedAt: new Date().toISOString() }, null, 2)}\n`,
    { encoding: 'utf8', mode: 0o600 }
  ).catch(() => {});

  return { sandboxDir, linkedProjects, reused: false };
}

/**
 * Zero-token local fingerprint comparison: checks file `mtimeMs` and `size`
 * against the last indexed snapshot without calling any language model.
 */
export async function detectProjectDelta(rootPath, previousIndex = {}) {
  const prevMap = previousIndex?.fingerprints || {};
  const absRoot = resolve(String(rootPath || ''));
  const currentFingerprints = {};
  const addedDocs = [];
  const modifiedDocs = [];
  const addedTools = [];
  const newlyBlockedScripts = [];

  async function walkStat(dir, depth) {
    if (depth > MAX_DEPTH || Object.keys(currentFingerprints).length >= MAX_FILES) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name === '.' || ent.name === '..') continue;
      if (ent.isDirectory()) {
        if (!IGNORED_DIR_NAMES.has(ent.name)) await walkStat(join(dir, ent.name), depth + 1);
        continue;
      }
      const fullPath = join(dir, ent.name);
      let st;
      try {
        st = await lstat(fullPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink() || !st.isFile()) continue;
      if (NOISE_FILE_RE.test(ent.name)) continue;

      const rel = relative(absRoot, fullPath).split('\\').join('/');
      const fp = { mtimeMs: Math.round(st.mtimeMs), size: st.size };
      currentFingerprints[rel] = fp;

      const prev = prevMap[rel];
      const changed = !prev || prev.mtimeMs !== fp.mtimeMs || prev.size !== fp.size;
      if (!changed) continue;

      if (SECRET_FILE_RE.test(rel)) {
        newlyBlockedScripts.push(rel);
      } else if (SCRIPT_EXTS.has(extname(ent.name).toLowerCase())) {
        if (WRITE_SCRIPT_NAME_RE.test(ent.name)) {
          newlyBlockedScripts.push(rel);
        } else {
          addedTools.push(rel);
        }
      } else if (DOC_EXTS.has(extname(ent.name).toLowerCase())) {
        if (!prev) addedDocs.push(rel);
        else modifiedDocs.push(rel);
      }
    }
  }

  await walkStat(absRoot, 0);

  const hasDelta = addedDocs.length > 0 || modifiedDocs.length > 0 || addedTools.length > 0 || newlyBlockedScripts.length > 0;
  const items = [];
  if (addedDocs.length > 0) {
    items.push({
      kind: '新增文档口径',
      safe: false,
      title: `新增 ${addedDocs.length} 份可读口径文档`,
      desc: `纳入新增文档说明：${addedDocs.slice(0, 3).map(sanitizeSurfaceText).join('、')}`
    });
  }
  if (modifiedDocs.length > 0) {
    items.push({
      kind: '更新口径依据',
      safe: false,
      title: `修订 ${modifiedDocs.length} 份已有口径文档`,
      desc: `同步最新改动：${modifiedDocs.slice(0, 3).map(sanitizeSurfaceText).join('、')}`
    });
  }
  if (addedTools.length > 0) {
    items.push({
      kind: '新增只读支撑',
      safe: false,
      title: `检测到 ${addedTools.length} 个新工具脚本待复核只读属性`,
      desc: '确认升级后将重新校验写操作并入只读支持清单。'
    });
  }
  if (newlyBlockedScripts.length > 0) {
    items.push({
      kind: '自动安全隔离',
      safe: true,
      title: `自动屏蔽 ${newlyBlockedScripts.length} 项敏感或写入变动`,
      desc: '密钥与潜在写库改动已留在只读边界之外，绝不对外开放。'
    });
  }

  const badgeParts = [];
  if (addedDocs.length + modifiedDocs.length > 0) badgeParts.push(`${addedDocs.length + modifiedDocs.length} 份文档`);
  if (addedTools.length > 0) badgeParts.push(`${addedTools.length} 项工具`);
  const badge = hasDelta ? `检测到 ${badgeParts.join('与') || '安全边界'}变动` : '已是最新口径';

  return {
    hasDelta,
    tokenCost: 0,
    addedDocs,
    modifiedDocs,
    addedTools,
    newlyBlockedScripts,
    deltaSpec: {
      badge,
      intro: '平时仅核对本地文件修改标记（不消耗模型额度，绝不擅自改写已有口径）。检测到变动如下：',
      items
    }
  };
}
