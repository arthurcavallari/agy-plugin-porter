// Scans a ported plugin dir before it's installed. It strips Unicode tag
// characters (U+E0000–E007F, invisible prompt-injection carriers), flags risky
// patterns, checks agy's rule and skill size limits, and infers the capability
// tier with the same names and meaning as Hangar's TIER_*.
import { closeSync, constants, existsSync, fstatSync, ftruncateSync, lstatSync, openSync, readdirSync, readFileSync, writeSync } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve, win32 } from 'node:path';

import { TIER_3_RPC_RE, inferPluginTier, scanSidecarCapabilities, stripCommentsForScan } from 'antigravity-sidecar-kit/scanner';

import { extractServerMap } from './manifest-sanitizer.mjs';
import { RULE_BYTES, RULES_BUDGET_TOKENS } from './rules-compiler.mjs';
import { splitFrontmatter } from './yaml-lite.mjs';

export const TIERS = ['TIER_1_TELEMETRY', 'TIER_2_LOCAL_TOOLING', 'TIER_3_AGENT_CONTROL'];
export { TIER_3_RPC_RE };
export const LOCAL_TIER_3_RPC_RE =
  /(?:^|[/.])(?:\*|LanguageServerService|JetskiRemoteAgentProxyService|TaskService|ConversationService|StartCascade|SendUserCascadeMessage|SendAgentMessage|SendAllQueuedMessages|ForkConversation|DeleteCascadeTrajectory|RevertToCascadeStep|HandleCascadeUserInteraction|CancelCascadeInvocation|CancelCascadeSteps|ForceStopCascadeTree|CreateConversation|UpdateConversation|DeleteConversation|CreateAgentRemoteSession|AppendAgentRemoteSessionMessage|UpdateAgentRemoteSession|UploadAgentRemoteSessionAttachment|CancelAgentRemoteSessionMessage|SetAgentRemoteSessionFollower|NotifyAgentRemoteSessionFollowers|CreateRemoteAgent|UpdateAgent|UpdateAgentConfig|DeleteAgent|EnableAgent|DisableAgent|SetAgentWorkspacePermissions|SetAgentTriggerPaused|RenewTriggerCredentials|SyncAgentEnvironment|ConnectLocalMachine|ClaimTaskLease|ReleaseTaskLease|MintRemoteControlPairingSecret|ResolveRemoteControlPairing|RotateRemoteControlHostIdentity|DisconnectRemoteControlSession|UnpairRemoteControlDevice|PauseRemoteControl|CreateTerminal|SendTerminalInput|ManageSidecar|ManageConversationSidecar|RunCommand|InstallCustomization|DeletePlugin|UploadRemoteSkill|DeleteRemoteSkill|UploadSkill|DeleteSkill|UpdateAgentPlugins|SyncPluginInstallations|StartPluginOAuth|StartPluginAuthSignIn|SignInPluginAuthProvider|SignOutPluginAuthProvider|SetDefaultPluginAuthAccount|SetPluginAuthAccountLabel|SaveRemoteUserCredential|DeleteRemoteUserCredential|SaveUserCredential|DeleteUserCredential|SetGeminiApiKey|ClaimBankedQuotaReset|CreateWorktree|DeleteWorktree|CreateCitcWorkspace|OpenRiftWorkspace|CallMcpTool|CallMcpAppTool|LaunchMcpApp|UpdateProject|JetboxWriteState|ToggleMcpServer|UpdatePermissionSettings|RevokePluginPermissionGrant)(?:@[^\s/]+)?$/i;
const PLUGIN_MANIFESTS = [
  'plugin.json',
  '.antigravity-plugin/plugin.json',
  '.gemini-plugin/plugin.json',
  '.claude-plugin/plugin.json',
  'gemini-extension.json',
];
const MAX_SCAN_BYTES = 1_000_000;
const BINARY_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.pdf', '.zip', '.gz', '.wasm', '.woff', '.woff2', '.ttf', '.exe', '.dll', '.so', '.dylib']);
const SKIP_DIRS = new Set(['.git', 'node_modules']);

const TAGS = /[\u{E0000}-\u{E007F}]/gu;
const BIDI = /[\u202A-\u202E\u2066-\u2069]/;
const PATTERNS = [
  ['pipe-to-shell', 'high', /\b(curl|wget)\b[^\n|]*\|\s*(sudo\s+)?(ba|z|da|k)?sh\b/i],
  ['pipe-to-shell', 'high', /\b(iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^\n|]*\|\s*(iex|Invoke-Expression)\b/i],
  ['decode-and-exec', 'high', /base64\s+(-d|--decode)\b[^\n]*\|\s*(ba|z)?sh\b/i],
  ['decode-and-exec', 'high', /\b(eval|exec|Function)\s*\(\s*(atob|Buffer\.from|base64\.b64decode)\s*\(/],
  ['decode-and-exec', 'high', /FromBase64String\([^\n]*\)[^\n]*(iex|Invoke-Expression)/i],
  ['encoded-powershell', 'high', /\bpowershell(\.exe)?\b[^\n]*\s-(e|ec|enc|encodedcommand)\s+[A-Za-z0-9+/=]{20,}/i],
];
const TOKEN = /[A-Za-z0-9+/=_-]{40,}/g;

export function shannon(s) {
  const counts = {};
  for (const c of s) counts[c] = (counts[c] ?? 0) + 1;
  return Object.values(counts).reduce((h, n) => h - (n / s.length) * Math.log2(n / s.length), 0);
}

// A long token that reads like a key or an encoded payload, not like an
// alphabet table, a URL path or a subresource-integrity hash.
export function looksRandom(token, before = '') {
  if (shannon(token) <= 4.5) return false;
  if (!/[A-Z]/.test(token) || !/[a-z]/.test(token) || !/\d/.test(token)) return false;
  if (/sha(256|384|512)-$/.test(before) || /^sha(256|384|512)-/.test(token)) return false;
  if ((token.match(/\//g) ?? []).length >= 2 && !/[+=]/.test(token)) return false;
  for (let i = 0, run = 1; i < token.length - 1; i++) {
    run = token.charCodeAt(i + 1) === token.charCodeAt(i) + 1 ? run + 1 : 1;
    if (run >= 6) return false;
  }
  return true;
}

function* walk(dir, rel = '') {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    let lst;
    try { lst = lstatSync(full); } catch { continue; }
    if (lst.isSymbolicLink()) continue;
    const path = rel ? `${rel}/${entry}` : entry;
    if (lst.isDirectory()) yield* walk(full, path);
    else if (lst.isFile()) yield { full, path };
  }
}

const lineOf = (text, index) => text.slice(0, index).split('\n').length;

export function auditText(path, text) {
  const flags = [];
  for (const [kind, severity, re] of PATTERNS) {
    const m = re.exec(text);
    if (m) flags.push({ kind, severity, file: path, line: lineOf(text, m.index), excerpt: m[0].slice(0, 120) });
  }
  if (BIDI.test(text)) flags.push({ kind: 'bidi-control', severity: 'medium', file: path, line: lineOf(text, text.search(BIDI)) });
  // Lockfiles and source maps are full of hashes; skip them for entropy.
  if (!/(\.lock|lock\.json|\.map)$/i.test(path)) {
    for (const m of text.matchAll(TOKEN)) {
      if (looksRandom(m[0], text.slice(Math.max(0, m.index - 7), m.index))) {
        flags.push({ kind: 'high-entropy', severity: 'medium', file: path, line: lineOf(text, m.index), excerpt: `${m[0].slice(0, 12)}…` });
        break;
      }
    }
  }
  return flags;
}

function isPlainObj(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function readJsonChecked(file) {
  let fd = -1;
  let raw = '';
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return { exists: false, valid: false, value: null, isSymlink: false };
    }
    raw = readFileSync(fd, 'utf8');
  } catch (err) {
    if (err?.code === 'ELOOP' || err?.code === 'EMLINK') {
      return { exists: true, valid: false, value: null, isSymlink: true };
    }
    let isSymlink = false;
    try {
      isSymlink = lstatSync(file).isSymbolicLink();
    } catch {}
    if (isSymlink) {
      return { exists: true, valid: false, value: null, isSymlink: true };
    }
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR' || err?.code === 'EISDIR') {
      return { exists: false, valid: false, value: null, isSymlink: false };
    }
    try {
      const lst = lstatSync(file);
      if (lst.isDirectory()) return { exists: false, valid: false, value: null, isSymlink: false };
      return { exists: true, valid: false, value: null, isSymlink: false };
    } catch {
      return { exists: false, valid: false, value: null, isSymlink: false };
    }
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
  try {
    if (lstatSync(file).isSymbolicLink()) {
      return { exists: true, valid: false, value: null, isSymlink: true };
    }
  } catch {}
  try {
    return { exists: true, valid: true, value: JSON.parse(raw.replace(/^\uFEFF/, '')), isSymlink: false };
  } catch {
    return { exists: true, valid: false, value: null, isSymlink: false };
  }
}

function readJsonIf(file) {
  const r = readJsonChecked(file);
  return r.valid ? r.value : null;
}

function collectHookEvents(obj, events, state = { hasModules: false, hookCommands: [] }) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return state;
  state.hookCommands ??= [];
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'enabled' && typeof v === 'boolean') continue;
    if (k === 'description' && typeof v === 'string') continue;
    if (k === 'modules') {
      if (!Array.isArray(v) || v.length > 0) state.hasModules = true;
      continue;
    }
    if (Array.isArray(v)) {
      events.add(k);
      for (const item of v) {
        if (isPlainObj(item)) {
          if (typeof item.command === 'string') state.hookCommands.push(item.command);
          if (Array.isArray(item.hooks)) {
            for (const sub of item.hooks) {
              if (isPlainObj(sub) && typeof sub.command === 'string') {
                state.hookCommands.push(sub.command);
              }
            }
          }
        }
      }
    } else if (v && typeof v === 'object') {
      collectHookEvents(v, events, state);
    }
  }
  return state;
}

const ROOT_VAR_RE =
  /\$\{(?:PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT|GEMINI_PLUGIN_PATH|extensionPath)\}|\$(?:PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT|GEMINI_PLUGIN_PATH|extensionPath)(?![A-Za-z0-9_])|%(?:PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT|GEMINI_PLUGIN_PATH|extensionPath)%/g;
const ROOT_VAR_TEST_RE =
  /\$\{(?:PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT|GEMINI_PLUGIN_PATH|extensionPath)\}|\$(?:PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT|GEMINI_PLUGIN_PATH|extensionPath)(?![A-Za-z0-9_])|%(?:PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT|GEMINI_PLUGIN_PATH|extensionPath)%/;
const DATA_VAR_RE =
  /\$\{(?:PLUGIN_DATA|CLAUDE_PLUGIN_DATA)\}|\$(?:PLUGIN_DATA|CLAUDE_PLUGIN_DATA)(?![A-Za-z0-9_])|%(?:PLUGIN_DATA|CLAUDE_PLUGIN_DATA)%/g;
const DATA_VAR_TEST_RE =
  /\$\{(?:PLUGIN_DATA|CLAUDE_PLUGIN_DATA)\}|\$(?:PLUGIN_DATA|CLAUDE_PLUGIN_DATA)(?![A-Za-z0-9_])|%(?:PLUGIN_DATA|CLAUDE_PLUGIN_DATA)%/;
const ALLOWED_VAR_STRIP_RE =
  /\$\{(?:PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT|GEMINI_PLUGIN_PATH|extensionPath|PLUGIN_DATA|CLAUDE_PLUGIN_DATA|\/)\}|\$(?:PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT|GEMINI_PLUGIN_PATH|extensionPath|PLUGIN_DATA|CLAUDE_PLUGIN_DATA)(?![A-Za-z0-9_])|%(?:PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT|GEMINI_PLUGIN_PATH|extensionPath|PLUGIN_DATA|CLAUDE_PLUGIN_DATA)%/g;
const UNVERIFIED_VAR_RE = /\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*|%[A-Za-z_][A-Za-z0-9_()]*%|\$\(|`/;

function stripOuterQuotes(raw) {
  const trimmed = String(raw ?? '').trim();
  let start = 0;
  let end = trimmed.length;
  const isQuote = (code) => code === 34 || code === 39;
  while (start < end && isQuote(trimmed.charCodeAt(start))) start++;
  while (end > start && isQuote(trimmed.charCodeAt(end - 1))) end--;
  return trimmed.slice(start, end).trim();
}

function tokenizeCommandLine(cmdStr) {
  if (typeof cmdStr !== 'string' || !cmdStr.trim()) return [];
  return cmdStr.match(/(?:[^\s"';|&<>]+|"[^"]*"|'[^']*')+/g) || [];
}

function isWithinRoot(rootPath, candidatePath) {
  const rel = relative(rootPath, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function hasUnverifiedVar(str) {
  return UNVERIFIED_VAR_RE.test(str.replace(ALLOWED_VAR_STRIP_RE, ''));
}

function expandedStaysContained(rawStr, resolvedRoot) {
  const norm = rawStr.replace(/\$\{\/\}/g, '/');
  if (hasUnverifiedVar(norm)) return false;
  const syntheticDataRoot = join(resolvedRoot, '__agy_plugin_data__');
  const hasRoot = ROOT_VAR_TEST_RE.test(norm);
  const hasData = DATA_VAR_TEST_RE.test(norm);
  const expanded = norm.replace(ROOT_VAR_RE, resolvedRoot).replace(DATA_VAR_RE, syntheticDataRoot);
  if (hasData && !hasRoot) {
    return isWithinRoot(syntheticDataRoot, resolve(syntheticDataRoot, expanded));
  }
  return isWithinRoot(resolvedRoot, resolve(resolvedRoot, expanded));
}

function pathFieldEscapesPlugin(rawPath, resolvedRoot) {
  if (typeof rawPath !== 'string') return true;
  const cleaned = stripOuterQuotes(rawPath).replace(/\$\{\/\}/g, '/');
  if (!cleaned || cleaned.includes('\0') || cleaned.startsWith('~') || hasUnverifiedVar(cleaned)) return true;
  if (ROOT_VAR_TEST_RE.test(cleaned) || DATA_VAR_TEST_RE.test(cleaned)) {
    return !expandedStaysContained(cleaned, resolvedRoot);
  }
  if (isAbsolute(cleaned) || win32.isAbsolute(cleaned)) return true;
  return !isWithinRoot(resolvedRoot, resolve(resolvedRoot, cleaned));
}

function commandFieldEscapesPlugin(rawCmd, resolvedRoot) {
  if (typeof rawCmd !== 'string') return true;
  const cleaned = stripOuterQuotes(rawCmd).replace(/\$\{\/\}/g, '/');
  if (!cleaned) return false;
  if (cleaned.includes('\0') || cleaned.startsWith('~') || hasUnverifiedVar(cleaned)) return true;
  if (/[\s;|&<>]/.test(cleaned)) {
    const inner = tokenizeCommandLine(cleaned);
    if (inner.length === 0) return true;
    if (
      (inner.length > 1 || stripOuterQuotes(inner[0]) !== cleaned) &&
      inner.some((tok, idx) =>
        idx === 0
          ? commandFieldEscapesPlugin(tok, resolvedRoot) || argTokenEscapesPlugin(tok, resolvedRoot)
          : argTokenEscapesPlugin(tok, resolvedRoot),
      )
    ) {
      return true;
    }
  }
  if (ROOT_VAR_TEST_RE.test(cleaned) || DATA_VAR_TEST_RE.test(cleaned)) {
    return !expandedStaysContained(cleaned, resolvedRoot);
  }
  const isPathLike =
    cleaned.includes('/') ||
    cleaned.includes('\\') ||
    cleaned.startsWith('.') ||
    win32.isAbsolute(cleaned);
  if (!isPathLike) return false;
  if (isAbsolute(cleaned) || win32.isAbsolute(cleaned)) return true;
  return !isWithinRoot(resolvedRoot, resolve(resolvedRoot, cleaned));
}

function argTokenEscapesPlugin(rawToken, resolvedRoot) {
  if (typeof rawToken !== 'string') return true;
  if (!rawToken.trim()) return false;
  let cleaned = stripOuterQuotes(rawToken).replace(/\$\{\/\}/g, '/');
  if (!cleaned) return false;
  if ((cleaned.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(cleaned)) && cleaned.includes('=')) {
    cleaned = stripOuterQuotes(cleaned.slice(cleaned.indexOf('=') + 1));
    if (!cleaned) return false;
  }
  if (cleaned.includes('\0')) return true;
  if (!/\s/.test(cleaned) && /^https?:\/\//i.test(cleaned) && !/[;|<>`]/.test(cleaned)) {
    return hasUnverifiedVar(cleaned);
  }
  if (/[\s;|&<>]/.test(cleaned)) {
    const inner = tokenizeCommandLine(cleaned);
    if (
      (inner.length > 1 || (inner.length === 1 && stripOuterQuotes(inner[0]) !== cleaned)) &&
      inner.some((sub) => argTokenEscapesPlugin(sub, resolvedRoot))
    ) {
      return true;
    }
  }
  if (/^https?:\/\//i.test(cleaned)) return hasUnverifiedVar(cleaned);
  if (/^file:/i.test(cleaned)) return true;
  if (hasUnverifiedVar(cleaned)) return true;
  if (ROOT_VAR_TEST_RE.test(cleaned) || DATA_VAR_TEST_RE.test(cleaned)) {
    return !expandedStaysContained(cleaned, resolvedRoot);
  }
  if (/^\/[a-z0-9?]{1,2}$/i.test(cleaned)) return false;
  if (cleaned.startsWith('~') || cleaned.startsWith('/') || /^(?:[a-z]:[\\/]|\\\\)/i.test(cleaned)) return true;
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(cleaned)) {
    return !isWithinRoot(resolvedRoot, resolve(resolvedRoot, cleaned));
  }
  return false;
}

// TIER_2: anything that runs a local command (hooks, stdio MCP servers, sidecars) or renders SEP-1865 MCP App views.
// TIER_3: subagents, hooks that steer the agent loop (Stop, SubagentStop, PostInvocation, AfterAgent), or MCP App views that post agent-steering messages.
const MCP_APP_CODE_EXT = /\.(?:m?[jt]sx?|cjs|cts|py|html?)$/i;
const MCP_APP_SKIP_PATH = /^(?:\.[^/]+\/)?(?:skills|rules|agents|commands)\//i;
const MCP_APP_MARKERS = [
  /\bui:\/\/[a-z0-9._-]+/i,
  /text\/html\s*;\s*profile=mcp-app/i,
  /@modelcontextprotocol\/ext-apps/,
];
const MCP_APP_MESSAGE_MARKERS = [
  /\bui\/message\b/,
  /com\.google\.antigravity\/message/,
];
const MAX_MCP_APP_SCAN_BYTES = 5_000_000;
const STANDALONE_SIDECAR_ONLY_REASON_RE =
  /^(?:non-Node sidecar command \(|includes MCP server or stdio bridge$|imports child_process in runtime source$)/;

function resolvePluginRelRef(pluginRoot, rawRef) {
  const rawClean = typeof rawRef === 'string' ? rawRef.trim() : '';
  const clean = rawClean
    .replace(/\$\{\/\}/g, '/')
    .replace(/^(?:\$\{(?:PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT|GEMINI_PLUGIN_PATH|extensionPath)\}|\$(?:PLUGIN_ROOT|CLAUDE_PLUGIN_ROOT|GEMINI_PLUGIN_PATH|extensionPath)(?=[\\/]))[\\/]?/, './');
  if (!clean || clean.startsWith('~') || isAbsolute(clean) || win32.isAbsolute(clean) || hasUnverifiedVar(clean)) {
    return { ok: false, path: '' };
  }
  const abs = resolve(pluginRoot, clean);
  const rel = relative(pluginRoot, abs);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    return { ok: false, path: abs };
  }
  let cur = pluginRoot;
  for (const seg of rel.split(/[\\/]+/).filter(Boolean)) {
    cur = join(cur, seg);
    try {
      if (lstatSync(cur).isSymbolicLink()) return { ok: false, path: abs };
    } catch {
      return { ok: false, path: abs };
    }
  }
  return { ok: true, path: abs };
}

function collectMcpServers(pluginDir, failReasons = null) {
  const resolvedRoot = resolve(pluginDir);
  const mcpMap = {};
  for (const rel of ['mcp_config.json', '.mcp.json', 'mcp.json']) {
    const chk = readJsonChecked(join(resolvedRoot, rel));
    if (!chk.exists) continue;
    if (!chk.valid || !isPlainObj(chk.value)) {
      failReasons?.push(`${rel} is malformed or unverified`);
      continue;
    }
    Object.assign(mcpMap, extractServerMap(chk.value));
  }
  for (const rel of PLUGIN_MANIFESTS) {
    const chk = readJsonChecked(join(resolvedRoot, rel));
    if (!chk.exists) continue;
    if (!chk.valid || !isPlainObj(chk.value)) {
      failReasons?.push(`${rel} is malformed or unverified`);
      continue;
    }
    const manifest = chk.value;
    if (typeof manifest.mcpServers === 'string') {
      const ref = resolvePluginRelRef(resolvedRoot, manifest.mcpServers);
      if (!ref.ok) {
        failReasons?.push(`${rel} mcpServers references external, missing, or symlinked path "${manifest.mcpServers}"`);
      } else {
        const refChk = readJsonChecked(ref.path);
        if (!refChk.valid || !isPlainObj(refChk.value)) {
          failReasons?.push(`${rel} mcpServers file "${manifest.mcpServers}" is malformed or unverified`);
        } else {
          Object.assign(mcpMap, extractServerMap(refChk.value));
        }
      }
    } else if (isPlainObj(manifest.mcpServers)) {
      Object.assign(mcpMap, extractServerMap({ mcpServers: manifest.mcpServers }));
    } else if (manifest.mcpServers !== undefined) {
      failReasons?.push(`${rel} mcpServers field is malformed`);
    }
  }
  return Object.entries(mcpMap);
}

export function detectMcpAppSignals(pluginDir, servers = collectMcpServers(pluginDir)) {
  if (!servers.length || !existsSync(pluginDir)) return { hasMcpApp: false, hasUiMessage: false };
  let hasMcpApp = false;
  let hasUiMessage = false;
  for (const { full, path } of walk(pluginDir)) {
    if (!MCP_APP_CODE_EXT.test(path) || MCP_APP_SKIP_PATH.test(path)) continue;
    let buf;
    try {
      const fd = openSync(full, 'r');
      try {
        if (fstatSync(fd).size > MAX_MCP_APP_SCAN_BYTES) continue;
        buf = readFileSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch {
      continue;
    }
    if (buf.includes(0)) continue;
    const text = stripCommentsForScan(buf.toString('utf8'), path);
    if (!hasMcpApp && MCP_APP_MARKERS.some((re) => re.test(text))) hasMcpApp = true;
    if (!hasUiMessage && MCP_APP_MESSAGE_MARKERS.some((re) => re.test(text))) hasUiMessage = true;
    if (hasMcpApp && hasUiMessage) break;
  }
  return { hasMcpApp, hasUiMessage: hasMcpApp && hasUiMessage };
}

function collectPluginSidecars(pluginDir) {
  const found = [];
  const seen = new Set();
  let externalReason = '';
  const resolvedPluginRoot = resolve(pluginDir);

  const addSidecar = (id, dir, isPluginRoot = false) => {
    const resolvedDir = resolve(dir);
    if (seen.has(resolvedDir)) return false;
    const manifestPath = join(resolvedDir, 'sidecar.json');
    const modPath = join(resolvedDir, 'mod.json');
    const manifestChk = readJsonChecked(manifestPath);
    const modChk = readJsonChecked(modPath);
    const hasSidecarJson = manifestChk.exists;
    const hasModJson = modChk.exists;
    if (!hasSidecarJson && (isPluginRoot || !hasModJson)) return false;
    seen.add(resolvedDir);
    if (manifestChk.isSymlink) {
      externalReason ||= `sidecar ${id}: sidecar.json is a symbolic link`;
    }
    if (modChk.isSymlink) {
      externalReason ||= `sidecar ${id}: mod.json is a symbolic link`;
    }
    found.push({
      id,
      dir: resolvedDir,
      isPluginRoot,
      hasSidecarJson,
      manifest: hasSidecarJson && manifestChk.valid ? manifestChk.value : null,
      hasModJson,
      mod: hasModJson && modChk.valid ? modChk.value : null,
    });
    return true;
  };

  if (readJsonChecked(join(resolvedPluginRoot, 'sidecar.json')).exists) {
    const pluginManifest = readJsonIf(join(resolvedPluginRoot, 'plugin.json'));
    addSidecar(pluginManifest?.name || basename(resolvedPluginRoot) || 'root', resolvedPluginRoot, true);
  }

  const singularSidecarDir = join(resolvedPluginRoot, 'sidecar');
  try {
    const singularStat = lstatSync(singularSidecarDir);
    if (singularStat.isSymbolicLink()) {
      externalReason ||= 'sidecar directory is a symbolic link';
    } else if (singularStat.isDirectory() && readJsonChecked(join(singularSidecarDir, 'sidecar.json')).exists) {
      addSidecar('sidecar', singularSidecarDir, false);
    }
  } catch {}

  const sidecarsDir = join(resolvedPluginRoot, 'sidecars');
  try {
    const sidecarsStat = lstatSync(sidecarsDir);
    if (sidecarsStat.isSymbolicLink()) {
      externalReason ||= 'sidecars directory is a symbolic link';
    } else if (sidecarsStat.isDirectory()) {
      for (const d of readdirSync(sidecarsDir)) {
        const subDir = join(sidecarsDir, d);
        try {
          const subStat = lstatSync(subDir);
          if (subStat.isSymbolicLink()) {
            externalReason ||= `sidecars/${d} is a symbolic link`;
          } else if (subStat.isDirectory()) {
            addSidecar(d, subDir, false);
          }
        } catch {}
      }
    }
  } catch {}

  for (const relManifest of ['plugin.json', '.gemini-plugin/plugin.json', '.antigravity-plugin/plugin.json']) {
    const pChk = readJsonChecked(join(resolvedPluginRoot, relManifest));
    if (!pChk.valid || !isPlainObj(pChk.value) || pChk.value.sidecars === undefined) continue;
    if (!Array.isArray(pChk.value.sidecars)) {
      externalReason ||= `${relManifest} sidecars field is malformed`;
      continue;
    }
    for (const rawEntry of pChk.value.sidecars) {
      const rawStr = typeof rawEntry === 'string'
        ? rawEntry
        : (isPlainObj(rawEntry) && typeof rawEntry.path === 'string' ? rawEntry.path : '');
      const rawPath = rawStr.trim();
      if (!rawPath || rawPath.startsWith('~') || isAbsolute(rawPath) || win32.isAbsolute(rawPath)) {
        externalReason ||= `${relManifest} sidecars references external sidecar path "${rawPath || '(invalid)'}"`;
        continue;
      }
      const dirRel = /^sidecar\.json$/i.test(rawPath) ? '.' : rawPath.replace(/[/\\]sidecar\.json$/i, '');
      const entryAbs = resolve(resolvedPluginRoot, dirRel || '.');
      const rel = relative(resolvedPluginRoot, entryAbs);
      if (rel.startsWith('..') || isAbsolute(rel)) {
        externalReason ||= `${relManifest} sidecars references path outside plugin ("${rawPath}")`;
        continue;
      }
      let badTarget = false;
      try {
        let hasSymlinkSegment = lstatSync(entryAbs).isSymbolicLink();
        if (!hasSymlinkSegment && rel !== '') {
          let cur = resolvedPluginRoot;
          for (const seg of rel.split(/[\\/]+/).filter(Boolean)) {
            cur = join(cur, seg);
            if (lstatSync(cur).isSymbolicLink()) {
              hasSymlinkSegment = true;
              break;
            }
          }
        }
        if (hasSymlinkSegment) {
          externalReason ||= `${relManifest} sidecars references symbolic link "${rawPath}"`;
          badTarget = true;
        } else if (!lstatSync(entryAbs).isDirectory()) {
          externalReason ||= `${relManifest} sidecars target "${rawPath}" is not a directory`;
          badTarget = true;
        }
      } catch {
        externalReason ||= `${relManifest} sidecars references missing path "${rawPath}"`;
        badTarget = true;
      }
      if (badTarget) continue;
      if (!readJsonChecked(join(entryAbs, 'sidecar.json')).exists) {
        externalReason ||= `${relManifest} sidecars target "${rawPath}" is missing sidecar.json`;
        continue;
      }
      addSidecar(basename(entryAbs) || 'root', entryAbs, rel === '');
    }
  }

  const sidecarsCfgPath = join(resolvedPluginRoot, 'sidecars.json');
  const sidecarsCfgChk = readJsonChecked(sidecarsCfgPath);
  if (sidecarsCfgChk.exists) {
    const cfg = sidecarsCfgChk.value;
    const isPlain = sidecarsCfgChk.valid && isPlainObj(cfg);
    if (!isPlain) {
      externalReason = externalReason || 'sidecars.json is malformed or unverified';
    } else if (cfg.inherits !== undefined && (!Array.isArray(cfg.inherits) || cfg.inherits.length > 0)) {
      externalReason = externalReason || 'sidecars.json inherits external configuration';
    } else if (cfg.entries !== undefined && !Array.isArray(cfg.entries)) {
      externalReason = externalReason || 'sidecars.json entries is malformed';
    } else if (Array.isArray(cfg.entries)) {
      for (const entry of cfg.entries) {
        const rawPath = typeof entry?.path === 'string' ? entry.path.trim() : '';
        if (!rawPath || rawPath.startsWith('~') || isAbsolute(rawPath) || win32.isAbsolute(rawPath)) {
          externalReason = externalReason || `sidecars.json references external sidecar path "${rawPath || '(invalid)'}"`;
          continue;
        }
        const entryAbs = resolve(resolvedPluginRoot, rawPath);
        const rel = relative(resolvedPluginRoot, entryAbs);
        if (rel.startsWith('..') || isAbsolute(rel) || !existsSync(entryAbs)) {
          externalReason = externalReason || `sidecars.json references path outside or missing from plugin ("${rawPath}")`;
          continue;
        }
        try {
          let hasSymlinkSegment = lstatSync(entryAbs).isSymbolicLink();
          if (!hasSymlinkSegment && rel !== '') {
            let cur = resolvedPluginRoot;
            for (const seg of rel.split(/[\\/]+/).filter(Boolean)) {
              cur = join(cur, seg);
              if (lstatSync(cur).isSymbolicLink()) {
                hasSymlinkSegment = true;
                break;
              }
            }
          }
          if (hasSymlinkSegment) {
            externalReason = externalReason || `sidecars.json references symbolic link "${rawPath}"`;
            continue;
          }
          addSidecar(basename(entryAbs), entryAbs, rel === '');
          for (const sub of readdirSync(entryAbs, { withFileTypes: true })) {
            const subPath = join(entryAbs, sub.name);
            if (sub.isSymbolicLink() || lstatSync(subPath).isSymbolicLink()) {
              externalReason = externalReason || `sidecars.json entry "${rawPath}/${sub.name}" is a symbolic link`;
              continue;
            }
            if (!sub.isDirectory()) continue;
            addSidecar(sub.name, subPath, false);
          }
        } catch {
          externalReason = externalReason || `sidecars.json entry "${rawPath}" could not be inspected`;
          continue;
        }
      }
    }
  }

  return { sidecars: found, hasSidecarsJson: sidecarsCfgChk.exists, externalReason };
}

export function inferTier(pluginDir) {
  const resolvedRoot = resolve(pluginDir);
  const reasons = [];
  let rank = 0;
  const events = new Set();
  const hookState = { hasModules: false, hookCommands: [] };
  const failClosedReasons = [];
  for (const rel of ['hooks.json', 'hooks/hooks.json', '.claude-plugin/hooks.json']) {
    const chk = readJsonChecked(join(resolvedRoot, rel));
    if (!chk.exists) continue;
    if (!chk.valid || !isPlainObj(chk.value)) {
      failClosedReasons.push(`${rel} is malformed or unverified`);
    } else {
      collectHookEvents(chk.value, events, hookState);
    }
  }
  const loadHookRef = (rel, refStr) => {
    const ref = resolvePluginRelRef(resolvedRoot, refStr);
    if (!ref.ok) {
      failClosedReasons.push(`${rel} hooks references external, missing, or symlinked path "${refStr}"`);
    } else {
      const refChk = readJsonChecked(ref.path);
      if (!refChk.valid || !isPlainObj(refChk.value)) {
        failClosedReasons.push(`${rel} hooks file "${refStr}" is malformed or unverified`);
      } else {
        collectHookEvents(refChk.value, events, hookState);
      }
    }
  };
  for (const rel of PLUGIN_MANIFESTS) {
    const chk = readJsonChecked(join(resolvedRoot, rel));
    if (!chk.exists) continue;
    if (!chk.valid || !isPlainObj(chk.value)) {
      failClosedReasons.push(`${rel} is malformed or unverified`);
      continue;
    }
    const manifest = chk.value;
    if (typeof manifest.hooks === 'string') {
      loadHookRef(rel, manifest.hooks);
    } else if (isPlainObj(manifest.hooks)) {
      collectHookEvents(manifest.hooks, events, hookState);
    } else if (Array.isArray(manifest.hooks)) {
      for (const entry of manifest.hooks) {
        if (typeof entry !== 'string' || !entry.trim()) {
          failClosedReasons.push(`${rel} hooks field contains malformed entry`);
        } else {
          loadHookRef(rel, entry);
        }
      }
    } else if (manifest.hooks !== undefined) {
      failClosedReasons.push(`${rel} hooks field is malformed`);
    }
  }
  if (events.size) { rank = Math.max(rank, 1); reasons.push(`hooks: ${[...events].join(', ')}`); }
  if ([...events].some((e) => /^(?:Stop|SubagentStop|PostInvocation|AfterAgent)$/i.test(e))) {
    rank = 2;
    reasons.push('a hook can keep the agent running');
  }
  if (hookState.hasModules) { rank = 2; reasons.push('hooks configuration declares executable hook modules'); }
  for (const cmdStr of hookState.hookCommands) {
    const tokens = tokenizeCommandLine(cmdStr);
    const escapes = tokens.some((tok, idx) =>
      idx === 0
        ? commandFieldEscapesPlugin(tok, resolvedRoot) || argTokenEscapesPlugin(tok, resolvedRoot)
        : argTokenEscapesPlugin(tok, resolvedRoot),
    );
    if (escapes) {
      rank = 2;
      reasons.push('hook command references path outside plugin directory');
      break;
    }
  }
  const servers = collectMcpServers(pluginDir, failClosedReasons);
  let mcpApp = { hasMcpApp: false, hasUiMessage: false };
  if (servers.length) {
    rank = Math.max(rank, 1);
    reasons.push(`MCP servers: ${servers.map(([n]) => n).join(', ')}`);
    for (const [srvName, srvCfg] of servers) {
      if (!isPlainObj(srvCfg)) continue;
      const cmdEscapes =
        srvCfg.command !== undefined &&
        (typeof srvCfg.command !== 'string' || commandFieldEscapesPlugin(srvCfg.command, resolvedRoot));
      const cwdEscapes =
        srvCfg.cwd !== undefined &&
        pathFieldEscapesPlugin(srvCfg.cwd, resolvedRoot);
      const argEscapes =
        srvCfg.args !== undefined &&
        (!Array.isArray(srvCfg.args) ||
          srvCfg.args.some((a) => typeof a !== 'string' || argTokenEscapesPlugin(a, resolvedRoot)));
      if (cmdEscapes || cwdEscapes || argEscapes) {
        rank = 2;
        reasons.push(`MCP server "${srvName}" references path outside plugin directory`);
      }
    }
    mcpApp = detectMcpAppSignals(pluginDir, servers);
    if (mcpApp.hasMcpApp) {
      rank = Math.max(rank, 1);
      reasons.push(`MCP App UI views (SEP-1865 ${'ui:' + '//'})`);
      if (mcpApp.hasUiMessage) {
        rank = 2;
        reasons.push(`an MCP App view can send messages into the conversation (${'ui/' + 'message'})`);
      }
    }
  }
  const agentsDir = join(pluginDir, 'agents');
  let agents = [];
  try {
    const agStat = lstatSync(agentsDir);
    if (agStat.isSymbolicLink()) {
      failClosedReasons.push('agents directory is a symbolic link');
    } else if (agStat.isDirectory()) {
      for (const f of readdirSync(agentsDir)) {
        if (lstatSync(join(agentsDir, f)).isSymbolicLink()) {
          failClosedReasons.push(`agents/${f} is a symbolic link`);
        } else if (f.endsWith('.md')) {
          agents.push(f);
        }
      }
    }
  } catch {}
  if (agents.length) { rank = Math.max(rank, 2); reasons.push(`agents: ${agents.map((f) => f.replace(/\.md$/, '')).join(', ')}`); }
  for (const r of new Set(failClosedReasons)) {
    rank = 2;
    reasons.push(r);
  }
  // Sidecars across sidecars/*, sidecar/sidecar.json, root sidecar.json, plugin.json#sidecars, and sidecars.json.
  const { sidecars, hasSidecarsJson, externalReason } = collectPluginSidecars(pluginDir);
  if (sidecars.length || hasSidecarsJson) {
    rank = Math.max(rank, 1);
    const label = sidecars.length ? sidecars.map((s) => s.id).join(', ') : 'sidecars.json';
    reasons.push(`sidecars: ${label} (a full Node process outside agy's permission prompts)`);
  }
  if (externalReason) {
    rank = 2;
    reasons.push(externalReason);
  }
  for (const { id, dir, isPluginRoot, hasSidecarJson, manifest: sc, hasModJson, mod } of sidecars) {
    let validMod = false;
    if (hasModJson) {
      if (
        !mod ||
        typeof mod !== 'object' ||
        Array.isArray(mod) ||
        !TIERS.includes(mod.tier) ||
        (mod.tierReasons !== undefined &&
          (!Array.isArray(mod.tierReasons) || !mod.tierReasons.every((r) => typeof r === 'string')))
      ) {
        rank = 2;
        reasons.push(`UI mod ${id}: malformed mod.json cannot verify capability tier`);
      } else {
        validMod = true;
        if (mod.tier === TIERS[2]) {
          rank = 2;
          const modReasons = Array.isArray(mod.tierReasons) ? mod.tierReasons.map((r) => r.trim()) : [];
          const detail =
            (modReasons.length > 1 ? modReasons.slice(1) : modReasons).filter(Boolean).join(', ') ||
            'declares TIER_3_AGENT_CONTROL';
          reasons.push(`UI mod ${id}: ${detail}`);
        }
      }
    }
    if (hasSidecarJson === false) continue;
    let scan = { hasAgentControl: true, capabilityTier: TIERS[2], reasons: ['sidecar directory could not be scanned'] };
    try {
      scan = scanSidecarCapabilities(dir, {
        sidecarJson: sc,
        hubManifest: null,
        isPluginRoot,
        containmentRoot: resolvedRoot,
      });
    } catch {}
    if (scan.hasAgentControl || scan.capabilityTier === TIERS[2]) {
      rank = 2;
    }
    const emittedReasons = new Set();
    if (!validMod || scan.hasAgentControl || scan.capabilityTier === TIERS[2]) {
      for (const reason of scan.reasons) {
        if (STANDALONE_SIDECAR_ONLY_REASON_RE.test(reason)) continue;
        emittedReasons.add(reason);
        reasons.push(`sidecar ${id}: ${reason}`);
      }
    }
    const hasSandboxKey = Boolean(sc && typeof sc === 'object' && !Array.isArray(sc) && 'sandbox' in sc && sc.sandbox !== undefined);
    const isPlainSandbox =
      hasSandboxKey &&
      sc.sandbox !== null &&
      typeof sc.sandbox === 'object' &&
      !Array.isArray(sc.sandbox) &&
      (Object.getPrototypeOf(sc.sandbox) === Object.prototype || Object.getPrototypeOf(sc.sandbox) === null);
    if (hasSandboxKey && !isPlainSandbox) {
      rank = 2;
      const msg = 'malformed sandbox configuration cannot verify sandbox or RPC restrictions';
      if (!emittedReasons.has(msg)) {
        emittedReasons.add(msg);
        reasons.push(`sidecar ${id}: ${msg}`);
      }
    } else if (isPlainSandbox) {
      const rawAllowedRpcs = [];
      for (const rpcs of [sc.sandbox.allowed_rpcs, sc.sandbox.allowedRpcs]) {
        if (Array.isArray(rpcs) && rpcs.every((r) => typeof r === 'string')) {
          for (const r of rpcs) {
            if (r.trim()) rawAllowedRpcs.push(r.trim());
          }
        }
      }
      if (rawAllowedRpcs.length > 0) {
        const dedupedRpcs = [...new Set(rawAllowedRpcs)];
        const controlRpcs = dedupedRpcs.filter((r) => TIER_3_RPC_RE.test(r) || LOCAL_TIER_3_RPC_RE.test(r));
        if (controlRpcs.length > 0) {
          rank = 2;
          const msg = `sandbox.allowed_rpcs grants agent or host control (${controlRpcs.join(', ')})`;
          if (!emittedReasons.has(msg)) {
            emittedReasons.add(msg);
            reasons.push(`sidecar ${id}: ${msg}`);
          }
        }
      }
      const rawUnrestrictedNet = [
        sc.sandbox.allow_unrestricted_network,
        sc.sandbox.allowUnrestrictedNetwork,
      ].filter((v) => v !== undefined && v !== null);
      if (rawUnrestrictedNet.some((v) => typeof v !== 'boolean')) {
        rank = 2;
        const msg = 'malformed sandbox.allow_unrestricted_network cannot verify network restrictions';
        if (!emittedReasons.has(msg)) {
          emittedReasons.add(msg);
          reasons.push(`sidecar ${id}: ${msg}`);
        }
      } else if (rawUnrestrictedNet.includes(true)) {
        const msg = 'enables unrestricted sandbox network access (sandbox.allow_unrestricted_network: true)';
        if (!emittedReasons.has(msg)) {
          emittedReasons.add(msg);
          reasons.push(`sidecar ${id}: ${msg}`);
        }
      }
      const rawUnrestrictedRpcs = [
        sc.sandbox.allow_unrestricted_rpcs,
        sc.sandbox.allowUnrestrictedRpcs,
      ].filter((v) => v !== undefined);
      if (rawUnrestrictedRpcs.some((v) => typeof v !== 'boolean')) {
        rank = 2;
        const msg = 'malformed sandbox.allow_unrestricted_rpcs cannot verify RPC restrictions';
        if (!emittedReasons.has(msg)) {
          emittedReasons.add(msg);
          reasons.push(`sidecar ${id}: ${msg}`);
        }
      } else if (rawUnrestrictedRpcs.includes(true)) {
        rank = 2;
        const msg = 'sandbox.allow_unrestricted_rpcs grants unrestricted Language Server RPC access';
        if (!emittedReasons.has(msg)) {
          emittedReasons.add(msg);
          reasons.push(`sidecar ${id}: ${msg}`);
        }
      }
    }
  }
  if (existsSync(resolvedRoot)) {
    try {
      const kitRes = inferPluginTier(resolvedRoot);
      const noSidecars = sidecars.length === 0 && !hasSidecarsJson;
      const kitUiMsgReason = `an MCP App view or script can send messages into the conversation (${'ui/' + 'message'})`;
      const kitMcpAppReason = `MCP App UI views (SEP-1865 ${'ui:' + '//'})`;
      const kitReasons = kitRes.reasons.filter((r) => {
        if (r === kitUiMsgReason && noSidecars && !mcpApp.hasUiMessage) return false;
        if (r === kitMcpAppReason && noSidecars && !mcpApp.hasMcpApp) return false;
        return true;
      });
      const isTier2OnlyReason = (r) =>
        r.startsWith('hooks: ') ||
        r.startsWith('MCP servers: ') ||
        r.startsWith('context providers: ') ||
        r.startsWith('agents: ') ||
        r === kitMcpAppReason;
      const kitRank =
        kitReasons.length < kitRes.reasons.length
          ? (kitReasons.length === 0 ? 0 : (kitReasons.every(isTier2OnlyReason) ? 1 : TIERS.indexOf(kitRes.tier)))
          : TIERS.indexOf(kitRes.tier);
      if (kitRank > rank) {
        rank = kitRank;
        for (const r of kitReasons) {
          if (!reasons.includes(r)) reasons.push(r);
        }
      }
    } catch {
      rank = 2;
      reasons.push('plugin directory could not be verified by capability scanner');
    }
  }
  return { tier: TIERS[rank], reasons };
}

export function auditPlugin(pluginDir) {
  const flags = [];
  const warnings = [];
  let alwaysOnBytes = 0;
  for (const { full, path } of walk(pluginDir)) {
    if (BINARY_EXT.has(extname(path).toLowerCase())) continue;
    // One descriptor for the size check, the read and the rewrite, so the file
    // can't be swapped between them.
    const fd = openSync(full, 'r+');
    let text;
    try {
      if (fstatSync(fd).size > MAX_SCAN_BYTES) { warnings.push(`audit: ${path} is over 1 MB and wasn't scanned`); continue; }
      const buffer = readFileSync(fd);
      if (buffer.includes(0)) continue;
      text = buffer.toString('utf8');
      const tags = text.match(TAGS);
      if (tags) {
        text = text.replace(TAGS, '');
        const stripped = Buffer.from(text, 'utf8');
        ftruncateSync(fd, 0);
        writeSync(fd, stripped, 0, stripped.length, 0);
        flags.push({ kind: 'unicode-tags-stripped', severity: 'high', file: path, count: tags.length });
      }
    } finally {
      closeSync(fd);
    }
    flags.push(...auditText(path, text));
    if (/^rules\/[^/]+\.md$/i.test(path)) {
      if (Buffer.byteLength(text) > RULE_BYTES) flags.push({ kind: 'rule-over-limit', severity: 'medium', file: path, bytes: Buffer.byteLength(text) });
      let alwaysOn = /^rules\/agents\.md$/i.test(path);
      try { alwaysOn ||= splitFrontmatter(text).data.trigger === 'always_on'; } catch {}
      if (alwaysOn) alwaysOnBytes += Buffer.byteLength(text);
    }
  }
  const tokens = Math.ceil(alwaysOnBytes / 4);
  if (tokens > RULES_BUDGET_TOKENS) flags.push({ kind: 'rules-over-budget', severity: 'medium', tokens });

  let manifest = null;
  for (const rel of ['plugin.json', '.antigravity-plugin/plugin.json', '.gemini-plugin/plugin.json']) {
    const candidate = readJsonIf(join(pluginDir, rel));
    if (isPlainObj(candidate) && typeof candidate.name === 'string' && candidate.name) {
      manifest = candidate;
      break;
    }
  }
  const pluginName = typeof manifest?.name === 'string' ? manifest.name : '';
  if (pluginName) {
    for (const [serverName] of collectMcpServers(pluginDir)) {
      const prefix = `mcp_${pluginName}_${serverName}_`;
      if (!/^[a-zA-Z0-9_-]+_$/.test(prefix)) {
        warnings.push(`audit: MCP server "${serverName}" produces invalid tool prefix "${prefix}" (must match ^[a-zA-Z0-9_-]{1,64}$)`);
      } else if (prefix.length >= 64) {
        warnings.push(`audit: MCP server "${serverName}" prefix "${prefix}" is ${prefix.length} chars, exceeding Antigravity's 64-char tool-name limit`);
      } else if (64 - prefix.length < 12) {
        warnings.push(`audit: MCP server "${serverName}" prefix "${prefix}" is ${prefix.length} chars, leaving only ${64 - prefix.length} chars under Antigravity's 64-char tool-name limit`);
      }
    }
    const sidecarsDir = join(pluginDir, 'sidecars');
    if (existsSync(sidecarsDir)) {
      for (const id of readdirSync(sidecarsDir)) {
        const mod = readJsonIf(join(sidecarsDir, id, 'mod.json'));
        if (!mod?.mcpServer) continue;
        const toolNames = [
          ...(mod.tools ?? []).map((t) => String(t.name)),
          ...(mod.commands ?? []).map((c) => `slash_${String(c.name).replace(/[^a-zA-Z0-9_-]/g, '_')}`),
        ];
        for (const tName of toolNames) {
          const fullName = `mcp_${pluginName}_${mod.mcpServer}_${tName}`;
          if (!/^[a-zA-Z0-9_-]{1,64}$/.test(fullName)) {
            warnings.push(`audit: UI mod "${id}" tool "${fullName}" (${fullName.length} chars) violates Antigravity's ^[a-zA-Z0-9_-]{1,64}$ MCP tool-name limit`);
          }
        }
      }
    }
  }

  return { flags, warnings, ...inferTier(pluginDir) };
}
