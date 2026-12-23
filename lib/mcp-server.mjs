#!/usr/bin/env node
/**
 * Zero-dependency stdio MCP server + MCP App host for agy-advisor.
 *
 * Model-visible tools:
 *   - `advisor_panel`: Opens the interactive Chinese Advisor Dashboard & Settings UI (aux_pane + sidebar + inline)
 *   - `advisor_consult`: On-demand consultation using Antigravity subscribed models
 *   - `advisor_status`: Returns live JSON status
 *
 * App-only tools (hidden from model, callable by the MCP App UI):
 *   - `advisor_app_refresh`
 *   - `advisor_app_save_config`
 *   - `advisor_app_save_redact`
 *   - `advisor_app_clear_cooldowns`
 *   - `advisor_app_clear_reviews`
 *   - `advisor_app_run_now`
 *
 * UI Resource:
 *   - `ui://agy-advisor/panel.html` (`text/html;profile=mcp-app`)
 */
import { execFile as execFileCb } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { promisify } from 'node:util';
import {
  appendReviewLog,
  applySessionUpdates,
  clearModelCooldowns,
  clearReviewLog,
  deriveConversationContextFromTranscriptPath,
  loadAdvisorConfig,
  readConvState,
  readModelCooldowns,
  readReviewLog,
  saveAdvisorConfig,
  writeConvState,
  writeJsonAtomic,
} from './config.mjs';
import { compileRedactConfig, createHotRedactor, loadHotRedactPolicy } from './redact.mjs';
import { collectProjectAndMemoryContext } from './context.mjs';
import {
  extractUserQueriesFromSteps,
  parseTranscriptJsonl,
} from './transcript.mjs';
import { runAdvisorReviewSession } from './session.mjs';

const execFile = promisify(execFileCb);

const SERVER_INFO = {
  name: 'agy-advisor',
  version: '0.2.0',
};

const APP_URI = 'ui://agy-advisor/panel.html';
const PLUGIN_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const PANEL_HTML_PATH = path.join(PLUGIN_ROOT, 'ui', 'panel.html');

const FALLBACK_MODELS = [
  { id: 'gemini-4-carbon-high', label: 'Gemini Carbon (High)' },
  { id: 'gemini-4-carbon-medium', label: 'Gemini Carbon (Medium)' },
  { id: 'gemini-4-carbon-low', label: 'Gemini Carbon (Low)' },
  { id: 'gemini-4-neon-xhigh', label: 'Gemini Neon (XHigh)' },
  { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
  { id: 'gemini-4-neon-medium', label: 'Gemini Neon (Medium)' },
  { id: 'gemini-4-neon-low', label: 'Gemini Neon (Low)' },
  { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
  { id: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium)' },
  { id: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' },
  { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' },
  { id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)' },
  { id: 'claude-sonnet-5-5-low', label: 'Claude Sonnet 5.5 (Low)' },
  { id: 'gemini-4-hydrogen-high', label: 'Gemini Hydrogen (High)' },
  { id: 'gemini-4-hydrogen-medium', label: 'Gemini Hydrogen (Medium)' },
];

let cachedModels = null;
let cachedModelsAt = 0;
let inflightModels = null;

async function listSubscribedModels() {
  if (cachedModels && Date.now() - cachedModelsAt < 300_000) {
    return cachedModels;
  }
  if (inflightModels) return inflightModels;
  inflightModels = (async () => {
    const agyBin = process.env.AGY_BIN?.trim() || path.join(os.homedir(), '.local', 'bin', 'agy');
    try {
      const { stdout } = await execFile(agyBin, ['models'], {
        timeout: 12_000,
        encoding: 'utf8',
        env: { ...process.env, AGY_ADVISOR_ACTIVE: '1' },
      });
      const parsed = [];
      for (const rawLine of stdout.split(/\r?\n/u)) {
        const clean = rawLine
          .replace(/\x1b\[[0-9;]*[A-Za-z]/gu, '')
          .replace(/^[^\x20-\x7e]+/u, '')
          .trim();
        const m = clean.match(/^([a-z0-9][a-z0-9._-]+)\s{2,}(.+)$/u);
        if (m) {
          parsed.push({ id: m[1].trim(), label: m[2].trim() });
        }
      }
      if (parsed.length > 0) {
        cachedModels = parsed;
        cachedModelsAt = Date.now();
        return parsed;
      }
    } catch {
      // fallback below
    }
    return FALLBACK_MODELS;
  })().finally(() => {
    inflightModels = null;
  });
  return inflightModels;
}

const TOOLS = [
  {
    name: 'advisor_panel',
    title: '顾问控制台',
    description:
      '打开「反重力全自动顾问」可视化控制台：实时查看所有中段抽查、交付前终审与手动咨询的顾问回复记录，并支持可视化手动调整顾问模型、审查步数、开关、清除配额冷却与编辑敏感词脱敏规则。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: '顾问控制台', hideFloatingComposer: true },
          { type: 'global', title: '顾问控制台' },
        ],
      },
    },
  },
  {
    name: 'advisor_consult',
    title: '手动咨询顾问模型',
    description:
      '调用更强的反重力订阅顾问模型，对当前工作进行独立审查并给出第二意见。会自动读取当前会话转录、执行外发敏感词脱敏、附加有界项目状态与相关记忆上下文，仅返回文字建议且不执行任何工具。',
    inputSchema: {
      type: 'object',
      properties: {
        question: {
          type: 'string',
          description: '可选：希望顾问重点审查的具体问题或技术决策。',
        },
        transcriptPath: {
          type: 'string',
          description: '可选：显式指定 transcript.jsonl 路径（留空时自动定位最近活跃的反重力会话转录）。',
        },
        cwd: {
          type: 'string',
          description: '可选：当前工作区目录，用于采集 Git 状态与项目记忆上下文。',
        },
        model: {
          type: 'string',
          description: '可选：临时覆盖本次使用的反重力订阅模型 ID（默认 gemini-4-carbon-high）。',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'advisor_status',
    title: '查看顾问状态',
    description:
      '查看反重力顾问（agy-advisor）当前的实时配置、模型容灾链、配额冷却状态以及外发敏感词脱敏规则状态。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  // App-only backend tools (hidden from model, callable by the MCP App UI)
  {
    name: 'advisor_app_refresh',
    title: '刷新顾问控制台数据',
    description: 'App-only: reload config, subscribed models, cooldowns, redact rules, and recent reviews.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'advisor_app_save_config',
    title: '保存顾问设置',
    description: 'App-only: validate and persist agy-advisor.json.',
    inputSchema: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean' },
        enableMidWorkReview: { type: 'boolean' },
        enableFinalReview: { type: 'boolean' },
        showInlineNotices: { type: 'boolean' },
        includeProjectMemoryContext: { type: 'boolean' },
        enableSessionCache: { type: 'boolean' },
        enablePersistentWorker: { type: 'boolean' },
        maxSessionChars: { type: 'number' },
        maxSessionTokens: { type: 'number' },
        maxSessionTurns: { type: 'number' },
        workerIdleSec: { type: 'number' },
        reviewEverySteps: { type: 'number' },
        maxFinalReviewsPerTurn: { type: 'number' },
        timeoutSec: { type: 'number' },
        quotaCooldownSec: { type: 'number' },
        finalModels: { type: 'array', items: { type: 'string' } },
        proactiveModels: { type: 'array', items: { type: 'string' } },
        toolModels: { type: 'array', items: { type: 'string' } },
        redactRulesFile: { type: 'string' },
      },
      additionalProperties: true,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'advisor_app_save_redact',
    title: '保存脱敏规则',
    description: 'App-only: validate and persist outbound redaction rules JSON.',
    inputSchema: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean' },
        defaultReplacement: { type: 'string' },
        caseInsensitive: { type: 'boolean' },
        rules: { type: 'array' },
      },
      additionalProperties: true,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'advisor_app_clear_cooldowns',
    title: '清除模型冷却',
    description: 'App-only: clear active quota cooldown entries.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'advisor_app_clear_reviews',
    title: '清空审查记录',
    description: 'App-only: clear persisted review history.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'advisor_app_run_now',
    title: '立即手动审查',
    description: 'App-only: run an on-demand advisor consultation from the UI.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string' },
        model: { type: 'string' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
];

const RESOURCES = [
  {
    uri: APP_URI,
    name: '反重力顾问控制台',
    description: '查看顾问审查记录与可视化手动调整顾问设置/敏感词脱敏规则的交互面板。',
    mimeType: 'text/html;profile=mcp-app',
    _meta: {
      ui: { prefersBorder: false },
    },
  },
];

function findLatestTranscriptPath() {
  const brainDir = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
  let bestPath = '';
  let bestMtime = 0;
  try {
    for (const entry of fs.readdirSync(brainDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
      try {
        const st = fs.statSync(candidate);
        if (st.isFile() && st.mtimeMs > bestMtime) {
          bestMtime = st.mtimeMs;
          bestPath = candidate;
        }
      } catch {
        // ignore missing transcript
      }
    }
  } catch {
    // ignore
  }
  return bestPath;
}

function readRawRedactFile(filePath) {
  const fallback = {
    enabled: true,
    defaultReplacement: '[REDACTED]',
    caseInsensitive: true,
    rules: [],
  };
  if (!filePath) return fallback;
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/u, '');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return {
        enabled: parsed.enabled !== false,
        defaultReplacement:
          typeof parsed.defaultReplacement === 'string' ? parsed.defaultReplacement : '[REDACTED]',
        caseInsensitive: parsed.caseInsensitive !== false,
        rules: Array.isArray(parsed.rules) ? parsed.rules : [],
      };
    }
  } catch {
    // fallback
  }
  return fallback;
}

async function buildDashboardSnapshot() {
  const cfg = loadAdvisorConfig();
  const cooldowns = readModelCooldowns();
  const redactPolicy = loadHotRedactPolicy(cfg.redactRulesFile);
  const redactRaw = readRawRedactFile(cfg.redactRulesFile);
  const reviews = readReviewLog(50);
  const availableModels = await listSubscribedModels();

  return {
    config: cfg,
    availableModels,
    cooldowns,
    reviews,
    redaction: {
      filePath: redactPolicy.filePath,
      exists: redactPolicy.exists,
      enabled: redactPolicy.enabled,
      failClosed: redactPolicy.failClosed === true,
      usingLastKnownGood: redactPolicy.usingLastKnownGood === true,
      ruleCount: redactPolicy.rules.length,
      skippedInvalid: redactPolicy.skippedInvalid,
      ...(redactPolicy.parseError ? { parseError: redactPolicy.parseError } : {}),
      raw: redactRaw,
    },
  };
}

async function runConsultImpl(args) {
  const cfg = loadAdvisorConfig();
  if (process.env.AGY_ADVISOR_ACTIVE === '1') {
    return {
      isError: true,
      content: [{ type: 'text', text: '顾问运行内部禁止递归调用顾问咨询。' }],
    };
  }

  const redactor = createHotRedactor(cfg.redactRulesFile);
  if (redactor.policy.failClosed) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: `外发脱敏规则文件（${redactor.policy.filePath}）解析失败（${redactor.policy.parseError || '语法错误'}），已按 Fail-Closed 策略拦截本次外发。请先修复脱敏规则文件。`,
        },
      ],
    };
  }

  const transcriptPath =
    typeof args?.transcriptPath === 'string' && args.transcriptPath.trim()
      ? args.transcriptPath.trim()
      : findLatestTranscriptPath();
  const steps = parseTranscriptJsonl(transcriptPath);
  const question = typeof args?.question === 'string' ? args.question : '';
  const cwd = typeof args?.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : process.cwd();

  const userQueries = extractUserQueriesFromSteps(steps);
  const queryTexts = [
    ...(userQueries.length > 0 ? [userQueries[0]] : []),
    ...userQueries.slice(-2),
    ...(question ? [question] : []),
  ];

  const extraCtx = cfg.includeProjectMemoryContext
    ? await collectProjectAndMemoryContext({ cwd, queryTexts })
    : {};

  const hasRedaction = redactor.policy.enabled && redactor.policy.rules.length > 0;
  const models =
    typeof args?.model === 'string' && args.model.trim()
      ? [args.model.trim(), ...cfg.toolModels.filter((m) => m !== args.model.trim())]
      : cfg.toolModels;

  const derived = deriveConversationContextFromTranscriptPath(transcriptPath);
  const convId = derived.conversationId;
  const artifactDir = derived.artifactDirectoryPath;
  const convState = convId ? readConvState(artifactDir, convId) : null;

  const res = await runAdvisorReviewSession({
    mainConvId: convId,
    artifactDir,
    steps,
    cfg,
    models,
    redactor,
    memoryContext: extraCtx.memoryContext,
    workspaceContext: extraCtx.workspaceContext,
    reviewKind: 'manual',
    question,
    existingSessions: convState?.advisorSessions || {},
  });

  const durLabel = `${((res.durationMs || 0) / 1000).toFixed(1)}s`;
  const redactedMatches = hasRedaction ? (res.redactedMatches ?? 0) : 0;
  const hasSessionDelta =
    (res.sessionUpdates?.set && Object.keys(res.sessionUpdates.set).length > 0) ||
    (Array.isArray(res.sessionUpdates?.delete) && res.sessionUpdates.delete.length > 0);

  if (convId && (res.ok || hasSessionDelta)) {
    const latestState = readConvState(artifactDir, convId);
    writeConvState(artifactDir, convId, {
      ...latestState,
      ...(res.ok
        ? {
            totalCalls: latestState.totalCalls + 1,
            lastOutcome: 'advice',
            lastModel: res.model || '',
            lastAt: Date.now(),
          }
        : {}),
      advisorSessions: applySessionUpdates(latestState.advisorSessions, res.sessionUpdates),
    });
  }

  appendReviewLog({
    kind: 'manual',
    conversationId: convId,
    advisorConversationId: res.conversationId || '',
    sessionMode: res.sessionMode || 'bootstrap',
    advisorTurn: res.advisorTurn || 1,
    workerReusedProcess: res.workerReusedProcess === true,
    model: res.model || '',
    outcome: res.ok ? 'advice' : res.outcome || 'provider_error',
    durationMs: res.durationMs || 0,
    usage: res.usage,
    redactedMatches,
    reply: res.ok && res.text ? res.text.trim() : String(res.error || res.outcome || '无回复').slice(0, 400),
    userPromptPreview: (question || userQueries[userQueries.length - 1] || '').slice(0, 140),
  });

  if (!res.ok) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: `[advisor ${res.outcome} · ${res.model || 'none'} · ${durLabel}] ${res.error || 'No advice returned.'}`,
        },
      ],
    };
  }

  const redactNote = redactedMatches > 0 ? ` · redacted ${redactedMatches} match(es)` : '';
  const cachePct =
    res.usage?.cache_read_tokens > 0 && res.usage?.prompt_tokens > 0
      ? Math.round((res.usage.cache_read_tokens / res.usage.prompt_tokens) * 100)
      : 0;
  const cacheNote = cachePct > 0 ? ` · cache ${cachePct}%` : '';
  const workerNote = res.workerReusedProcess ? ' · warm-worker' : '';
  const header = `[advisor · ${res.model} · ${durLabel}${cacheNote}${workerNote}${redactNote}]`;
  return {
    content: [{ type: 'text', text: `${header}\n\n${res.text}` }],
  };
}

async function handleToolCall(name, args) {
  if (name === 'advisor_panel' || name === 'advisor_app_refresh') {
    const snapshot = await buildDashboardSnapshot();
    const summaryText =
      `反重力全自动顾问控制台已加载：` +
      `状态=${snapshot.config.enabled ? '开启' : '关闭'}，` +
      `默认终审模型=${snapshot.config.finalModels[0]}，` +
      `默认中段模型=${snapshot.config.proactiveModels[0]}（每 ${snapshot.config.reviewEverySteps} 步），` +
      `历史记录=${snapshot.reviews.length} 条。`;
    return {
      content: [{ type: 'text', text: summaryText }],
      structuredContent: snapshot,
    };
  }

  if (name === 'advisor_status') {
    const snapshot = await buildDashboardSnapshot();
    const summary = {
      configPath: snapshot.config.filePath,
      configExists: snapshot.config.exists,
      enabled: snapshot.config.enabled,
      enableMidWorkReview: snapshot.config.enableMidWorkReview,
      reviewEverySteps: snapshot.config.reviewEverySteps,
      enableFinalReview: snapshot.config.enableFinalReview,
      showInlineNotices: snapshot.config.showInlineNotices,
      maxFinalReviewsPerTurn: snapshot.config.maxFinalReviewsPerTurn,
      finalModels: snapshot.config.finalModels,
      proactiveModels: snapshot.config.proactiveModels,
      toolModels: snapshot.config.toolModels,
      activeCooldowns: snapshot.cooldowns,
      includeProjectMemoryContext: snapshot.config.includeProjectMemoryContext,
      enableSessionCache: snapshot.config.enableSessionCache,
      enablePersistentWorker: snapshot.config.enablePersistentWorker,
      maxSessionChars: snapshot.config.maxSessionChars,
      maxSessionTokens: snapshot.config.maxSessionTokens,
      maxSessionTurns: snapshot.config.maxSessionTurns,
      workerIdleSec: snapshot.config.workerIdleSec,
      recentReviewsCount: snapshot.reviews.length,
      redaction: {
        filePath: snapshot.redaction.filePath,
        exists: snapshot.redaction.exists,
        enabled: snapshot.redaction.enabled,
        failClosed: snapshot.redaction.failClosed,
        ruleCount: snapshot.redaction.ruleCount,
      },
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }],
      structuredContent: summary,
    };
  }

  if (name === 'advisor_consult') {
    return runConsultImpl(args);
  }

  if (name === 'advisor_app_save_config') {
    saveAdvisorConfig(args || {});
    const snapshot = await buildDashboardSnapshot();
    return {
      content: [{ type: 'text', text: '顾问配置已保存并即时热生效。' }],
      structuredContent: { ok: true, message: '顾问设置已保存（即时热生效）', snapshot },
    };
  }

  if (name === 'advisor_app_save_redact') {
    const cfg = loadAdvisorConfig();
    const targetPath = cfg.redactRulesFile;
    if (!targetPath) {
      return {
        isError: true,
        content: [{ type: 'text', text: '未配置脱敏规则文件路径。' }],
      };
    }
    const payload = {
      _help: '热加载敏感词脱敏规则（dsh 与反重力共用）：支持字符串或 { pattern, replace?, regex?, flags?, caseInsensitive?, enabled?, note? }。',
      enabled: args?.enabled !== false,
      defaultReplacement:
        typeof args?.defaultReplacement === 'string' && args.defaultReplacement !== ''
          ? args.defaultReplacement
          : '[REDACTED]',
      caseInsensitive: args?.caseInsensitive !== false,
      rules: Array.isArray(args?.rules) ? args.rules : [],
    };
    const testCompile = compileRedactConfig(payload, targetPath);
    if (testCompile.parseError) {
      return {
        isError: true,
        content: [{ type: 'text', text: `脱敏规则校验失败：${testCompile.parseError}` }],
      };
    }
    if (testCompile.skippedInvalid > 0) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `脱敏规则包含 ${testCompile.skippedInvalid} 条无效规则（正则语法错误或可匹配空串），已拒绝保存。请修正后重试。`,
          },
        ],
      };
    }
    writeJsonAtomic(targetPath, payload);
    const snapshot = await buildDashboardSnapshot();
    return {
      content: [{ type: 'text', text: '脱敏规则已保存并即时热生效。' }],
      structuredContent: {
        ok: true,
        message: `脱敏规则已保存（生效 ${testCompile.rules.length} 条）`,
        snapshot,
      },
    };
  }

  if (name === 'advisor_app_clear_cooldowns') {
    clearModelCooldowns();
    const snapshot = await buildDashboardSnapshot();
    return {
      content: [{ type: 'text', text: '已清除所有模型配额冷却状态。' }],
      structuredContent: { ok: true, message: '已清除所有模型冷却记录', snapshot },
    };
  }

  if (name === 'advisor_app_clear_reviews') {
    clearReviewLog();
    const snapshot = await buildDashboardSnapshot();
    return {
      content: [{ type: 'text', text: '已清空顾问审查记录。' }],
      structuredContent: { ok: true, message: '审查历史已清空', snapshot },
    };
  }

  if (name === 'advisor_app_run_now') {
    const consultRes = await runConsultImpl(args || {});
    const snapshot = await buildDashboardSnapshot();
    const replyText = consultRes.content?.[0]?.text || '';
    return {
      isError: consultRes.isError === true,
      content: [{ type: 'text', text: replyText }],
      structuredContent: {
        ok: !consultRes.isError,
        message: consultRes.isError ? replyText : '手动审查完成',
        reply: replyText,
        snapshot,
      },
    };
  }

  return {
    isError: true,
    content: [{ type: 'text', text: `Unknown tool: ${name}` }],
  };
}

function handleReadResource(uri) {
  if (uri !== APP_URI) {
    throw new Error(`Unknown resource URI: ${uri}`);
  }
  const htmlPath = process.env.AGY_ADVISOR_PANEL_HTML?.trim() || PANEL_HTML_PATH;
  const html = fs.readFileSync(htmlPath, 'utf8');
  return {
    contents: [
      {
        uri: APP_URI,
        mimeType: 'text/html;profile=mcp-app',
        text: html,
        _meta: { ui: { prefersBorder: false } },
      },
    ],
  };
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }

  const { id, method, params } = req;
  if (method === 'notifications/initialized' || id === undefined) {
    return;
  }

  try {
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {}, resources: {} },
          serverInfo: SERVER_INFO,
        },
      });
      return;
    }
    if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }
    if (method === 'tools/call') {
      const result = await handleToolCall(params?.name, params?.arguments || {});
      send({ jsonrpc: '2.0', id, result });
      return;
    }
    if (method === 'resources/list') {
      send({ jsonrpc: '2.0', id, result: { resources: RESOURCES } });
      return;
    }
    if (method === 'resources/read') {
      const result = handleReadResource(params?.uri);
      send({ jsonrpc: '2.0', id, result });
      return;
    }
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
    });
  }
});
