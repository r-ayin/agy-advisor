/**
 * Async, non-locking workspace + verified past-memory context collector for agy-advisor.
 * Separates untrusted repository status (`workspaceContext`) from trusted memory (`memoryContext`).
 */
import { execFile as execFileCb } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFile = promisify(execFileCb);

const MAX_WIKI_MATCHES = 3;
const MAX_SINGLE_WIKI_CHARS = 1_400;
const MAX_WORKSPACE_CHARS = 1_500;
const MAX_GIT_STATUS_LINES = 20;
const MAX_DIR_ENTRIES = 24;
const GIT_TIMEOUT_MS = 1_200;
const EVIDENCE_COMMENT_RE = /<!--\s*evidence:[\s\S]*?-->/giu;
const MIRROR_COMMENT_RE = /<!--[\s\S]*?-->/gu;

const IGNORED_DIR_ENTRIES = new Set([
  '.git',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  '.next',
  'dist',
  '.cache',
]);

const GENERIC_CONTAINER_DIRS = new Set([
  'root',
  'home',
  'mnt',
  'tmp',
  'var',
  'usr',
  'users',
  'admin',
  'desktop',
  'downloads',
  'documents',
  'projects',
  'project',
  'workspace',
  'workspaces',
  'repos',
  'repo',
  'coding',
  'code',
  'dev',
  'work',
  'src',
  'lib',
  'app',
  'apps',
  'packages',
  'scratch',
  'dshcoding',
  'dsh',
]);

const GENERIC_WIKI_STEMS = new Set([
  'models',
  'model',
  'build',
  'verify',
  'proxy',
  'send',
  'main',
  'lib',
  'background',
  'catalog',
  'spec',
  'config',
  'test',
  'notes',
  'index',
  'dshcoding',
]);

const STOP_TOKENS = new Set([
  ...GENERIC_CONTAINER_DIRS,
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'into', 'have', 'will',
  'please', 'file', 'files', 'data', 'test', 'help', 'check', 'run', 'update',
  'fix', 'add', 'get', 'set', 'use', 'new', 'all', 'not', 'can', 'are', 'was',
]);

const CJK_STOP_GRAMS = new Set([
  '我们', '你们', '他们', '这个', '那个', '什么', '怎么', '可以', '进行', '一下',
  '帮我', '请问', '需要', '如果', '没有', '已经', '问题', '目前', '当前', '现在',
  '继续', '然后', '或者', '以及', '是否', '应该', '一个', '全部', '修复', '检查', '查看',
]);

function normalizeToken(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/gu, '');
}

function isCjk(value) {
  return /[\u4e00-\u9fff]/u.test(value);
}

function clipText(text, maxChars) {
  const trimmed = String(text || '').trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function extractProjectTokens(targetDir) {
  const tokens = new Set();
  const segments = targetDir.split(/[\\/]+/u).filter(Boolean);
  if (segments.length === 0) return tokens;
  const leaf = segments[segments.length - 1];
  const candidates = [leaf];
  if (segments.length >= 2 && GENERIC_CONTAINER_DIRS.has(normalizeToken(leaf))) {
    candidates.push(segments[segments.length - 2]);
  }
  for (const seg of candidates) {
    const joined = normalizeToken(seg);
    if (joined.length >= 2 && !GENERIC_CONTAINER_DIRS.has(joined)) tokens.add(joined);
    for (const part of seg.split(/[\s._-]+/u)) {
      const norm = normalizeToken(part);
      const minLen = isCjk(norm) ? 2 : 3;
      if (norm.length >= minLen && !GENERIC_CONTAINER_DIRS.has(norm) && !STOP_TOKENS.has(norm)) {
        tokens.add(norm);
      }
    }
  }
  return tokens;
}

export function extractQueryTokens(texts) {
  const tokens = new Set();
  for (const raw of texts || []) {
    if (!raw) continue;
    const sample = String(raw).slice(0, 2_000);
    const asciiMatches = sample.match(/[a-zA-Z0-9][a-zA-Z0-9_.-]{2,}/gu);
    if (asciiMatches) {
      for (const m of asciiMatches) {
        const norm = normalizeToken(m);
        if (norm.length >= 3 && !STOP_TOKENS.has(norm)) tokens.add(norm);
        for (const sub of m.split(/[._-]+/u)) {
          const subNorm = normalizeToken(sub);
          if (subNorm.length >= 3 && !STOP_TOKENS.has(subNorm)) tokens.add(subNorm);
        }
      }
    }
    const cjkRuns = sample.match(/[\u4e00-\u9fff]{2,}/gu);
    if (cjkRuns) {
      for (const run of cjkRuns) {
        if (run.length <= 4 && !CJK_STOP_GRAMS.has(run)) tokens.add(run);
        const capped = run.slice(0, 60);
        for (let i = 0; i <= capped.length - 2; i += 1) {
          const bi = capped.slice(i, i + 2);
          if (!CJK_STOP_GRAMS.has(bi)) tokens.add(bi);
          if (i <= capped.length - 3) {
            const tri = capped.slice(i, i + 3);
            if (!CJK_STOP_GRAMS.has(tri)) tokens.add(tri);
          }
        }
      }
    }
  }
  return tokens;
}

async function readGitOverview(cwd, signal) {
  if (signal?.aborted) return undefined;
  try {
    const { stdout: topRaw } = await execFile(
      'git',
      ['--no-optional-locks', 'rev-parse', '--show-toplevel'],
      { cwd, timeout: GIT_TIMEOUT_MS, encoding: 'utf8', maxBuffer: 64 * 1024, signal },
    );
    const topLevel = topRaw.trim();
    if (!topLevel || signal?.aborted) return undefined;
    const { stdout: statusRaw } = await execFile(
      'git',
      ['--no-optional-locks', 'status', '--short', '-b'],
      { cwd, timeout: GIT_TIMEOUT_MS, encoding: 'utf8', maxBuffer: 64 * 1024, signal },
    );
    const lines = statusRaw.trim().split(/\r?\n/u).filter(Boolean);
    const branchLine = (lines[0] || '').replace(/^##\s*/u, '');
    const changed = lines.slice(1);
    const shown = changed.slice(0, MAX_GIT_STATUS_LINES);
    const extra = changed.length > MAX_GIT_STATUS_LINES ? `\n  ... (+${changed.length - MAX_GIT_STATUS_LINES} more)` : '';
    const changesBlock =
      shown.length > 0
        ? `Modified/untracked (${changed.length}):\n${shown.map((l) => `  ${l}`).join('\n')}${extra}`
        : 'Working tree clean.';
    return { topLevel, text: `Git repo: ${topLevel}\nBranch: ${branchLine}\n${changesBlock}` };
  } catch {
    return undefined;
  }
}

async function readDirOverview(cwd, signal) {
  if (signal?.aborted) return undefined;
  let dirHandle;
  try {
    dirHandle = await fs.opendir(cwd);
    const entries = [];
    for await (const entry of dirHandle) {
      if (signal?.aborted) break;
      if (entry.name.startsWith('.') || IGNORED_DIR_ENTRIES.has(entry.name)) continue;
      entries.push(entry.isDirectory() ? `${entry.name}/` : entry.name);
      if (entries.length >= MAX_DIR_ENTRIES) break;
    }
    if (entries.length === 0) return undefined;
    entries.sort((a, b) => a.localeCompare(b));
    return `Top-level non-hidden entries: ${entries.join(', ')}`;
  } catch {
    return undefined;
  } finally {
    try {
      await dirHandle?.close();
    } catch {
      // closed
    }
  }
}

function scoreWikiStem(stem, projectTokens, queryTokens) {
  const normStem = normalizeToken(stem);
  if (normStem.length < 2) return { score: 0, normStem, isGeneric: false };
  const isGeneric = GENERIC_WIKI_STEMS.has(normStem);
  let score = 0;
  for (const pt of projectTokens) {
    if (normStem === pt) score += 10;
    else if (pt.length >= 4 && normStem.length >= 4 && (normStem.includes(pt) || pt.includes(normStem))) score += 5;
  }
  for (const qt of queryTokens) {
    if (normStem === qt) score += isGeneric ? 3 : 6;
    else if (!isGeneric && qt.length >= 4 && normStem.length >= 4 && (normStem.includes(qt) || qt.includes(normStem))) score += 2;
  }
  return { score, normStem, isGeneric };
}

function countBodyCorroboration(bodyLower, stemNorm, projectTokens, queryTokens) {
  let hits = 0;
  const seen = new Set();
  for (const tok of [...projectTokens, ...queryTokens]) {
    if (tok === stemNorm || seen.has(tok)) continue;
    seen.add(tok);
    const minLen = isCjk(tok) ? 2 : 4;
    if (tok.length >= minLen && bodyLower.includes(tok)) {
      hits += 1;
      if (hits >= 2) break;
    }
  }
  return hits;
}

export async function collectProjectAndMemoryContext(options = {}) {
  if (options.signal?.aborted) return {};
  const maxChars = Math.max(500, options.maxChars ?? 5_500);
  const cwd = typeof options.cwd === 'string' ? options.cwd.trim() : '';

  let workspaceContext;
  let gitTopLevel;
  if (cwd) {
    try {
      const st = await fs.stat(cwd);
      if (st.isDirectory()) {
        const lines = [`Workspace cwd: ${cwd}`];
        const gitInfo = await readGitOverview(cwd, options.signal);
        if (gitInfo) {
          gitTopLevel = gitInfo.topLevel;
          lines.push(gitInfo.text);
        } else {
          const dirInfo = await readDirOverview(cwd, options.signal);
          if (dirInfo) lines.push(dirInfo);
        }
        workspaceContext = clipText(lines.join('\n'), Math.min(MAX_WORKSPACE_CHARS, maxChars));
      }
    } catch {
      // cwd missing or unreadable
    }
  }

  const projectTokens = extractProjectTokens(gitTopLevel || cwd || '');
  const queryTokens = extractQueryTokens(options.queryTexts || []);
  const memBudget = Math.max(400, maxChars - (workspaceContext ? workspaceContext.length + 2 : 0));

  const home = os.homedir();
  const wikiDirs = options.memoryWikiDirs || [
    path.join(home, '.dsh', 'memory-os', 'wiki'),
  ];

  const memorySections = [];
  let usedMem = 0;

  for (const wikiDir of wikiDirs) {
    if (memorySections.length >= MAX_WIKI_MATCHES || options.signal?.aborted) break;
    let entries;
    try {
      entries = await fs.readdir(wikiDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const candidates = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.md') || entry.name.startsWith('.')) continue;
      const stem = entry.name.slice(0, -3);
      const scored = scoreWikiStem(stem, projectTokens, queryTokens);
      if (scored.score > 0) {
        candidates.push({ file: path.join(wikiDir, entry.name), stem, ...scored });
      }
    }
    candidates.sort((a, b) => b.score - a.score || a.stem.localeCompare(b.stem));
    for (const item of candidates) {
      if (memorySections.length >= MAX_WIKI_MATCHES) break;
      const rem = memBudget - usedMem;
      if (rem < 120) break;
      try {
        const raw = await fs.readFile(item.file, 'utf8');
        const cleaned = raw.replace(EVIDENCE_COMMENT_RE, '').trim();
        if (!cleaned) continue;
        if (item.isGeneric && countBodyCorroboration(cleaned.toLowerCase(), item.normStem, projectTokens, queryTokens) < 1) {
          continue;
        }
        const block = `[memory/wiki/${item.stem}.md]\n${clipText(cleaned, Math.min(MAX_SINGLE_WIKI_CHARS, rem - 40))}`;
        memorySections.push(block);
        usedMem += block.length + 2;
      } catch {
        // skip
      }
    }
  }

  const summaryPath = options.memorySummaryPath ?? path.join(home, '.dsh', 'memory', 'summary.md');
  if (memBudget - usedMem >= 200) {
    try {
      const raw = await fs.readFile(summaryPath, 'utf8');
      const sections = raw
        .replace(MIRROR_COMMENT_RE, '')
        .split(/\n---\n/u)
        .map((s) => s.trim())
        .filter((s) => s.includes('## '));
      const allTokens = new Set([...projectTokens, ...queryTokens]);
      let best;
      for (const sec of sections) {
        const lower = sec.toLowerCase();
        let score = 0;
        for (const tok of allTokens) {
          const minLen = isCjk(tok) ? 2 : 3;
          if (tok.length >= minLen && lower.includes(tok)) {
            score += projectTokens.has(tok) ? 4 : 2;
          }
        }
        if (score >= 4 && (!best || score > best.score)) best = { text: sec, score };
      }
      if (best) {
        memorySections.push(`[memory/summary.md excerpt]\n${clipText(best.text, Math.min(900, memBudget - usedMem))}`);
      }
    } catch {
      // no summary file
    }
  }

  const memoryContext = memorySections.length > 0 ? clipText(memorySections.join('\n\n'), memBudget) : undefined;
  return {
    ...(workspaceContext ? { workspaceContext } : {}),
    ...(memoryContext ? { memoryContext } : {}),
  };
}
