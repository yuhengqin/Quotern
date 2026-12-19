import { readdirSync, existsSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { findSessionExecutable } from '../../session-actions.js';

/**
 * Finder-launched apps receive a deliberately small PATH. npm and pnpm CLIs
 * are shell wrappers that invoke `node`, so locating the wrapper alone is not
 * enough for a GUI process.
 */
function guiPath(currentPath: string | undefined, home = homedir()): string {
  const candidates = process.platform === 'win32' ? [
    path.join(home, '.local', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, 'scoop', 'shims'),
    ...(process.env.APPDATA ? [path.join(process.env.APPDATA, 'npm')] : []),
    ...(process.env.LOCALAPPDATA ? ['pnpm', 'Volta/bin', 'Microsoft/WinGet/Links'].map(dir => path.join(process.env.LOCALAPPDATA!, dir)) : []),
    process.env.PNPM_HOME, process.env.NVM_SYMLINK,
  ].filter((dir): dir is string => Boolean(dir)) : [
    ...(process.env.PNPM_HOME ? [process.env.PNPM_HOME] : []),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(home, '.volta', 'bin'),
    path.join(home, '.local', 'bin'),
    path.join(home, 'Library', 'pnpm', 'bin'),
    path.join(home, 'Library', 'pnpm'),
    path.join(home, '.local', 'share', 'pnpm'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.local', 'share', 'mise', 'shims'),
    path.join(home, '.asdf', 'shims'),
    path.join(home, '.mise', 'shims'),
  ];
  const seen = new Set<string>();
  const cwd = process.cwd();
  const project = cwd !== home && cwd !== path.parse(cwd).root ? cwd : null;
  return [...candidates, ...(currentPath ?? '').split(path.delimiter)]
    .map(dir => dir.replace(/^"(.*)"$/, '$1'))
    .filter(dir => !project || !(dir === project || dir.startsWith(project + path.sep)))
    .filter((directory) => path.isAbsolute(directory) && !/(^|[\\/])node_modules[\\/]\.bin([\\/]|$)/i.test(directory) && !seen.has(directory) && (seen.add(directory), true))
    .join(path.delimiter);
}

function versionRoots(home: string): [string, ...string[]][] {
  if (process.platform === 'win32') return [];
  const roots = new Set([process.env.FNM_DIR, path.join(home, '.local', 'share', 'fnm'), path.join(home, 'Library', 'Application Support', 'fnm')]);
  const bins: [string, ...string[]][] = [];
  for (const root of roots) {
    if (root && path.isAbsolute(root)) bins.push([path.join(root, 'node-versions'), 'installation', 'bin']);
  }
  const nvm = process.env.NVM_DIR || path.join(home, '.nvm');
  if (path.isAbsolute(nvm)) bins.push([path.join(nvm, 'versions', 'node'), 'bin']);
  return bins;
}

/** Synchronous compatibility for existing callers. Polling uses discoverCliEnvironment. */
export function prependGuiNodePaths(currentPath: string | undefined, home = homedir()): string {
  const bins = versionRoots(home).flatMap(([root, ...suffix]) => {
    try {
      return readdirSync(root).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
        .map(version => path.join(root, version, ...suffix)).filter(dir => existsSync(path.join(dir, 'node')));
    } catch { return []; }
  });
  return guiPath([...bins, currentPath || ''].join(path.delimiter), home);
}

export function guiCliEnvironment(): NodeJS.ProcessEnv {
  return { ...process.env, PATH: prependGuiNodePaths(process.env.PATH) };
}

async function nodeVersionBins(root: string, ...suffix: string[]): Promise<string[]> {
  if (!path.isAbsolute(root)) return [];
  let versions;
  try { versions = await readdir(root); }
  catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) return [];
    throw error;
  }
  const dirs = versions.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    .map(version => path.join(root, version, ...suffix));
  const valid = await Promise.all(dirs.map(dir => stat(path.join(dir, 'node')).then(file => file.isFile(), () => false)));
  return dirs.filter((_, i) => valid[i]);
}

/** Share concurrent version-manager discovery, without caching an old shell environment. */
let discovering: { key: string; promise: Promise<string[][]> } | undefined;
export async function discoverCliEnvironment(home = homedir()): Promise<NodeJS.ProcessEnv> {
  const env = { ...process.env };
  const roots = versionRoots(home);
  const key = JSON.stringify(roots);
  if (discovering?.key !== key) {
    const promise = Promise.all(roots.map(([root, ...suffix]) => nodeVersionBins(root, ...suffix)));
    discovering = { key, promise };
  }
  const { promise } = discovering;
  try {
    const paths = [...(await promise).flat(), env.PATH || ''].join(path.delimiter);
    return { ...env, PATH: guiPath(paths, home) };
  } finally { if (discovering?.promise === promise) discovering = undefined; }
}

/** Keep app-private executables out of PATH for unrelated agents and dependencies. */
export async function findQuotaCli(name: string, env?: NodeJS.ProcessEnv, extra: string[] = []): Promise<string | null> {
  const cwd = process.cwd();
  env ??= await discoverCliEnvironment();
  const project = cwd === homedir() || cwd === path.parse(cwd).root ? tmpdir() : cwd;
  const override = ['claude', 'muse', 'grok'].includes(name) ? env[name.toUpperCase() + '_CLI_PATH']?.trim() : undefined;
  if (override) {
    if (!path.isAbsolute(override)) return null;
    const base = process.platform === 'win32' ? path.basename(override).replace(/\.(cmd|bat|exe)$/i, '') : path.basename(override);
    const found = await findSessionExecutable(base, project, { PATH: path.dirname(override) });
    if (!found || path.basename(found) !== path.basename(override)) return null;
    return found;
  }
  const dirs = [...extra, ...(env.PATH ?? env.Path ?? '').split(path.delimiter)]
    .filter(dir => !/(^|[\\/])node_modules[\\/]\.bin([\\/]|$)/i.test(dir));
  if (name === 'codex' && process.platform === 'darwin') {
    for (const root of ['/Applications', path.join(homedir(), 'Applications')]) {
      for (const app of ['ChatGPT.app', 'Codex.app']) {
        const resources = path.join(root, app, 'Contents', 'Resources');
        dirs.push(path.join(resources, 'codex-cli', 'bin'), path.join(resources, 'codex-cli', 'CodexCLI.app', 'Contents', 'MacOS'), resources);
      }
    }
  }
  return findSessionExecutable(name, project, { ...env, PATH: dirs.join(path.delimiter) });
}

/** A client installation can explain missing session files, but cannot prove a login. */
export async function hasDesktopApp(...names: string[]): Promise<boolean> {
  const home = homedir();
  const dirs = process.platform === 'darwin' ? ['/Applications', path.join(home, 'Applications')]
    : process.platform === 'win32' ? [process.env.ProgramFiles, process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')]
    : ['/opt', '/usr/share', path.join(home, '.local', 'share', 'applications')];
  for (const dir of dirs) {
    if (!dir || !path.isAbsolute(dir)) continue;
    for (const name of names) {
      const slug = name.toLowerCase().replaceAll(' ', '-');
      const candidate = process.platform === 'darwin' ? path.join(dir, name + '.app', 'Contents', 'Info.plist')
        : process.platform === 'win32' ? path.join(dir, name, name + '.exe')
        : path.basename(dir) === 'applications' ? path.join(dir, slug + '.desktop') : path.join(dir, slug, slug);
      try { if ((await stat(candidate)).isFile()) return true; }
      catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
    }
  }
  return false;
}
