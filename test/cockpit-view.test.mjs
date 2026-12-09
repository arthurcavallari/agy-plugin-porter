// The cockpit's view (ui.html + ui.js) in a DOM, on sidecar-kit's components, against a stubbed API:
// the kit fields render, a preview shows the report, and Install asks in a consent bar before posting.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { AGY_CLIENT_JS } from 'antigravity-sidecar-kit/shell';
import { attachAgyUI } from 'antigravity-sidecar-kit/ui';
import { parseHTML } from 'linkedom';

const COCKPIT = fileURLToPath(new URL('../plugin/sidecars/cockpit/', import.meta.url));
const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => { for (let i = 0; i < 5; i++) await tick(); };

const PREVIEW = {
  id: 'p1', slug: 'review', source: 'acme/plugins@v1', path: 'plugins/review', tier: 'TIER_3_AGENT_CONTROL', flagsDigest: 'abc123',
  report: {
    ecosystems: ['claude'], sourceCommit: 'f'.repeat(40),
    ported: ['skill:review', 'agent:reviewer'], unported: [{ item: 'hook:UserPromptSubmit', reason: 'no agy event' }],
    warnings: [], flags: [{ severity: 'medium', kind: 'high-entropy', file: 'skills/review/SKILL.md', line: 3 }],
    tierReasons: ['agents: reviewer'], validation: { ok: true, errors: [] },
  },
};

function loadView({ preview = PREVIEW, withShell = true } = {}) {
  const html = readFileSync(`${COCKPIT}ui.html`, 'utf8');
  const { window: win, document: doc } = parseHTML(html);
  if (withShell) {
    new Function('window', 'document', 'URL', 'URLSearchParams', 'Blob', 'setTimeout', 'clearTimeout', AGY_CLIENT_JS)(
      win, doc, win.URL ?? URL, win.URLSearchParams ?? URLSearchParams, win.Blob ?? Blob,
      win.setTimeout ? win.setTimeout.bind(win) : setTimeout,
      win.clearTimeout ? win.clearTimeout.bind(win) : clearTimeout,
    );
  } else {
    delete win.AgyShell;
  }
  attachAgyUI(win);
  const calls = [];
  const fetchStub = async (path, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ path, method: init.method || 'GET', body, token: init.headers?.['X-Sidecar-Token'] });
    const reply = path === '/api/previews' ? { busy: false, previews: calls.some((c) => c.path === '/api/preview') ? [preview] : [] }
      : path === '/api/preview' ? preview
        : path === '/api/install' ? { slug: preview.slug }
          : {};
    return { ok: true, status: 200, json: async () => reply };
  };
  const location = { search: '?token=t0k' };
  new Function('window', 'document', 'location', 'fetch', readFileSync(`${COCKPIT}ui.js`, 'utf8'))(win, doc, location, fetchStub);
  return { win, doc, calls, $: (id) => doc.getElementById(id) };
}

test('the form renders sidecar-kit fields, wired to their labels and help text', async () => {
  const { doc, $ } = loadView();
  await settle();
  for (const id of ['source', 'path', 'slug']) {
    const input = $(id);
    assert.ok(input.classList.contains('agy-input'), `${id} is an agy-input`);
    assert.equal(doc.querySelector(`label[for="${id}"]`).className, 'agy-field-label');
    assert.equal(input.getAttribute('aria-describedby'), `${id}-help`);
  }
  assert.equal($('source').hasAttribute('required'), true);
  assert.deepEqual(['source', 'path', 'slug'].map((id) => $(id).getAttribute('placeholder')),
    ['owner/repo@v1.0.0', 'plugins/code-review', "Defaults to the plugin's own name"]);
  assert.equal($('preview').className, 'agy-btn agy-btn-primary');
  assert.ok($('recent').querySelector('.agy-empty-state'), 'no previews yet shows an empty state');
});

test('a preview shows the report as kit badges and sections; Install asks first, then posts the consent', async () => {
  const { win, $, calls } = loadView();
  await settle();
  $('source').value = 'acme/plugins@v1';
  $('form').dispatchEvent(new win.Event('submit', { cancelable: true }));
  await settle();

  const report = $('report');
  assert.equal(report.hidden, false);
  assert.equal(report.querySelector('.agy-card-title').textContent, 'review');
  const badges = [...report.querySelectorAll('.cockpit-badges .agy-badge')].map((b) => [b.textContent, b.classList.contains('errored') || b.classList.contains('running')]);
  assert.deepEqual(badges.map(([t]) => t), ['claude', 'Tier 3', 'Validated']);
  assert.ok(report.querySelector('.agy-badge.errored').textContent.includes('Tier 3'), 'Tier 3 uses the same color as in Hangar');
  const sections = [...report.querySelectorAll('.agy-card-section-bar')].map((s) => s.textContent.trim());
  assert.deepEqual(sections, ['Ported2', 'Not ported1', 'Warnings0', 'Audit findings1', 'Why this tier1']);
  assert.ok(report.querySelector('.agy-badge.hibernated'), 'a medium finding is a warning badge');
  assert.equal($('preview').disabled, false, 'the Preview button is usable again');
  assert.equal(calls.find((c) => c.path === '/api/preview').token, 't0k');

  // Install opens the consent bar in the button's place; Cancel closes it without posting and brings the button back
  $('install').dispatchEvent(new win.Event('click'));
  assert.equal($('consent').classList.contains('hidden'), false);
  assert.equal($('install-row').hidden, true, 'only one install button shows at a time');
  assert.equal($('ok').textContent, 'Confirm install');
  assert.match($('consent-text').textContent, /Install review as Tier 3 \(agent control\), with 1 item not ported and 1 audit finding\?/);
  $('cancel').dispatchEvent(new win.Event('click'));
  assert.equal($('consent').classList.contains('hidden'), true);
  assert.equal($('install-row').hidden, false);
  assert.equal(calls.some((c) => c.path === '/api/install'), false);

  // Confirming closes the bar and shows the button again, busy, while the install runs
  $('install').dispatchEvent(new win.Event('click'));
  $('ok').dispatchEvent(new win.Event('click'));
  assert.equal($('consent').classList.contains('hidden'), true);
  assert.equal($('install-row').hidden, false);
  assert.equal($('install').textContent, 'Installing…');
  assert.equal($('install').disabled, true);
  await settle();
  const post = calls.find((c) => c.path === '/api/install');
  assert.deepEqual(post.body, { previewId: 'p1', acceptedTier: 'TIER_3_AGENT_CONTROL', acceptedFlags: 'abc123' });
  assert.ok($('status').classList.contains('is-success'));
  assert.match($('status').textContent, /Installed review/);
  assert.equal(report.hidden, true);
  assert.equal($('install').disabled, false, 'the Install button is reset after a successful install');
  assert.equal($('install').textContent, 'Install…');
  assert.ok($('recent').querySelector('.cockpit-row'), 'the preview is listed under Recent previews');
});

test('the pane fills its width, as Hangar and Context Monitor do, and uses 2.31+ body type + 2.30+ 12px/8px inset geometry (PRT-10)', () => {
  // A max-width left an empty band on the right of a wide editor tab (seen live)
  const css = readFileSync(`${COCKPIT}ui.css`, 'utf8');
  const cockpitRule = css.match(/\.cockpit\s*\{([^}]*)\}/)[1];
  assert.doesNotMatch(cockpitRule, /max-width/);
  assert.match(cockpitRule, /padding:\s*12px/);
  assert.match(cockpitRule, /gap:\s*8px/);
  assert.match(css, /body\s*\{[\s\S]*?font-size:\s*var\(--text-base,\s*0\.875rem\)/);
  assert.match(css, /\.cockpit-head h1\s*\{[\s\S]*?font-size:\s*var\(--text-lg,\s*1rem\)/);
});

test("hidden cards stay hidden: ui.css overrides the kit cards' display:flex for [hidden]", () => {
  // linkedom applies no CSS, so check the rule itself; without it a hidden report drew as an empty bar (seen live)
  assert.match(readFileSync(`${COCKPIT}ui.css`, 'utf8'), /\[hidden\]\s*\{\s*display:\s*none\s*!important;?\s*\}/);
  assert.match(readFileSync(`${COCKPIT}ui.html`, 'utf8'), /<section id="report" class="agy-card[^"]*"[^>]*hidden>/);
});

test('a GitHub folder link in Source splits into owner/repo@ref and Path', async () => {
  const { win, $, calls } = loadView();
  await settle();
  const sha = '0412be76f50ab4f4f8abff3753efa9269fbbca5b';
  $('source').value = `https://github.com/anthropics/claude-plugins-official/tree/${sha}/plugins/plugin-dev`;
  $('source').dispatchEvent(new win.Event('change'));
  assert.equal($('source').value, `anthropics/claude-plugins-official@${sha}`);
  assert.equal($('path').value, 'plugins/plugin-dev');

  // A repo link without a ref or folder, pasted
  $('path').value = '';
  $('source').value = 'https://github.com/acme/plugins';
  $('source').dispatchEvent(new win.Event('paste'));
  await settle();
  assert.equal($('source').value, 'acme/plugins');
  assert.equal($('path').value, '');

  // Submitting splits it too, and posts the split values
  $('source').value = 'https://github.com/acme/plugins/tree/v1/plugins/review/';
  $('form').dispatchEvent(new win.Event('submit', { cancelable: true }));
  await settle();
  assert.deepEqual(calls.find((c) => c.path === '/api/preview').body, { source: 'acme/plugins@v1', path: 'plugins/review', slug: '' });
});

test('a folder link is left alone when Path names a different folder, and other text is never touched', async () => {
  const { win, $ } = loadView();
  await settle();
  const link = 'https://github.com/acme/plugins/tree/v1/plugins/review';
  $('source').value = link;
  $('path').value = 'plugins/other';
  $('source').dispatchEvent(new win.Event('change'));
  assert.equal($('source').value, link, 'the porter reports the clash');
  assert.equal($('path').value, 'plugins/other');

  $('path').value = '';
  for (const text of ['acme/plugins@v1', './my-plugin', 'https://gitlab.com/acme/plugins', 'https://github.com/acme/plugins/blob/v1/README.md']) {
    $('source').value = text;
    $('source').dispatchEvent(new win.Event('change'));
    assert.equal($('source').value, text);
    assert.equal($('path').value, '');
  }
});

test('an unvalidated port cannot be installed', async () => {
  const preview = { ...PREVIEW, report: { ...PREVIEW.report, validation: null } };
  const { win, $ } = loadView({ preview });
  await settle();
  $('form').dispatchEvent(new win.Event('submit', { cancelable: true }));
  await settle();
  assert.equal($('install').disabled, true);
  assert.match($('report').querySelector('.cockpit-badges').textContent, /Not validated/);
});

test('Export report button invokes AgyShell.downloadFile synchronously in the click turn with full Markdown report', async () => {
  const html = readFileSync(`${COCKPIT}ui.html`, 'utf8');
  assert.match(html, /<script[^>]+src="\/shell\.js"[^>]*><\/script>/);

  const preview = {
    ...PREVIEW,
    report: { ...PREVIEW.report, warnings: ['source: no @ref given, so the port used the default branch'] },
  };
  const { win, $ } = loadView({ preview });
  await settle();

  const downloadCalls = [];
  const origDownload = win.AgyShell.downloadFile.bind(win.AgyShell);
  win.AgyShell.downloadFile = (opts) => {
    downloadCalls.push(opts);
    return origDownload(opts);
  };

  $('form').dispatchEvent(new win.Event('submit', { cancelable: true }));
  await settle();

  const exportBtn = $('export-report');
  assert.ok(exportBtn, '#export-report rendered inside #install-row');
  assert.equal(exportBtn.parentElement.id, 'install-row');
  assert.equal(exportBtn.className, 'agy-btn agy-btn-secondary');
  assert.equal(exportBtn.textContent, 'Export report');

  // Popup-escape rule: downloadFile MUST be called synchronously inside the click turn (zero preceding await)
  exportBtn.dispatchEvent(new win.Event('click'));
  assert.equal(downloadCalls.length, 1, 'downloadFile called synchronously in click event handler');

  const opts = downloadCalls[0];
  assert.equal(opts.filename, 'review-port-report.md');
  assert.equal(opts.mimeType, 'text/markdown;charset=utf-8');
  assert.equal(opts.title, 'review port report');
  assert.equal(typeof opts.produce, 'function');

  const md = opts.produce();
  assert.match(md, /review/);
  assert.match(md, /TIER_3_AGENT_CONTROL/);
  assert.match(md, /skill:review/);
  assert.match(md, /agent:reviewer/);
  assert.match(md, /hook:UserPromptSubmit/);
  assert.match(md, /no agy event/);
  assert.match(md, /source: no @ref given/);
  assert.match(md, /high-entropy/);
  assert.match(md, /skills\/review\/SKILL\.md:3/);
  assert.match(md, /agents: reviewer/);

  // Surfaces { ok: false, mode: 'failed' } as 'Export failed' even when res.error is undefined
  win.AgyShell.downloadFile = async () => ({ ok: false, mode: 'failed' });
  exportBtn.dispatchEvent(new win.Event('click'));
  await settle();
  assert.ok($('status').classList.contains('is-error'), 'error banner shown when downloadFile returns ok: false without error');
  assert.equal($('status').textContent, 'Export failed');
});

test('Export report falls back safely to AgyUI.openDownloadModal when AgyShell is absent in standalone harness', async () => {
  const preview = { ...PREVIEW, report: { ...PREVIEW.report, validation: null } };
  const { win, doc, $ } = loadView({ preview, withShell: false });
  await settle();
  $('form').dispatchEvent(new win.Event('submit', { cancelable: true }));
  await settle();

  const exportBtn = $('export-report');
  assert.ok(exportBtn);
  assert.equal(exportBtn.disabled, false, 'export remains enabled even when validation is null');
  exportBtn.dispatchEvent(new win.Event('click'));
  await settle();

  const modal = doc.querySelector('.agy-download-modal');
  assert.ok(modal, 'fallback opened AgyUI download modal');
  assert.match(modal.textContent, /review-port-report\.md/);
});

test('2.38.0 SafeContentFrame blob: cockpit view resolves token from __ANTIGRAVITY_SIDECAR_CONFIG__ when location.search is empty', async () => {
  const html = readFileSync(`${COCKPIT}ui.html`, 'utf8');
  const { window: win, document: doc } = parseHTML(html);
  win.__ANTIGRAVITY_SIDECAR_CONFIG__ = { token: 'safe-frame-cockpit-tok', conversationId: 'conv-1', remoteHost: true };
  attachAgyUI(win);
  const seenTokens = [];
  const fetchStub = async (_path, init = {}) => {
    seenTokens.push(init.headers?.['X-Sidecar-Token']);
    return { ok: true, status: 200, json: async () => ({ busy: false, previews: [] }) };
  };
  new Function('window', 'document', 'location', 'fetch', readFileSync(`${COCKPIT}ui.js`, 'utf8'))(
    win,
    doc,
    { search: '' },
    fetchStub,
  );
  await settle();
  assert.deepEqual(seenTokens, ['safe-frame-cockpit-tok']);
});
