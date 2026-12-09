// Shared by the sidecar, the MCP server and the hook forwarder. mod.json (next to
// this file, written by agy-plugin-porter) names the plugin, the sidecar and what the
// mod's static scan found. Finds the sidecar's data dir the way Google's science
// plugin does, and calls the sidecar through server_info.json.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

export const MOD = JSON.parse(readFileSync(new URL('./mod.json', import.meta.url), 'utf8'));
export const LOOPBACK = '127.0.0.1';

export function strictPlatformAbs(raw) {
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
}

export function resolveSidecarDataDir(plugin = MOD.plugin, sidecar = MOD.sidecar, env = process.env) {
  if (typeof env.ANTIGRAVITY_EXECUTABLE_DATA_DIR === 'string' && env.ANTIGRAVITY_EXECUTABLE_DATA_DIR.length > 0) {
    return strictPlatformAbs(env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) || null;
  }
  for (const rawApp of [env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR, env.ANTIGRAVITY_APP_DATA_DIR]) {
    if (typeof rawApp === 'string' && rawApp.length > 0) {
      const appDataDir = strictPlatformAbs(rawApp);
      return appDataDir ? join(appDataDir, 'sidecar_data', plugin, sidecar, 'data') : null;
    }
  }
  if (typeof env.PLUGIN_DATA === 'string' && env.PLUGIN_DATA.length > 0) {
    const pluginData = strictPlatformAbs(env.PLUGIN_DATA);
    if (!pluginData || basename(dirname(pluginData)) !== 'plugin_data') return null;
    return join(dirname(dirname(pluginData)), 'sidecar_data', plugin, sidecar, 'data');
  }
  return join(homedir(), '.gemini', 'antigravity', 'sidecar_data', plugin, sidecar, 'data');
}

export function resolvePreloadAppDir(env = process.env) {
  for (const rawApp of [env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR, env.ANTIGRAVITY_APP_DATA_DIR]) {
    if (typeof rawApp === 'string' && rawApp.length > 0) {
      return strictPlatformAbs(rawApp) || null;
    }
  }
  if (typeof env.PLUGIN_DATA === 'string' && env.PLUGIN_DATA.length > 0) {
    const pluginData = strictPlatformAbs(env.PLUGIN_DATA);
    return pluginData && basename(dirname(pluginData)) === 'plugin_data' ? dirname(dirname(pluginData)) : null;
  }
  return join(homedir(), '.gemini', 'antigravity');
}

// ANTIGRAVITY_EXECUTABLE_DATA_DIR (set for the sidecar only, live), else
// ANTIGRAVITY_SIDECAR_APP_DATA_DIR / ANTIGRAVITY_APP_DATA_DIR / PLUGIN_DATA (2.38.0+),
// else the first ~/.gemini/<product>/sidecar_data/<plugin>/<sidecar>/data that exists.
export function findDataDir() {
  if (typeof process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR === 'string' && process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR.length > 0) {
    return strictPlatformAbs(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR) || null;
  }
  for (const rawApp of [process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR, process.env.ANTIGRAVITY_APP_DATA_DIR]) {
    if (typeof rawApp === 'string' && rawApp.length > 0) {
      const appDataDir = strictPlatformAbs(rawApp);
      if (!appDataDir) return null;
      const dir = join(appDataDir, 'sidecar_data', MOD.plugin, MOD.sidecar, 'data');
      return existsSync(dir) ? dir : null;
    }
  }
  if (typeof process.env.PLUGIN_DATA === 'string' && process.env.PLUGIN_DATA.length > 0) {
    const pluginData = strictPlatformAbs(process.env.PLUGIN_DATA);
    if (!pluginData) return null;
    if (basename(dirname(pluginData)) === 'plugin_data') {
      const dir = join(dirname(dirname(pluginData)), 'sidecar_data', MOD.plugin, MOD.sidecar, 'data');
      return existsSync(dir) ? dir : null;
    }
    return null;
  }
  const gemini = join(homedir(), '.gemini');
  let products = [];
  try { products = readdirSync(gemini, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch {}
  for (const product of products) {
    const dir = join(gemini, product, 'sidecar_data', MOD.plugin, MOD.sidecar, 'data');
    if (existsSync(dir)) return dir;
  }
  return null;
}

export function readServerInfo(dir = findDataDir()) {
  if (!dir) return null;
  try { return JSON.parse(readFileSync(join(dir, 'server_info.json'), 'utf8')); } catch { return null; }
}

// Loopback only, whatever server_info.json says. Re-reads the file on every call:
// a restart changes the port and token, and orphans leave stale files behind (live).
export async function callSidecar(path, body, timeoutMs = 2000) {
  const info = readServerInfo();
  if (!info) throw new Error('sidecar not running (no server_info.json)');
  const port = Number(info.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('bad port in server_info.json');
  if (typeof info.token !== 'string' || !/^[0-9a-f]{16,128}$/.test(info.token)) throw new Error('bad token in server_info.json');
  const res = await fetch(`http://${LOOPBACK}:${port}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': info.token },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from the sidecar`);
  return res.json();
}
