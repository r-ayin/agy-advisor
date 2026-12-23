import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const app = new App({ name: '反重力全自动顾问', version: '0.2.0' }, {});

let state = null;
let activeTab = 'reviews';
let reviewFilter = 'all';
let busyAction = '';
let toast = null; // { kind: 'ok' | 'err', text: string }
let draftRedactRules = [];
let redactMeta = { enabled: true, defaultReplacement: '[REDACTED]', caseInsensitive: true };

const $ = (sel) => document.querySelector(sel);

function esc(s) {
  return String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function showToast(kind, text) {
  toast = { kind, text };
  renderToast();
  if (text) {
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => {
      toast = null;
      renderToast();
    }, 4500);
  }
}

function renderToast() {
  const el = $('#toast');
  if (!el) return;
  if (!toast) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  el.className = `toast ${toast.kind === 'err' ? 'toast-err' : 'toast-ok'}`;
  el.textContent = toast.text;
}

function formatTime(iso) {
  if (!iso) return '-';
  try {
    return new Date(iso).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return iso;
  }
}

function kindLabel(kind) {
  if (kind === 'final') return '交付前终审';
  if (kind === 'proactive') return '中段抽查';
  if (kind === 'manual') return '手动咨询';
  return kind || '审查';
}

function outcomeBadge(outcome) {
  const map = {
    no_concerns: ['✅ 无异议', 'badge-ok'],
    advice: ['💡 给出建议', 'badge-warn'],
    withheld: ['🛑 内容/脱敏拦截', 'badge-err'],
    timed_out: ['⏱️ 超时', 'badge-err'],
    provider_error: ['⚠️ 服务异常', 'badge-err'],
    quota_or_unavailable: ['⚠️ 配额受限', 'badge-err'],
  };
  const [label, cls] = map[outcome] || [outcome || '未知', 'badge-muted'];
  return `<span class="badge ${cls}">${esc(label)}</span>`;
}

function syncRedactDraftFromState() {
  const raw = state?.redaction?.raw || {};
  redactMeta = {
    enabled: raw.enabled !== false,
    defaultReplacement: raw.defaultReplacement || '[REDACTED]',
    caseInsensitive: raw.caseInsensitive !== false,
  };
  draftRedactRules = (Array.isArray(raw.rules) ? raw.rules : []).map((r) => {
    if (typeof r === 'string') {
      return { pattern: r, replace: '', regex: false, enabled: true, note: '' };
    }
    return {
      pattern: r.pattern || r.match || r.word || '',
      replace: r.replace ?? r.replacement ?? '',
      regex: r.regex === true,
      enabled: r.enabled !== false,
      note: r.note || '',
    };
  });
}

function applySnapshot(snap) {
  if (!snap || typeof snap !== 'object') return;
  state = snap;
  syncRedactDraftFromState();
  renderAll();
}

function modelOptionsHtml(selectedId, models) {
  const list = Array.isArray(models) && models.length > 0 ? models : [];
  const hasSelected = list.some((m) => m.id === selectedId);
  const opts = [];
  if (selectedId && !hasSelected) {
    opts.push(`<option value="${esc(selectedId)}" selected>${esc(selectedId)}（当前）</option>`);
  }
  for (const m of list) {
    const sel = m.id === selectedId ? ' selected' : '';
    opts.push(`<option value="${esc(m.id)}"${sel}>${esc(m.label)} (${esc(m.id)})</option>`);
  }
  return opts.join('');
}

function renderHeader() {
  const cfg = state?.config;
  const pill = $('#status-pill');
  const modelPill = $('#primary-model-pill');
  if (pill && cfg) {
    pill.textContent = cfg.enabled ? '运行中' : '已暂停';
    pill.className = `badge ${cfg.enabled ? 'badge-ok' : 'badge-muted'}`;
  }
  if (modelPill && cfg) {
    modelPill.textContent = `默认终审：${cfg.finalModels?.[0] || '-'}`;
  }
}

function renderTabs() {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === activeTab);
  });
  document.querySelectorAll('.tab-pane').forEach((pane) => {
    pane.hidden = pane.dataset.pane !== activeTab;
  });
}

function renderReviewsTab() {
  const listEl = $('#reviews-list');
  if (!listEl || !state) return;

  const all = Array.isArray(state.reviews) ? state.reviews : [];
  const filtered =
    reviewFilter === 'all' ? all : all.filter((r) => r.kind === reviewFilter);

  document.querySelectorAll('.chip-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.filter === reviewFilter);
  });

  if (filtered.length === 0) {
    listEl.innerHTML = `<div class="empty-box">暂无顾问审查记录。<br/>可以在上方直接点击「立即审查当前会话」，或继续对话等待中段/交付前自动触发。</div>`;
    return;
  }

  listEl.innerHTML = filtered
    .map((item) => {
      const dur = typeof item.durationMs === 'number' ? `${(item.durationMs / 1000).toFixed(1)}s` : '';
      const stepNote = item.step ? ` · 第 ${item.step} 步` : '';
      const cacheRead = item.usage?.cache_read_tokens || 0;
      const newInput = item.usage?.input_tokens || 0;
      const promptTotal = item.usage?.prompt_tokens || (newInput + cacheRead);
      const cachePct = promptTotal > 0 && cacheRead > 0 ? Math.round((cacheRead / promptTotal) * 100) : 0;
      const tokNote = (item.usage?.prompt_tokens || item.usage?.total_tokens)
        ? cacheRead > 0
          ? ` · ${newInput} 新入 / ${cacheRead} 缓存(${cachePct}%) / ${item.usage.output_tokens || 0} 出`
          : ` · ${newInput} 入 / ${item.usage.output_tokens || 0} 出`
        : '';
      const warmMark = item.workerReusedProcess ? '⚡' : '♻️';
      const sessionBadge =
        item.sessionMode === 'resumed'
          ? `<span class="badge ${cachePct > 0 ? 'badge-ok' : 'badge-info'}">${warmMark} 复用 #${esc(item.advisorTurn || 2)}${cachePct > 0 ? ` · 命中 ${cachePct}%` : ''}</span>`
          : item.sessionMode === 'rotated' || item.sessionMode === 'bootstrap_recovery'
            ? `<span class="badge badge-muted">🔄 轮换重建</span>`
            : '';
      const redNote = item.redactedMatches > 0 ? ` · 脱敏 ${item.redactedMatches} 处` : '';
      const promptPreview = item.userPromptPreview
        ? `<div class="review-prompt">关联需求：${esc(item.userPromptPreview)}</div>`
        : '';
      return `
        <div class="card review-card">
          <div class="review-head">
            <div class="review-meta">
              <span class="badge badge-info">${esc(kindLabel(item.kind))}${esc(stepNote)}</span>
              ${outcomeBadge(item.outcome)}
              ${sessionBadge}
              <code class="model-tag">${esc(item.model || 'unknown')}</code>
            </div>
            <div class="review-time">${esc(formatTime(item.timestamp))} · ${esc(dur)}${esc(tokNote)}${esc(redNote)}</div>
          </div>
          ${promptPreview}
          <pre class="review-body">${esc(item.reply || '（无正文）')}</pre>
        </div>
      `;
    })
    .join('');
}

function renderSettingsTab() {
  const cfg = state?.config;
  const models = state?.availableModels || [];
  if (!cfg) return;

  $('#cfg-enabled').checked = !!cfg.enabled;
  $('#cfg-mid').checked = !!cfg.enableMidWorkReview;
  $('#cfg-final').checked = !!cfg.enableFinalReview;
  $('#cfg-inline').checked = !!cfg.showInlineNotices;
  $('#cfg-memctx').checked = !!cfg.includeProjectMemoryContext;
  $('#cfg-session-cache').checked = cfg.enableSessionCache !== false;
  $('#cfg-persistent-worker').checked = cfg.enablePersistentWorker !== false;
  $('#cfg-every').value = String(cfg.reviewEverySteps ?? 8);
  $('#cfg-max-final').value = String(cfg.maxFinalReviewsPerTurn ?? 1);
  $('#cfg-timeout').value = String(cfg.timeoutSec ?? 150);
  $('#cfg-cooldown').value = String(cfg.quotaCooldownSec ?? 600);
  $('#cfg-redact-path').value = cfg.redactRulesFile || '';

  const fillChain = (selId, inputId, arr) => {
    const primary = arr?.[0] || 'gemini-4-carbon-high';
    const backups = (arr || []).slice(1).join(', ');
    const sel = $(selId);
    if (sel) sel.innerHTML = modelOptionsHtml(primary, models);
    const inp = $(inputId);
    if (inp) inp.value = backups;
  };
  fillChain('#cfg-final-primary', '#cfg-final-backups', cfg.finalModels);
  fillChain('#cfg-pro-primary', '#cfg-pro-backups', cfg.proactiveModels);
  fillChain('#cfg-tool-primary', '#cfg-tool-backups', cfg.toolModels);

  const cdBox = $('#cooldowns-box');
  const cooldowns = state?.cooldowns || {};
  const keys = Object.keys(cooldowns);
  if (keys.length === 0) {
    cdBox.innerHTML = `<span class="muted">当前无处于配额冷却中的模型。</span>`;
  } else {
    cdBox.innerHTML = keys
      .map((m) => {
        const rec = cooldowns[m];
        const leftMin = Math.max(1, Math.ceil((rec.untilMs - Date.now()) / 60000));
        return `<div class="cooldown-row"><code>${esc(m)}</code> · 剩余约 ${leftMin} 分钟 · <span class="muted">${esc(rec.reason || '')}</span></div>`;
      })
      .join('');
  }
}

function renderRedactTab() {
  const red = state?.redaction;
  if (!red) return;
  $('#redact-file-label').textContent = red.filePath || '未配置';
  const badge = $('#redact-status-badge');
  if (red.failClosed) {
    badge.textContent = '🛑 语法异常（Fail-Closed 拦截中）';
    badge.className = 'badge badge-err';
  } else if (red.usingLastKnownGood) {
    badge.textContent = `⚠️ 语法异常（沿用上次 ${red.ruleCount} 条）`;
    badge.className = 'badge badge-warn';
  } else if (red.enabled && red.ruleCount > 0) {
    badge.textContent = `✅ 生效中（${red.ruleCount} 条规则）`;
    badge.className = 'badge badge-ok';
  } else {
    badge.textContent = '已暂停 / 0 条有效规则';
    badge.className = 'badge badge-muted';
  }

  $('#redact-enabled').checked = !!redactMeta.enabled;
  $('#redact-default-rep').value = redactMeta.defaultReplacement;
  $('#redact-ci').checked = !!redactMeta.caseInsensitive;

  const listEl = $('#redact-rules-list');
  if (draftRedactRules.length === 0) {
    listEl.innerHTML = `<div class="empty-box">暂无脱敏词条，请在上方添加关键词或正则表达式。</div>`;
    return;
  }

  listEl.innerHTML = draftRedactRules
    .map(
      (r, idx) => `
      <div class="rule-row">
        <input type="checkbox" class="rule-toggle" data-idx="${idx}" ${r.enabled ? 'checked' : ''} title="启用/停用" />
        <div class="rule-main">
          <div>
            <code>${esc(r.pattern)}</code>
            <span class="muted">→</span>
            <code>${esc(r.replace || redactMeta.defaultReplacement)}</code>
            ${r.regex ? '<span class="badge badge-info">正则</span>' : '<span class="badge badge-muted">字面</span>'}
          </div>
          ${r.note ? `<div class="muted small">${esc(r.note)}</div>` : ''}
        </div>
        <button type="button" class="btn btn-ghost btn-sm rule-del" data-idx="${idx}">删除</button>
      </div>
    `,
    )
    .join('');

  listEl.querySelectorAll('.rule-toggle').forEach((cb) => {
    cb.addEventListener('change', (e) => {
      const i = Number(e.target.dataset.idx);
      if (draftRedactRules[i]) draftRedactRules[i].enabled = e.target.checked;
    });
  });
  listEl.querySelectorAll('.rule-del').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      const i = Number(e.target.dataset.idx);
      draftRedactRules.splice(i, 1);
      renderRedactTab();
    });
  });
}

function renderAll() {
  renderHeader();
  renderTabs();
  renderReviewsTab();
  renderSettingsTab();
  renderRedactTab();
  renderToast();
}

async function callAppTool(name, args = {}) {
  busyAction = name;
  document.querySelectorAll('button[data-busy-lock]').forEach((b) => (b.disabled = true));
  try {
    const res = await app.callServerTool({ name, arguments: args });
    if (res.isError) {
      const msg = res.content?.[0]?.text || '操作失败';
      showToast('err', msg);
      return null;
    }
    const sc = res.structuredContent;
    if (sc?.snapshot) {
      applySnapshot(sc.snapshot);
    } else if (sc?.config) {
      applySnapshot(sc);
    }
    if (sc?.message) {
      showToast('ok', sc.message);
    }
    return sc;
  } catch (err) {
    showToast('err', err instanceof Error ? err.message : String(err));
    return null;
  } finally {
    busyAction = '';
    document.querySelectorAll('button[data-busy-lock]').forEach((b) => (b.disabled = false));
  }
}

function parseChain(primarySel, backupInp) {
  const first = $(primarySel)?.value?.trim();
  const rest = ($(backupInp)?.value || '')
    .split(/[,，\n]+/u)
    .map((s) => s.trim())
    .filter(Boolean);
  const out = [];
  for (const m of [first, ...rest]) {
    if (m && !out.includes(m)) out.push(m);
  }
  return out;
}

function bindEvents() {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeTab = btn.dataset.tab;
      renderTabs();
    });
  });

  document.querySelectorAll('.chip-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      reviewFilter = btn.dataset.filter;
      renderReviewsTab();
    });
  });

  $('#btn-refresh').addEventListener('click', () => {
    void callAppTool('advisor_app_refresh');
  });

  $('#btn-run-now').addEventListener('click', async () => {
    const q = $('#manual-question').value.trim();
    const btn = $('#btn-run-now');
    btn.textContent = '顾问审查中…';
    try {
      await callAppTool('advisor_app_run_now', q ? { question: q } : {});
      $('#manual-question').value = '';
    } finally {
      btn.textContent = '立即审查当前会话';
    }
  });

  $('#btn-clear-reviews').addEventListener('click', () => {
    void callAppTool('advisor_app_clear_reviews');
  });

  $('#btn-clear-cooldowns').addEventListener('click', () => {
    void callAppTool('advisor_app_clear_cooldowns');
  });

  $('#btn-save-config').addEventListener('click', () => {
    const patch = {
      enabled: $('#cfg-enabled').checked,
      enableMidWorkReview: $('#cfg-mid').checked,
      enableFinalReview: $('#cfg-final').checked,
      showInlineNotices: $('#cfg-inline').checked,
      includeProjectMemoryContext: $('#cfg-memctx').checked,
      enableSessionCache: $('#cfg-session-cache').checked,
      enablePersistentWorker: $('#cfg-persistent-worker').checked,
      reviewEverySteps: Number($('#cfg-every').value),
      maxFinalReviewsPerTurn: Number($('#cfg-max-final').value),
      timeoutSec: Number($('#cfg-timeout').value),
      quotaCooldownSec: Number($('#cfg-cooldown').value),
      redactRulesFile: $('#cfg-redact-path').value.trim(),
      finalModels: parseChain('#cfg-final-primary', '#cfg-final-backups'),
      proactiveModels: parseChain('#cfg-pro-primary', '#cfg-pro-backups'),
      toolModels: parseChain('#cfg-tool-primary', '#cfg-tool-backups'),
    };
    void callAppTool('advisor_app_save_config', patch);
  });

  $('#btn-add-rule').addEventListener('click', () => {
    const pattern = $('#new-rule-pattern').value.trim();
    if (!pattern) {
      showToast('err', '请输入敏感词或正则表达式');
      return;
    }
    const replace = $('#new-rule-replace').value;
    const regex = $('#new-rule-regex').checked;
    draftRedactRules.push({ pattern, replace, regex, enabled: true, note: '' });
    $('#new-rule-pattern').value = '';
    $('#new-rule-replace').value = '';
    $('#new-rule-regex').checked = false;
    renderRedactTab();
  });

  $('#btn-save-redact').addEventListener('click', () => {
    const payload = {
      enabled: $('#redact-enabled').checked,
      defaultReplacement: $('#redact-default-rep').value || '[REDACTED]',
      caseInsensitive: $('#redact-ci').checked,
      rules: draftRedactRules.map((r) => ({
        pattern: r.pattern,
        ...(r.replace ? { replace: r.replace } : {}),
        regex: !!r.regex,
        enabled: r.enabled !== false,
        ...(r.note ? { note: r.note } : {}),
      })),
    };
    void callAppTool('advisor_app_save_redact', payload);
  });
}

// Register handlers BEFORE connect() per MCP Apps spec
app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    applySnapshot(result.structuredContent);
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init() {
  bindEvents();
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  // Eagerly fetch fresh state in case view opened directly from sidebar / aux pane
  if (!state) {
    await callAppTool('advisor_app_refresh');
  }
}

void init();
