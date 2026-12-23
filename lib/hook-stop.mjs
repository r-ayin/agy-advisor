#!/usr/bin/env node
/**
 * Antigravity `Stop` Hook for agy-advisor.
 * Fires when the agent is about to finish a turn (`terminationReason === "NO_TOOL_CALL"`).
 * Runs a pre-delivery final review with the configured stronger subscribed model (`finalModels`);
 * returns `{}` (silent pass) on `NO_CONCERNS`, or `{"decision": "continue", "reason": "<advisor-review>..."}`
 * to steer the agent to fix substantive gaps before delivering.
 */
import { appendReviewLog, applySessionUpdates, loadAdvisorConfig, readConvState, writeConvState } from './config.mjs';
import { createHotRedactor } from './redact.mjs';
import { collectProjectAndMemoryContext } from './context.mjs';
import {
  extractUserQueriesFromSteps,
  parseTranscriptJsonl,
  summarizeLatestTurnWork,
} from './transcript.mjs';
import {
  formatFinalAdvice,
  isNoConcernsAdvice,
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
  // Strict recursion guard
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
  if (!cfg.enabled || !cfg.enableFinalReview) {
    out({});
    return;
  }

  // Only audit normal completion — never block on cancel, error, or hard limits.
  if (input.terminationReason && input.terminationReason !== 'NO_TOOL_CALL') {
    out({});
    return;
  }

  const convId = typeof input.conversationId === 'string' ? input.conversationId : 'default';
  const artifactDir = typeof input.artifactDirectoryPath === 'string' ? input.artifactDirectoryPath : '';
  const state = readConvState(artifactDir, convId);

  // Loop guard: respect both Antigravity's `continuationActive` and our per-turn cap.
  if (input.continuationActive === true || state.finalReviewsInTurn >= cfg.maxFinalReviewsPerTurn) {
    out({});
    return;
  }

  const steps = parseTranscriptJsonl(input.transcriptPath);
  if (steps.length === 0) {
    out({});
    return;
  }

  // Skip trivial chit-chat turns (0 tool calls AND very short reply) to keep casual replies snappy.
  const turnSummary = summarizeLatestTurnWork(steps);
  if (
    turnSummary.toolCallSteps === 0 &&
    turnSummary.latestAssistantText.length < cfg.minSubstantiveFinalChars
  ) {
    out({});
    return;
  }

  // Fail-closed redaction check: do not transmit unredacted transcript; allow turn to finish cleanly.
  const redactor = createHotRedactor(cfg.redactRulesFile);
  if (redactor.policy.failClosed) {
    process.stderr.write(
      `[agy-advisor stop] withheld final review: redact file parse error (${redactor.policy.parseError})\n`,
    );
    out({});
    return;
  }

  const userQueries = extractUserQueriesFromSteps(steps);
  const queryTexts = [
    ...(userQueries.length > 0 ? [userQueries[0]] : []),
    ...userQueries.slice(-2),
    ...(typeof input.lastUserInput === 'string' && input.lastUserInput ? [input.lastUserInput] : []),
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
    models: cfg.finalModels,
    redactor,
    memoryContext: extraCtx.memoryContext,
    workspaceContext: extraCtx.workspaceContext,
    reviewKind: 'final',
    existingSessions: state.advisorSessions,
  });

  const durLabel = `${((res.durationMs || 0) / 1000).toFixed(1)}s`;
  const hasConcerns = res.ok && res.text && !isNoConcernsAdvice(res.text);
  const outcome = !res.ok ? (res.outcome || 'provider_error') : hasConcerns ? 'advice' : 'no_concerns';

  appendReviewLog({
    kind: 'final',
    conversationId: convId,
    advisorConversationId: res.conversationId || '',
    sessionMode: res.sessionMode || 'bootstrap',
    advisorTurn: res.advisorTurn || 1,
    workerReusedProcess: res.workerReusedProcess === true,
    model: res.model || '',
    outcome,
    durationMs: res.durationMs || 0,
    usage: res.usage,
    redactedMatches: hasRedaction ? (res.redactedMatches ?? 0) : 0,
    reply: res.ok && res.text ? res.text.trim() : String(res.error || outcome).slice(0, 400),
    userPromptPreview: (typeof input.lastUserInput === 'string' ? input.lastUserInput : turnSummary.lastUserText).slice(0, 140),
  });

  const latestState = readConvState(artifactDir, convId);
  writeConvState(artifactDir, convId, {
    ...latestState,
    finalReviewsInTurn: latestState.finalReviewsInTurn + 1,
    totalCalls: latestState.totalCalls + 1,
    lastOutcome: outcome,
    lastModel: res.model || '',
    lastAt: Date.now(),
    advisorSessions: applySessionUpdates(latestState.advisorSessions, res.sessionUpdates),
  });

  if (!hasConcerns) {
    // Silent pass on NO_CONCERNS or advisor error
    out({});
    return;
  }

  out({
    decision: 'continue',
    reason: formatFinalAdvice(
      res.text,
      `final review · ${res.model} · advice · ${durLabel}`,
    ),
  });
}

main().catch((err) => {
  process.stderr.write(`[agy-advisor stop] ${err?.stack || err}\n`);
  out({});
});
