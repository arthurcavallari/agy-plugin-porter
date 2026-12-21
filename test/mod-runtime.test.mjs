// The compiled claude-mod fixture's sidecar, hook forwarder and MCP server as
// separate processes, the way agy runs them (plan §6).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';

import { AGY_TOOLS, TOOLS } from '../lib/tool-map.mjs';
import { removeServerInfoIfOurs, writeServerInfo } from '../scripts/mod-runtime/lifecycle.mjs';
import { claudeToolName, overwriteOf, toClaudeCall } from '../scripts/mod-runtime/tool-calls.mjs';
import { compileSource, find, fixture, hasEsbuild, openView, runHook, startSidecar, tempDir, textOf, wait } from './mod-helpers.mjs';

const tsx = { skip: !hasEsbuild && 'esbuild not installed' };
// Recorded from a live agy PreToolUse (docs/agy-baseline.md), with the fixture's marker.
const livePre = (command, stepIdx = 3) => ({
  conversationId: 'c8a47aab-72dd-4111-8c63-c759cba565b4', stepIdx, modelName: 'gemini-4-argon-medium', workspacePaths: ['C:/scratch/ws'],
  toolCall: { args: { CommandLine: command, WaitMsBeforeAsync: 5000, toolSummary: `Run ${command}` }, name: 'run_command' },
});

test('fixture sidecar: draws the pane, denies porter-fixture-deny through hook.mjs, counts it', tsx, async () => {
  const { pluginDir } = compileSource(fixture('claude-mod'));
  const s = await startSidecar(pluginDir);
  try {
    const conv = livePre('x').conversationId;
    const v = await openView(s, conv);
    const pane = () => v.latest('state')?.panes[0]?.tree;
    assert.ok(find(pane(), (n) => textOf(n) === 'PORTER_FIXTURE_MOD_MARKER'), JSON.stringify(v.latest('state')));
    assert.match(textOf(pane()), /Denied calls: 0/);

    const allowed = await runHook(s, 'PreToolUse', livePre('npm test', 2));
    assert.deepEqual([allowed.code, allowed.stdout], [0, '']);
    assert.deepEqual((await runHook(s, 'PostToolUse', { ...livePre('npm test', 2), error: '' })).stdout, '{}');

    const denied = await runHook(s, 'PreToolUse', livePre('echo porter-fixture-deny'));
    assert.equal(denied.code, 0);
    assert.deepEqual(JSON.parse(denied.stdout), { decision: 'deny', reason: 'fixture-claude-mod: blocked by fixture policy' });
    await wait(100);
    assert.match(textOf(pane()), /Denied calls: 1/);
    assert.equal(v.latest('status')?.text, 'porter fixture: denied 1');
    v.close();
  } finally {
    s.close();
  }
});

test('placement: only visible views count; the API needs the token, the view files do not', tsx, async () => {
  const { pluginDir } = compileSource(fixture('claude-mod'));
  const s = await startSidecar(pluginDir);
  try {
    const hidden = await openView(s, 'c2', { visible: false });
    const views = async () => (await s.call('/api/debug')).instances.find((i) => i.conv === 'c2');
    assert.deepEqual([(await views()).views, (await views()).visibleViews], [1, 0]);
    await s.call('/api/visibility', { conv: 'c2', view: hidden.view, visible: true });
    assert.equal((await views()).visibleViews, 1);
    await s.call('/api/visibility', { conv: 'c2', view: hidden.view, visible: false });
    assert.equal((await views()).visibleViews, 0);
    hidden.close();
    const base = `http://127.0.0.1:${s.info.port}`;
    assert.equal((await fetch(`${base}/api/debug`)).status, 401);
    assert.equal((await fetch(`${base}/api/debug`, { headers: { 'X-Sidecar-Token': 'f'.repeat(48) } })).status, 401);
    for (const f of ['ui.html', 'ui.js', 'ui-draw.js']) assert.equal((await fetch(`${base}/${f}`)).status, 200, f);
  } finally {
    s.close();
  }
});

test('hook.mjs fails open when the sidecar is gone or server_info.json is stale', tsx, async () => {
  const { pluginDir } = compileSource(fixture('claude-mod'));
  const s = await startSidecar(pluginDir);
  s.close();
  await wait(200);
  const stale = await runHook(s, 'PreToolUse', livePre('echo porter-fixture-deny'));
  assert.deepEqual([stale.code, stale.stdout], [0, '']);
  assert.match(stale.stderr, /not blocking/);
  assert.equal((await runHook(s, 'Stop', {})).stdout, '{}');
  const none = await runHook({ ...s, env: { ...s.env, ANTIGRAVITY_EXECUTABLE_DATA_DIR: tempDir() } }, 'PreToolUse', livePre('x'));
  assert.deepEqual([none.code, none.stdout], [0, '']);
  assert.match(none.stderr, /no server_info\.json/);
});

test('mcp-entry: with the sidecar down, lists the scanned tools and fails calls clearly', async () => {
  const src = tempDir('porter-mcp-src-');
  cpSync(fixture('claude-mod-transcript'), src, { recursive: true });
  writeFileSync(join(src, 'hooks/register.js'), "export function register(on) {\n  on('session.start', async ($, e, next) => { await $.tool.register({ name: 'add', description: 'Add a note.' }); await $.command.register({ name: 'notes' }); return next(e) })\n  on('ui.render', { component: 'Pane' }, async () => null)\n}\n");
  const { pluginDir } = compileSource(src);
  const child = spawn(process.execPath, [join(pluginDir, 'sidecars/pane/mcp-entry.mjs')], { env: { ...process.env, ANTIGRAVITY_EXECUTABLE_DATA_DIR: tempDir() } });
  const replies = [];
  let buf = '';
  child.stdout.on('data', (d) => { buf += d; for (let i; (i = buf.indexOf('\n')) >= 0;) { replies.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
  const ask = async (id, method, params) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    for (let i = 0; i < 200 && !replies.some((r) => r.id === id); i++) await wait(50);
    return replies.find((r) => r.id === id);
  };
  try {
    assert.equal((await ask(1, 'initialize', { protocolVersion: '2025-06-18' })).result.serverInfo.name, 'fixture-claude-mod-transcript');
    assert.deepEqual((await ask(2, 'tools/list', {})).result.tools.map((t) => t.name), ['add', 'slash_notes']);
    const call = (await ask(3, 'tools/call', { name: 'add', arguments: {} })).result;
    assert.equal(call.isError, true);
    assert.match(call.content[0].text, /isn't running, so add can't run/);
  } finally {
    child.kill();
  }
});

test('server_info.json is removed only while it still holds our pid', () => {
  const dir = tempDir();
  writeServerInfo(dir, { host: '127.0.0.1', port: 1, token: 'a' });
  assert.equal(removeServerInfoIfOurs(dir, process.pid + 1), false);
  assert.ok(existsSync(join(dir, 'server_info.json')));
  assert.equal(JSON.parse(readFileSync(join(dir, 'server_info.json'), 'utf8')).pid, process.pid);
  assert.equal(removeServerInfoIfOurs(dir), true);
  assert.equal(existsSync(join(dir, 'server_info.json')), false);
});

test("the runtime's tool names agree with lib/tool-map.mjs", () => {
  for (const agy of AGY_TOOLS) {
    const claude = claudeToolName(agy);
    assert.ok(TOOLS.claude[claude]?.includes(agy), `${agy} -> ${claude}`);
  }
});

test('PORTER-06: toClaudeCall and overwriteOf unwrap and re-wrap call_mcp_tool and eager mcp_<server>_<tool>', () => {
  const { e, args } = toClaudeCall({
    name: 'call_mcp_tool',
    args: {
      ServerName: 'github',
      ToolName: 'create_issue',
      Arguments: { title: 'bug' },
    },
  });
  assert.deepEqual(e, {
    tool: 'mcp__github__create_issue',
    title: 'bug',
  });

  const over = overwriteOf(args, e, { ...e, title: 'fixed' });
  assert.deepEqual(over, {
    ServerName: 'github',
    ToolName: 'create_issue',
    Arguments: { title: 'fixed' },
  });

  const eager = toClaudeCall({ name: 'mcp_github_create_issue', args: { title: 'bug' } });
  assert.deepEqual(eager.e, {
    tool: 'mcp__github__create_issue',
    title: 'bug',
  });
  const eagerOver = overwriteOf(eager.args, eager.e, { ...eager.e, title: 'fixed' });
  assert.deepEqual(eagerOver, { title: 'fixed' });

  // PRT-05: plugin-bundled <slug>_<server> stripping while keeping ServerName intact for overwrite
  const namespaced = toClaudeCall({
    name: 'call_mcp_tool',
    args: { ServerName: 'my-plugin_db', ToolName: 'query', Arguments: { sql: 'SELECT 1' } },
  }, 'my-plugin');
  assert.equal(namespaced.e.tool, 'mcp__db__query');
  assert.deepEqual(overwriteOf(namespaced.args, namespaced.e, { ...namespaced.e, sql: 'SELECT 2' }), {
    ServerName: 'my-plugin_db',
    ToolName: 'query',
    Arguments: { sql: 'SELECT 2' },
  });
  assert.equal(toClaudeCall({ name: 'mcp_my-plugin_db_query', args: {} }, 'my-plugin').e.tool, 'mcp__db__query');
});


// ui.js in a fake page: it reports the view hidden while Hangar says it hides the frame.
test('ui.js reports the view hidden while Hangar says its frame is hidden', async () => {
  const posts = [];
  const listeners = {};
  let observe;
  let events;
  const el = () => ({ replaceChildren() {}, appendChild() {}, querySelector() {}, set textContent(_) {} });
  const parent = {};
  const window = {
    parent,
    PorterDraw: { draw() {} },
    addEventListener: (type, fn) => { listeners[type] = fn; },
  };
  Object.assign(window, {
    window,
    URLSearchParams,
    URL,
    setTimeout,
    location: { search: '?token=t&conversationId=c1', ancestorOrigins: ['http://127.0.0.1:9'] },
    document: { visibilityState: 'visible', documentElement: { dataset: {} }, getElementById: el, addEventListener() {} },
    fetch: async (path, { body }) => { posts.push({ path, ...JSON.parse(body) }); return { json: async () => ({}) }; },
    IntersectionObserver: class { constructor(cb) { observe = cb; } observe() {} },
    EventSource: class { constructor() { events = this; } },
  });
  vm.runInNewContext(readFileSync(new URL('../scripts/mod-runtime/ui.js', import.meta.url), 'utf8'), window);
  const seen = () => posts.filter((p) => p.path === '/api/visibility').map((p) => p.visible);
  const fromParent = (visible, source = parent) => listeners.message({ source, origin: 'http://127.0.0.1:9', data: { type: 'sidecar-visibility', payload: { visible } } });

  events.onmessage({ data: JSON.stringify({ type: 'hello', mod: 'm', view: 'v1' }) });
  observe([{ isIntersecting: true }]);
  assert.deepEqual(seen(), [false, true]);
  fromParent(false);
  assert.deepEqual(seen(), [false, true, false]);
  observe([{ isIntersecting: true }]);
  fromParent(true, {});
  assert.deepEqual(seen(), [false, true, false], 'still hidden: only the parent frame is heard');
  fromParent(true);
  assert.deepEqual(seen(), [false, true, false, true]);
});

test('PRT-10: ui.js applies host theme-change cssVariables and computes --app-font-scale from fontSize', () => {
  const listeners = {};
  const styleProps = new Map();
  const attrs = new Map();
  const el = () => ({ replaceChildren() {}, appendChild() {}, querySelector() {}, set textContent(_) {} });
  const parent = {};
  const window = {
    parent,
    PorterDraw: { draw() {} },
    addEventListener: (type, fn) => { listeners[type] = fn; },
  };
  Object.assign(window, {
    window,
    URLSearchParams,
    URL,
    setTimeout,
    location: { search: '?token=t&conversationId=_new', ancestorOrigins: ['http://127.0.0.1:9'] },
    document: {
      visibilityState: 'visible',
      documentElement: {
        dataset: {},
        setAttribute: (k, v) => attrs.set(k, v),
        style: { setProperty: (k, v) => styleProps.set(k, v) },
      },
      createElement: () => el(),
      getElementById: el,
      addEventListener() {},
    },
    fetch: async () => ({ json: async () => ({}) }),
    IntersectionObserver: class { observe() {} },
    EventSource: class {},
  });
  vm.runInNewContext(readFileSync(new URL('../scripts/mod-runtime/ui.js', import.meta.url), 'utf8'), window);
  listeners.message({
    source: parent,
    origin: 'http://127.0.0.1:9',
    data: {
      type: 'theme-change',
      payload: {
        themeType: 'dark',
        fontSize: 16,
        cssVariables: { '--background': '#070708', '--primary': '#2F71E3' },
      },
    },
  });
  assert.equal(window.document.documentElement.dataset.theme, 'dark');
  assert.equal(attrs.get('data-newux-theme'), 'dark');
  assert.equal(styleProps.get('--background'), '#070708');
  assert.equal(styleProps.get('--primary'), '#2F71E3');
  assert.equal(styleProps.get('--app-font-scale'), '1.1429');
});

test('2.38.0 SafeContentFrame + ANTIGRAVITY_SIDECAR_APP_DATA_DIR: mod-runtime ui.js and locate.mjs resolve 2.38.0 config/data roots', async () => {
  const seenEventsUrls = [];
  const seenPosts = [];
  const el = () => ({ replaceChildren() {}, appendChild() {}, querySelector() {}, set textContent(_) {} });
  const window = {
    parent: {},
    __ANTIGRAVITY_SIDECAR_CONFIG__: { token: 'safe-mod-tok', conversationId: 'conv-safe-238', remoteHost: true },
    PorterDraw: { draw() {} },
    addEventListener() {},
  };
  Object.assign(window, {
    window,
    URLSearchParams,
    URL,
    setTimeout,
    location: { search: '', ancestorOrigins: ['null'] },
    document: { visibilityState: 'visible', documentElement: { dataset: {} }, createElement: el, getElementById: el, addEventListener() {} },
    fetch: async (path, init) => {
      seenPosts.push({ path, token: init?.headers?.['X-Sidecar-Token'], body: JSON.parse(init?.body ?? '{}') });
      return { json: async () => ({}) };
    },
    IntersectionObserver: class { observe() {} },
    EventSource: class { constructor(url) { seenEventsUrls.push(url); } },
  });
  vm.runInNewContext(readFileSync(new URL('../scripts/mod-runtime/ui.js', import.meta.url), 'utf8'), window);
  await wait(20);
  assert.equal(seenEventsUrls.length, 1);
  assert.match(seenEventsUrls[0], /^\/api\/events\?token=safe-mod-tok&conv=conv-safe-238&clientId=v-/);
  assert.equal(seenPosts[0]?.token, 'safe-mod-tok');
  assert.equal(seenPosts[0]?.body?.conv, 'conv-safe-238');

  // 2.38.0 SafeContentFrame PatchedES (readyState === 2): falls back to POST /api/poll and registers view visibility
  const pollPosts = [];
  const pollTimers = [];
  const pollWin = {
    __ANTIGRAVITY_SIDECAR_CONFIG__: { token: 'safe-mod-tok', conversationId: 'conv-safe-238', remoteHost: true },
    __ANTIGRAVITY_SIDECAR_SEARCH__: '?token=safe-mod-tok&conversationId=conv-safe-238',
    PorterDraw: { draw: () => el() },
    addEventListener() {},
    sidecar: { getWorkspaceUris: async () => [] },
  };
  Object.assign(pollWin, {
    window: pollWin,
    URLSearchParams,
    URL,
    setTimeout: (fn) => { pollTimers.push(fn); return pollTimers.length; },
    clearTimeout: () => {},
    location: { search: '', ancestorOrigins: ['null'] },
    document: { visibilityState: 'visible', documentElement: { dataset: {} }, createElement: el, getElementById: el, addEventListener() {} },
    fetch: async (path, init) => {
      const body = JSON.parse(init?.body ?? '{}');
      pollPosts.push({ path, body });
      if (path === '/api/poll') {
        return { json: async () => ({ view: '7', messages: [{ type: 'hello', mod: 'Board', conv: 'conv-safe-238', view: '7' }] }) };
      }
      return { json: async () => ({ ok: true }) };
    },
    IntersectionObserver: class { constructor(cb) { cb([{ isIntersecting: true }]); } observe() {} },
    EventSource: function PatchedES() { return { readyState: 2, close() {} }; },
  });
  vm.runInNewContext(readFileSync(new URL('../scripts/mod-runtime/ui.js', import.meta.url), 'utf8'), pollWin);
  await wait(20);
  assert.ok(pollPosts.some((p) => p.path === '/api/poll'), 'must fall back to POST /api/poll when EventSource.readyState === 2');
  assert.ok(pollPosts.some((p) => p.path === '/api/visibility' && p.body.view === '7' && p.body.visible === true));

  // Synchronously throwing EventSource constructor also falls back cleanly to polling mode
  const throwPosts = [];
  const throwTimers = [];
  const throwWin = {
    __ANTIGRAVITY_SIDECAR_CONFIG__: { token: 'safe-mod-tok', conversationId: 'conv-safe-238', remoteHost: true },
    __ANTIGRAVITY_SIDECAR_SEARCH__: '?token=safe-mod-tok&conversationId=conv-safe-238',
    PorterDraw: { draw: () => el() },
    addEventListener() {},
    sidecar: { getWorkspaceUris: async () => [] },
  };
  Object.assign(throwWin, {
    window: throwWin,
    URLSearchParams,
    URL,
    setTimeout: (fn, ms) => { throwTimers.push({ fn, ms }); return throwTimers.length; },
    clearTimeout: () => {},
    location: { search: '', ancestorOrigins: ['null'] },
    document: { visibilityState: 'visible', documentElement: { dataset: {} }, createElement: el, getElementById: el, addEventListener() {} },
    fetch: async (path, init) => {
      const body = JSON.parse(init?.body ?? '{}');
      throwPosts.push({ path, body });
      if (path === '/api/poll') {
        return { json: async () => ({ view: '9', messages: [{ type: 'hello', mod: 'Board', conv: 'conv-safe-238', view: '9' }] }) };
      }
      return { json: async () => ({ ok: true }) };
    },
    IntersectionObserver: class { constructor(cb) { cb([{ isIntersecting: true }]); } observe() {} },
    EventSource: function ThrowingES() { throw new Error('EventSource blocked inside SafeContentFrame'); },
  });
  vm.runInNewContext(readFileSync(new URL('../scripts/mod-runtime/ui.js', import.meta.url), 'utf8'), throwWin);
  await wait(20);
  if (!throwPosts.some((p) => p.path === '/api/poll') && throwTimers.length > 0) {
    await throwTimers[0].fn();
  }
  assert.ok(throwPosts.some((p) => p.path === '/api/poll'), 'must fall back to POST /api/poll when new EventSource throws');
  assert.ok(throwPosts.some((p) => p.path === '/api/visibility' && p.body.view === '9' && p.body.visible === true));

  const { pluginDir } = compileSource(fixture('claude-mod'));
  const locateMod = await import(new URL(`file://${join(pluginDir, 'sidecars/pane/locate.mjs').replace(/\\/g, '/')}`));
  const appRoot = tempDir('porter-238-appdata-');
  const expectedDataDir = join(appRoot, 'sidecar_data', 'fixture-claude-mod', 'pane', 'data');
  const savedExec = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const savedSidecarApp = process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR;
  try {
    delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR = './relative-attack';
    assert.notEqual(locateMod.findDataDir(), join('./relative-attack', 'sidecar_data', 'fixture-claude-mod', 'pane', 'data'));
    process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR = appRoot;
    assert.equal(locateMod.findDataDir(), null, 'must not bleed across profiles when ANTIGRAVITY_SIDECAR_APP_DATA_DIR has no data dir yet');
    mkdirSync(expectedDataDir, { recursive: true });
    assert.equal(locateMod.findDataDir(), expectedDataDir);
    assert.equal(locateMod.strictPlatformAbs(`${appRoot}\0evil`), '');
    assert.equal(locateMod.strictPlatformAbs(`${appRoot};evil`), '');
    assert.equal(locateMod.strictPlatformAbs(`${appRoot},evil`), '');
  } finally {
    if (savedExec === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = savedExec;
    if (savedSidecarApp === undefined) delete process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR = savedSidecarApp;
  }
});

test('VF-18: locate.mjs strictPlatformAbs and findDataDir fail closed on .. / Win32 device paths and resolve ANTIGRAVITY_APP_DATA_DIR + PLUGIN_DATA', async () => {
  const { pluginDir } = compileSource(fixture('claude-mod'));
  const locateMod = await import(new URL(`file://${join(pluginDir, 'sidecars/pane/locate.mjs').replace(/\\/g, '/')}`));
  const fakeHome = tempDir('porter-vf18-home-');
  const homeSidecarData = join(fakeHome, '.gemini', 'antigravity', 'sidecar_data', 'fixture-claude-mod', 'pane', 'data');
  mkdirSync(homeSidecarData, { recursive: true });

  const appRoot = tempDir('porter-vf18-app-');
  const appSidecarData = join(appRoot, 'sidecar_data', 'fixture-claude-mod', 'pane', 'data');
  mkdirSync(appSidecarData, { recursive: true });

  const pdataRoot = tempDir('porter-vf18-pdata-');
  const pdataDir = join(pdataRoot, 'plugin_data', 'fixture-claude-mod');
  const pdataSidecarData = join(pdataRoot, 'sidecar_data', 'fixture-claude-mod', 'pane', 'data');
  mkdirSync(pdataDir, { recursive: true });
  mkdirSync(pdataSidecarData, { recursive: true });

  const saved = Object.fromEntries(
    ['HOME', 'USERPROFILE', 'ANTIGRAVITY_EXECUTABLE_DATA_DIR', 'ANTIGRAVITY_SIDECAR_APP_DATA_DIR', 'ANTIGRAVITY_APP_DATA_DIR', 'PLUGIN_DATA']
      .map((k) => [k, process.env[k]]),
  );
  try {
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    delete process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR;
    delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    delete process.env.PLUGIN_DATA;

    assert.equal(locateMod.strictPlatformAbs(`${appRoot}/../escape`), '');
    if (process.platform === 'win32') {
      assert.equal(locateMod.strictPlatformAbs('\\\\.\\pipe\\evil'), '');
      assert.equal(locateMod.strictPlatformAbs('\\\\?\\C:\\evil'), '');
    }
    assert.equal(locateMod.strictPlatformAbs(appRoot), resolve(appRoot));

    // Invalid env vars must fail closed to null (never falling back to fakeHome/.gemini!)
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = './bad-exec';
    assert.equal(locateMod.findDataDir(), null);
    delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;

    process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR = './bad-sidecar-app';
    assert.equal(locateMod.findDataDir(), null);
    delete process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR;

    process.env.ANTIGRAVITY_APP_DATA_DIR = './bad-app';
    assert.equal(locateMod.findDataDir(), null);
    process.env.ANTIGRAVITY_APP_DATA_DIR = appRoot;
    assert.equal(locateMod.findDataDir(), resolve(appSidecarData));
    delete process.env.ANTIGRAVITY_APP_DATA_DIR;

    process.env.PLUGIN_DATA = './bad-pdata';
    assert.equal(locateMod.findDataDir(), null);
    process.env.PLUGIN_DATA = pdataDir;
    assert.equal(locateMod.findDataDir(), resolve(pdataSidecarData));

    // mod-runtime server.mjs also fails closed on invalid ANTIGRAVITY_SIDECAR_APP_DATA_DIR
    const isolatedHome = tempDir('porter-vf18-srv-home-');
    const badSrv = spawnSync(process.execPath, [join(pluginDir, 'sidecars/pane/server.mjs')], {
      env: {
        ...process.env,
        HOME: isolatedHome,
        USERPROFILE: isolatedHome,
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: '',
        ANTIGRAVITY_SIDECAR_APP_DATA_DIR: './bad-rel',
      },
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.notEqual(badSrv.status, 0);
    assert.equal(existsSync(join(isolatedHome, '.gemini')), false);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('VF-07 & VF-44: mod-runtime server enforces Origin/Sec-Fetch-Site CSRF, POST header token + Content-Type, and multi-byte Buffer.concat + 400/413 limits', tsx, async () => {
  const { pluginDir } = compileSource(fixture('claude-mod'));
  const s = await startSidecar(pluginDir);
  try {
    const base = `http://127.0.0.1:${s.info.port}`;
    for (const badHeaders of [
      { Origin: 'https://attacker.example', 'X-Sidecar-Token': s.info.token },
      { Origin: 'null', 'X-Sidecar-Token': s.info.token },
      { 'Sec-Fetch-Site': 'cross-site', 'X-Sidecar-Token': s.info.token },
    ]) {
      const res = await fetch(`${base}/api/debug`, { headers: badHeaders });
      assert.equal(res.status, 403, JSON.stringify(badHeaders));
    }

    // POST rejects ?token= query param without X-Sidecar-Token header
    const queryPost = await fetch(`${base}/api/poll?token=${encodeURIComponent(s.info.token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conv: 'c-csrf' }),
    });
    assert.equal(queryPost.status, 401);

    // POST requires application/json Content-Type
    const wrongCt = await fetch(`${base}/api/poll`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', 'X-Sidecar-Token': s.info.token },
      body: JSON.stringify({ conv: 'c-csrf' }),
    });
    assert.equal(wrongCt.status, 415);

    // Invalid JSON -> 400; >4_000_000 bytes -> 413
    const badJson = await fetch(`${base}/api/view`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': s.info.token },
      body: '{"conv":',
    });
    assert.equal(badJson.status, 400);

    const oversize = await fetch(`${base}/api/view`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': s.info.token },
      body: JSON.stringify({ conv: 'c-big', cwd: 'x'.repeat(4_050_000) }),
    });
    assert.equal(oversize.status, 413);

    // Multi-byte UTF-8 split mid-sequence across TCP chunks
    const cwdValue = join(tempDir('porter-utf8-'), '🚀-project');
    const buf = Buffer.from(JSON.stringify({ conv: 'c-utf8', cwd: cwdValue }), 'utf8');
    const splitAt = buf.indexOf(Buffer.from('🚀', 'utf8')) + 2;
    const splitStatus = await new Promise((resolveReq, rejectReq) => {
      const req = httpRequest(
        {
          hostname: '127.0.0.1',
          port: s.info.port,
          path: '/api/view',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Sidecar-Token': s.info.token,
            'Content-Length': buf.length,
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolveReq(res.statusCode));
        },
      );
      req.on('error', rejectReq);
      req.write(buf.subarray(0, splitAt));
      setTimeout(() => req.end(buf.subarray(splitAt)), 15);
    });
    assert.equal(splitStatus, 200);
    const dbg = await s.call('/api/debug');
    assert.equal(dbg.instances.find((i) => i.conv === 'c-utf8')?.cwd, resolve(cwdValue));
  } finally {
    s.close();
  }
});

test('VF-20 & VF-31: mod-runtime ui.js relays keydown eventType + repeat, throws on HTTP >=400, sends X-Sidecar-Background-Poll, pauses hidden 0x0 frames, and queues pollNudge while busy', async () => {
  const relayedMessages = [];
  const docListeners = {};
  const winListeners = {};
  let ioCallback;
  const scheduled = [];
  let nextTimerId = 1;
  const cleared = new Set();
  const el = () => ({ replaceChildren() {}, appendChild() {}, querySelector() {}, set textContent(_) {}, get textContent() { return this._t ?? ''; } });
  const statusEl = { _t: '', set textContent(v) { this._t = v; }, get textContent() { return this._t; } };
  const parent = { postMessage: (msg) => relayedMessages.push(msg) };

  let resolveFirstPoll;
  let pollCount = 0;
  const pollHeaders = [];
  let failNextPoll = false;
  let holdNextPoll = false;
  let releaseHeldPoll;

  const win = {
    parent,
    __ANTIGRAVITY_SIDECAR_CONFIG__: { token: 'tok-vf31', conversationId: 'conv-vf31', remoteHost: true },
    PorterDraw: { draw: () => el() },
    addEventListener: (type, fn) => { winListeners[type] = fn; },
    sidecar: { __fallback: true, getWorkspaceUris: async () => [] },
  };
  Object.assign(win, {
    window: win,
    URLSearchParams,
    URL,
    CSS: { escape: (s) => s },
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      scheduled.push({ id, fn, ms });
      return id;
    },
    clearTimeout: (id) => { cleared.add(id); },
    location: { search: '', ancestorOrigins: ['http://127.0.0.1:9'] },
    document: {
      visibilityState: 'visible',
      activeElement: { tagName: 'BODY' },
      documentElement: { dataset: {} },
      createElement: el,
      getElementById: (id) => (id === 'status' ? statusEl : el()),
      addEventListener: (type, fn) => { docListeners[type] = fn; },
    },
    fetch: async (path, init) => {
      if (path === '/api/poll') {
        pollCount++;
        pollHeaders.push(init?.headers);
        if (failNextPoll) {
          return { ok: false, status: 503, json: async () => ({ error: 'unavailable' }) };
        }
        if (holdNextPoll) {
          holdNextPoll = false;
          await new Promise((r) => { releaseHeldPoll = r; });
          return { ok: true, status: 200, json: async () => ({ view: '9', messages: [] }) };
        }
        if (pollCount === 1) {
          await new Promise((r) => { resolveFirstPoll = r; });
          return { ok: true, status: 200, json: async () => ({ view: '9', messages: [{ type: 'hello', mod: 'M', conv: 'conv-vf31', view: '9' }] }) };
        }
        return { ok: true, status: 200, json: async () => ({ view: '9', messages: [] }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    // Prewarmed 0x0 frame starts with isIntersecting: false
    IntersectionObserver: class {
      constructor(cb) { ioCallback = cb; cb([{ isIntersecting: false }]); }
      observe() {}
    },
    EventSource: function PatchedES() { return { readyState: 2, close() {} }; },
  });

  vm.runInNewContext(readFileSync(new URL('../scripts/mod-runtime/ui.js', import.meta.url), 'utf8'), win);
  await wait(15);

  // VF-20: keydown relay sends eventType: 'keydown' and repeat: Boolean(e.repeat)
  docListeners.keydown({ key: 'p', code: 'KeyP', ctrlKey: true, metaKey: false, shiftKey: true, altKey: false, repeat: 1 });
  assert.deepEqual(JSON.parse(JSON.stringify(relayedMessages[0])), {
    type: 'sidecar-key-event',
    payload: {
      eventType: 'keydown',
      key: 'p',
      code: 'KeyP',
      ctrlKey: true,
      metaKey: false,
      shiftKey: true,
      altKey: false,
      repeat: true,
    },
  });

  // VF-31: /api/poll carries X-Sidecar-Background-Poll: '1'
  assert.equal(pollHeaders[0]?.['X-Sidecar-Background-Poll'], '1');

  // Complete initial poll while frame is hidden (0x0): viewId is now '9' and !isVisible(), so NO active poll timer may remain scheduled
  resolveFirstPoll();
  await wait(15);
  const activeTimers = () => scheduled.filter((t) => !cleared.has(t.id));
  assert.equal(activeTimers().length, 0, 'hidden 0x0 frame must pause polling once viewId is assigned');

  // Transition to visible -> report() nudges poll immediately (0ms), then next idle timer uses 2500ms for remoteHost: true
  ioCallback([{ isIntersecting: true }]);
  await wait(15);
  assert.equal(activeTimers().length, 1);
  assert.equal(activeTimers()[0].ms, 0);
  const immediateTimer = activeTimers()[0];
  cleared.add(immediateTimer.id);
  await immediateTimer.fn();
  await wait(15);
  assert.equal(activeTimers().at(-1)?.ms, 2500);

  // HTTP >= 400 on /api/poll throws in post() and triggers Disconnected status
  failNextPoll = true;
  const retryTimer = activeTimers().at(-1);
  cleared.add(retryTimer.id);
  await retryTimer.fn();
  await wait(15);
  assert.match(statusEl.textContent, /Disconnected/);

  // VF-31 pollQueued: when pollNudge() fires while pollBusy === true, finally schedules 0ms immediately
  failNextPoll = false;
  holdNextPoll = true;
  const busyTimer = activeTimers().at(-1);
  cleared.add(busyTimer.id);
  const busyPromise = busyTimer.fn();
  await wait(10);
  // Toggle hidden -> visible while pollBusy is true to trigger report() -> pollNudge() -> pollQueued = true
  winListeners.message({ source: parent, origin: 'http://127.0.0.1:9', data: { type: 'sidecar-visibility', payload: { visible: false } } });
  winListeners.message({ source: parent, origin: 'http://127.0.0.1:9', data: { type: 'sidecar-visibility', payload: { visible: true } } });
  releaseHeldPoll();
  await busyPromise;
  assert.equal(activeTimers().at(-1)?.ms, 0, 'pollNudge during in-flight poll must queue immediate 0ms follow-up poll');
});

test('2.39.0 mod-runtime guardrails: PreInvocation invocationNum > 0 short-circuits without sidecar HTTP call and GET /api/events caps SSE streams at 4 + ends !conv', tsx, async () => {
  const { pluginDir } = compileSource(fixture('claude-mod'));
  const s = await startSidecar(pluginDir);
  try {
    const base = `http://127.0.0.1:${s.info.port}`;
    const tok = encodeURIComponent(s.info.token);

    // 1. GET /api/events without conv writes hello and closes immediately (no leaked socket)
    const emptyRes = await fetch(`${base}/api/events?token=${tok}`);
    assert.equal(emptyRes.status, 200);
    const emptyBody = await emptyRes.text();
    assert.match(emptyBody, /"type":"hello"/);

    // 2. Opening 5 concurrent SSE streams evicts the oldest stream (MAX_SSE_CLIENTS = 4) and /api/events/close evicts by clientId
    const openRawSse = (cid) =>
      new Promise((resolveStream, rejectStream) => {
        const req = httpRequest(
          `${base}/api/events?token=${tok}&conv=conv-sse-cap&clientId=${cid}`,
          (res) => {
            let text = '';
            let ended = false;
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
              text += chunk;
              if (text.includes('"type":"hello"')) {
                resolveStream({ req, res, getText: () => text, isEnded: () => ended });
              }
            });
            res.on('end', () => {
              ended = true;
            });
          },
        );
        req.on('error', rejectStream);
        req.end();
      });

    const streams = [];
    for (let i = 1; i <= 5; i++) {
      streams.push(await openRawSse(`client-${i}`));
    }
    await wait(50);
    assert.equal(streams[0].isEnded(), true, '5th SSE stream must evict oldest stream under plugin:// 6-socket cap');
    assert.match(streams[0].getText(), /sse_lease_expired/);

    const closeRes = await s.call('/api/events/close', { conv: 'conv-sse-cap', clientId: 'client-2' });
    assert.equal(closeRes.closed, true);
    await wait(30);
    assert.equal(streams[1].isEnded(), true);
    for (const st of streams) {
      try { st.req.destroy(); } catch {}
    }

    // 3. PreInvocation with invocationNum > 0 short-circuits inside hook.mjs even if sidecar is stopped
    s.close();
    await wait(150);
    const shortCircuited = await runHook(
      { ...s, env: { ...s.env, ANTIGRAVITY_EXECUTABLE_DATA_DIR: tempDir() } },
      'PreInvocation',
      { conversationId: 'c-239', invocationNum: 1 },
    );
    assert.equal(shortCircuited.code, 0);
    assert.equal(shortCircuited.stdout, '{}');
    assert.equal(shortCircuited.stderr, '', 'invocationNum > 0 must short-circuit without calling sidecar');
  } finally {
    s.close();
  }
});

test('2.41.3 mod-runtime FALLBACK_PRELOAD_JS exposes safe removeArtifactComment, openExternal, and connectPlugin stubs', async () => {
  const vm = await import('node:vm');
  const serverSrc = readFileSync(new URL('../scripts/mod-runtime/server.mjs', import.meta.url), 'utf8');
  const m = serverSrc.match(/const FALLBACK_PRELOAD_JS = `([\s\S]*?)`;/);
  assert.ok(m, 'FALLBACK_PRELOAD_JS literal must exist');

  const posted = [];
  const win = {
    parent: { postMessage: (msg) => posted.push(msg) },
    location: { search: '?conversationId=c-241' },
  };
  const code = vm.runInNewContext(`\`${m[1]}\``);
  vm.runInNewContext(code, { window: win, location: win.location, URL, URLSearchParams });

  win.sidecar.ui.removeArtifactComment('  note-1  ');
  win.sidecar.ui.removeArtifactComment('   ');
  win.sidecar.ui.removeArtifactComment('x'.repeat(129));
  win.sidecar.ui.openExternal('https://example.com/docs');
  win.sidecar.ui.openExternal('https://user:pass@example.com/bad');
  win.sidecar.ui.openExternal('javascript:alert(1)');
  win.sidecar.ui.connectPlugin(['alpha', 'alpha', 'BAD!', 'beta', 'gamma', 'delta', 'epsilon']);

  assert.deepEqual(JSON.parse(JSON.stringify(posted)), [
    { type: 'remove-artifact-comment', payload: { id: '  note-1  ' } },
    { type: 'open-external', payload: { url: 'https://example.com/docs' } },
    { type: 'connect-plugin', payload: { pluginIds: ['alpha', 'beta', 'gamma', 'delta'] } },
  ]);
});

test('2.42.0 mod-runtime FALLBACK_PRELOAD_JS exposes openHostRoute validation, handshake, and 400ms timeout', async () => {
  const vm = await import('node:vm');
  const serverSrc = readFileSync(new URL('../scripts/mod-runtime/server.mjs', import.meta.url), 'utf8');
  const m = serverSrc.match(/const FALLBACK_PRELOAD_JS = `([\s\S]*?)`;/);
  assert.ok(m, 'FALLBACK_PRELOAD_JS literal must exist');

  const listeners = new Set();
  const win = {
    location: { search: '?conversationId=c-242' },
    addEventListener(type, fn) { if (type === 'message') listeners.add(fn); },
    removeEventListener(type, fn) { if (type === 'message') listeners.delete(fn); },
    parent: {
      postMessage(msg) {
        if (msg?.type === 'open-host-route' && msg.payload.path === '/customizations') {
          queueMicrotask(() => {
            for (const fn of [...listeners]) {
              fn({
                source: win.parent,
                data: { type: 'open-host-route-result', payload: { requestId: msg.payload.requestId, handled: true } },
              });
            }
          });
        }
      },
    },
  };
  const code = vm.runInNewContext(`\`${m[1]}\``);
  vm.runInNewContext(code, { window: win, location: win.location, URL, URLSearchParams, setTimeout, clearTimeout, queueMicrotask });

  assert.equal(await win.sidecar.ui.openHostRoute('//evil.com'), false);
  assert.equal(await win.sidecar.ui.openHostRoute('/foo#bar'), false);
  assert.equal(await win.sidecar.ui.openHostRoute('/settings?tab=1'), false);
  assert.equal(await win.sidecar.ui.openHostRoute('/customizations'), true);
  assert.equal(await win.sidecar.ui.openHostRoute('/unhandled-timeout'), false);
  assert.equal(listeners.size, 0);

  // mod-runtime/ui.js does not leak Ctrl+Enter / Ctrl+A / Ctrl+C on focused editable fields as sidecar-key-event
  const uiSrc = readFileSync(new URL('../scripts/mod-runtime/ui.js', import.meta.url), 'utf8');
  const forwarded = [];
  const docKeyHandlers = [];
  const uiCtx = vm.createContext({
    console,
    CSS: { escape: (s) => s },
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    IntersectionObserver: class { observe() {} },
    EventSource: function () { return { addEventListener() {}, close() {} }; },
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    location: { search: '' },
    document: {
      visibilityState: 'visible',
      documentElement: { dataset: {} },
      addEventListener: (t, fn) => { if (t === 'keydown') docKeyHandlers.push(fn); },
      createElement: () => ({ addEventListener() {}, replaceChildren() {}, appendChild() {}, classList: { add() {}, remove() {}, toggle() {} } }),
      getElementById: () => ({ addEventListener() {}, replaceChildren() {}, appendChild() {}, querySelector: () => null, classList: { add() {}, remove() {}, toggle() {} } }),
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    window: {
      PorterDraw: { draw() {} },
      sidecar: { __fallback: true },
      parent: { postMessage: (msg) => forwarded.push(msg) },
      addEventListener() {},
      location: { search: '' },
    },
  });
  uiCtx.window.window = uiCtx.window;
  vm.runInContext(uiSrc, uiCtx);
  for (const fn of docKeyHandlers) {
    fn({
      key: 'Enter',
      code: 'Enter',
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      repeat: false,
      defaultPrevented: false,
      isComposing: false,
      target: { tagName: 'INPUT', isContentEditable: false },
      preventDefault() {},
    });
    fn({
      key: 'k',
      code: 'KeyK',
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      repeat: false,
      defaultPrevented: false,
      isComposing: false,
      target: { tagName: 'INPUT', isContentEditable: false },
      preventDefault() {},
    });
  }
  assert.equal(forwarded.some((m) => m?.payload?.key === 'Enter'), false);
  assert.equal(forwarded.some((m) => m?.payload?.key === 'k'), true);
});
