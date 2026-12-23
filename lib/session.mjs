/**
 * Persistent incremental advisor session manager for agy-advisor.
 *
 * Guarantees strict, reliable prompt KV-cache hits by:
 * 1. Maintaining a per-(mainConversationId, advisorModel) persistent `agy` conversation
 *    executed through the warm Unix-socket `stream-json` worker (keeping embedded LS + HTTP/2
 *    alive with zero server-restart notices), with transparent fallback to `--conversation <id>`.
 * 2. Sending ONLY newly appended transcript steps (`<transcript_delta>`), deduplicated unseen
 *    `<memory_invariants>` sections, and changed `<workspace_snapshot>` blocks on resumed turns.
 * 3. Detecting transcript compaction/rewinds via head/mid/tail SHA-256 checkpoints, enforcing
 *    token/char/turn rotation caps, and self-healing via fresh bootstrap if resume ever fails.
 * 4. Returning explicit `sessionUpdates: { set, delete }` deltas so callers never resurrect
 *    deleted sessions or clobber concurrent session updates.
 * 5. Single-counting redaction accurately via per-attempt redactor instances.
 * 6. Cleaning up rotated, discarded, and ephemeral advisor conversations (including CLI brain dirs).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  markModelCooldown,
  readModelCooldowns,
  resolveSessionLockPath,
} from './config.mjs';
import {
  buildIncrementalProactiveReviewPrompt,
  buildIncrementalToolConsultPrompt,
  buildProactiveReviewPrompt,
  buildToolConsultPrompt,
} from './prompts.mjs';
import { createRedactorFromPolicy } from './redact.mjs';
import {
  cleanupAdvisorConversation,
  computeTurnUsage,
  parseResetSeconds,
  runSingleAgyCall,
} from './runner.mjs';
import {
  computeTranscriptCheckpoints,
  serializeAntigravityTranscript,
  serializeAntigravityTranscriptDelta,
  sha256Short,
} from './transcript.mjs';
import { callViaPersistentWorker, evictWorkerSlot } from './worker-client.mjs';

const STALE_LOCK_MS = 360_000; // 6 minutes safety ceiling

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function acquireSessionLock(artifactDir, conversationId) {
  const lockPath = resolveSessionLockPath(artifactDir, conversationId);
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  } catch {
    return { acquired: false, release: () => {} };
  }

  const payload = `${JSON.stringify({ pid: process.pid, at: Date.now() })}\n`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeSync(fd, payload, null, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return {
        acquired: true,
        lockPath,
        release() {
          try {
            fs.unlinkSync(lockPath);
          } catch {
            // already removed
          }
        },
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        return { acquired: false, release: () => {} };
      }
      // TOCTOU-safe stale lock recovery: verify inode + PID, rename to unique stale path before unlink.
      try {
        const stBefore = fs.statSync(lockPath);
        const existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        const ageMs = Date.now() - (Number(existing?.at) || 0);
        if (ageMs < STALE_LOCK_MS && isPidAlive(existing?.pid)) {
          return { acquired: false, release: () => {} };
        }
        const stCheck = fs.statSync(lockPath);
        if (stCheck.ino !== stBefore.ino || stCheck.ctimeMs !== stBefore.ctimeMs) {
          continue; // another process replaced the lock; re-probe on next iteration
        }
        const staleTmp = `${lockPath}.stale.${process.pid}.${Date.now()}`;
        try {
          fs.renameSync(lockPath, staleTmp);
          fs.unlinkSync(staleTmp);
        } catch {
          // another process already claimed/renamed it
        }
      } catch {
        // corrupt or already unlinked lock; retry wx once
        try {
          const staleTmp = `${lockPath}.stale.${process.pid}.${Date.now()}`;
          fs.renameSync(lockPath, staleTmp);
          fs.unlinkSync(staleTmp);
        } catch {
          return { acquired: false, release: () => {} };
        }
      }
    }
  }
  return { acquired: false, release: () => {} };
}

export function computeRedactFingerprint(policy) {
  if (!policy || !policy.enabled || !Array.isArray(policy.rules) || policy.rules.length === 0) {
    return 'none';
  }
  const summary = policy.rules
    .map((r) => `${r.isRegex ? 1 : 0}:${r.regex?.source || ''}/${r.regex?.flags || ''}=>${r.replacement || ''}`)
    .join('\n');
  return sha256Short(summary);
}

/**
 * Splits `memoryContext` into individual `[memory/...]` sections so already-sent wiki/summary
 * excerpts are deduplicated across resumed turns even when query scoring order shifts.
 */
export function splitMemorySections(memoryContext) {
  const trimmed = String(memoryContext || '').trim();
  if (!trimmed) return [];
  return trimmed
    .split(/\n\n(?=\[memory\/)/u)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((text) => ({ text, hash: sha256Short(text) }));
}

export function filterUnseenMemoryContext(memoryContext, sentHashes = []) {
  const sections = splitMemorySections(memoryContext);
  if (sections.length === 0) {
    return { unseenText: '', newHashes: [], allHashes: [...sentHashes] };
  }
  const seen = new Set(Array.isArray(sentHashes) ? sentHashes : []);
  const unseen = [];
  const newHashes = [];
  for (const sec of sections) {
    if (!seen.has(sec.hash)) {
      unseen.push(sec.text);
      seen.add(sec.hash);
      newHashes.push(sec.hash);
    }
  }
  return {
    unseenText: unseen.join('\n\n'),
    newHashes,
    allHashes: [...seen],
  };
}

export function evaluateSessionResumability(session, {
  model,
  steps,
  redactFingerprint,
  maxSessionTurns,
  maxSessionChars,
  maxSessionTokens,
}) {
  if (!session || typeof session !== 'object') {
    return { resumable: false, reason: 'no_session' };
  }
  if (typeof session.conversationId !== 'string' || !session.conversationId.trim()) {
    return { resumable: false, reason: 'missing_conv_id' };
  }
  if (session.model !== model) {
    return { resumable: false, reason: 'model_mismatch' };
  }
  if ((session.redactFingerprint || 'none') !== redactFingerprint) {
    return { resumable: false, reason: 'redact_changed' };
  }
  const turns = Number.isFinite(session.turns) ? session.turns : 0;
  if (turns >= maxSessionTurns) {
    return { resumable: false, reason: 'max_turns' };
  }
  const syncedChars = Number.isFinite(session.syncedChars) ? session.syncedChars : 0;
  if (syncedChars >= Math.max(4_000, maxSessionChars - 4_000)) {
    return { resumable: false, reason: 'max_chars' };
  }
  const lastPromptTokens = Number.isFinite(session.lastPromptTokens) ? session.lastPromptTokens : 0;
  if (maxSessionTokens > 0 && lastPromptTokens >= maxSessionTokens) {
    return { resumable: false, reason: 'max_tokens' };
  }
  const syncedStepCount = Number.isInteger(session.syncedStepCount) ? session.syncedStepCount : 0;
  if (syncedStepCount <= 0 || steps.length < syncedStepCount) {
    return { resumable: false, reason: 'transcript_shrunk' };
  }
  const cp = computeTranscriptCheckpoints(steps, syncedStepCount);
  if (!cp || cp.headFingerprint !== session.headFingerprint || cp.tailFingerprint !== session.tailFingerprint) {
    return { resumable: false, reason: 'transcript_rewritten' };
  }
  if (session.midFingerprint && cp.midFingerprint !== session.midFingerprint) {
    return { resumable: false, reason: 'transcript_mid_rewritten' };
  }
  return { resumable: true, reason: 'ok' };
}

function buildPromptsForMode({ reviewKind, question, text, incremental }) {
  if (reviewKind === 'manual') {
    return incremental
      ? buildIncrementalToolConsultPrompt(text, question)
      : buildToolConsultPrompt(text, question);
  }
  return incremental
    ? buildIncrementalProactiveReviewPrompt(text, reviewKind)
    : buildProactiveReviewPrompt(text, reviewKind);
}

/**
 * Executes an advisor review with persistent per-(mainConvId, model) conversation reuse,
 * warm Unix-socket worker execution, and incremental transcript delta syncing.
 */
export async function runAdvisorReviewSession({
  mainConvId,
  artifactDir,
  steps,
  cfg,
  models,
  redactor,
  memoryContext,
  workspaceContext,
  reviewKind,
  question,
  existingSessions,
  callModel,
  cleanupConv = cleanupAdvisorConversation,
  evictSlot = evictWorkerSlot,
}) {
  const stableCwd = os.tmpdir();
  const safeSteps = Array.isArray(steps) ? steps : [];
  const hasRedaction = Boolean(redactor?.policy?.enabled && redactor.policy.rules.length > 0);
  const redactFingerprint = computeRedactFingerprint(redactor?.policy);
  const workspaceHash = sha256Short(workspaceContext || '');

  const sessionCacheEnabled = cfg.enableSessionCache !== false && Boolean(mainConvId) && safeSteps.length > 0;
  const lock = sessionCacheEnabled
    ? acquireSessionLock(artifactDir, mainConvId)
    : { acquired: false, release: () => {} };

  const canPersistSession = sessionCacheEnabled && lock.acquired;
  const existingMap = existingSessions && typeof existingSessions === 'object' ? existingSessions : {};
  const sessionUpdates = { set: {}, delete: [] };

  const usePersistentWorker = !callModel && cfg.enablePersistentWorker !== false && canPersistSession;

  const invokeModel = async ({ model, prompt, timeoutSec, cwd, conversationId, fresh }) => {
    if (callModel) {
      return callModel({ model, prompt, timeoutSec, cwd, conversationId, fresh });
    }
    if (usePersistentWorker) {
      const slotKey = `${mainConvId}::${model}`;
      const workerRes = await callViaPersistentWorker({
        key: slotKey,
        model,
        prompt,
        timeoutSec,
        cwd,
        conversationId,
        fresh,
        workerIdleSec: cfg.workerIdleSec ?? 600,
      });
      if (workerRes) return workerRes;
    }
    return runSingleAgyCall({ model, prompt, timeoutSec, cwd, conversationId });
  };

  try {
    const cooldowns = readModelCooldowns();
    const ordered = [];
    const cooled = [];
    for (const m of models || []) {
      if (cooldowns[m]) cooled.push(m);
      else ordered.push(m);
    }
    const candidates = ordered.length > 0 ? ordered : cooled;

    let lastResult = {
      ok: false,
      outcome: 'model_unavailable',
      error: 'no advisor models configured',
      sessionMode: 'ephemeral',
      advisorTurn: 1,
      redactedMatches: 0,
      sessionUpdates,
    };

    const buildBootstrap = () => {
      const attemptRedactor = hasRedaction ? createRedactorFromPolicy(redactor.policy) : null;
      const serialized = serializeAntigravityTranscript(safeSteps, {
        maxChars: cfg.maxTranscriptChars,
        memoryContext,
        workspaceContext,
        ...(attemptRedactor
          ? { redact: attemptRedactor.redact, redactSilent: attemptRedactor.redactSilent }
          : {}),
      });
      const prompt = buildPromptsForMode({
        reviewKind,
        question,
        text: serialized.text,
        incremental: false,
      });
      const memSections = splitMemorySections(memoryContext);
      return {
        prompt,
        chars: serialized.text.length,
        omittedSteps: serialized.omittedSteps,
        redactedMatches: attemptRedactor ? attemptRedactor.stats().replacements : 0,
        sentMemorySectionHashes: memSections.map((s) => s.hash),
        sentWorkspaceHash: workspaceHash,
      };
    };

    const buildDelta = (session) => {
      const attemptRedactor = hasRedaction ? createRedactorFromPolicy(redactor.policy) : null;
      const prevMemHashes = Array.isArray(session.sentMemorySectionHashes)
        ? session.sentMemorySectionHashes
        : session.lastMemoryHash
          ? [session.lastMemoryHash]
          : [];
      const memDiff = filterUnseenMemoryContext(memoryContext, prevMemHashes);
      const includeWorkspace = Boolean(workspaceContext && workspaceHash && workspaceHash !== (session.lastWorkspaceHash || ''));
      const remainingBudget = Math.max(
        4_000,
        Math.min(cfg.maxTranscriptChars, cfg.maxSessionChars - (session.syncedChars || 0)),
      );
      const delta = serializeAntigravityTranscriptDelta(safeSteps, session.syncedStepCount, {
        maxChars: remainingBudget,
        memoryContext: memDiff.unseenText || undefined,
        workspaceContext: includeWorkspace ? workspaceContext : undefined,
        ...(attemptRedactor
          ? { redact: attemptRedactor.redact, redactSilent: attemptRedactor.redactSilent }
          : {}),
      });
      const prompt = buildPromptsForMode({
        reviewKind,
        question,
        text: delta.text,
        incremental: true,
      });
      return {
        prompt,
        chars: delta.text.length,
        omittedSteps: delta.omittedSteps,
        newStepCount: delta.newStepCount,
        redactedMatches: attemptRedactor ? attemptRedactor.stats().replacements : 0,
        sentMemorySectionHashes: memDiff.allHashes,
        sentWorkspaceHash: includeWorkspace ? workspaceHash : session.lastWorkspaceHash || '',
      };
    };

    const recordSuccessSession = (
      model,
      res,
      { wasResumed, prevSession, sentChars, sentMemorySectionHashes, sentWorkspaceHash, redactedMatches, rotatedOldId },
    ) => {
      const turnUsage = computeTurnUsage(res.usage, wasResumed ? prevSession?.lastUsage : null, wasResumed);
      const advisorTurn = wasResumed ? (prevSession?.turns || 1) + 1 : 1;

      if (canPersistSession && res.conversationId && safeSteps.length > 0) {
        const cp = computeTranscriptCheckpoints(safeSteps, safeSteps.length);
        const entry = {
          conversationId: res.conversationId,
          model,
          cwd: wasResumed && prevSession?.cwd ? prevSession.cwd : stableCwd,
          syncedStepCount: safeSteps.length,
          headFingerprint: cp?.headFingerprint || '',
          midFingerprint: cp?.midFingerprint || '',
          tailFingerprint: cp?.tailFingerprint || '',
          redactFingerprint,
          syncedChars: wasResumed ? (prevSession?.syncedChars || 0) + sentChars : sentChars,
          lastPromptTokens: turnUsage?.prompt_tokens || 0,
          turns: advisorTurn,
          sentMemorySectionHashes: Array.isArray(sentMemorySectionHashes) ? sentMemorySectionHashes : [],
          lastMemoryHash: sentMemorySectionHashes?.length ? sha256Short(sentMemorySectionHashes.join(',')) : prevSession?.lastMemoryHash || '',
          lastWorkspaceHash: sentWorkspaceHash || prevSession?.lastWorkspaceHash || '',
          lastUsage: res.usage || null,
          createdAt: wasResumed && prevSession?.createdAt ? prevSession.createdAt : Date.now(),
          lastUsedAt: Date.now(),
        };
        sessionUpdates.set[model] = entry;
        sessionUpdates.delete = sessionUpdates.delete.filter((k) => k !== model);
        if (rotatedOldId && rotatedOldId !== res.conversationId) {
          cleanupConv(rotatedOldId, [mainConvId, res.conversationId]);
        }
      } else if (!canPersistSession && res.conversationId) {
        // Ephemeral call: never leak an orphaned advisor conversation on disk.
        cleanupConv(res.conversationId, [mainConvId]);
      }

      return {
        ...res,
        rawUsage: res.usage,
        usage: turnUsage,
        advisorTurn,
        redactedMatches,
        sessionUpdates,
      };
    };

    let cachedBootstrap = null;
    const getBootstrap = () => {
      if (!cachedBootstrap) cachedBootstrap = buildBootstrap();
      return cachedBootstrap;
    };

    for (const model of candidates) {
      const existing = canPersistSession ? existingMap[model] : null;
      const check = canPersistSession
        ? evaluateSessionResumability(existing, {
            model,
            steps: safeSteps,
            redactFingerprint,
            maxSessionTurns: cfg.maxSessionTurns,
            maxSessionChars: cfg.maxSessionChars,
            maxSessionTokens: cfg.maxSessionTokens ?? 140_000,
          })
        : { resumable: false, reason: sessionCacheEnabled ? 'lock_busy' : 'disabled' };

      if (check.resumable) {
        const deltaInfo = buildDelta(existing);
        if ((existing.syncedChars || 0) + deltaInfo.chars <= cfg.maxSessionChars) {
          const res = await invokeModel({
            model,
            prompt: deltaInfo.prompt,
            timeoutSec: cfg.timeoutSec,
            cwd: existing.cwd || stableCwd,
            conversationId: existing.conversationId,
            fresh: false,
          });
          if (res.ok) {
            return {
              ...recordSuccessSession(model, res, {
                wasResumed: true,
                prevSession: existing,
                sentChars: deltaInfo.chars,
                sentMemorySectionHashes: deltaInfo.sentMemorySectionHashes,
                sentWorkspaceHash: deltaInfo.sentWorkspaceHash,
                redactedMatches: deltaInfo.redactedMatches,
                rotatedOldId: null,
              }),
              sessionMode: 'resumed',
            };
          }
          if (res.outcome === 'quota_or_unavailable') {
            const cd = parseResetSeconds(res.error, cfg.quotaCooldownSec ?? 600);
            markModelCooldown(model, cd, res.error);
            lastResult = {
              ...res,
              sessionMode: 'resumed_failed',
              advisorTurn: (existing.turns || 1) + 1,
              redactedMatches: deltaInfo.redactedMatches,
              sessionUpdates,
            };
            continue;
          }
          if (res.outcome === 'withheld') {
            return {
              ...res,
              sessionMode: 'resumed_withheld',
              advisorTurn: (existing.turns || 1) + 1,
              redactedMatches: deltaInfo.redactedMatches,
              sessionUpdates,
            };
          }

          // Self-healing fallback: resume failed -> evict worker slot & retry SAME model with fresh bootstrap
          if (usePersistentWorker) {
            await evictSlot(`${mainConvId}::${model}`).catch(() => {});
          }
          const boot = getBootstrap();
          const recoveryRes = await invokeModel({
            model,
            prompt: boot.prompt,
            timeoutSec: cfg.timeoutSec,
            cwd: stableCwd,
            conversationId: '',
            fresh: true,
          });
          if (recoveryRes.ok) {
            return {
              ...recordSuccessSession(model, recoveryRes, {
                wasResumed: false,
                prevSession: null,
                sentChars: boot.chars,
                sentMemorySectionHashes: boot.sentMemorySectionHashes,
                sentWorkspaceHash: boot.sentWorkspaceHash,
                redactedMatches: boot.redactedMatches,
                rotatedOldId: existing.conversationId,
              }),
              sessionMode: 'bootstrap_recovery',
            };
          }

          // Recovery also failed: mark broken session for deletion AND clean up its orphaned conversation
          if (!sessionUpdates.delete.includes(model)) {
            sessionUpdates.delete.push(model);
          }
          delete sessionUpdates.set[model];
          cleanupConv(existing.conversationId, [mainConvId]);

          lastResult = {
            ...recoveryRes,
            sessionMode: 'bootstrap_recovery_failed',
            advisorTurn: 1,
            redactedMatches: boot.redactedMatches,
            sessionUpdates,
          };
          if (recoveryRes.outcome === 'quota_or_unavailable') {
            const cd = parseResetSeconds(recoveryRes.error, cfg.quotaCooldownSec ?? 600);
            markModelCooldown(model, cd, recoveryRes.error);
            continue;
          }
          if (recoveryRes.outcome === 'withheld') {
            return lastResult;
          }
          continue;
        }
      }

      // Fresh bootstrap or rotation
      if (canPersistSession && existing?.conversationId && usePersistentWorker) {
        await evictSlot(`${mainConvId}::${model}`).catch(() => {});
      }
      const boot = getBootstrap();
      const res = await invokeModel({
        model,
        prompt: boot.prompt,
        timeoutSec: cfg.timeoutSec,
        cwd: stableCwd,
        conversationId: '',
        fresh: true,
      });
      if (res.ok) {
        const oldConvId = canPersistSession ? existing?.conversationId || null : null;
        const mode = !canPersistSession
          ? 'ephemeral'
          : oldConvId
            ? 'rotated'
            : 'bootstrap';
        return {
          ...recordSuccessSession(model, res, {
            wasResumed: false,
            prevSession: null,
            sentChars: boot.chars,
            sentMemorySectionHashes: boot.sentMemorySectionHashes,
            sentWorkspaceHash: boot.sentWorkspaceHash,
            redactedMatches: boot.redactedMatches,
            rotatedOldId: oldConvId,
          }),
          sessionMode: mode,
        };
      }

      lastResult = {
        ...res,
        sessionMode: canPersistSession ? 'bootstrap_failed' : 'ephemeral_failed',
        advisorTurn: 1,
        redactedMatches: boot.redactedMatches,
        sessionUpdates,
      };
      if (res.outcome === 'quota_or_unavailable') {
        const cd = parseResetSeconds(res.error, cfg.quotaCooldownSec ?? 600);
        markModelCooldown(model, cd, res.error);
        continue;
      }
      if (res.outcome === 'withheld') {
        return lastResult;
      }
    }

    return lastResult;
  } finally {
    lock.release();
  }
}
