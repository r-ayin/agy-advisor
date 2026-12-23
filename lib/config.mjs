/**
 * Hot-reloading configuration, per-conversation state, cooldowns, and review history log for agy-advisor.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_CONFIG_PATH = path.join(os.homedir(), '.gemini', 'config', 'agy-advisor.json');
export const DEFAULT_REDACT_PATH = path.join(os.homedir(), '.dsh', 'advisor-redact.json');
export const CONFIG_ENV_VAR = 'AGY_ADVISOR_CONFIG';
const MAX_REVIEW_LOG_ENTRIES = 100;

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  reviewEverySteps: 8,
  enableMidWorkReview: true,
  enableFinalReview: true,
  showInlineNotices: true,
  maxFinalReviewsPerTurn: 1,
  maxProactiveReviewsPerTurn: 12,
  finalModels: ['gemini-4-carbon-high', 'gemini-4-neon-xhigh', 'claude-opus-5-5-high'],
  proactiveModels: ['gemini-4-carbon-high', 'gemini-4-carbon-medium', 'gemini-4-neon-medium'],
  toolModels: ['gemini-4-carbon-high', 'gemini-4-neon-xhigh', 'claude-opus-5-5-high'],
  quotaCooldownSec: 600,
  timeoutSec: 150,
  maxTranscriptChars: 120_000,
  minSubstantiveFinalChars: 120,
  includeProjectMemoryContext: true,
  enableSessionCache: true,
  enablePersistentWorker: true,
  maxSessionChars: 240_000,
  maxSessionTokens: 140_000,
  maxSessionTurns: 24,
  workerIdleSec: 600,
  redactRulesFile: DEFAULT_REDACT_PATH,
});

function expandHome(p) {
  if (typeof p !== 'string') return '';
  const trimmed = p.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function normalizeModelList(raw, fallback) {
  if (!Array.isArray(raw)) return [...fallback];
  const cleaned = raw.map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean);
  return cleaned.length > 0 ? cleaned : [...fallback];
}

function clampInt(val, fallback, min, max) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  const n = Math.trunc(val);
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

export function resolveConfigPath(explicitPath) {
  if (explicitPath && explicitPath.trim()) return expandHome(explicitPath);
  const envPath = process.env[CONFIG_ENV_VAR]?.trim();
  if (envPath) return expandHome(envPath);
  return DEFAULT_CONFIG_PATH;
}

export function loadAdvisorConfig(explicitPath) {
  const filePath = resolveConfigPath(explicitPath);
  let raw = {};
  let exists = false;
  let parseError;
  try {
    if (fs.existsSync(filePath)) {
      exists = true;
      const text = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/u, '');
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        raw = parsed;
      } else {
        parseError = 'config root must be a JSON object';
      }
    }
  } catch (err) {
    parseError = err instanceof Error ? err.message : String(err);
  }

  return {
    filePath,
    exists,
    ...(parseError ? { parseError } : {}),
    enabled: raw.enabled !== false,
    reviewEverySteps: clampInt(raw.reviewEverySteps, DEFAULT_CONFIG.reviewEverySteps, 1, 1000),
    enableMidWorkReview: raw.enableMidWorkReview !== false,
    enableFinalReview: raw.enableFinalReview !== false,
    showInlineNotices: raw.showInlineNotices !== false,
    maxFinalReviewsPerTurn: clampInt(raw.maxFinalReviewsPerTurn, DEFAULT_CONFIG.maxFinalReviewsPerTurn, 1, 3),
    maxProactiveReviewsPerTurn: clampInt(raw.maxProactiveReviewsPerTurn, DEFAULT_CONFIG.maxProactiveReviewsPerTurn, 1, 50),
    finalModels: normalizeModelList(raw.finalModels, DEFAULT_CONFIG.finalModels),
    proactiveModels: normalizeModelList(raw.proactiveModels, DEFAULT_CONFIG.proactiveModels),
    toolModels: normalizeModelList(raw.toolModels, DEFAULT_CONFIG.toolModels),
    quotaCooldownSec: clampInt(raw.quotaCooldownSec, DEFAULT_CONFIG.quotaCooldownSec, 30, 86400),
    timeoutSec: clampInt(raw.timeoutSec, DEFAULT_CONFIG.timeoutSec, 15, 300),
    maxTranscriptChars: clampInt(raw.maxTranscriptChars, DEFAULT_CONFIG.maxTranscriptChars, 8_000, 500_000),
    minSubstantiveFinalChars: clampInt(raw.minSubstantiveFinalChars, DEFAULT_CONFIG.minSubstantiveFinalChars, 0, 5_000),
    includeProjectMemoryContext: raw.includeProjectMemoryContext !== false,
    enableSessionCache: raw.enableSessionCache !== false,
    enablePersistentWorker: raw.enablePersistentWorker !== false,
    maxSessionChars: clampInt(raw.maxSessionChars, DEFAULT_CONFIG.maxSessionChars, 20_000, 800_000),
    maxSessionTokens: clampInt(raw.maxSessionTokens, DEFAULT_CONFIG.maxSessionTokens, 20_000, 500_000),
    maxSessionTurns: clampInt(raw.maxSessionTurns, DEFAULT_CONFIG.maxSessionTurns, 2, 100),
    workerIdleSec: clampInt(raw.workerIdleSec, DEFAULT_CONFIG.workerIdleSec, 60, 3600),
    redactRulesFile:
      typeof raw.redactRulesFile === 'string'
        ? expandHome(raw.redactRulesFile)
        : DEFAULT_CONFIG.redactRulesFile,
  };
}

export function saveAdvisorConfig(patch, explicitPath) {
  const filePath = resolveConfigPath(explicitPath);
  const current = loadAdvisorConfig(filePath);
  const merged = {
    _help:
      '反重力全自动顾问（agy-advisor）热加载配置文件：随时修改保存即生效，无需重启。在终端运行 `agy models` 可查看所有可用的订阅模型 ID。',
    enabled: typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled,
    reviewEverySteps: clampInt(patch.reviewEverySteps, current.reviewEverySteps, 1, 1000),
    enableMidWorkReview:
      typeof patch.enableMidWorkReview === 'boolean'
        ? patch.enableMidWorkReview
        : current.enableMidWorkReview,
    enableFinalReview:
      typeof patch.enableFinalReview === 'boolean'
        ? patch.enableFinalReview
        : current.enableFinalReview,
    showInlineNotices:
      typeof patch.showInlineNotices === 'boolean'
        ? patch.showInlineNotices
        : current.showInlineNotices,
    maxFinalReviewsPerTurn: clampInt(
      patch.maxFinalReviewsPerTurn,
      current.maxFinalReviewsPerTurn,
      1,
      3,
    ),
    maxProactiveReviewsPerTurn: clampInt(
      patch.maxProactiveReviewsPerTurn,
      current.maxProactiveReviewsPerTurn,
      1,
      50,
    ),
    finalModels: Array.isArray(patch.finalModels)
      ? normalizeModelList(patch.finalModels, current.finalModels)
      : current.finalModels,
    proactiveModels: Array.isArray(patch.proactiveModels)
      ? normalizeModelList(patch.proactiveModels, current.proactiveModels)
      : current.proactiveModels,
    toolModels: Array.isArray(patch.toolModels)
      ? normalizeModelList(patch.toolModels, current.toolModels)
      : current.toolModels,
    quotaCooldownSec: clampInt(patch.quotaCooldownSec, current.quotaCooldownSec, 30, 86400),
    timeoutSec: clampInt(patch.timeoutSec, current.timeoutSec, 15, 300),
    maxTranscriptChars: clampInt(patch.maxTranscriptChars, current.maxTranscriptChars, 8_000, 500_000),
    minSubstantiveFinalChars: clampInt(
      patch.minSubstantiveFinalChars,
      current.minSubstantiveFinalChars,
      0,
      5_000,
    ),
    includeProjectMemoryContext:
      typeof patch.includeProjectMemoryContext === 'boolean'
        ? patch.includeProjectMemoryContext
        : current.includeProjectMemoryContext,
    enableSessionCache:
      typeof patch.enableSessionCache === 'boolean'
        ? patch.enableSessionCache
        : current.enableSessionCache,
    enablePersistentWorker:
      typeof patch.enablePersistentWorker === 'boolean'
        ? patch.enablePersistentWorker
        : current.enablePersistentWorker,
    maxSessionChars: clampInt(patch.maxSessionChars, current.maxSessionChars, 20_000, 800_000),
    maxSessionTokens: clampInt(patch.maxSessionTokens, current.maxSessionTokens, 20_000, 500_000),
    maxSessionTurns: clampInt(patch.maxSessionTurns, current.maxSessionTurns, 2, 100),
    workerIdleSec: clampInt(patch.workerIdleSec, current.workerIdleSec, 60, 3600),
    redactRulesFile:
      typeof patch.redactRulesFile === 'string'
        ? patch.redactRulesFile.trim()
        : current.redactRulesFile,
  };
  writeJsonAtomic(filePath, merged);
  return loadAdvisorConfig(filePath);
}

function pluginStateDir() {
  const override = process.env.AGY_ADVISOR_STATE_DIR?.trim();
  if (override) return expandHome(override);
  return path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-advisor', '.state');
}

function resolveStateDir(artifactDirectoryPath) {
  if (artifactDirectoryPath && typeof artifactDirectoryPath === 'string' && artifactDirectoryPath.trim()) {
    return path.join(artifactDirectoryPath.trim(), 'scratch');
  }
  return pluginStateDir();
}

export function resolveConvStatePath(artifactDirectoryPath) {
  return path.join(resolveStateDir(artifactDirectoryPath), '.agy_advisor_state.json');
}

export function resolveSessionLockPath(artifactDirectoryPath, conversationId) {
  const safeId = String(conversationId || 'default').replace(/[^a-zA-Z0-9._-]/gu, '_');
  return path.join(resolveStateDir(artifactDirectoryPath), `.agy_advisor_lock_${safeId}.json`);
}

export function deriveConversationContextFromTranscriptPath(transcriptPath) {
  if (typeof transcriptPath !== 'string' || !transcriptPath.trim()) {
    return { conversationId: '', artifactDirectoryPath: '' };
  }
  const normalized = path.resolve(transcriptPath.trim());
  const logsDir = path.dirname(normalized);
  const sysDir = path.dirname(logsDir);
  if (path.basename(logsDir) === 'logs' && path.basename(sysDir) === '.system_generated') {
    const artifactDirectoryPath = path.dirname(sysDir);
    const conversationId = path.basename(artifactDirectoryPath);
    if (conversationId && artifactDirectoryPath) {
      return { conversationId, artifactDirectoryPath };
    }
  }
  return { conversationId: '', artifactDirectoryPath: '' };
}

export function resolveGlobalCooldownPath() {
  return path.join(pluginStateDir(), 'model-cooldowns.json');
}

export function resolveReviewLogPath() {
  return path.join(pluginStateDir(), 'reviews.jsonl');
}

export function resolveWorkerSocketPath() {
  const override = process.env.AGY_ADVISOR_WORKER_SOCK?.trim();
  if (override) return expandHome(override);
  const candidate = path.join(pluginStateDir(), 'advisor-worker.sock');
  // Unix domain socket paths are capped around 104-108 bytes; fall back to hashed /tmp path if too long.
  if (Buffer.byteLength(candidate, 'utf8') <= 96) return candidate;
  const h = createHash('sha256').update(candidate, 'utf8').digest('hex').slice(0, 16);
  return path.join(os.tmpdir(), `agy-adv-w-${h}.sock`);
}

export function applySessionUpdates(existingSessions, sessionUpdates) {
  const merged = {
    ...(existingSessions && typeof existingSessions === 'object' && !Array.isArray(existingSessions)
      ? existingSessions
      : {}),
  };
  if (!sessionUpdates || typeof sessionUpdates !== 'object') return merged;
  if (Array.isArray(sessionUpdates.delete)) {
    for (const modelKey of sessionUpdates.delete) {
      if (typeof modelKey === 'string' && modelKey) {
        delete merged[modelKey];
      }
    }
  }
  if (sessionUpdates.set && typeof sessionUpdates.set === 'object') {
    for (const [modelKey, entry] of Object.entries(sessionUpdates.set)) {
      if (modelKey && entry && typeof entry === 'object') {
        merged[modelKey] = entry;
      }
    }
  }
  return merged;
}

function readJsonSafe(filePath, fallback) {
  try {
    const text = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, filePath);
}

export function readConvState(artifactDirectoryPath, conversationId) {
  const filePath = resolveConvStatePath(artifactDirectoryPath);
  const all = readJsonSafe(filePath, {});
  const key = conversationId || 'default';
  const entry = all[key];
  if (entry && typeof entry === 'object') {
    const rawSessions =
      entry.advisorSessions && typeof entry.advisorSessions === 'object' && !Array.isArray(entry.advisorSessions)
        ? entry.advisorSessions
        : {};
    return {
      turnSig: typeof entry.turnSig === 'string' ? entry.turnSig : '',
      lastReviewedInvocation: Number.isFinite(entry.lastReviewedInvocation) ? entry.lastReviewedInvocation : 0,
      proactiveReviewsInTurn: Number.isFinite(entry.proactiveReviewsInTurn) ? entry.proactiveReviewsInTurn : 0,
      finalReviewsInTurn: Number.isFinite(entry.finalReviewsInTurn) ? entry.finalReviewsInTurn : 0,
      totalCalls: Number.isFinite(entry.totalCalls) ? entry.totalCalls : 0,
      lastOutcome: typeof entry.lastOutcome === 'string' ? entry.lastOutcome : '',
      lastModel: typeof entry.lastModel === 'string' ? entry.lastModel : '',
      lastAt: Number.isFinite(entry.lastAt) ? entry.lastAt : 0,
      advisorSessions: rawSessions,
    };
  }
  return {
    turnSig: '',
    lastReviewedInvocation: 0,
    proactiveReviewsInTurn: 0,
    finalReviewsInTurn: 0,
    totalCalls: 0,
    lastOutcome: '',
    lastModel: '',
    lastAt: 0,
    advisorSessions: {},
  };
}

export function writeConvState(artifactDirectoryPath, conversationId, nextEntry) {
  const filePath = resolveConvStatePath(artifactDirectoryPath);
  const all = readJsonSafe(filePath, {});
  const key = conversationId || 'default';
  all[key] = nextEntry;
  try {
    writeJsonAtomic(filePath, all);
  } catch {
    // non-fatal
  }
}

export function readModelCooldowns() {
  const filePath = resolveGlobalCooldownPath();
  const raw = readJsonSafe(filePath, {});
  const now = Date.now();
  const active = {};
  for (const [model, rec] of Object.entries(raw)) {
    if (rec && typeof rec === 'object' && typeof rec.untilMs === 'number' && rec.untilMs > now) {
      active[model] = rec;
    }
  }
  return active;
}

export function markModelCooldown(model, cooldownSec, reason) {
  const filePath = resolveGlobalCooldownPath();
  const all = readModelCooldowns();
  all[model] = {
    untilMs: Date.now() + cooldownSec * 1000,
    reason: String(reason || 'quota').slice(0, 200),
    markedAt: new Date().toISOString(),
  };
  try {
    writeJsonAtomic(filePath, all);
  } catch {
    // non-fatal
  }
}

export function clearModelCooldowns() {
  const filePath = resolveGlobalCooldownPath();
  try {
    writeJsonAtomic(filePath, {});
  } catch {
    // non-fatal
  }
}

export function appendReviewLog(entry) {
  const filePath = resolveReviewLogPath();
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const record = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      timestamp: new Date().toISOString(),
      ...entry,
    };
    fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, 'utf8');

    // Trim if file grows past 2x cap
    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = raw.split(/\r?\n/u).filter(Boolean);
    if (lines.length > MAX_REVIEW_LOG_ENTRIES * 2) {
      const kept = lines.slice(-MAX_REVIEW_LOG_ENTRIES).join('\n') + '\n';
      const tmp = `${filePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, kept, 'utf8');
      fs.renameSync(tmp, filePath);
    }
  } catch {
    // non-fatal
  }
}

export function readReviewLog(limit = 40) {
  const filePath = resolveReviewLogPath();
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const items = [];
    for (const line of raw.split(/\r?\n/u)) {
      if (!line.trim()) continue;
      try {
        items.push(JSON.parse(line));
      } catch {
        // skip corrupt line
      }
    }
    return items.slice(-Math.max(1, Math.min(limit, MAX_REVIEW_LOG_ENTRIES))).reverse();
  } catch {
    return [];
  }
}

export function clearReviewLog() {
  const filePath = resolveReviewLogPath();
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, '', 'utf8');
  } catch {
    // non-fatal
  }
}
