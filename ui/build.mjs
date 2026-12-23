import fs from 'node:fs';
import path from 'node:path';
import * as esbuild from 'esbuild';

const uiDir = path.dirname(new URL(import.meta.url).pathname);
const result = await esbuild.build({
  entryPoints: [path.join(uiDir, 'src', 'panel.js')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  minify: true,
  write: false,
});

const bundledJs = result.outputFiles[0].text;

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>反重力全自动顾问控制台</title>
<style>
  :root {
    --bg: var(--color-background-primary, #111318);
    --bg-2: var(--color-background-secondary, #1a1d24);
    --bg-3: var(--color-background-tertiary, #232732);
    --fg: var(--color-text-primary, #eef1f6);
    --fg-2: var(--color-text-secondary, #9aa4b2);
    --border: var(--color-border-primary, rgba(148,163,184,0.22));
    --accent: var(--color-text-info, #4f8cff);
    --ok: var(--color-text-success, #22c55e);
    --warn: var(--color-text-warning, #f59e0b);
    --err: var(--color-text-danger, #ef4444);
    --font: var(--font-sans, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 14px 16px 24px;
    background: var(--bg);
    color: var(--fg);
    font-family: var(--font);
    font-size: 13px;
    line-height: 1.5;
  }
  .topbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 12px;
    padding-bottom: 10px;
    border-bottom: 1px solid var(--border);
  }
  .title-wrap { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  h1 { margin: 0; font-size: 15px; font-weight: 650; }
  .tabs { display: flex; gap: 6px; margin-bottom: 12px; flex-wrap: wrap; }
  .tab-btn {
    border: 1px solid var(--border);
    background: var(--bg-2);
    color: var(--fg-2);
    border-radius: 8px;
    padding: 6px 12px;
    font-size: 12.5px;
    cursor: pointer;
    font-weight: 500;
  }
  .tab-btn.active {
    background: var(--accent);
    color: #fff;
    border-color: transparent;
  }
  .card {
    background: var(--bg-2);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 12px;
    margin-bottom: 10px;
  }
  .badge {
    display: inline-flex;
    align-items: center;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    border: 1px solid transparent;
  }
  .badge-ok { background: rgba(34,197,94,0.14); color: var(--ok); border-color: rgba(34,197,94,0.28); }
  .badge-warn { background: rgba(245,158,11,0.14); color: var(--warn); border-color: rgba(245,158,11,0.28); }
  .badge-err { background: rgba(239,68,68,0.14); color: var(--err); border-color: rgba(239,68,68,0.28); }
  .badge-info { background: rgba(79,140,255,0.14); color: var(--accent); border-color: rgba(79,140,255,0.28); }
  .badge-muted { background: var(--bg-3); color: var(--fg-2); border-color: var(--border); }
  .btn {
    border: 1px solid var(--border);
    background: var(--bg-3);
    color: var(--fg);
    border-radius: 7px;
    padding: 6px 11px;
    font-size: 12px;
    cursor: pointer;
    font-weight: 500;
  }
  .btn:disabled { opacity: 0.5; cursor: not-allowed; }
  .btn-primary { background: var(--accent); color: #fff; border-color: transparent; }
  .btn-ghost { background: transparent; }
  .btn-sm { padding: 3px 8px; font-size: 11px; }
  .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .row-between { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
  .input, .select {
    width: 100%;
    padding: 6px 9px;
    border-radius: 7px;
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--fg);
    font-size: 12.5px;
    font-family: inherit;
  }
  .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; }
  .field { display: flex; flex-direction: column; gap: 4px; margin-bottom: 8px; }
  .field label { font-size: 12px; color: var(--fg-2); font-weight: 500; }
  .switch-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 6px 0;
    border-bottom: 1px solid var(--border);
    gap: 10px;
  }
  .switch-row:last-child { border-bottom: none; }
  .muted { color: var(--fg-2); }
  .small { font-size: 11.5px; }
  .chips { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 10px; }
  .chip-btn {
    border: 1px solid var(--border);
    background: transparent;
    color: var(--fg-2);
    border-radius: 999px;
    padding: 3px 10px;
    font-size: 11.5px;
    cursor: pointer;
  }
  .chip-btn.active { background: var(--bg-3); color: var(--fg); border-color: var(--accent); }
  .review-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 6px; }
  .review-meta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .review-time { font-size: 11px; color: var(--fg-2); }
  .model-tag { font-size: 11px; background: var(--bg-3); padding: 2px 6px; border-radius: 5px; }
  .review-prompt { font-size: 11.5px; color: var(--fg-2); margin-bottom: 6px; }
  .review-body {
    margin: 0;
    white-space: pre-wrap;
    word-break: break-word;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12px;
    line-height: 1.55;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 7px;
    padding: 9px 10px;
    max-height: 360px;
    overflow: auto;
  }
  .empty-box {
    text-align: center;
    color: var(--fg-2);
    padding: 24px 12px;
    border: 1px dashed var(--border);
    border-radius: 10px;
  }
  .rule-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 7px 9px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--bg);
    margin-bottom: 6px;
  }
  .rule-main { flex: 1; min-width: 0; word-break: break-all; }
  .cooldown-row { font-size: 12px; padding: 4px 0; }
  .toast {
    position: sticky;
    top: 6px;
    z-index: 20;
    padding: 8px 12px;
    border-radius: 8px;
    font-size: 12px;
    font-weight: 500;
    margin-bottom: 10px;
  }
  .toast-ok { background: rgba(34,197,94,0.18); color: var(--ok); border: 1px solid rgba(34,197,94,0.4); }
  .toast-err { background: rgba(239,68,68,0.18); color: var(--err); border: 1px solid rgba(239,68,68,0.4); }
  h2 { margin: 0 0 8px; font-size: 13.5px; font-weight: 600; }
</style>
</head>
<body>
  <div id="toast" class="toast" hidden></div>

  <div class="topbar">
    <div class="title-wrap">
      <h1>🛡️ 反重力全自动顾问</h1>
      <span id="status-pill" class="badge badge-muted">加载中…</span>
      <span id="primary-model-pill" class="badge badge-info">默认终审：-</span>
    </div>
    <div class="row">
      <button id="btn-refresh" type="button" class="btn" data-busy-lock>刷新</button>
    </div>
  </div>

  <div class="tabs">
    <button type="button" class="tab-btn active" data-tab="reviews">📋 顾问记录与回复</button>
    <button type="button" class="tab-btn" data-tab="settings">⚙️ 模型与审查设置</button>
    <button type="button" class="tab-btn" data-tab="redact">🔒 敏感词脱敏规则</button>
  </div>

  <!-- TAB 1: REVIEWS -->
  <section class="tab-pane" data-pane="reviews">
    <div class="card">
      <div class="row" style="margin-bottom:8px;">
        <input id="manual-question" class="input" style="flex:1;" placeholder="输入希望顾问重点检查的问题（可留空，直接审当前最新会话）" />
        <button id="btn-run-now" type="button" class="btn btn-primary" data-busy-lock>立即审查当前会话</button>
      </div>
      <div class="row-between">
        <div class="chips" style="margin:0;">
          <button type="button" class="chip-btn active" data-filter="all">全部</button>
          <button type="button" class="chip-btn" data-filter="final">交付前终审</button>
          <button type="button" class="chip-btn" data-filter="proactive">中段抽查</button>
          <button type="button" class="chip-btn" data-filter="manual">手动咨询</button>
        </div>
        <button id="btn-clear-reviews" type="button" class="btn btn-ghost btn-sm" data-busy-lock>清空记录</button>
      </div>
    </div>
    <div id="reviews-list"></div>
  </section>

  <!-- TAB 2: SETTINGS -->
  <section class="tab-pane" data-pane="settings" hidden>
    <div class="card">
      <h2>基础开关</h2>
      <div class="switch-row">
        <div><strong>启用全自动顾问（总开关）</strong><div class="muted small">关闭后中段与终审 Hook 均直接放行</div></div>
        <input id="cfg-enabled" type="checkbox" />
      </div>
      <div class="switch-row">
        <div><strong>中段定期抽查（PreInvocation）</strong><div class="muted small">长任务中途按步数间隔自动纠偏</div></div>
        <input id="cfg-mid" type="checkbox" />
      </div>
      <div class="switch-row">
        <div><strong>交付前强制终审（Stop）</strong><div class="muted small">输出最终答案前自动审校，有遗漏时拉回补修</div></div>
        <input id="cfg-final" type="checkbox" />
      </div>
      <div class="switch-row">
        <div><strong>在对话中直接显示中段抽查卡片</strong><div class="muted small">通过 user_markdown 内联显示顾问模型与回复</div></div>
        <input id="cfg-inline" type="checkbox" />
      </div>
      <div class="switch-row">
        <div><strong>附加项目 Git 状态与历史记忆不变式</strong><div class="muted small">追加在转录尾部，保护前缀 KV 缓存</div></div>
        <input id="cfg-memctx" type="checkbox" />
      </div>
      <div class="switch-row">
        <div><strong>持久会话复用与增量同步（KV 缓存命中）</strong><div class="muted small">同模型跨中段/终审/手动咨询复用顾问会话并仅发新增步骤，命中 80%–98% 缓存</div></div>
        <input id="cfg-session-cache" type="checkbox" />
      </div>
      <div class="switch-row">
        <div><strong>常驻流式顾问 Worker（免重复冷启动，更稳缓存命中）</strong><div class="muted small">按需拉起本地 Unix Socket 常驻进程复用 HTTP/2 长连接，提速约 2×，空闲自动退出</div></div>
        <input id="cfg-persistent-worker" type="checkbox" />
      </div>
    </div>

    <div class="card">
      <h2>订阅模型配置（容灾自动降级）</h2>
      <div class="field">
        <label for="cfg-final-primary">交付前终审首选模型</label>
        <select id="cfg-final-primary" class="select"></select>
      </div>
      <div class="field">
        <label for="cfg-final-backups">终审备用模型链（逗号分隔，配额受限时依次切换）</label>
        <input id="cfg-final-backups" class="input" placeholder="gemini-4-neon-xhigh, claude-opus-5-5-high" />
      </div>
      <div class="field">
        <label for="cfg-pro-primary">中段抽查首选模型</label>
        <select id="cfg-pro-primary" class="select"></select>
      </div>
      <div class="field">
        <label for="cfg-pro-backups">中段备用模型链（逗号分隔）</label>
        <input id="cfg-pro-backups" class="input" placeholder="gemini-4-carbon-medium, gemini-4-neon-medium" />
      </div>
      <div class="field">
        <label for="cfg-tool-primary">手动咨询首选模型</label>
        <select id="cfg-tool-primary" class="select"></select>
      </div>
      <div class="field">
        <label for="cfg-tool-backups">手动咨询备用模型链（逗号分隔）</label>
        <input id="cfg-tool-backups" class="input" placeholder="gemini-4-neon-xhigh, claude-opus-5-5-high" />
      </div>
    </div>

    <div class="card">
      <h2>节奏与超时参数</h2>
      <div class="grid-2">
        <div class="field">
          <label for="cfg-every">中段抽查步数间隔（1–1000）</label>
          <input id="cfg-every" class="input" type="number" min="1" max="1000" />
        </div>
        <div class="field">
          <label for="cfg-max-final">单回合最多终审拉回次数（1–3）</label>
          <input id="cfg-max-final" class="input" type="number" min="1" max="3" />
        </div>
        <div class="field">
          <label for="cfg-timeout">单次审查超时（秒，15–300）</label>
          <input id="cfg-timeout" class="input" type="number" min="15" max="300" />
        </div>
        <div class="field">
          <label for="cfg-cooldown">配额冷却时长（秒，30–86400）</label>
          <input id="cfg-cooldown" class="input" type="number" min="30" max="86400" />
        </div>
      </div>
      <div class="field">
        <label for="cfg-redact-path">脱敏规则文件路径</label>
        <input id="cfg-redact-path" class="input" />
      </div>
      <div class="row-between" style="margin-top:10px;">
        <div id="cooldowns-box" style="flex:1;"></div>
        <div class="row">
          <button id="btn-clear-cooldowns" type="button" class="btn" data-busy-lock>清除冷却</button>
          <button id="btn-save-config" type="button" class="btn btn-primary" data-busy-lock>保存设置（热生效）</button>
        </div>
      </div>
    </div>
  </section>

  <!-- TAB 3: REDACT -->
  <section class="tab-pane" data-pane="redact" hidden>
    <div class="card">
      <div class="row-between" style="margin-bottom:8px;">
        <div>
          <strong>外发敏感词脱敏规则</strong>
          <div class="muted small">文件：<code id="redact-file-label">-</code></div>
        </div>
        <span id="redact-status-badge" class="badge badge-muted">-</span>
      </div>
      <div class="grid-2">
        <div class="switch-row" style="border:none;">
          <span>启用脱敏</span>
          <input id="redact-enabled" type="checkbox" />
        </div>
        <div class="switch-row" style="border:none;">
          <span>默认忽略大小写</span>
          <input id="redact-ci" type="checkbox" />
        </div>
      </div>
      <div class="field">
        <label for="redact-default-rep">默认替换占位符</label>
        <input id="redact-default-rep" class="input" placeholder="[REDACTED]" />
      </div>
    </div>

    <div class="card">
      <h2>新增词条</h2>
      <div class="row" style="margin-bottom:8px;">
        <input id="new-rule-pattern" class="input" style="flex:2;" placeholder="输入敏感词或正则表达式" />
        <input id="new-rule-replace" class="input" style="flex:1;" placeholder="替换词（留空用默认）" />
        <label class="row small" style="white-space:nowrap;">
          <input id="new-rule-regex" type="checkbox" /> 正则
        </label>
        <button id="btn-add-rule" type="button" class="btn">添加</button>
      </div>
      <div id="redact-rules-list"></div>
      <div class="row" style="justify-content:flex-end;margin-top:10px;">
        <button id="btn-save-redact" type="button" class="btn btn-primary" data-busy-lock>保存脱敏规则（热生效）</button>
      </div>
    </div>
  </section>

  <script type="module">${bundledJs}</script>
</body>
</html>
`;

fs.writeFileSync(path.join(uiDir, 'panel.html'), html, 'utf8');
console.log(`Built ui/panel.html (${Buffer.byteLength(html, 'utf8')} bytes)`);
