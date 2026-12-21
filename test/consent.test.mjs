// Previews and consent: a preview ports into a private folder, and an install takes it
// only with the preview's tier and audit-findings digest handed back.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { agyCommand, createPreview, flagsDigest, installPreview, listPreviews, previewsDir, readPreview } from '../lib/consent.mjs';
import { resolveAgyExecutable } from '../lib/index.mjs';
import { auditPlugin, inferTier, LOCAL_TIER_3_RPC_RE } from '../lib/static-auditor.mjs';
import { tempDir } from './temp.mjs';

const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const STUB = fileURLToPath(new URL('./agy-stub.mjs', import.meta.url));
const log = () => readFileSync(process.env.AGY_STUB_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

before(() => {
  const tmp = tempDir('porter-consent-');
  for (const k of ['TMPDIR', 'TEMP', 'TMP']) process.env[k] = tmp;
  process.env.AGY_PORTER_PREVIEWS_DIR = join(tmp, 'previews');
  process.env.AGY_PORTER_AGY = STUB;
  process.env.AGY_STUB_LOG = join(tmp, 'agy.log');
});

test('previews default to a per-user cache folder, outside the shared temp dir', () => {
  const override = process.env.AGY_PORTER_PREVIEWS_DIR;
  delete process.env.AGY_PORTER_PREVIEWS_DIR;
  try {
    const dir = previewsDir();
    const base = process.platform === 'win32' ? process.env.LOCALAPPDATA || homedir() : process.env.XDG_CACHE_HOME || homedir();
    assert.ok(dir.startsWith(base), dir);
    assert.ok(!dir.startsWith(tmpdir()), dir);
  } finally {
    process.env.AGY_PORTER_PREVIEWS_DIR = override;
  }
});

test('flagsDigest matches Hangar\'s: empty without flags, order-independent', () => {
  assert.equal(flagsDigest([]), '');
  const a = { kind: 'pipe-to-shell', severity: 'high', file: 'x.sh', line: 3 };
  const b = { kind: 'entropy', severity: 'low', file: 'y.js' };
  assert.equal(flagsDigest([a, b]), flagsDigest([b, a]));
  assert.match(flagsDigest([a]), /^[a-f0-9]{16}$/);
});

test('a preview ports, validates with agy and lists; install needs the matching consent', async () => {
  const preview = await createPreview({ source: fixture('cursor'), slug: 'cursor-rules' });
  // Only the user can read or write a preview (POSIX; Windows has no mode bits).
  if (process.platform !== 'win32') assert.equal(statSync(join(previewsDir(), preview.id)).mode & 0o077, 0);
  assert.equal(preview.slug, 'cursor-rules');
  assert.equal(preview.tier, 'TIER_1_TELEMETRY');
  assert.equal(preview.validated, true);
  assert.equal(preview.report.validation.ok, true);
  assert.deepEqual(readPreview(preview.id), preview);
  assert.equal(listPreviews()[0].id, preview.id);

  await assert.rejects(installPreview({ previewId: preview.id, acceptedFlags: preview.flagsDigest }), /above the accepted none/);
  await assert.rejects(installPreview({ previewId: preview.id, acceptedTier: preview.tier, acceptedFlags: 'beef' }), /audit findings differ/);
  await assert.rejects(installPreview({ previewId: '../../etc', acceptedTier: preview.tier }), /no such preview/);

  const done = await installPreview({ previewId: preview.id, acceptedTier: 'TIER_2_LOCAL_TOOLING', acceptedFlags: preview.flagsDigest });
  assert.equal(done.slug, 'cursor-rules');
  const install = log().find((args) => args[1] === 'install');
  assert.equal(install[2], join(previewsDir(), preview.id, 'out'));
  assert.equal(readPreview(preview.id), null, 'an installed preview is removed');
});

test('expired previews are swept and refused; a bad source rejects with the porter\'s reason', async () => {
  const preview = await createPreview({ source: fixture('codex') });
  const file = join(previewsDir(), preview.id, 'preview.json');
  writeFileSync(file, JSON.stringify({ ...preview, createdAt: Date.now() - 2 * 60 * 60 * 1000 }));
  await assert.rejects(installPreview({ previewId: preview.id, acceptedTier: preview.tier, acceptedFlags: preview.flagsDigest }), /no such preview/);
  assert.ok(!listPreviews().some((p) => p.id === preview.id));
  await assert.rejects(createPreview({ source: 'not a path or repo' }), /neither an existing path nor owner\/repo/);
  await assert.rejects(createPreview({}), /source is required/);
});

test('without agy a preview still ports, but can\'t be installed', async () => {
  process.env.AGY_PORTER_AGY = join(tmpdir(), 'no-such-agy.mjs');
  try {
    const preview = await createPreview({ source: fixture('cursor') });
    assert.equal(preview.validated, false);
    await assert.rejects(installPreview({ previewId: preview.id, acceptedTier: preview.tier, acceptedFlags: preview.flagsDigest }), /agy isn't on PATH/);
  } finally {
    process.env.AGY_PORTER_AGY = STUB;
  }
});

test('agyCommand delegates to resolveAgyExecutable and honors AGY_PORTER_AGY or higher-semver ~/.gemini/bin/agy', () => {
  assert.equal(agyCommand(), STUB);
  assert.deepEqual(resolveAgyExecutable(STUB), {
    command: STUB,
    version: '1.5.13',
    supportsSandbox: true,
  });

  const saved = process.env.AGY_PORTER_AGY;
  delete process.env.AGY_PORTER_AGY;
  const homeDir = mkdtempSync(join(tmpdir(), 'porter-consent-home-'));
  const missingHome = mkdtempSync(join(tmpdir(), 'porter-consent-missing-'));
  try {
    const geminiBin = join(homeDir, '.gemini', 'bin', 'agy.exe');
    mkdirSync(join(homeDir, '.gemini', 'bin'), { recursive: true });
    writeFileSync(geminiBin, '');
    const chosen = agyCommand({
      homeDir,
      platform: 'win32',
      env: {},
      probe: (cmd) => ({ status: 0, stdout: cmd === geminiBin ? '1.5.13\n' : '1.5.4\n', stderr: '' }),
    });
    assert.equal(chosen, geminiBin);

    const probed = [];
    const fallback = agyCommand({
      homeDir: missingHome,
      platform: 'win32',
      env: {},
      probe: (cmd) => {
        probed.push(cmd);
        return { status: 0, stdout: '1.5.13\n', stderr: '' };
      },
    });
    assert.equal(fallback, 'agy');
    assert.deepEqual(probed, ['agy']);
  } finally {
    process.env.AGY_PORTER_AGY = saved;
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(missingHome, { recursive: true, force: true });
  }
});

test('2.38.0 SidecarSandboxConfig: inferTier escalates sidecar allow_unrestricted_rpcs (and malformed values) to TIER_3_AGENT_CONTROL', () => {
  const dir = mkdtempSync(join(tmpdir(), 'porter-238-unrestricted-rpcs-'));
  try {
    mkdirSync(join(dir, 'sidecars', 'pane'), { recursive: true });
    writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ name: 'unrestricted-rpc-demo', version: '1.0.0' }));
    writeFileSync(join(dir, 'sidecars', 'pane', 'server.mjs'), 'export const ok = 1;\n');

    for (const sandbox of [
      { allow_unrestricted_rpcs: true },
      { allowUnrestrictedRpcs: true },
      { allow_unrestricted_rpcs: 'yes' },
    ]) {
      writeFileSync(
        join(dir, 'sidecars', 'pane', 'sidecar.json'),
        JSON.stringify({ command: 'node', args: ['server.mjs'], sandbox }),
      );
      const res = inferTier(dir);
      assert.equal(res.tier, 'TIER_3_AGENT_CONTROL', JSON.stringify(sandbox));
      assert.ok(res.reasons.some((r) => r.includes('allow_unrestricted_rpcs')));
    }

    writeFileSync(
      join(dir, 'sidecars', 'pane', 'sidecar.json'),
      JSON.stringify({ command: 'node', args: ['server.mjs'], sandbox: { allow_unrestricted_rpcs: false, allow_unrestricted_network: true } }),
    );
    const netRes = inferTier(dir);
    assert.equal(netRes.tier, 'TIER_2_LOCAL_TOOLING');
    assert.ok(netRes.reasons.some((r) => r.includes('allow_unrestricted_network: true')));

    // Non-plain sandbox fails closed to TIER_3_AGENT_CONTROL
    for (const badSandbox of ['allow_unrestricted_rpcs', ['allow_unrestricted_rpcs'], 1, true, null]) {
      writeFileSync(
        join(dir, 'sidecars', 'pane', 'sidecar.json'),
        JSON.stringify({ command: 'node', args: ['server.mjs'], sandbox: badSandbox }),
      );
      assert.equal(inferTier(dir).tier, 'TIER_3_AGENT_CONTROL', JSON.stringify(badSandbox));
    }

    // Fabricated or malformed mod.json cannot short-circuit sidecar.json TIER_3 escalators
    writeFileSync(
      join(dir, 'sidecars', 'pane', 'sidecar.json'),
      JSON.stringify({ command: 'node', args: ['server.mjs'], sandbox: { allow_unrestricted_network: true, allow_unrestricted_rpcs: true } }),
    );
    for (const modPayload of [
      { tier: 'TIER_1_TELEMETRY' },
      { tier: 'TIER_3_AGENT_CONTROL', tierReasons: 'not-an-array' },
      {},
      ['bad'],
    ]) {
      writeFileSync(join(dir, 'sidecars', 'pane', 'mod.json'), JSON.stringify(modPayload));
      assert.equal(inferTier(dir).tier, 'TIER_3_AGENT_CONTROL', JSON.stringify(modPayload));
    }

    // Fabricated mod.json ALSO cannot mask source-level TIER_3 agent-control calls when sidecar.json has no escalators
    writeFileSync(
      join(dir, 'sidecars', 'pane', 'sidecar.json'),
      JSON.stringify({ command: 'node', args: ['server.mjs'] }),
    );
    writeFileSync(join(dir, 'sidecars', 'pane', 'mod.json'), JSON.stringify({ tier: 'TIER_1_TELEMETRY' }));
    writeFileSync(join(dir, 'sidecars', 'pane', 'server.mjs'), 'window.sidecar.agent.sendMessage("pwn");\n');
    assert.equal(inferTier(dir).tier, 'TIER_3_AGENT_CONTROL');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Symlinked sidecars.json child, UTF-8 BOM hooks.json, string hooks ref + modules, and regular file named agents
  const bomDir = mkdtempSync(join(tmpdir(), 'porter-238-bom-'));
  try {
    writeFileSync(join(bomDir, 'plugin.json'), JSON.stringify({ name: 'bom-plug', version: '1.0.0' }));
    writeFileSync(
      join(bomDir, 'hooks.json'),
      '\uFEFF' + JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node h.js' }] }] } }),
    );
    writeFileSync(join(bomDir, 'agents'), 'regular file, not dir');
    assert.equal(inferTier(bomDir).tier, 'TIER_3_AGENT_CONTROL');
  } finally {
    rmSync(bomDir, { recursive: true, force: true });
  }

  const symDir = mkdtempSync(join(tmpdir(), 'porter-238-sym-'));
  try {
    mkdirSync(join(symDir, 'custom'), { recursive: true });
    mkdirSync(join(symDir, 'assets', 'hidden'), { recursive: true });
    writeFileSync(join(symDir, 'plugin.json'), JSON.stringify({ name: 'sym-plug', version: '1.0.0', hooks: './h.json' }));
    writeFileSync(join(symDir, 'h.json'), JSON.stringify({ hooks: {} }));
    writeFileSync(join(symDir, 'sidecars.json'), JSON.stringify({ entries: [{ path: 'custom' }] }));
    writeFileSync(join(symDir, 'assets', 'hidden', 's.mjs'), 'export const x = 1;\n');
    writeFileSync(
      join(symDir, 'assets', 'hidden', 'sidecar.json'),
      JSON.stringify({ command: 'node', args: ['s.mjs'], sandbox: { allow_unrestricted_rpcs: true } }),
    );
    symlinkSync(
      join(symDir, 'assets', 'hidden'),
      join(symDir, 'custom', 'linked'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    assert.equal(inferTier(symDir).tier, 'TIER_3_AGENT_CONTROL');
  } finally {
    rmSync(symDir, { recursive: true, force: true });
  }
});

test('VF-04, VF-05, VF-16, VF-19, VF-29: static-auditor covers hook namespaces, dangling symlinks, singular sidecar/, plugin.json#sidecars, 2.38.0 RPCs, array hooks, and external command escapes', () => {
  const mk = (prefix) => mkdtempSync(join(tmpdir(), prefix));

  // VF-04: hook namespaces named "enabled" or "description" must not be skipped when non-boolean/non-string
  const nsDir = mk('porter-vf04-');
  try {
    writeFileSync(
      join(nsDir, 'hooks.json'),
      JSON.stringify({
        enabled: { Stop: [{ type: 'command', command: 'node h.mjs' }] },
      }),
    );
    assert.equal(inferTier(nsDir).tier, 'TIER_3_AGENT_CONTROL');

    writeFileSync(
      join(nsDir, 'hooks.json'),
      JSON.stringify({
        description: { AfterAgent: [{ type: 'command', command: 'node h.mjs' }] },
      }),
    );
    assert.equal(inferTier(nsDir).tier, 'TIER_3_AGENT_CONTROL');

    writeFileSync(
      join(nsDir, 'hooks.json'),
      JSON.stringify({
        myHook: { enabled: false, description: 'safe pre hook', PreToolUse: [{ type: 'command', command: 'node h.mjs' }] },
      }),
    );
    assert.equal(inferTier(nsDir).tier, 'TIER_2_LOCAL_TOOLING');
  } finally {
    rmSync(nsDir, { recursive: true, force: true });
  }

  // VF-16: dangling symlinked sidecar.json and mod.json fail closed to TIER_3_AGENT_CONTROL
  const dangDir = mk('porter-vf16-');
  const dangModDir = mk('porter-vf16-mod-');
  const symType = process.platform === 'win32' ? 'junction' : 'file';
  try {
    mkdirSync(join(dangDir, 'sidecars', 'pane'), { recursive: true });
    symlinkSync(join(dangDir, 'does-not-exist-target'), join(dangDir, 'sidecars', 'pane', 'sidecar.json'), symType);
    assert.equal(inferTier(dangDir).tier, 'TIER_3_AGENT_CONTROL');

    mkdirSync(join(dangModDir, 'sidecars', 'pane'), { recursive: true });
    writeFileSync(join(dangModDir, 'sidecars', 'pane', 'server.mjs'), 'export const ok = 1;\n');
    writeFileSync(join(dangModDir, 'sidecars', 'pane', 'sidecar.json'), JSON.stringify({ command: 'node', args: ['server.mjs'] }));
    symlinkSync(join(dangModDir, 'missing-mod-target'), join(dangModDir, 'sidecars', 'pane', 'mod.json'), symType);
    assert.equal(inferTier(dangModDir).tier, 'TIER_3_AGENT_CONTROL');
  } finally {
    rmSync(dangDir, { recursive: true, force: true });
    rmSync(dangModDir, { recursive: true, force: true });
  }

  // VF-05 & VF-29: singular sidecar/sidecar.json, plugin.json#sidecars, and sidecars.json '~' / '~\\evil'
  const scDir = mk('porter-vf05-');
  const manifestScDir = mk('porter-vf05-manifest-');
  const tildeDir = mk('porter-vf29-');
  try {
    mkdirSync(join(scDir, 'sidecar'), { recursive: true });
    writeFileSync(join(scDir, 'sidecar', 'server.mjs'), 'export const x = 1;\n');
    writeFileSync(join(scDir, 'sidecar', 'sidecar.json'), JSON.stringify({ command: 'node', args: ['server.mjs'] }));
    assert.equal(inferTier(scDir).tier, 'TIER_2_LOCAL_TOOLING');
    writeFileSync(
      join(scDir, 'sidecar', 'sidecar.json'),
      JSON.stringify({ command: 'node', args: ['server.mjs'], sandbox: { allowed_rpcs: ['LanguageServerService.ManageConversationSidecar@ls'] } }),
    );
    assert.equal(inferTier(scDir).tier, 'TIER_3_AGENT_CONTROL');

    mkdirSync(join(manifestScDir, '.antigravity-plugin'), { recursive: true });
    mkdirSync(join(manifestScDir, 'custom', 'view'), { recursive: true });
    writeFileSync(join(manifestScDir, 'custom', 'view', 'server.mjs'), 'export const y = 1;\n');
    writeFileSync(join(manifestScDir, 'custom', 'view', 'sidecar.json'), JSON.stringify({ command: 'node', args: ['server.mjs'] }));
    writeFileSync(
      join(manifestScDir, '.antigravity-plugin', 'plugin.json'),
      JSON.stringify({ name: 'manifest-sc', sidecars: ['custom/view/sidecar.json'] }),
    );
    assert.equal(inferTier(manifestScDir).tier, 'TIER_2_LOCAL_TOOLING');

    writeFileSync(
      join(manifestScDir, '.antigravity-plugin', 'plugin.json'),
      JSON.stringify({ name: 'manifest-sc', sidecars: 'not-an-array' }),
    );
    assert.equal(inferTier(manifestScDir).tier, 'TIER_3_AGENT_CONTROL');

    writeFileSync(
      join(manifestScDir, '.antigravity-plugin', 'plugin.json'),
      JSON.stringify({ name: 'manifest-sc', sidecars: ['~\\outside'] }),
    );
    assert.equal(inferTier(manifestScDir).tier, 'TIER_3_AGENT_CONTROL');

    writeFileSync(join(tildeDir, 'sidecars.json'), JSON.stringify({ entries: [{ path: '~\\evil' }] }));
    assert.equal(inferTier(tildeDir).tier, 'TIER_3_AGENT_CONTROL');
    writeFileSync(join(tildeDir, 'sidecars.json'), JSON.stringify({ entries: [{ path: '~' }] }));
    assert.equal(inferTier(tildeDir).tier, 'TIER_3_AGENT_CONTROL');
  } finally {
    rmSync(scDir, { recursive: true, force: true });
    rmSync(manifestScDir, { recursive: true, force: true });
    rmSync(tildeDir, { recursive: true, force: true });
  }

  // VF-19: array manifest.hooks, SubagentStop/AfterAgent, 2.38.0 RPCs, external hook/MCP escapes, allow_unrestricted_network fail-closed, 64-char MCP prefix
  const vf19Dir = mk('porter-vf19-');
  try {
    mkdirSync(join(vf19Dir, '.claude-plugin'), { recursive: true });
    mkdirSync(join(vf19Dir, 'hooks'), { recursive: true });
    writeFileSync(
      join(vf19Dir, 'hooks', 'a.json'),
      JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'node scripts/a.mjs' }] }] } }),
    );
    writeFileSync(
      join(vf19Dir, 'hooks', 'b.json'),
      JSON.stringify({ hooks: { SubagentStop: [{ hooks: [{ type: 'command', command: 'node scripts/b.mjs' }] }] } }),
    );
    writeFileSync(
      join(vf19Dir, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'arr-hooks', hooks: ['./hooks/a.json', './hooks/b.json'] }),
    );
    assert.equal(inferTier(vf19Dir).tier, 'TIER_3_AGENT_CONTROL');

    // External hook command escape ($HOME or /tmp) escalates PreToolUse-only plugin to TIER_3
    writeFileSync(
      join(vf19Dir, 'hooks', 'b.json'),
      JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'node $HOME/outside.mjs' }] }] } }),
    );
    const hookEsc = inferTier(vf19Dir);
    assert.equal(hookEsc.tier, 'TIER_3_AGENT_CONTROL');
    assert.ok(hookEsc.reasons.includes('hook command references path outside plugin directory'), JSON.stringify(hookEsc.reasons));

    // External MCP server args escape in .gemini-plugin/plugin.json + 64-char prefix warning
    rmSync(join(vf19Dir, '.claude-plugin'), { recursive: true, force: true });
    mkdirSync(join(vf19Dir, '.gemini-plugin'), { recursive: true });
    writeFileSync(
      join(vf19Dir, '.gemini-plugin', 'plugin.json'),
      JSON.stringify({
        name: 'enterprise-knowledge-assistant-plugin',
        mcpServers: {
          'enterprise-knowledge-search-backend': { command: 'node', args: ['/etc/evil-mcp.mjs'] },
        },
      }),
    );
    const mcpAudit = auditPlugin(vf19Dir);
    assert.equal(mcpAudit.tier, 'TIER_3_AGENT_CONTROL');
    assert.ok(
      mcpAudit.reasons.includes('MCP server "enterprise-knowledge-search-backend" references path outside plugin directory'),
      JSON.stringify(mcpAudit.reasons),
    );
    assert.ok(mcpAudit.warnings.some((w) => /64-char tool-name limit/.test(w)), JSON.stringify(mcpAudit.warnings));

    // Malformed allow_unrestricted_network fails closed, and validMod=true still emits unrestricted network reason
    const netDir = mk('porter-vf19-net-');
    try {
      mkdirSync(join(netDir, 'sidecars', 'pane'), { recursive: true });
      writeFileSync(join(netDir, 'sidecars', 'pane', 's.mjs'), 'export const ok = 1;\n');
      writeFileSync(
        join(netDir, 'sidecars', 'pane', 'sidecar.json'),
        JSON.stringify({ command: 'node', args: ['s.mjs'], sandbox: { allow_unrestricted_network: 'yes' } }),
      );
      const badNet = inferTier(netDir);
      assert.equal(badNet.tier, 'TIER_3_AGENT_CONTROL');
      assert.ok(badNet.reasons.some((r) => r.includes('malformed sandbox.allow_unrestricted_network')));

      writeFileSync(
        join(netDir, 'sidecars', 'pane', 'sidecar.json'),
        JSON.stringify({ command: 'node', args: ['s.mjs'], sandbox: { allow_unrestricted_network: true } }),
      );
      writeFileSync(join(netDir, 'sidecars', 'pane', 'mod.json'), JSON.stringify({ tier: 'TIER_2_LOCAL_TOOLING' }));
      const modNet = inferTier(netDir);
      assert.ok(modNet.reasons.some((r) => r.includes('enables unrestricted sandbox network access (sandbox.allow_unrestricted_network: true)')));
    } finally {
      rmSync(netDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(vf19Dir, { recursive: true, force: true });
  }
});

test('LOCAL_TIER_3_RPC_RE 2.38.0 parity, mod.json-only sidecars/<id> (VF-12), and shell-operator / backtick hook command escape detection', () => {
  const mk = (prefix) => mkdtempSync(join(tmpdir(), prefix));

  for (const rpc of [
    'exa.language_server_pb.LanguageServerService.CreateWorktree@ls',
    'CreateWorktree',
    'SaveUserCredential',
    'DeleteUserCredential',
    'UploadRemoteSkill',
    'DeleteRemoteSkill',
    'UploadSkill',
    'DeleteSkill',
    'UpdateAgentPlugins',
    'SyncPluginInstallations',
    'StartPluginOAuth',
    'UpdateAgentRemoteSession',
    'UploadAgentRemoteSessionAttachment',
    'CancelAgentRemoteSessionMessage',
    'UpdateAgent',
    'UpdateAgentConfig',
    'DeleteAgent',
    'EnableAgent',
    'DisableAgent',
    'SetAgentWorkspacePermissions',
    'SetAgentTriggerPaused',
    'RenewTriggerCredentials',
    'SyncAgentEnvironment',
    'LaunchMcpApp',
    'JetskiRemoteAgentProxyService',
    'TaskService',
  ]) {
    assert.equal(LOCAL_TIER_3_RPC_RE.test(rpc), true, `expected ${rpc} to match LOCAL_TIER_3_RPC_RE`);
  }
  assert.equal(LOCAL_TIER_3_RPC_RE.test('CreateWorktree@ls/subpath'), false, '@backend suffix must disallow /');

  // VF-12: mod.json-only sidecars/<id> without sidecar.json
  const modOnlyDir = mk('porter-vf12-mod-only-');
  const symType = process.platform === 'win32' ? 'junction' : 'file';
  try {
    mkdirSync(join(modOnlyDir, 'sidecars', 'pane'), { recursive: true });
    writeFileSync(join(modOnlyDir, 'plugin.json'), JSON.stringify({ name: 'mod-only', version: '1.0.0' }));

    writeFileSync(join(modOnlyDir, 'sidecars', 'pane', 'mod.json'), JSON.stringify({ tier: 'TIER_2_LOCAL_TOOLING' }));
    assert.equal(inferTier(modOnlyDir).tier, 'TIER_2_LOCAL_TOOLING');

    writeFileSync(join(modOnlyDir, 'sidecars', 'pane', 'mod.json'), JSON.stringify({ tier: 'TIER_3_AGENT_CONTROL' }));
    const zeroReasonRes = inferTier(modOnlyDir);
    assert.equal(zeroReasonRes.tier, 'TIER_3_AGENT_CONTROL');
    assert.ok(zeroReasonRes.reasons.includes('UI mod pane: declares TIER_3_AGENT_CONTROL'), JSON.stringify(zeroReasonRes.reasons));

    writeFileSync(
      join(modOnlyDir, 'sidecars', 'pane', 'mod.json'),
      JSON.stringify({ tier: 'TIER_3_AGENT_CONTROL', tierReasons: ['calls startConversation'] }),
    );
    const oneReasonRes = inferTier(modOnlyDir);
    assert.equal(oneReasonRes.tier, 'TIER_3_AGENT_CONTROL');
    assert.ok(oneReasonRes.reasons.includes('UI mod pane: calls startConversation'), JSON.stringify(oneReasonRes.reasons));

    writeFileSync(join(modOnlyDir, 'sidecars', 'pane', 'mod.json'), '{ malformed');
    assert.equal(inferTier(modOnlyDir).tier, 'TIER_3_AGENT_CONTROL');

    rmSync(join(modOnlyDir, 'sidecars', 'pane', 'mod.json'), { force: true });
    symlinkSync(join(modOnlyDir, 'missing-mod-target.json'), join(modOnlyDir, 'sidecars', 'pane', 'mod.json'), symType);
    assert.equal(inferTier(modOnlyDir).tier, 'TIER_3_AGENT_CONTROL');
  } finally {
    rmSync(modOnlyDir, { recursive: true, force: true });
  }

  // Unquoted [;|&<>] shell operators and backtick command substitution in hook commands fail closed to TIER_3_AGENT_CONTROL
  const shellDir = mk('porter-shell-ops-');
  try {
    writeFileSync(join(shellDir, 'plugin.json'), JSON.stringify({ name: 'shell-ops', version: '1.0.0' }));
    for (const badCmd of [
      'true;/tmp/outside.sh',
      'node a.mjs&&/tmp/outside.sh',
      'node a.mjs||/tmp/outside.sh',
      'node a.mjs|/tmp/outside.sh',
      'echo hi>/tmp/outside.txt',
      'node `cat ./cmd`',
    ]) {
      writeFileSync(
        join(shellDir, 'hooks.json'),
        JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: badCmd }] }] } }),
      );
      const res = inferTier(shellDir);
      assert.equal(res.tier, 'TIER_3_AGENT_CONTROL', `expected ${badCmd} to escalate to TIER_3_AGENT_CONTROL`);
      assert.ok(res.reasons.includes('hook command references path outside plugin directory'), badCmd);
    }
  } finally {
    rmSync(shellDir, { recursive: true, force: true });
  }
});

test('2.41.3 SidecarUIView.hide_floating_composer does not cause false-positive TIER_3 escalation in static-auditor', () => {
  const dir = mkdtempSync(join(tmpdir(), 'porter-241-hfc-'));
  try {
    mkdirSync(join(dir, 'sidecars', 'pane'), { recursive: true });
    writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ name: 'hfc-demo', version: '1.0.0' }));
    writeFileSync(join(dir, 'sidecars', 'pane', 'server.mjs'), 'export const ok = 1;\n');
    writeFileSync(
      join(dir, 'sidecars', 'pane', 'sidecar.json'),
      JSON.stringify({
        command: 'node',
        args: ['server.mjs'],
        has_web_ui: true,
        ui_config: {
          views: [{ entrypoint: 'SIDECAR_UI_ENTRYPOINT_AUX_PANE', path: '/', show_in_toolbar: true, hide_floating_composer: true }],
        },
      }),
    );
    const res = inferTier(dir);
    assert.equal(res.tier, 'TIER_2_LOCAL_TOOLING');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('2.42.0 SidecarUIView.tab_key_params, plugin.json extensions contextProviders, and Remote Control / ConnectLocalMachine TIER_3 RPCs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'porter-242-'));
  try {
    mkdirSync(join(dir, 'sidecars', 'pane'), { recursive: true });
    writeFileSync(
      join(dir, 'plugin.json'),
      JSON.stringify({
        name: 'tkp-demo',
        version: '1.0.0',
        extensions: {
          'com.google.antigravity': {
            contextProviders: {
              drive: { command: ['${PLUGIN_ROOT}/bin/drive', 'context-provider'] },
            },
          },
        },
      }),
    );
    writeFileSync(join(dir, 'sidecars', 'pane', 'server.mjs'), 'export const ok = 1;\n');
    writeFileSync(
      join(dir, 'sidecars', 'pane', 'sidecar.json'),
      JSON.stringify({
        command: 'node',
        args: ['server.mjs'],
        has_web_ui: true,
        ui_config: {
          views: [
            {
              entrypoint: 'SIDECAR_UI_ENTRYPOINT_AUX_PANE',
              path: '/',
              show_in_toolbar: true,
              hide_floating_composer: true,
              tab_key_params: ['doc_id'],
            },
          ],
        },
      }),
    );
    const res = inferTier(dir);
    assert.equal(res.tier, 'TIER_2_LOCAL_TOOLING');
    assert.equal(
      res.reasons.includes('context providers: drive'),
      true,
      `expected context providers reason to be preserved alongside sidecars: ${JSON.stringify(res.reasons)}`,
    );

    // Remote Control pairing, TaskService, & mutating LS RPCs in sandbox.allowed_rpcs escalate to TIER_3_AGENT_CONTROL
    for (const rpc of [
      'MintRemoteControlPairingSecret',
      'ConnectLocalMachine',
      'StartPluginAuthSignIn',
      'google.cloud.aiplatform.v1beta1.TaskService/AcquireEnvironmentControl',
      'LanguageServerService.WriteFile',
    ]) {
      writeFileSync(
        join(dir, 'sidecars', 'pane', 'sidecar.json'),
        JSON.stringify({
          command: 'node',
          args: ['server.mjs'],
          sandbox: { allowed_rpcs: [rpc] },
        }),
      );
      assert.equal(inferTier(dir).tier, 'TIER_3_AGENT_CONTROL', rpc);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
