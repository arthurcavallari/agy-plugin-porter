// Sidecar for a Claude Code mod ported by agy-plugin-porter. Hosts the mod (engine.mjs)
// and serves its panes to the side-pane view, the hook forwarder (hook.mjs) and the
// MCP server (mcp-entry.mjs). Zero dependencies. The view's static files and the SDK's
// preload.js are public; every /api route needs this server's token (server_info.json)
// or the host's ANTIGRAVITY_SIDECAR_UI_TOKEN (the view's ?token=).
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { Engine } from './engine.mjs';
import { removeServerInfoIfOurs, stopOnSignals, watchLanguageServer, writeServerInfo } from './lifecycle.mjs';
import { LOOPBACK, MOD, resolvePreloadAppDir, resolveSidecarDataDir } from './locate.mjs';

const DATA_DIR = resolveSidecarDataDir();
if (!DATA_DIR) {
  console.error(`[${MOD.plugin}/${MOD.sidecar}] refusing to start: invalid data directory environment configuration`);
  process.exit(1);
}
mkdirSync(DATA_DIR, { recursive: true });
const tokens = [randomBytes(24).toString('hex'), process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN].filter(Boolean);
const POLL_VIEW_TTL_MS = 15_000;
const MAX_SSE_CLIENTS = 4;
const SSE_HEARTBEAT_MS = 15_000;
const views = new Map(); // conversation id -> Map(view id -> {res, queue, visible, lastSeen, streamKey})
const activeSse = new Map(); // streamKey -> {res, conv, id, clientId}
let sseHeartbeatTimer = null;
let nextView = 1;

function evictSseStream(streamKey, sendLeaseExpired = false) {
  const rec = activeSse.get(streamKey);
  if (!rec) return false;
  activeSse.delete(streamKey);
  views.get(rec.conv)?.delete(rec.id);
  if (activeSse.size === 0 && sseHeartbeatTimer !== null) {
    clearInterval(sseHeartbeatTimer);
    sseHeartbeatTimer = null;
  }
  try {
    if (sendLeaseExpired && !rec.res.writableEnded && !rec.res.destroyed) {
      rec.res.write('event: sse_lease_expired\ndata: {"retryMs":15000}\n\n');
    }
    rec.res.end();
  } catch {}
  return true;
}

function ensureSseHeartbeat() {
  if (sseHeartbeatTimer !== null || activeSse.size === 0) return;
  sseHeartbeatTimer = setInterval(() => {
    for (const [key, rec] of activeSse) {
      if (rec.res.writableEnded || rec.res.destroyed) {
        evictSseStream(key, false);
        continue;
      }
      try {
        rec.res.write(': ping\n\n');
      } catch {
        evictSseStream(key, false);
      }
    }
  }, SSE_HEARTBEAT_MS);
  sseHeartbeatTimer.unref?.();
}

function pruneStaleViews(conv) {
  const map = views.get(conv);
  if (!map) return;
  const now = Date.now();
  for (const [id, v] of map) {
    if (!v.res && now - v.lastSeen > POLL_VIEW_TTL_MS) map.delete(id);
  }
}

function log(event, data = {}) {
  try { appendFileSync(join(DATA_DIR, 'runtime.log'), JSON.stringify({ at: new Date().toISOString(), pid: process.pid, event, ...data }) + '\n'); } catch {}
}
process.on('unhandledRejection', (err) => log('unhandled-rejection', { message: err?.message ?? String(err) }));

const engine = new Engine({
  mod: MOD,
  modUrl: pathToFileURL(join(import.meta.dirname, MOD.entry)).href,
  dataDir: DATA_DIR,
  log,
  visibleViews: (conv) => {
    pruneStaleViews(conv);
    return [...(views.get(conv)?.values() ?? [])].filter((v) => v.visible).length;
  },
  emit: (conv, msg) => {
    pruneStaleViews(conv);
    const text = `data: ${JSON.stringify(msg)}\n\n`;
    for (const v of views.get(conv)?.values() ?? []) {
      if (v.res) {
        v.res.write(text);
      } else if (v.queue) {
        if (msg?.type === 'state') {
          const idx = v.queue.findIndex((m) => m?.type === 'state');
          if (idx >= 0) v.queue.splice(idx, 1);
        }
        if (v.queue.length < 100) v.queue.push(msg);
      }
    }
  },
});

const pill = `[Open ${MOD.title}](sidecar://${MOD.plugin}/${MOD.sidecar}/ui.html)`;

const MAX_JSON_BYTES = 4_000_000;
const ALLOWED_ORIGIN_RE = /^(?:https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?|plugin:\/\/[a-z0-9][a-z0-9._-]*)$/i;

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

// The SDK's preload.js gives the view window.sidecar (live: the host doesn't).
// Same lookup as science's server.cjs: ANTIGRAVITY_APP_DATA_DIR, else ~/.gemini/antigravity,
// falling back to a safe JS stub when running standalone outside Antigravity Desktop.
const FALLBACK_PRELOAD_JS = `(() => {
  if (window.sidecar) return;
  const cfg = window.__ANTIGRAVITY_SIDECAR_CONFIG__;
  const raw = typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' && window.__ANTIGRAVITY_SIDECAR_SEARCH__
    ? window.__ANTIGRAVITY_SIDECAR_SEARCH__
    : location.search;
  const p = new URLSearchParams(raw);
  const cid = (typeof cfg?.conversationId === 'string' && cfg.conversationId) || p.get('conversationId') || '';
  const pm = (msg) => { if (window.parent && window.parent !== window) window.parent.postMessage(msg, '*'); };
  let routeSeq = 0;
  function normalizeHostRoutePath(raw) {
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > 8192) return '';
    if (raw !== raw.trim() || !raw.startsWith('/') || raw.startsWith('//')) return '';
    if (/[?#\\\\\\x00-\\x1f\\x7f]/.test(raw)) return '';
    return raw;
  }
  window.sidecar = {
    __fallback: true,
    conversationId: cid,
    getWorkspaceUris: async () => [],
    onWorkspaceChange: () => () => {},
    ui: {
      removeArtifactComment(id) {
        if (typeof id !== 'string' || !id.trim() || id.length > 128) return;
        pm({ type: 'remove-artifact-comment', payload: { id } });
      },
      openExternal(url) {
        if (typeof url !== 'string') return;
        const trimmed = url.trim();
        if (!trimmed || trimmed.length > 8192) return;
        let parsed;
        try { parsed = new URL(trimmed); } catch { return; }
        if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password || parsed.href.length > 8192) return;
        if (window.parent && window.parent !== window) pm({ type: 'open-external', payload: { url: parsed.href } });
        else if (typeof window.open === 'function') window.open(parsed.href, '_blank', 'noopener,noreferrer');
      },
      connectPlugin(pluginIds) {
        const list = typeof pluginIds === 'string' ? [pluginIds] : Array.isArray(pluginIds) ? pluginIds : [];
        const clean = [...new Set(list.map((s) => (typeof s === 'string' ? s.trim() : '')).filter((s) => /^[a-z0-9][a-z0-9_-]{0,63}$/.test(s)))].slice(0, 4);
        if (clean.length > 0) pm({ type: 'connect-plugin', payload: { pluginIds: clean } });
      },
      openHostRoute(path) {
        const safePath = normalizeHostRoutePath(path);
        if (!safePath || !window.parent || window.parent === window || typeof window.addEventListener !== 'function') return Promise.resolve(false);
        const requestId = 'mr-' + (++routeSeq) + '-' + Math.random().toString(36).slice(2, 10);
        return new Promise((resolve) => {
          let settled = false;
          let timer = null;
          const onMsg = (ev) => {
            if (!window.parent || window.parent === window || !ev || ev.source !== window.parent) return;
            const d = ev.data;
            if (!d || d.type !== 'open-host-route-result' || !d.payload || d.payload.requestId !== requestId) return;
            finish(d.payload.handled === true);
          };
          const finish = (ok) => {
            if (settled) return;
            settled = true;
            if (typeof window.removeEventListener === 'function') window.removeEventListener('message', onMsg);
            if (timer !== null && typeof clearTimeout === 'function') clearTimeout(timer);
            resolve(Boolean(ok));
          };
          if (typeof window.addEventListener === 'function') window.addEventListener('message', onMsg);
          if (typeof setTimeout === 'function') timer = setTimeout(() => finish(false), 400);
          try { window.parent.postMessage({ type: 'open-host-route', payload: { requestId, path: safePath } }, '*'); }
          catch { finish(false); }
        });
      },
    },
  };
})();\n`;

function preloadJs() {
  const appDir = resolvePreloadAppDir();
  if (!appDir) return FALLBACK_PRELOAD_JS;
  try { return readFileSync(join(appDir, 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'), 'utf8'); } catch { return FALLBACK_PRELOAD_JS; }
}

const STATIC = { '/ui.html': 'text/html', '/ui.js': 'application/javascript', '/ui-draw.js': 'application/javascript' };
let cachedHostCss = null;

async function hostCss() {
  if (cachedHostCss !== null) return cachedHostCss;
  const ls = process.env.ANTIGRAVITY_LS_ADDRESS?.trim();
  if (!ls) return '';
  try {
    const res = await fetch(`http://${ls}/compiled_tailwind.css`, { signal: AbortSignal.timeout(1500) });
    if (res.ok) { cachedHostCss = await res.text(); return cachedHostCss; }
  } catch {}
  return '';
}

// A view's conversation: a real id, or '' for a new-conversation view (no data shown).
const convOf = (v) => (typeof v === 'string' && v && v !== '_new' ? v : '');

const routes = {
  'GET /api/events': async (req, res, url) => {
    const conv = convOf(url.searchParams.get('conv'));
    const rawCid = url.searchParams.get('clientId') ?? '';
    const clientId = /^[A-Za-z0-9._-]{1,64}$/.test(rawCid.trim()) ? rawCid.trim() : '';
    const id = String(nextView++);
    if (clientId && activeSse.has(clientId)) {
      evictSseStream(clientId, false);
    }
    while (activeSse.size >= MAX_SSE_CLIENTS) {
      const oldest = activeSse.keys().next().value;
      if (oldest === undefined) break;
      evictSseStream(oldest, true);
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify({ type: 'hello', mod: MOD.title, conv, view: id })}\n\n`);
    if (!conv) {
      res.end();
      return;
    }
    const streamKey = clientId || Symbol('sse');
    if (!views.has(conv)) views.set(conv, new Map());
    views.get(conv).set(id, { res, queue: null, visible: false, lastSeen: Date.now(), streamKey });
    activeSse.set(streamKey, { res, conv, id, clientId });
    ensureSseHeartbeat();
    const onClose = () => {
      if (activeSse.get(streamKey)?.res === res) {
        activeSse.delete(streamKey);
        if (activeSse.size === 0 && sseHeartbeatTimer !== null) {
          clearInterval(sseHeartbeatTimer);
          sseHeartbeatTimer = null;
        }
      }
      views.get(conv)?.delete(id);
    };
    req.on('close', onClose);
    res.on('close', onClose);
    log('view-open', { conv, view: id, views: views.get(conv).size });
    const inst = await engine.get(conv);
    await inst.render();
  },
  'POST /api/events/close': async (req, res, url, body) => {
    const rawCid = typeof body?.clientId === 'string' ? body.clientId.trim() : '';
    const closed = rawCid ? evictSseStream(rawCid, false) : false;
    send(res, 200, { ok: true, closed });
  },
  // HTTP poll fallback for 2.38.0 SafeContentFrame, where EventSource is stubbed CLOSED (readyState === 2).
  'POST /api/poll': async (req, res, url, body) => {
    const conv = convOf(body.conv);
    if (!conv) return send(res, 200, { view: null, messages: [{ type: 'hello', mod: MOD.title, conv: '', view: null }] });
    pruneStaleViews(conv);
    if (!views.has(conv)) views.set(conv, new Map());
    const map = views.get(conv);
    let id = typeof body.view === 'string' && body.view ? body.view : '';
    let entry = id ? map.get(id) : null;
    if (!entry || entry.res) {
      id = String(nextView++);
      entry = { res: null, queue: [{ type: 'hello', mod: MOD.title, conv, view: id }], visible: false, lastSeen: Date.now() };
      map.set(id, entry);
      log('view-open', { conv, view: id, views: map.size, transport: 'poll' });
      const inst = await engine.get(conv);
      await inst.render();
    } else {
      entry.lastSeen = Date.now();
    }
    send(res, 200, { view: id, messages: entry.queue.splice(0) });
  },
  // The view reports its workspace, which is the conversation's cwd until a hook says otherwise.
  'POST /api/view': async (req, res, url, body) => {
    const conv = convOf(body.conv);
    if (conv) await engine.get(conv, typeof body.cwd === 'string' && body.cwd ? body.cwd : undefined);
    send(res, 200, { ok: true });
  },
  // visibilityState + IntersectionObserver from the view: hidden copies don't count.
  'POST /api/visibility': async (req, res, url, body) => {
    const v = views.get(convOf(body.conv))?.get(String(body.view));
    if (v) {
      v.visible = body.visible === true;
      v.lastSeen = Date.now();
    }
    send(res, 200, { ok: Boolean(v) });
  },
  'POST /api/action': async (req, res, url, body) => {
    const inst = await engine.get(convOf(body.conv));
    await inst.act(String(body.cb), Array.isArray(body.args) ? body.args : []);
    send(res, 200, { ok: true });
  },
  'POST /api/command': async (req, res, url, body) => {
    const inst = await engine.get(convOf(body.conv));
    const r = await engine.runCommand(inst, String(body.command), typeof body.args === 'string' ? body.args : '', 'view');
    if (r.text) inst.emit({ type: 'toast', text: r.text });
    send(res, 200, r);
  },
  'POST /api/close': async (req, res, url, body) => {
    const inst = await engine.get(convOf(body.conv));
    inst.panes.delete(String(body.id));
    await inst.dispatch('ui.close', { id: String(body.id), origin: { kind: 'person' } }, () => undefined);
    await inst.render();
    send(res, 200, { ok: true });
  },
  'POST /api/hook': async (req, res, url, body) => {
    const started = Date.now();
    const payload = body.payload && typeof body.payload === 'object' ? body.payload : {};
    const out = await engine.hook(String(body.event), payload);
    log('hook', { hookEvent: body.event, ms: Date.now() - started, path: out.path, stdout: out.stdout,
      conv: payload.conversationId, stepIdx: payload.stepIdx, tool: payload.toolCall?.name, error: payload.error });
    send(res, 200, out);
  },
  'POST /api/mcp': async (req, res, url, body) => {
    if (body.op === 'list') return send(res, 200, { tools: await engine.listTools() });
    const name = String(body.name);
    const r = await engine.callTool(convOf(body.conv), name, body.args && typeof body.args === 'object' ? body.args : {});
    log('mcp-call', { name, conv: body.conv, isError: r.isError });
    // A server can't open a view (live), so command results say how to.
    const link = name.startsWith('slash_') && MOD.hasPane ? `\n\nGive the user this link on its own line, exactly: ${pill}` : '';
    send(res, 200, { isError: r.isError, text: `${r.text || '(done)'}${link}` });
  },
  'GET /api/debug': (req, res) => send(res, 200, {
    instances: [...engine.instances.values()].map(({ inst }) => ({
      conv: inst.conv, cwd: inst.cwd, panes: [...inst.panes.keys()], pending: inst.pending.length,
      views: views.get(inst.conv)?.size ?? 0, visibleViews: engine.visibleViews(inst.conv),
    })),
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
  if (req.method === 'GET' && url.pathname === '/compiled_tailwind.css') {
    return send(res, 200, await hostCss(), 'text/css; charset=utf-8');
  }
  if (req.method === 'GET' && Object.hasOwn(STATIC, url.pathname)) {
    return send(res, 200, readFileSync(join(import.meta.dirname, url.pathname.slice(1)), 'utf8'), `${STATIC[url.pathname]}; charset=utf-8`);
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
  log('start', { port, node: process.version, dataDir: DATA_DIR, mod: MOD.entry, hostToken: tokens.length > 1 });
  console.log(`[${MOD.plugin}/${MOD.sidecar}] listening on ${LOOPBACK}:${port}`);
  watchLanguageServer(process.env.ANTIGRAVITY_LS_ADDRESS, stop);
});
stopOnSignals(stop);
