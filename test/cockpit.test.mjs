// The cockpit sidecar from a built plugin, on a port and token chosen here (as the app
// does), with a stand-in agy.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildPlugin } from '../scripts/build-plugin.mjs';
import { startSidecar } from './mod-helpers.mjs';
import { tempDir } from './temp.mjs';

const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const STUB = fileURLToPath(new URL('./agy-stub.mjs', import.meta.url));
let s;
let agyLog;
let builtPluginDir;

before(async () => {
  const outRoot = tempDir('porter-build-');
  buildPlugin({ outRoot, tar: false });
  builtPluginDir = join(outRoot, 'agy-plugin-porter');
  const tmp = tempDir('porter-cockpit-');
  agyLog = join(tmp, 'agy.log');
  Object.assign(process.env, { TMPDIR: tmp, TEMP: tmp, TMP: tmp, AGY_PORTER_PREVIEWS_DIR: join(tmp, 'previews'), AGY_PORTER_AGY: STUB, AGY_STUB_LOG: agyLog });
  s = await startSidecar(builtPluginDir, 'cockpit');
});
after(() => s?.close());

const base = () => `http://127.0.0.1:${s.info.port}`;
const post = (path, body) => fetch(`${base()}${path}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': s.info.token }, body: JSON.stringify(body),
});

test('serves sidecar-kit assets from the bundled kit, without a token, even with no Language Server', async () => {
  for (const [path, type, marker] of [
    ['/agy-ui.css', 'text/css', '.agy-card'],
    ['/agy-ui.js', 'application/javascript', 'AgyUI'],
    ['/shell.css', 'text/css', '--agy-ink'],
    ['/shell.js', 'application/javascript', 'theme-change'],
  ]) {
    const res = await fetch(`${base()}${path}`);
    assert.equal(res.status, 200, path);
    assert.match(res.headers.get('content-type'), new RegExp(type), path);
    assert.ok((await res.text()).includes(marker), `${path} has ${marker}`);
  }
  const host = await fetch(`${base()}/compiled_tailwind.css`);
  assert.equal(host.status, 200, 'the host stylesheet route answers even when there is no Language Server to fetch from');
  assert.match(host.headers.get('content-type'), /text\/css/);

  // PRT-13: /preload.js always serves JavaScript (never 404 JSON blocked by nosniff)
  const preload = await fetch(`${base()}/preload.js`);
  assert.equal(preload.status, 200);
  assert.match(preload.headers.get('content-type'), /application\/javascript/);
});

test('the view files load without a token; the API needs one', async () => {
  for (const f of ['ui.html', 'ui.js', 'ui.css']) assert.equal((await fetch(`${base()}/${f}`)).status, 200, f);
  assert.equal((await fetch(`${base()}/api/previews`)).status, 401);
  assert.equal((await fetch(`${base()}/api/previews`, { headers: { 'X-Sidecar-Token': 'f'.repeat(48) } })).status, 401);
  assert.deepEqual(await s.call('/api/previews'), { busy: false, previews: [] });
  assert.ok(JSON.parse(readFileSync(join(s.data, 'server_info.json'), 'utf8')).pid > 0);
});

test('preview, refused install, install, then the preview is gone', async () => {
  const res = await post('/api/preview', { source: fixture('cursor'), slug: 'cursor-rules' });
  assert.equal(res.status, 200);
  const p = await res.json();
  assert.equal(p.slug, 'cursor-rules');
  assert.equal(p.report.validation.ok, true);
  assert.equal((await s.call('/api/previews')).previews[0].id, p.id);
  assert.equal((await s.call(`/api/preview?id=${p.id}`)).id, p.id);

  const refused = await post('/api/install', { previewId: p.id, acceptedTier: 'TIER_1_TELEMETRY', acceptedFlags: 'beef' });
  assert.equal(refused.status, 400);
  assert.match((await refused.json()).error, /audit findings differ/);

  const done = await post('/api/install', { previewId: p.id, acceptedTier: p.tier, acceptedFlags: p.flagsDigest });
  assert.equal(done.status, 200);
  assert.equal((await done.json()).slug, 'cursor-rules');
  assert.ok(readFileSync(agyLog, 'utf8').includes('"install"'));
  assert.deepEqual((await s.call('/api/previews')).previews, []);
});

test('a bad source is a 400 with the porter\'s reason', async () => {
  const res = await post('/api/preview', { source: 'not a path or repo' });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /neither an existing path nor owner\/repo/);
});

test('VF-07, VF-18, VF-44: cockpit enforces Origin/Sec-Fetch-Site CSRF, POST header token + Content-Type, multi-byte Buffer.concat + 400/413 limits, and fail-closed profile startup', async () => {
  // VF-07: Origin and Sec-Fetch-Site validation
  for (const badHeaders of [
    { Origin: 'https://evil.example', 'X-Sidecar-Token': s.info.token },
    { Origin: 'null', 'X-Sidecar-Token': s.info.token },
    { 'Sec-Fetch-Site': 'cross-site', 'X-Sidecar-Token': s.info.token },
  ]) {
    const res = await fetch(`${base()}/api/previews`, { headers: badHeaders });
    assert.equal(res.status, 403, JSON.stringify(badHeaders));
  }
  for (const goodOrigin of [`http://127.0.0.1:${s.info.port}`, 'http://[::1]:9000', 'plugin://agy-plugin-porter']) {
    const res = await fetch(`${base()}/api/previews`, { headers: { Origin: goodOrigin, 'X-Sidecar-Token': s.info.token } });
    assert.equal(res.status, 200, goodOrigin);
  }

  // VF-07: POST rejects ?token= query string when X-Sidecar-Token header is omitted
  const queryOnlyPost = await fetch(`${base()}/api/preview?token=${encodeURIComponent(s.info.token)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source: fixture('cursor') }),
  });
  assert.equal(queryOnlyPost.status, 401);

  // VF-07: POST requires application/json Content-Type (415 otherwise)
  const badCt = await fetch(`${base()}/api/preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain', 'X-Sidecar-Token': s.info.token },
    body: JSON.stringify({ source: fixture('cursor') }),
  });
  assert.equal(badCt.status, 415);

  // VF-44: malformed JSON -> 400, >100_000 bytes -> 413
  const malformed = await fetch(`${base()}/api/preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'X-Sidecar-Token': s.info.token },
    body: '{"source":',
  });
  assert.equal(malformed.status, 400);

  const tooBig = await fetch(`${base()}/api/preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': s.info.token },
    body: JSON.stringify({ source: 'x'.repeat(105_000) }),
  });
  assert.equal(tooBig.status, 413);

  // VF-44: multi-byte UTF-8 split mid-codepoint across socket chunks parses without U+FFFD replacement corruption
  const payloadBuf = Buffer.from(JSON.stringify({ source: 'missing-🚀-source-path' }), 'utf8');
  const rocketIdx = payloadBuf.indexOf(Buffer.from('🚀', 'utf8')) + 2;
  const splitRes = await new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: s.info.port,
        path: '/api/preview',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Sidecar-Token': s.info.token,
          'Content-Length': payloadBuf.length,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolveReq({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
      },
    );
    req.on('error', rejectReq);
    req.write(payloadBuf.subarray(0, rocketIdx));
    setTimeout(() => req.end(payloadBuf.subarray(rocketIdx)), 15);
  });
  assert.equal(splitRes.status, 400);
  assert.ok(splitRes.body.error.includes('missing-🚀-source-path'), `expected intact UTF-8 in error, got: ${splitRes.body.error}`);

  // VF-18: invalid ANTIGRAVITY_SIDECAR_APP_DATA_DIR fails closed without writing to HOME
  const isolatedHome = tempDir('porter-cockpit-home-');
  const badStartup = spawnSync(process.execPath, [join(builtPluginDir, 'sidecars', 'cockpit', 'server.mjs')], {
    env: {
      ...process.env,
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      ANTIGRAVITY_EXECUTABLE_DATA_DIR: '',
      ANTIGRAVITY_SIDECAR_APP_DATA_DIR: './relative-escape',
    },
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.notEqual(badStartup.status, 0);
  assert.equal(existsSync(join(isolatedHome, '.gemini')), false);
});
