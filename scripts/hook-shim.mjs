#!/usr/bin/env node
// Runtime bridge shipped into each ported plugin by agy-plugin-porter.
// agy runs `node scripts/hook-shim.mjs --event <Event> --hook <id>` with the
// plugin root as cwd. The shim looks up the original Claude Code / Gemini CLI
// command in hook-shim.json, feeds it a translated payload, and turns its exit
// code and output back into agy's hook contract. It has no dependencies.
//
// agy contract (live-tested on agy 1.4.5 through Antigravity 2.42.0, see docs/agy-baseline.md):
// - PreToolUse: empty stdout is "no opinion" (universally safe across <= 2.39.0 and 2.41.3+);
//   in <= 2.39.0 `{}` denied, whereas 2.41.3+ made PreToolHookResult.allow_tool optional
//   (defaulting "allow" for user/workspace hooks while org-required hooks fail closed), and
//   2.42.0 added PreToolHookResult.elicit = 2 (which run_workflow treats as a denial when
//   interactive elicitation cannot be presented).
//   Any nonzero exit fails the tool call, so the shim exits 0 and prints nothing unless
//   the script decided something.
// - SessionStart / Stop / PostToolUse: stdout must be a JSON object.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// agy tool name -> source tool name and arg renames. Arg names are the agy CLI's
// as seen live; the IDE-named tools reuse them unverified. Unknown args pass through.
const FILE_ARGS = { Path: 'file_path' };
const REVERSE = {
  claude: {
    run_command: ['Bash', { CommandLine: 'command' }],
    view_file: ['Read', FILE_ARGS],
    read_file: ['Read', FILE_ARGS],
    write_to_file: ['Write', { ...FILE_ARGS, Content: 'content' }],
    write_file: ['Write', { ...FILE_ARGS, Content: 'content' }],
    replace_file_content: ['Edit', { ...FILE_ARGS, Target: 'old_string', Replacement: 'new_string' }],
    edit_file: ['Edit', { ...FILE_ARGS, Target: 'old_string', Replacement: 'new_string' }],
    multi_replace_file_content: ['MultiEdit', FILE_ARGS],
    grep_search: ['Grep', {}],
    find_by_name: ['Glob', {}],
    list_dir: ['LS', {}],
    read_url_content: ['WebFetch', {}],
    search_web: ['WebSearch', {}],
    notebook_edit: ['NotebookEdit', {}],
    invoke_subagent: ['Task', {}],
  },
  gemini: {
    run_command: ['run_shell_command', { CommandLine: 'command' }],
    view_file: ['read_file', { Path: 'absolute_path' }],
    read_file: ['read_file', { Path: 'absolute_path' }],
    write_to_file: ['write_file', { ...FILE_ARGS, Content: 'content' }],
    write_file: ['write_file', { ...FILE_ARGS, Content: 'content' }],
    replace_file_content: ['replace', { ...FILE_ARGS, Target: 'old_string', Replacement: 'new_string' }],
    edit_file: ['replace', { ...FILE_ARGS, Target: 'old_string', Replacement: 'new_string' }],
    grep_search: ['search_file_content', {}],
    find_by_name: ['glob', {}],
    list_dir: ['list_directory', {}],
    read_url_content: ['web_fetch', {}],
    search_web: ['google_web_search', {}],
  },
};

const renameKeys = (obj, renames) => Object.fromEntries(
  Object.entries(obj ?? {}).map(([k, v]) => [renames[k] ?? k, v]));
const invert = (renames) => Object.fromEntries(Object.entries(renames).map(([k, v]) => [v, k]));

export function toSourceTool(toolCall, dialect, matcher, slug = '') {
  if ((toolCall?.name === 'call_mcp_tool' || toolCall?.name === 'mcp_tool') && toolCall?.args) {
    let server = toolCall.args.ServerName ?? toolCall.args.server_name ?? '';
    if (slug && typeof server === 'string' && server.startsWith(`${slug}_`)) {
      server = server.slice(slug.length + 1);
    }
    const tool = toolCall.args.ToolName ?? toolCall.args.tool_name ?? '';
    const rawArgs = toolCall.args.Arguments ?? toolCall.args.arguments ?? {};
    return {
      tool_name: server && tool ? `mcp__${server}__${tool}` : toolCall.name,
      tool_input: typeof rawArgs === 'string' ? (parseJson(rawArgs.trim()) ?? {}) : (rawArgs ?? {}),
    };
  }
  if (dialect !== 'gemini' && typeof toolCall?.name === 'string' && toolCall.name.startsWith('mcp_') && toolCall.name !== 'mcp_tool') {
    let rest = toolCall.name.slice(4);
    if (slug) {
      const normSlug = slug.replace(/-/g, '_');
      if (rest.startsWith(`${slug}_`)) rest = rest.slice(slug.length + 1);
      else if (rest.startsWith(`${normSlug}_`)) rest = rest.slice(normSlug.length + 1);
    }
    if (typeof matcher === 'string') {
      for (const m of matcher.matchAll(/mcp__([A-Za-z0-9._-]+)__/g)) {
        const srv = m[1];
        const normSrv = srv.replace(/-/g, '_');
        if (rest.startsWith(`${srv}_`)) {
          return { tool_name: `mcp__${srv}__${rest.slice(srv.length + 1)}`, tool_input: toolCall.args ?? {} };
        }
        if (rest.startsWith(`${normSrv}_`)) {
          return { tool_name: `mcp__${srv}__${rest.slice(normSrv.length + 1)}`, tool_input: toolCall.args ?? {} };
        }
      }
    }
    const idx = rest.indexOf('_');
    if (idx > 0) {
      return { tool_name: `mcp__${rest.slice(0, idx)}__${rest.slice(idx + 1)}`, tool_input: toolCall.args ?? {} };
    }
  }
  const [name, renames] = REVERSE[dialect]?.[toolCall?.name] ?? [toolCall?.name ?? '', {}];
  return { tool_name: name, tool_input: renameKeys(toolCall?.args, renames) };
}

// Source payload (snake_case) from agy's camelCase protojson payload.
export function toSourcePayload(entry, payload) {
  const base = {
    session_id: payload.conversationId ?? '',
    transcript_path: payload.transcriptPath ?? '',
    cwd: payload.workspacePaths?.[0] || payload.cwd || process.cwd(),
    hook_event_name: entry.sourceEvent,
  };
  if (entry.dialect === 'gemini') base.timestamp = new Date().toISOString();
  else base.permission_mode = 'default';
  switch (entry.event) {
    case 'PreToolUse':
      return { ...base, ...toSourceTool(payload.toolCall, entry.dialect, entry.matcher, entry.slug) };
    case 'PostToolUse':
      if (entry.sourceEvent === 'PostToolUseFailure') return { ...base, ...toSourceTool(payload.toolCall, entry.dialect, entry.matcher, entry.slug), error: payload.error ?? '' };
      return { ...base, ...toSourceTool(payload.toolCall, entry.dialect, entry.matcher, entry.slug), tool_response: payload.error ? { error: payload.error } : {} };
    case 'SessionStart':
      return { ...base, source: 'startup' };
    case 'PreInvocation':
      return { ...base, prompt: payload.lastUserInput ?? '' };
    case 'Stop':
      return {
        ...base,
        stop_hook_active:
          typeof payload.continuationActive === 'boolean'
            ? payload.continuationActive
            : Number(payload.executionNum ?? 1) > 1,
      };
    default:
      return base;
  }
}

// Expands the plugin-path variables Claude Code, Gemini CLI and Antigravity provide,
// so the command works under cmd.exe too. Unknown variables are left to the shell.
export function expandCommand(command, vars, { posix = false } = {}) {
  const slash = posix ? '/' : sep;
  const norm = (v) => (posix && typeof v === 'string' ? v.replace(/\\/g, '/') : v);
  const values = { ...Object.fromEntries(Object.entries(vars ?? {}).map(([k, v]) => [k, norm(v)])), '/': slash };
  const VAR_RE = /\$\{([A-Za-z_]\w*|\/)\}|\$([A-Za-z_]\w*)|%([A-Za-z_]\w*)%/g;
  return command.replace(/"[^"]*"|'[^']*'|\S+/g, (token) => {
    let expandedAny = false;
    const expanded = token.replace(VAR_RE, (whole, braced, bare, win) => {
      const name = braced ?? bare ?? win;
      if (Object.hasOwn(values, name)) {
        if (name !== '/') expandedAny = true;
        return values[name];
      }
      return whole;
    });
    if (!posix && token.length >= 2 && token.startsWith("'") && token.endsWith("'") && !expanded.slice(1, -1).includes('"')) {
      return `"${expanded.slice(1, -1)}"`;
    }
    const isQuoted =
      (token.length >= 2 && token.startsWith('"') && token.endsWith('"')) ||
      (posix && token.length >= 2 && token.startsWith("'") && token.endsWith("'"));
    const needsQuote = posix ? /\s/.test(expanded) : /[\s&|<>^()]/.test(expanded);
    if (expandedAny && !isQuoted && !token.includes('"') && !expanded.includes('"') && needsQuote) {
      return `"${expanded}"`;
    }
    return expanded;
  });
}

const SAFE_PLUGIN_SLUG = /^[a-z0-9][a-z0-9._-]*$/i;

export function resolvePluginSlug(pluginRoot) {
  const rawRoot = String(pluginRoot || '').trim();
  if (rawRoot) {
    for (const rel of [['.antigravity-plugin', 'plugin.json'], ['plugin.json']]) {
      try {
        const parsed = JSON.parse(readFileSync(join(rawRoot, ...rel), 'utf8'));
        const candidate = typeof parsed?.name === 'string' ? parsed.name.trim() : '';
        if (SAFE_PLUGIN_SLUG.test(candidate)) return candidate;
      } catch {}
    }
  }
  const segments = rawRoot.replace(/\\/g, '/').replace(/\/+$/, '').split('/').filter(Boolean);
  const leaf = segments[segments.length - 1] || '';
  const parent = segments[segments.length - 2] || '';
  const rawSlug = /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(leaf) && parent
    ? parent.replace(/@v?\d+\.\d+\.\d+.*$/, '')
    : leaf.replace(/@v?\d+\.\d+\.\d+.*$/, '');
  return SAFE_PLUGIN_SLUG.test(rawSlug) ? rawSlug : 'default';
}

export function buildHookVars(dialect, { pluginRoot, projectDir, env = process.env }) {
  const root = env.PLUGIN_ROOT?.trim() || pluginRoot;
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  const data = env.PLUGIN_DATA?.trim() || join(home, '.gemini', 'antigravity', 'plugin_data', resolvePluginSlug(root));
  return dialect === 'gemini'
    ? { PLUGIN_ROOT: root, PLUGIN_DATA: data, extensionPath: root, GEMINI_PLUGIN_PATH: root, GEMINI_PROJECT_DIR: projectDir, CLAUDE_PROJECT_DIR: projectDir }
    : { PLUGIN_ROOT: root, PLUGIN_DATA: data, CLAUDE_PLUGIN_ROOT: root, CLAUDE_PLUGIN_DATA: data, CLAUDE_PROJECT_DIR: projectDir };
}

const NO_OPINION = { PreToolUse: '' };
export const noOpinion = (event) => NO_OPINION[event] ?? '{}';

function splitTopLevelAlternatives(raw) {
  const out = [];
  let bracket = false;
  let paren = 0;
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\') { i++; continue; }
    if (ch === '[' && !bracket) bracket = true;
    else if (ch === ']' && bracket) bracket = false;
    else if (!bracket && ch === '(') paren++;
    else if (!bracket && ch === ')') paren = Math.max(0, paren - 1);
    else if (!bracket && paren === 0 && ch === '|') {
      out.push(raw.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(raw.slice(start).trim());
  return out.filter(Boolean);
}

function matchesSourceMatcher(matcher, toolName, rawToolName) {
  if (!matcher || matcher === '*' || matcher === '.*') return true;
  const effectiveRaw = (rawToolName === 'call_mcp_tool' || rawToolName === 'mcp_tool') && toolName !== rawToolName
    ? ''
    : (rawToolName ?? '');
  if (matcher === toolName || (effectiveRaw && matcher === effectiveRaw)) return true;
  try {
    for (const alt of splitTopLevelAlternatives(matcher)) {
      if (alt === '*' || alt === '.*' || alt === toolName || (effectiveRaw && alt === effectiveRaw)) return true;
      const hasAnchor = /^\(*\^/.test(alt) || /\$\)*$/.test(alt);
      const isMcpPrefix = /^\^?mcp__.*__$/.test(alt);
      const re = hasAnchor
        ? new RegExp(alt)
        : isMcpPrefix
          ? new RegExp(`^(?:${alt})`)
          : new RegExp(`^(?:${alt})$`);
      if (re.test(toolName) || (effectiveRaw && re.test(effectiveRaw))) return true;
    }
    return false;
  } catch {
    return true;
  }
}

// agy has one PostToolUse with `error` set when the tool failed (empty on
// success, live-tested). Claude splits it: PostToolUse runs on success only,
// PostToolUseFailure on failure only.
export function shouldRun(entry, payload) {
  if (entry.event === 'PreInvocation' && (entry.sourceEvent === 'UserPromptSubmit' || entry.sourceEvent === 'BeforeAgent')) {
    if (Number(payload?.invocationNum ?? 0) !== 0) return false;
  }
  if (entry.event === 'PostToolUse' && entry.dialect === 'claude') {
    if (Boolean(payload.error) !== (entry.sourceEvent === 'PostToolUseFailure')) return false;
  }
  if ((entry.event === 'PreToolUse' || entry.event === 'PostToolUse') && entry.matcher) {
    const { tool_name } = toSourceTool(payload?.toolCall, entry.dialect, entry.matcher, entry.slug);
    if (!matchesSourceMatcher(entry.matcher, tool_name, payload?.toolCall?.name)) return false;
  }
  return true;
}

function parseJson(text) {
  if (!text.startsWith('{')) return null;
  try { return JSON.parse(text); } catch { return null; }
}

// Turns the script's {code, stdout, stderr} into agy's stdout. Returns
// {stdout, warning?}. A nonzero exit other than 2 (or a timeout) never blocks:
// that matches Claude Code and Gemini CLI, where only exit 2 is blocking.
export function translateResult(entry, result) {
  const event = entry.event;
  const stdout = (result.stdout ?? '').replace(/^﻿/, '').replace(/\r\n/g, '\n').trim();
  const stderr = (result.stderr ?? '').replace(/^﻿/, '').replace(/\r\n/g, '\n').trim();
  if (result.timedOut || result.spawnError || (result.code !== 0 && result.code !== 2)) {
    const why = result.timedOut ? `timed out after ${entry.timeout}s`
      : result.spawnError ? `failed to start: ${result.spawnError}` : `exited with code ${result.code}`;
    return { stdout: noOpinion(event), warning: `${why}; not blocking${stderr ? `. stderr: ${stderr}` : ''}` };
  }
  const blocked = result.code === 2;
  const json = blocked ? null : parseJson(stdout);
  const specific = json?.hookSpecificOutput ?? {};

  if (event === 'PreToolUse') {
    const reasonOr = (r, fallback) => (typeof r === 'string' && r.trim() ? r.trim() : fallback);
    if (blocked) return { stdout: JSON.stringify({ decision: 'deny', reason: reasonOr(stderr, 'Blocked by hook') }) };
    if (!json) return { stdout: '' };
    let decision = ['allow', 'deny', 'ask', 'force_ask'].includes(specific.permissionDecision) ? specific.permissionDecision : null;
    let reason = specific.permissionDecisionReason;
    if (!decision && typeof json.decision === 'string') {
      decision = { block: 'deny', deny: 'deny', approve: 'allow', allow: 'allow', ask: 'ask', force_ask: 'force_ask' }[json.decision] ?? null;
      reason = json.reason;
    }
    if (!decision && json.continue === false) {
      decision = 'deny';
      reason = json.stopReason;
    }
    if (!decision) return { stdout: '' };
    const out = { decision };
    if (decision === 'deny') out.reason = reasonOr(reason, 'Blocked by hook');
    else if (typeof reason === 'string' && reason) out.reason = reason;
    if (decision !== 'deny' && specific.updatedInput && typeof specific.updatedInput === 'object') {
      if (entry.toolName === 'call_mcp_tool' || entry.toolName === 'mcp_tool') {
        const rawArgs = entry.toolArgs && typeof entry.toolArgs === 'object' ? entry.toolArgs : {};
        const argKey = 'Arguments' in rawArgs ? 'Arguments' : ('arguments' in rawArgs ? 'arguments' : 'Arguments');
        const wasString = typeof rawArgs[argKey] === 'string';
        out.overwrite = {
          ...rawArgs,
          [argKey]: wasString ? JSON.stringify(specific.updatedInput) : specific.updatedInput,
        };
      } else {
        const renames = REVERSE[entry.dialect]?.[entry.toolName]?.[1] ?? {};
        out.overwrite = renameKeys(specific.updatedInput, invert(renames));
      }
    }
    return { stdout: JSON.stringify(out) };
  }

  if (event === 'SessionStart') {
    const text = json ? specific.additionalContext : (blocked ? '' : stdout);
    if (typeof text !== 'string' || !text.trim()) return { stdout: '{}' };
    return { stdout: JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: text.trim() } }] }) };
  }

  if (event === 'PreInvocation') {
    const reasonOr = (r, fallback) => (typeof r === 'string' && r.trim() ? r.trim() : fallback);
    if (blocked) {
      return {
        stdout: JSON.stringify({
          injectSteps: [{ errorMessage: { userMessage: reasonOr(stderr, 'Blocked by hook') } }],
          terminationBehavior: 'terminate',
        }),
      };
    }
    if (json && (json.decision === 'block' || json.decision === 'deny' || json.continue === false)) {
      const msg = reasonOr(json.reason || json.stopReason || specific.additionalContext, 'Blocked by hook');
      return {
        stdout: JSON.stringify({
          injectSteps: [{ errorMessage: { userMessage: msg } }],
          terminationBehavior: 'terminate',
        }),
      };
    }
    const text = json
      ? (typeof specific.additionalContext === 'string' ? specific.additionalContext : json.systemMessage)
      : stdout;
    if (typeof text !== 'string' || !text.trim()) return { stdout: '{}' };
    return { stdout: JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: text.trim() } }] }) };
  }

  if (event === 'Stop') {
    if (blocked) return { stdout: JSON.stringify({ decision: 'continue', reason: stderr || 'A stop hook asked to continue.' }) };
    if (json?.decision === 'block') return { stdout: JSON.stringify({ decision: 'continue', reason: json.reason ?? 'A stop hook asked to continue.' }) };
    return { stdout: '{}' };
  }

  if (event !== 'PostToolUse') {
    return { stdout: noOpinion(event) };
  }

  // PostToolUse: Antigravity 2.38.0+ accepts {"overwriteResult": "..."} ("" blanks tool output); model block feedback still has no channel.
  const additionalCtx = typeof specific.additionalContext === 'string' ? specific.additionalContext.trim() : '';
  const jsonBlocked =
    json?.decision === 'block' ||
    json?.decision === 'deny' ||
    specific.permissionDecision === 'deny' ||
    json?.continue === false;
  const feedback = blocked
    ? stderr
    : (json?.decision === 'block' || json?.decision === 'deny')
      ? (json.reason || additionalCtx || 'blocked')
      : specific.permissionDecision === 'deny'
        ? (specific.permissionDecisionReason || json?.reason || additionalCtx || 'blocked')
        : json?.continue === false
          ? (json.stopReason || json?.reason || additionalCtx || 'stopped')
          : additionalCtx;
  const warnObj = feedback ? { warning: `PostToolUse feedback dropped (agy has no channel for it): ${feedback}` } : {};
  if (!blocked && !jsonBlocked && json) {
    const rawOverwrite = typeof json.overwriteResult === 'string' ? json.overwriteResult : json.overwrite_result;
    if (typeof rawOverwrite === 'string') {
      return { stdout: JSON.stringify({ overwriteResult: rawOverwrite }), ...warnObj };
    }
    if (specific.updatedMCPToolOutput !== undefined && specific.updatedMCPToolOutput !== null) {
      const overwriteResult =
        typeof specific.updatedMCPToolOutput === 'string'
          ? specific.updatedMCPToolOutput
          : JSON.stringify(specific.updatedMCPToolOutput);
      return { stdout: JSON.stringify({ overwriteResult }), ...warnObj };
    }
  }
  return { stdout: '{}', ...warnObj };
}

const POSIX_SHELL_RE = /\b(?:bash|sh)\s+|\.sh\b|\$\(|\/dev\/null\b|\bexport\s+[A-Za-z_]\w*=|^\s*\[[\s!]/;

function hasPosixShebang(command, cwd) {
  const m = /^\s*(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(command ?? '');
  const token = m?.[1] ?? m?.[2] ?? m?.[3];
  if (!token || /\.(?:exe|cmd|bat|ps1)$/i.test(token)) return false;
  const candidate = isAbsolute(token) ? token : (cwd ? resolve(cwd, token) : token);
  try {
    if (!existsSync(candidate)) return false;
    const head = readFileSync(candidate, 'utf8').slice(0, 128);
    return /^#!\s*\//m.test(head);
  } catch {
    return false;
  }
}

function findGitBash() {
  const candidates = [
    process.env.AGY_GIT_BASH,
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
    'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
    process.env.LOCALAPPDATA && resolve(process.env.LOCALAPPDATA, 'Programs\\Git\\bin\\bash.exe'),
  ].filter(Boolean);
  return candidates.find((p) => existsSync(p)) ?? null;
}

export function resolveHookSpawn(command, platform = process.platform, cwd = process.cwd()) {
  if (platform === 'win32' && (POSIX_SHELL_RE.test(command) || hasPosixShebang(command, cwd))) {
    const gitBash = findGitBash();
    if (gitBash) {
      return { file: gitBash, args: ['-c', command], shell: false };
    }
  }
  return { file: command, args: [], shell: true };
}

function killProcessTree(child) {
  if (!child?.pid) return;
  try { child.stdout?.destroy(); } catch {}
  try { child.stderr?.destroy(); } catch {}
  try { child.stdin?.destroy(); } catch {}
  if (process.platform === 'win32') {
    try {
      const tk = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      tk.on('error', () => { try { child.kill(); } catch {} });
      tk.unref();
      return;
    } catch {}
  }
  try { child.kill(); } catch {}
}

export function runCommand(command, { cwd, env, input, timeoutMs }) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    let child;
    const finish = (extra) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, ...extra });
    };
    const timer = setTimeout(() => { killProcessTree(child); finish({ timedOut: true }); }, timeoutMs);
    try {
      const spec = resolveHookSpawn(command, process.platform, cwd);
      child = spec.shell
        ? spawn(spec.file, { cwd, env, shell: true, windowsHide: true })
        : spawn(spec.file, spec.args, { cwd, env, windowsHide: true });
    } catch (err) {
      finish({ spawnError: err.message });
      return;
    }
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (err) => finish({ spawnError: err.message }));
    child.on('close', (code) => finish({ code }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--event') opts.event = argv[++i];
    else if (argv[i] === '--hook') opts.hook = argv[++i];
  }
  return opts;
}

export function prepareHookExecution(rawCommand, vars, { platform = process.platform, pluginRoot = process.cwd() } = {}) {
  const probeSpec = resolveHookSpawn(expandCommand(rawCommand, vars, { posix: true }), platform, pluginRoot);
  const useWinGitBash = platform === 'win32' && !probeSpec.shell;
  const posixShell = platform !== 'win32' || useWinGitBash;
  const envVars = useWinGitBash
    ? Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, typeof v === 'string' ? v.replace(/\\/g, '/') : v]))
    : vars;
  const command = expandCommand(rawCommand, vars, { posix: posixShell });
  return { command, envVars, posixShell, useWinGitBash };
}

async function main() {
  const { event = 'PreToolUse', hook } = parseArgs(process.argv.slice(2));
  const warn = (text) => process.stderr.write(`agy-porter hook-shim [${hook ?? '?'}]: ${text}\n`);
  let out = noOpinion(event);
  try {
    let rawIn = '';
    if (!process.stdin.isTTY) {
      process.stdin.setEncoding('utf8');
      for await (const chunk of process.stdin) rawIn += chunk;
    }
    let payload = {};
    try { payload = JSON.parse(rawIn.replace(/^﻿/, '') || '{}'); } catch {}
    const pluginRoot = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '');
    const config = JSON.parse(readFileSync(new URL('./hook-shim.json', import.meta.url), 'utf8'));
    const rawEntry = config.hooks?.[hook];
    if (!rawEntry) throw new Error(`no hook "${hook}" in hook-shim.json`);
    const entry = { slug: config.slug || basename(pluginRoot), ...rawEntry };
    if (!shouldRun(entry, payload)) {
      process.stdout.write(out, () => process.exit(0));
      return;
    }
    const projectDir = payload.workspacePaths?.[0] || payload.cwd || process.cwd();
    const vars = buildHookVars(entry.dialect, { pluginRoot, projectDir, env: process.env });
    const { command, envVars } = prepareHookExecution(entry.command, vars, { platform: process.platform, pluginRoot });
    const result = await runCommand(command, {
      cwd: pluginRoot,
      env: { ...process.env, ...envVars },
      input: JSON.stringify(toSourcePayload(entry, payload)),
      timeoutMs: (entry.timeout ?? 60) * 1000,
    });
    const translated = translateResult({ ...entry, toolName: payload.toolCall?.name, toolArgs: payload.toolCall?.args }, result);
    out = translated.stdout;
    if (translated.warning) warn(translated.warning);
  } catch (err) {
    warn(`${err.message}; not blocking`);
  }
  process.stdout.write(out, () => process.exit(0));
}

// Node resolves symlinks in the main module's URL but not in argv[1], so compare
// real paths. Otherwise a plugin reached through a symlink (macOS's /var, a linked
// home or .gemini) never runs its hooks.
function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) main();
