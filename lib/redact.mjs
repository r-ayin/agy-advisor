/**
 * Audit-hardened, hot-reloading outbound redaction filter for agy-advisor.
 *
 * Security guarantees:
 * - Fail-closed on parse/read errors: preserves last-known-good compiled rules if available;
 *   otherwise sets `failClosed: true` so consultations are withheld rather than leaking data.
 * - Rejects sticky (`y`) flags and empty-matching regexes.
 * - Tracks `mtimeMs + ctimeMs + size + ino` for cache invalidation.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_REDACT_REPLACEMENT = '[REDACTED]';
const VALID_REGEX_FLAGS = new Set(['g', 'i', 'm', 's', 'u', 'v']);
const policyCache = new Map();

export function clearRedactCache() {
  policyCache.clear();
}

function expandHome(p) {
  if (typeof p !== 'string') return '';
  const trimmed = p.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function escapeRegExpLiteral(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function normalizeFlags(rawFlags, caseInsensitive) {
  if (typeof rawFlags === 'string' && rawFlags.trim() !== '') {
    const unique = new Set(['g']);
    for (const ch of rawFlags) {
      if (ch === 'y') continue; // sticky `y` breaks mid-string matching
      if (VALID_REGEX_FLAGS.has(ch)) unique.add(ch);
    }
    if (unique.has('u') && unique.has('v')) unique.delete('u');
    return [...unique].join('');
  }
  return caseInsensitive ? 'gi' : 'g';
}

function compileSafeRegex(source, flags) {
  let regex;
  try {
    regex = new RegExp(source, flags);
  } catch (err) {
    return { error: String(err) };
  }
  regex.lastIndex = 0;
  if (regex.test('')) {
    regex.lastIndex = 0;
    return { error: 'pattern matches empty string' };
  }
  regex.lastIndex = 0;
  return regex;
}

export function compileRedactConfig(raw, filePath) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      filePath,
      exists: true,
      enabled: true,
      failClosed: true,
      rules: [],
      skippedInvalid: 0,
      parseError: 'redact config root must be a JSON object',
    };
  }

  const enabled = raw.enabled !== false;
  const defaultReplacement =
    typeof raw.defaultReplacement === 'string' ? raw.defaultReplacement : DEFAULT_REDACT_REPLACEMENT;
  const defaultCaseInsensitive = raw.caseInsensitive !== false;
  const rawRules = Array.isArray(raw.rules) ? raw.rules : [];

  const compiled = [];
  let skippedInvalid = 0;

  for (const entry of rawRules) {
    if (typeof entry === 'string') {
      if (!entry) {
        skippedInvalid += 1;
        continue;
      }
      const flags = normalizeFlags(undefined, defaultCaseInsensitive);
      const regexOrErr = compileSafeRegex(escapeRegExpLiteral(entry), flags);
      if ('error' in regexOrErr) {
        skippedInvalid += 1;
        continue;
      }
      compiled.push({ regex: regexOrErr, replacement: defaultReplacement, isRegex: false });
      continue;
    }

    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      skippedInvalid += 1;
      continue;
    }
    if (entry.enabled === false) continue;

    const pattern =
      typeof entry.pattern === 'string'
        ? entry.pattern
        : typeof entry.match === 'string'
          ? entry.match
          : typeof entry.word === 'string'
            ? entry.word
            : '';
    if (!pattern) {
      skippedInvalid += 1;
      continue;
    }

    const isRegex = entry.regex === true;
    const replacement =
      typeof entry.replace === 'string'
        ? entry.replace
        : typeof entry.replacement === 'string'
          ? entry.replacement
          : defaultReplacement;
    const ci = typeof entry.caseInsensitive === 'boolean' ? entry.caseInsensitive : defaultCaseInsensitive;
    const flags = normalizeFlags(entry.flags, ci);
    const source = isRegex ? pattern : escapeRegExpLiteral(pattern);
    const regexOrErr = compileSafeRegex(source, flags);
    if ('error' in regexOrErr) {
      skippedInvalid += 1;
      continue;
    }
    compiled.push({ regex: regexOrErr, replacement, isRegex });
  }

  return { filePath, exists: true, enabled, rules: compiled, skippedInvalid };
}

function buildErrorFallback(filePath, parseError, lastGood) {
  if (lastGood && !lastGood.parseError) {
    return { ...lastGood, usingLastKnownGood: true, parseError };
  }
  return {
    filePath,
    exists: true,
    enabled: true,
    failClosed: true,
    rules: [],
    skippedInvalid: 0,
    parseError,
  };
}

export function loadHotRedactPolicy(configuredPath) {
  const filePath = expandHome(configuredPath || '');
  if (!filePath) {
    return { filePath: '', exists: false, enabled: false, rules: [], skippedInvalid: 0 };
  }
  const cached = policyCache.get(filePath);
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      policyCache.delete(filePath);
      return { filePath, exists: false, enabled: false, rules: [], skippedInvalid: 0 };
    }
    return buildErrorFallback(filePath, err instanceof Error ? err.message : String(err), cached?.lastGoodPolicy);
  }

  if (!stat.isFile()) {
    return buildErrorFallback(filePath, 'path is not a regular file', cached?.lastGoodPolicy);
  }

  if (
    cached &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.ctimeMs === stat.ctimeMs &&
    cached.size === stat.size &&
    cached.ino === stat.ino
  ) {
    return cached.policy;
  }

  try {
    const rawText = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/u, '');
    const parsed = JSON.parse(rawText);
    const compiled = compileRedactConfig(parsed, filePath);
    if (compiled.parseError) {
      const fb = buildErrorFallback(filePath, compiled.parseError, cached?.lastGoodPolicy);
      policyCache.set(filePath, {
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
        size: stat.size,
        ino: stat.ino,
        policy: fb,
        lastGoodPolicy: cached?.lastGoodPolicy,
      });
      return fb;
    }
    policyCache.set(filePath, {
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      size: stat.size,
      ino: stat.ino,
      policy: compiled,
      lastGoodPolicy: compiled,
    });
    return compiled;
  } catch (err) {
    const fb = buildErrorFallback(
      filePath,
      err instanceof Error ? err.message : String(err),
      cached?.lastGoodPolicy,
    );
    policyCache.set(filePath, {
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      size: stat.size,
      ino: stat.ino,
      policy: fb,
      lastGoodPolicy: cached?.lastGoodPolicy,
    });
    return fb;
  }
}

export function applyRedactRules(text, rules) {
  if (!text || !rules || rules.length === 0) {
    return { text: text || '', replacements: 0, matchedRuleIndices: [] };
  }
  let current = text;
  let totalReplacements = 0;
  const matchedRuleIndices = [];

  for (let idx = 0; idx < rules.length; idx += 1) {
    const rule = rules[idx];
    rule.regex.lastIndex = 0;
    if (!rule.isRegex || !rule.replacement.includes('$')) {
      let hits = 0;
      const next = current.replace(rule.regex, () => {
        hits += 1;
        return rule.replacement;
      });
      if (hits > 0) {
        current = next;
        totalReplacements += hits;
        matchedRuleIndices.push(idx);
      }
      continue;
    }
    const matches = current.match(rule.regex);
    if (matches && matches.length > 0) {
      rule.regex.lastIndex = 0;
      current = current.replace(rule.regex, rule.replacement);
      totalReplacements += matches.length;
      matchedRuleIndices.push(idx);
    }
  }
  return { text: current, replacements: totalReplacements, matchedRuleIndices };
}

export function createRedactorFromPolicy(policy) {
  let totalReplacements = 0;
  const uniqueRules = new Set();

  const redactSilent = (text) => {
    if (!policy.enabled || policy.rules.length === 0 || !text) return text;
    return applyRedactRules(text, policy.rules).text;
  };

  return {
    policy,
    redactSilent,
    redact(text) {
      if (!policy.enabled || policy.rules.length === 0 || !text) return text;
      const res = applyRedactRules(text, policy.rules);
      if (res.replacements > 0) {
        totalReplacements += res.replacements;
        for (const i of res.matchedRuleIndices) uniqueRules.add(i);
      }
      return res.text;
    },
    stats() {
      return {
        filePath: policy.filePath,
        exists: policy.exists,
        enabled: policy.enabled,
        failClosed: policy.failClosed === true,
        ruleCount: policy.rules.length,
        replacements: totalReplacements,
        matchedRules: uniqueRules.size,
      };
    },
  };
}

export function createHotRedactor(filePath) {
  const policy = loadHotRedactPolicy(filePath);
  return createRedactorFromPolicy(policy);
}
