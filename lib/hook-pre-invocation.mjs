#!/usr/bin/env node
/**
 * Antigravity `PreInvocation` Hook for agy-advisor.
 * Fires before every model call; triggers a mid-work proactive advisor review
 * every `reviewEverySteps` invocations within a turn and injects `<advisor-review>`
 * via `injectSteps` (`systemMessage`).
 */
import { appendReviewLog, applySessionUpdates, loadAdvisorConfig, readConvState, writeConvState } from './config.mjs';
import { createHotRedactor } from './redact.mjs';
import { collectProjectAndMemoryContext } from './context.mjs';
import {
  extractUserQueriesFromSteps,
  parseTranscriptJsonl,
} from './transcript.mjs';
import {
  formatNoConcernsNotice,
  formatProactiveAdvice,
  isNoConcernsAdvice,
  wrapReviewEnvelope,
} from './prompts.mjs';
import { runAdvisorReviewSession } from './session.mjs';

function out(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

async function readStdinJson() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

async function main() {
  // Strict recursion guard: child `agy` advisor calls MUST NOT trigger hooks.
  if (process.env.AGY_ADVISOR_ACTIVE === '1') {
    out({});
    return;
  }

  let input;
  try {
    input = await readStdinJson();
  } catch {
    out({});
    return;
  }

  const cfg = loadAdvisorConfig();
  if (!cfg.enabled || !cfg.enableMidWorkReview) {
    out({});
    return;
  }

  const convId = typeof input.conversationId === 'string' ? input.conversationId : 'default';
  const artifactDir = typeof input.artifactDirectoryPath === 'string' ? input.artifactDirectoryPath : '';
  const invocationNum = typeof input.invocationNum === 'number' ? input.invocationNum : 0;
  const lastUserInput = typeof input.lastUserInput === 'string' ? input.lastUserInput : '';
  const state = readConvState(artifactDir, convId);

  // Start of a brand-new user turn: reset per-turn counters and exit immediately.
  if (invocationNum === 0) {
    writeConvState(artifactDir, convId, {
      ...state,
      turnSig: `${lastUserInput.slice(0, 120)}@${input.initialNumSteps ?? 0}`,
      lastReviewedInvocation: 0,
      proactiveReviewsInTurn: 0,
      finalReviewsInTurn: 0,
    });
    out({});
    return;
  }

  const stepsSinceLast = invocationNum - state.lastReviewedInvocation;
  if (stepsSinceLast < cfg.reviewEverySteps) {
    out({});
    return;
  }
  if (state.proactiveReviewsInTurn >= cfg.maxProactiveReviewsPerTurn) {
    out({});
    return;
  }

  const redactor = createHotRedactor(cfg.redactRulesFile);
  if (redactor.policy.failClosed) {
    writeConvState(artifactDir, convId, {
      ...state,
      lastReviewedInvocation: invocationNum,
      proactiveReviewsInTurn: state.proactiveReviewsInTurn + 1,
      lastOutcome: 'withheld',
      lastAt: Date.now(),
    });
    out({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: wrapReviewEnvelope(
              `Outbound redaction rules file (${redactor.policy.filePath}) failed to parse (${redactor.policy.parseError || 'syntax error'}). Mid-work advisor review was withheld to prevent unredacted transmission. Continue with your own judgement.`,
            ),
          },
        },
      ],
    });
    return;
  }

  const steps = parseTranscriptJsonl(input.transcriptPath);
  if (steps.length === 0) {
    out({});
    return;
  }

  const userQueries = extractUserQueriesFromSteps(steps);
  const queryTexts = [
    ...(userQueries.length > 0 ? [userQueries[0]] : []),
    ...userQueries.slice(-2),
    ...(lastUserInput ? [lastUserInput] : []),
  ];

  const extraCtx = cfg.includeProjectMemoryContext
    ? await collectProjectAndMemoryContext({
        cwd: input.cwd || (Array.isArray(input.workspacePaths) ? input.workspacePaths[0] : ''),
        queryTexts,
      })
    : {};

  const hasRedaction = redactor.policy.enabled && redactor.policy.rules.length > 0;
  const res = await runAdvisorReviewSession({
    mainConvId: convId,
    artifactDir,
    steps,
    cfg,
    models: cfg.proactiveModels,
    redactor,
    memoryContext: extraCtx.memoryContext,
    workspaceContext: extraCtx.workspaceContext,
    reviewKind: 'proactive',
    existingSessions: state.advisorSessions,
  });

  const durLabel = `${((res.durationMs || 0) / 1000).toFixed(1)}s`;
  const cachePct =
    res.usage?.cache_read_tokens > 0 && res.usage?.prompt_tokens > 0
      ? Math.round((res.usage.cache_read_tokens / res.usage.prompt_tokens) * 100)
      : 0;
  const cacheTag = cachePct > 0 ? ` · 缓存命中 ${cachePct}%` : '';
  const workerTag = res.workerReusedProcess ? ' · ⚡常驻' : '';
  let outcome = res.outcome || 'provider_error';
  let injectedText = '';
  let userMarkdown = '';
  const replyText = res.ok && res.text ? res.text.trim() : String(res.error || outcome).slice(0, 400);

  if (res.ok && res.text) {
    if (isNoConcernsAdvice(res.text)) {
      outcome = 'no_concerns';
      injectedText = formatNoConcernsNotice(
        `proactive @ step ${invocationNum} · ${res.model} · no_concerns · ${durLabel}`,
      );
      userMarkdown = `> **🛡️ 顾问中段抽查（第 ${invocationNum} 步）** · \`${res.model}\` · ${durLabel}${cacheTag}${workerTag} · **✅ 无异议，继续执行**`;
    } else {
      outcome = 'advice';
      injectedText = formatProactiveAdvice(
        res.text,
        `proactive @ step ${invocationNum} · ${res.model} · advice · ${durLabel}`,
      );
      userMarkdown = `> **🛡️ 顾问中段抽查（第 ${invocationNum} 步）** · \`${res.model}\` · ${durLabel}${cacheTag}${workerTag} · **💡 提出建议**\n>\n${res.text
        .trim()
        .split('\n')
        .map((l) => `> ${l}`)
        .join('\n')}`;
    }
  } else {
    injectedText = wrapReviewEnvelope(
      `[proactive @ step ${invocationNum} · ${res.model || 'advisor'} · ${outcome} · ${durLabel}]\nThe advisor returned no advice (${String(res.error || outcome).slice(0, 180)}). Continue with your own judgement.`,
    );
    userMarkdown = `> **🛡️ 顾问中段抽查（第 ${invocationNum} 步）** · \`${res.model || 'advisor'}\` · ${durLabel} · **⚠️ ${outcome}**：${String(res.error || outcome).slice(0, 160)}`;
  }

  appendReviewLog({
    kind: 'proactive',
    conversationId: convId,
    advisorConversationId: res.conversationId || '',
    sessionMode: res.sessionMode || 'bootstrap',
    advisorTurn: res.advisorTurn || 1,
    workerReusedProcess: res.workerReusedProcess === true,
    step: invocationNum,
    model: res.model || '',
    outcome,
    durationMs: res.durationMs || 0,
    usage: res.usage,
    redactedMatches: hasRedaction ? (res.redactedMatches ?? 0) : 0,
    reply: replyText,
    userPromptPreview: lastUserInput.slice(0, 140),
  });

  // Re-read state right before writing and apply explicit session delta updates (never clobber or resurrect deleted sessions)
  const latestState = readConvState(artifactDir, convId);
  writeConvState(artifactDir, convId, {
    ...latestState,
    lastReviewedInvocation: invocationNum,
    proactiveReviewsInTurn: latestState.proactiveReviewsInTurn + 1,
    totalCalls: latestState.totalCalls + 1,
    lastOutcome: outcome,
    lastModel: res.model || '',
    lastAt: Date.now(),
    advisorSessions: applySessionUpdates(latestState.advisorSessions, res.sessionUpdates),
  });

  out({
    injectSteps: [
      {
        systemMessage: {
          systemMessage: injectedText,
          ...(cfg.showInlineNotices && userMarkdown ? { metadata: { user_markdown: userMarkdown } } : {}),
        },
      },
    ],
  });
}

main().catch((err) => {
  process.stderr.write(`[agy-advisor pre-invocation] ${err?.stack || err}\n`);
  out({});
});
