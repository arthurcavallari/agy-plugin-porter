// The Plugin Porter cockpit: a side-pane view where the user previews a port, reads its
// report and installs it after confirming in a consent bar. The view uses sidecar-kit's
// native components, as Hangar and context-monitor do; the plugin build bundles the kit,
// since agy runs no npm install. The view's files, the kit's assets and the SDK's
// preload.js are public; every /api route needs this server's token (server_info.json)
// or the host's ANTIGRAVITY_SIDECAR_UI_TOKEN (the view's ?token=).
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

import { AGY_CLIENT_JS, AGY_SHELL_CSS } from 'antigravity-sidecar-kit/shell';
import { fetchHostStylesheet } from 'antigravity-sidecar-kit/theme';
import { buildAgyUiCss, buildAgyUiJs } from 'antigravity-sidecar-kit/ui';

import { createPreview, installPreview, listPreviews, readPreview } from '../../lib/consent.mjs';
import { removeServerInfoIfOurs, stopOnSignals, watchLanguageServer, writeServerInfo } from '../../scripts/mod-runtime/lifecycle.mjs';

const LOOPBACK = '127.0.0.1';
const MAX_JSON_BYTES = 100_000;
const ALLOWED_ORIGIN_RE = /^(?:https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?|plugin:\/\/[a-z0-9][a-z0-9._-]*)$/i;
const strictAbs = (raw) => {
  if (
    typeof raw !== 'string' ||
    !raw ||
    raw.trim() !== raw ||
    /[\0,;]/.test(raw) ||
    /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(raw)
  ) {
    return '';
  }
  if (process.platform === 'win32') {
    const validDrive = /^[A-Za-z]:[\\/]/.test(raw) && !raw.slice(2).includes(':');
    const validUnc = /^\\\\(?![.?][\\/])[^\\/:]+\\[^\\/:]+/.test(raw) && !raw.includes(':');
    return validDrive || validUnc ? resolve(raw) : '';
  }
  return raw.startsWith('/') ? resolve(raw) : '';
};
function resolveDataDir() {
  if (typeof process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR === 'string' && process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR.length > 0) {
    return strictAbs(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) || null;
  }
  for (const rawApp of [process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR, process.env.ANTIGRAVITY_APP_DATA_DIR]) {
    if (typeof rawApp === 'string' && rawApp.length > 0) {
      const appDir = strictAbs(rawApp);
      return appDir ? join(appDir, 'sidecar_data', 'agy-plugin-porter', 'cockpit', 'data') : null;
    }
  }
  if (typeof process.env.PLUGIN_DATA === 'string' && process.env.PLUGIN_DATA.length > 0) {
    const pluginData = strictAbs(process.env.PLUGIN_DATA);
    if (!pluginData || basename(dirname(pluginData)) !== 'plugin_data') return null;
    return join(dirname(dirname(pluginData)), 'sidecar_data', 'agy-plugin-porter', 'cockpit', 'data');
  }
  return join(homedir(), '.gemini', 'antigravity', 'sidecar_data', 'agy-plugin-porter', 'cockpit', 'data');
}
const DATA_DIR = resolveDataDir();
if (!DATA_DIR) {
  console.error('[agy-plugin-porter/cockpit] refusing to start: invalid data directory environment configuration');
  process.exit(1);
}
mkdirSync(DATA_DIR, { recursive: true });
const tokens = [randomBytes(24).toString('hex'), process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN].filter(Boolean);
const STATIC = { '/ui.html': 'text/html', '/ui.js': 'application/javascript', '/ui.css': 'text/css' };
// The kit modules the view uses: base helpers and icons, buttons and fields, cards and badges, banners and toasts
const UI_MODULES = ['core', 'controls', 'surfaces', 'overlays'];
let uiCss = null;
let uiJs = null;
// Public assets from sidecar-kit. The host stylesheet comes from the Language Server (ANTIGRAVITY_LS_ADDRESS);
// without one it's empty, and the kit's shell tokens fall back to their own defaults.
const KIT_ASSETS = {
  '/compiled_tailwind.css': async () => [await fetchHostStylesheet().catch(() => ''), 'text/css'],
  '/shell.css': () => [AGY_SHELL_CSS, 'text/css'],
  '/shell.js': () => [AGY_CLIENT_JS, 'application/javascript'],
  '/agy-ui.css': () => [(uiCss ??= buildAgyUiCss(UI_MODULES)), 'text/css'],
  '/agy-ui.js': () => [(uiJs ??= buildAgyUiJs(UI_MODULES)), 'application/javascript'],
};
let busy = false;

function log(event, data = {}) {
  try { appendFileSync(join(DATA_DIR, 'cockpit.log'), JSON.stringify({ at: new Date().toISOString(), pid: process.pid, event, ...data }) + '\n'); } catch {}
}
process.on('unhandledRejection', (err) => log('unhandled-rejection', { message: err?.message ?? String(err) }));

function send(res, status, body, type = 'application/json; charset=utf-8') {
  const hdrs = { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
  if (status === 413) hdrs.Connection = 'close';
  res.writeHead(status, hdrs);
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function httpError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function readJson(req, maxBytes = MAX_JSON_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        done = true;
        chunks.length = 0;
        req.resume();
        reject(httpError(413, `request body exceeds ${maxBytes} bytes`));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      const raw = Buffer.concat(chunks, total).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(httpError(400, 'JSON body must be an object'));
        }
        resolve(parsed);
      } catch {
        reject(httpError(400, 'invalid JSON body'));
      }
    });
    req.on('error', (err) => {
      if (done) return;
      done = true;
      reject(httpError(400, err.message || 'request stream error'));
    });
  });
}

// The SDK's preload.js gives the view window.sidecar. Same lookup as the mod runtime,
// with a safe JS stub when running standalone outside Antigravity Desktop.
const FALLBACK_PRELOAD_JS = `(() => {
  if (window.sidecar) return;
  const cfg = window.__ANTIGRAVITY_SIDECAR_CONFIG__;
  const raw = typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' && window.__ANTIGRAVITY_SIDECAR_SEARCH__
    ? window.__ANTIGRAVITY_SIDECAR_SEARCH__
    : location.search;
  const p = new URLSearchParams(raw);
  const cid = (typeof cfg?.conversationId === 'string' && cfg.conversationId) || p.get('conversationId') || '';
  window.sidecar = { conversationId: cid, getWorkspaceUris: async () => [], onWorkspaceChange: () => () => {}, ui: {} };
})();\n`;

function resolvePreloadAppDir() {
  for (const rawApp of [process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR, process.env.ANTIGRAVITY_APP_DATA_DIR]) {
    if (typeof rawApp === 'string' && rawApp.length > 0) {
      return strictAbs(rawApp) || null;
    }
  }
  if (typeof process.env.PLUGIN_DATA === 'string' && process.env.PLUGIN_DATA.length > 0) {
    const pluginData = strictAbs(process.env.PLUGIN_DATA);
    return pluginData && basename(dirname(pluginData)) === 'plugin_data' ? dirname(dirname(pluginData)) : null;
  }
  return join(homedir(), '.gemini', 'antigravity');
}

function preloadJs() {
  const appDir = resolvePreloadAppDir();
  if (!appDir) return FALLBACK_PRELOAD_JS;
  try { return readFileSync(join(appDir, 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'), 'utf8'); } catch { return FALLBACK_PRELOAD_JS; }
}

const str = (v) => (typeof v === 'string' ? v.trim() : '');
const summary = (p) => ({ id: p.id, slug: p.slug, source: p.source, path: p.path, tier: p.tier, createdAt: p.createdAt, validated: p.validated });

// One port at a time: each runs git and agy, and the view shows a single report.
async function exclusive(res, work) {
  if (busy) return send(res, 409, { error: 'another port is running; wait for it to finish' });
  busy = true;
  try {
    return send(res, 200, await work());
  } catch (err) {
    return send(res, 400, { error: err.message });
  } finally {
    busy = false;
  }
}

const routes = {
  'GET /api/previews': (req, res) => send(res, 200, { busy, previews: listPreviews().map(summary) }),
  'GET /api/preview': (req, res, url) => {
    const p = readPreview(url.searchParams.get('id'));
    return p ? send(res, 200, p) : send(res, 404, { error: 'no such preview' });
  },
  'POST /api/preview': (req, res, url, body) => exclusive(res, async () => {
    const p = await createPreview({ source: str(body.source), path: str(body.path), slug: str(body.slug) });
    log('preview', { id: p.id, slug: p.slug, tier: p.tier, flags: p.report.flags.length });
    return p;
  }),
  'POST /api/install': (req, res, url, body) => exclusive(res, async () => {
    const r = await installPreview({ previewId: str(body.previewId), acceptedTier: str(body.acceptedTier), acceptedFlags: str(body.acceptedFlags) });
    log('install', { slug: r.slug });
    return r;
  }),
};

function tokenOk(t) {
  if (typeof t !== 'string' || !t) return false;
  const given = Buffer.from(t);
  return tokens.some((k) => { const want = Buffer.from(k); return want.length === given.length && timingSafeEqual(want, given); });
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${LOOPBACK}`);
  if (req.method === 'GET' && url.pathname === '/preload.js') {
    return send(res, 200, preloadJs(), 'application/javascript; charset=utf-8');
  }
  if (req.method === 'GET' && Object.hasOwn(STATIC, url.pathname)) {
    return send(res, 200, readFileSync(join(import.meta.dirname, url.pathname.slice(1)), 'utf8'), `${STATIC[url.pathname]}; charset=utf-8`);
  }
  if (req.method === 'GET' && Object.hasOwn(KIT_ASSETS, url.pathname)) {
    const [body, type] = await KIT_ASSETS[url.pathname]();
    return send(res, 200, body, `${type}; charset=utf-8`);
  }
  const origin = req.headers.origin;
  const secFetchSite = String(req.headers['sec-fetch-site'] ?? '').toLowerCase();
  if ((origin !== undefined && !ALLOWED_ORIGIN_RE.test(String(origin))) || secFetchSite === 'cross-site') {
    return send(res, 403, { error: 'forbidden cross-origin request' });
  }
  const rawHeaderTok = req.headers['x-sidecar-token'];
  const headerTok = Array.isArray(rawHeaderTok) ? rawHeaderTok[0] : rawHeaderTok;
  const providedTok = req.method === 'POST' ? headerTok : (headerTok || url.searchParams.get('token'));
  if (!tokenOk(providedTok)) return send(res, 401, { error: 'no valid token' });
  const key = `${req.method} ${url.pathname}`;
  if (!Object.hasOwn(routes, key)) return send(res, 404, { error: 'not found' });
  if (req.method === 'POST' && !/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) {
    return send(res, 415, { error: 'expected application/json content-type' });
  }
  try {
    await routes[key](req, res, url, req.method === 'POST' ? await readJson(req) : null);
  } catch (err) {
    const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
    if (status >= 500) log('route-error', { path: url.pathname, message: err.message });
    if (!res.headersSent) send(res, status, { error: err.message });
  }
});

function stop(reason) {
  log('stop', { reason });
  removeServerInfoIfOurs(DATA_DIR);
  process.exit(0);
}

const webPort = Number.parseInt(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT ?? '', 10);
server.on('error', (err) => { log('listen-error', { message: err.message }); process.exit(1); });
server.listen(Number.isNaN(webPort) ? 0 : webPort, LOOPBACK, () => {
  const { port } = server.address();
  writeServerInfo(DATA_DIR, { host: LOOPBACK, port, token: tokens[0] });
  log('start', { port, node: process.version, dataDir: DATA_DIR, hostToken: tokens.length > 1 });
  console.log(`[agy-plugin-porter/cockpit] listening on ${LOOPBACK}:${port}`);
  watchLanguageServer(process.env.ANTIGRAVITY_LS_ADDRESS, stop);
});
stopOnSignals(stop);
