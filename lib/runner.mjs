/**
 * Executes an Antigravity subscribed model via `agy --input-format stream-json --output-format stream-json`.
 *
 * Guarantees:
 * - Sets `AGY_ADVISOR_ACTIVE=1` to strictly prevent recursive hook loops.
 * - Streams prompt over stdin NDJSON (zero OS ARG_MAX limit).
 * - Automatic model fallback chain with persistent cooldown on quota / rate-limit errors.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { markModelCooldown, readModelCooldowns } from './config.mjs';

const QUOTA_OR_UNAVAILABLE_RE =
  /(quota\s+reached|rate[\s_-]*limit|resource[\s_-]*exhausted|429|model[\s_-]*(?:not[\s_-]*found|unavailable|unsupported)|third-party\s+quota|overloaded|capacity)/iu;

const CONTENT_REVIEW_RE =
  /(safety|prohibited[\s_-]*content|prompt[\s_-]*blocked|refused\s+to\s+complete|content[\s_-]*(?:filter|policy|moderation|blocked)|model_armor)/iu;

function parseResetSeconds(errorText, defaultCooldownSec) {
  // e.g. "Resets in 17h4m17s." -> cap at 1800s so we still re-probe periodically in case of upgrade
  const m = String(errorText || '').match(/resets\s+in\s+(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/iu);
  if (!m) return defaultCooldownSec;
  const sec = (Number(m[1] || 0) * 3600) + (Number(m[2] || 0) * 60) + Number(m[3] || 0);
  if (sec <= 0) return defaultCooldownSec;
  return Math.min(Math.max(defaultCooldownSec, Math.min(sec, 1800)), 3600);
}

export function resolveAgyBinary() {
  const homeBin = path.join(os.homedir(), '.local', 'bin', 'agy');
  return process.env.AGY_BIN?.trim() || homeBin;
}

export function classifyAdvisorError(errMsg) {
  if (CONTENT_REVIEW_RE.test(errMsg)) return 'withheld';
  if (QUOTA_OR_UNAVAILABLE_RE.test(errMsg)) return 'quota_or_unavailable';
  return 'provider_error';
}

export function computeTurnUsage(rawUsage, prevCumulativeUsage, wasResumed = false) {
  if (!rawUsage || typeof rawUsage !== 'object') return undefined;
  const rawInput = Number.isFinite(rawUsage.input_tokens) ? rawUsage.input_tokens : 0;
  const rawOutput = Number.isFinite(rawUsage.output_tokens) ? rawUsage.output_tokens : 0;
  const rawThinking = Number.isFinite(rawUsage.thinking_tokens) ? rawUsage.thinking_tokens : 0;
  const rawCache = Number.isFinite(rawUsage.cache_read_tokens) ? rawUsage.cache_read_tokens : 0;

  let input = rawInput;
  let output = rawOutput;
  let thinking = rawThinking;
  let cacheRead = rawCache;

  if (wasResumed && prevCumulativeUsage && typeof prevCumulativeUsage === 'object') {
    const prevInput = Number.isFinite(prevCumulativeUsage.input_tokens) ? prevCumulativeUsage.input_tokens : 0;
    const prevOutput = Number.isFinite(prevCumulativeUsage.output_tokens) ? prevCumulativeUsage.output_tokens : 0;
    const prevThinking = Number.isFinite(prevCumulativeUsage.thinking_tokens) ? prevCumulativeUsage.thinking_tokens : 0;
    const prevCache = Number.isFinite(prevCumulativeUsage.cache_read_tokens) ? prevCumulativeUsage.cache_read_tokens : 0;

    // Antigravity returns cumulative usage on resumed conversations. If counters did not reset, take delta.
    if (rawInput >= prevInput && rawCache >= prevCache) {
      input = Math.max(0, rawInput - prevInput);
      cacheRead = Math.max(0, rawCache - prevCache);
      output = rawOutput >= prevOutput ? Math.max(0, rawOutput - prevOutput) : rawOutput;
      thinking = rawThinking >= prevThinking ? Math.max(0, rawThinking - prevThinking) : rawThinking;
    }
  }

  const promptTokens = input + cacheRead;
  const cacheHitRate = promptTokens > 0 ? Number((cacheRead / promptTokens).toFixed(4)) : 0;
  return {
    input_tokens: input,
    cache_read_tokens: cacheRead,
    prompt_tokens: promptTokens,
    cache_hit_rate: cacheHitRate,
    output_tokens: output,
    thinking_tokens: thinking,
    total_tokens: input + output,
  };
}

export function cleanupAdvisorConversation(convId, guardIds = []) {
  if (typeof convId !== 'string') return;
  const trimmed = convId.trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(trimmed)) return;
  for (const g of guardIds) {
    if (g && String(g).trim() === trimmed) return;
  }
  try {
    const bin = resolveAgyBinary();
    const child = spawn(bin, ['conversations', 'clean', '-y', trimmed], {
      cwd: os.tmpdir(),
      env: { ...process.env, AGY_ADVISOR_ACTIVE: '1' },
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
  } catch {
    // best-effort cleanup
  }
  // `agy conversations clean` removes the .pb file but leaves `~/.gemini/antigravity-cli/brain/<uuid>` behind.
  try {
    const cliBrainDir = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain', trimmed);
    if (fs.existsSync(cliBrainDir)) {
      fs.rmSync(cliBrainDir, { recursive: true, force: true });
    }
  } catch {
    // best-effort cleanup
  }
}

export function runSingleAgyCall({ model, prompt, timeoutSec, cwd, conversationId }) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const bin = resolveAgyBinary();
    const args = [
      '--model',
      model,
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--disable-slash-commands',
      '--print-timeout',
      `${timeoutSec}s`,
    ];
    if (typeof conversationId === 'string' && conversationId.trim()) {
      args.push('--conversation', conversationId.trim());
    }

    const child = spawn(bin, args, {
      cwd: cwd || os.tmpdir(),
      env: {
        ...process.env,
        AGY_ADVISOR_ACTIVE: '1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...res, model, durationMs: Date.now() - startedAt });
    };

    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      finish({ ok: false, outcome: 'timed_out', error: `timed out after ${timeoutSec}s` });
    }, (timeoutSec + 5) * 1000);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      finish({ ok: false, outcome: 'provider_error', error: err.message });
    });
    child.on('close', (code) => {
      let resultObj;
      let textDeltas = '';
      for (const line of stdout.split(/\r?\n/u)) {
        const t = line.trim();
        if (!t.startsWith('{')) continue;
        try {
          const ev = JSON.parse(t);
          if (ev.event === 'step_update' && ev.step_update?.step_type === 'agent_response' && typeof ev.step_update.text_delta === 'string') {
            textDeltas += ev.step_update.text_delta;
          }
          if (ev.event === 'result' && ev.result) {
            resultObj = ev.result;
          }
        } catch {
          // ignore non-json lines
        }
      }

      if (resultObj && resultObj.status === 'SUCCESS') {
        const text = (typeof resultObj.response === 'string' && resultObj.response.trim()
          ? resultObj.response
          : textDeltas
        ).trim();
        if (!text) {
          finish({ ok: false, outcome: 'provider_error', error: 'empty response from advisor model' });
          return;
        }
        finish({
          ok: true,
          outcome: 'advice',
          text,
          usage: resultObj.usage,
          conversationId: resultObj.conversation_id,
          numTurns: resultObj.num_turns,
        });
        return;
      }

      const errMsg =
        resultObj?.error ||
        stderr.trim() ||
        `agy exited with code ${code}`;

      if (CONTENT_REVIEW_RE.test(errMsg)) {
        finish({ ok: false, outcome: 'withheld', error: errMsg });
        return;
      }
      if (QUOTA_OR_UNAVAILABLE_RE.test(errMsg)) {
        finish({ ok: false, outcome: 'quota_or_unavailable', error: errMsg });
        return;
      }
      finish({ ok: false, outcome: 'provider_error', error: errMsg });
    });

    const ndjson = `${JSON.stringify({ event: 'user', message: { role: 'user', content: prompt } })}\n`;
    child.stdin.write(ndjson, 'utf8');
    child.stdin.end();
  });
}

export { parseResetSeconds };

export async function runAdvisorWithFallback({ models, prompt, timeoutSec, quotaCooldownSec, cwd }) {
  const cooldowns = readModelCooldowns();
  const ordered = [];
  const cooled = [];

  for (const m of models) {
    if (cooldowns[m]) cooled.push(m);
    else ordered.push(m);
  }
  // If every model is in cooldown, try them anyway in configured order as last resort.
  const candidates = ordered.length > 0 ? ordered : cooled;

  let lastResult = { ok: false, outcome: 'model_unavailable', error: 'no advisor models configured' };

  for (const model of candidates) {
    const res = await runSingleAgyCall({ model, prompt, timeoutSec, cwd });
    if (res.ok) return res;
    lastResult = res;
    if (res.outcome === 'quota_or_unavailable') {
      const cd = parseResetSeconds(res.error, quotaCooldownSec ?? 600);
      markModelCooldown(model, cd, res.error);
      continue;
    }
    if (res.outcome === 'withheld') {
      // Do not burn retries on safety/policy blocks
      return res;
    }
    // On transient provider error, try next fallback model
  }

  return lastResult;
}
