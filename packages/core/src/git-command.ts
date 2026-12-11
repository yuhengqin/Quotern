import { spawnSync } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';

function executable(path: string): string | null {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile() ? realpathSync(path) : null;
  } catch {
    return null;
  }
}

function selectedDeveloperDirectory(): string | null {
  const result = spawnSync('/usr/bin/xcode-select', ['--print-path'], {
    encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'],
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

export function findMacGit(searchPath: string, developerDirectory = selectedDeveloperDirectory): string | null {
  for (const directory of new Set(searchPath.split(delimiter).filter(Boolean))) {
    const git = executable(join(directory, 'git'));
    if (!git) continue;
    if (git !== '/usr/bin/git') return git;
    // macOS 的启动器会弹出开发工具安装窗口，仅调用已安装的 Git。
    const selected = developerDirectory();
    const installed = selected && executable(join(selected, 'usr', 'bin', 'git'));
    if (installed && installed !== git) return installed;
  }
  return null;
}

let macGit: string | null | undefined;

export function optionalGitCommand(): string | null {
  if (process.platform !== 'darwin') return 'git';
  if (macGit === undefined) {
    // Finder 的 PATH 通常不包含 Apple Silicon 或 Intel 的 Homebrew 目录。
    macGit = findMacGit([process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean).join(delimiter));
  }
  return macGit;
}
